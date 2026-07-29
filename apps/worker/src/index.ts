/**
 * Worker entry point.
 *
 * Two workers, matching the two queues:
 *
 *   · batch   — analyses the corpus once, plans N products, fans out product jobs
 *   · product — executes the resumable stage pipeline for one product
 *
 * Batch concurrency is pinned to 1. Batch jobs do the expensive shared work
 * (corpus analysis, five vision calls) and running two concurrently would
 * duplicate that spend for no throughput gain, since the fan-out is what
 * actually parallelises.
 */

import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import pino from 'pino';
import {
  analyzeCorpus,
  planBatch,
  type CorpusReport,
  type ProductBlueprint,
} from '@artisan-forge/core';
import {
  CanvaClient,
  CopywriterClient,
  EtsyClient,
  OpenAIImageClient,
  VisionClient,
  checkReadiness,
  loadConfig,
} from '@artisan-forge/connectors';
import { PrismaTokenPersistence, Repositories, prisma } from '@artisan-forge/db';
import {
  EVENT_CHANNEL,
  QUEUE_BATCH,
  QUEUE_PRODUCT,
  connectionFrom,
  createQueues,
  defaultJobOptions,
  type BatchJobData,
  type ProductJobData,
} from './queues.ts';
import { runPipeline } from './pipeline/orchestrator.ts';
import type { Capability, PipelineContext, PipelineEvent } from './pipeline/context.ts';
import { providerReady, queueDepth, recordAttempt } from './metrics.ts';

const log = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  transport: process.env.NODE_ENV === 'development' ? { target: 'pino-pretty' } : undefined,
});

const config = loadConfig();
const readiness = checkReadiness(config) as Record<Capability, { ready: boolean; missing: string[] }>;
const repos = new Repositories(prisma);
const tokens = new PrismaTokenPersistence(prisma, process.env.ENCRYPTION_KEY);
const queues = createQueues();
const publisher = queues.redis.duplicate();

const ARTIFACTS_ROOT = resolve(process.env.ARTIFACTS_DIR ?? 'artifacts');

const clients = {
  images: new OpenAIImageClient(config),
  vision: new VisionClient(config),
  copy: new CopywriterClient(config),
  canva: new CanvaClient(config, tokens),
  etsy: new EtsyClient(config, tokens),
};

for (const [capability, state] of Object.entries(readiness)) {
  providerReady.set({ capability }, state.ready ? 1 : 0);
  if (!state.ready) {
    log.warn(
      { capability, missing: state.missing },
      'Capability not configured — dependent stages will report BLOCKED, not failed.',
    );
  }
}
if (config.dryRun) {
  log.warn('DRY_RUN is enabled. Nothing will be written to Etsy. Set DRY_RUN=false to publish.');
}

/** Broadcasts a pipeline event to the API's SSE stream. */
async function emit(event: PipelineEvent): Promise<void> {
  try {
    await publisher.publish(EVENT_CHANNEL, JSON.stringify(event));
  } catch (err) {
    // Losing a progress event must never fail a run.
    log.debug({ err }, 'Failed to publish a pipeline event.');
  }
}

/** ─────────────────────────── Batch worker ──────────────────────────────── */

const batchWorker = new Worker<BatchJobData>(
  QUEUE_BATCH,
  async (job) => {
    const { batchId, count } = job.data;
    log.info({ batchId, count }, 'Planning batch.');

    // 1. Ingest inline competitor data, if supplied.
    if (job.data.listings?.length) {
      const preliminary = analyzeCorpus(job.data.listings);
      const ingest = await repos.competitors.ingest(job.data.listings, preliminary.scored);
      log.info({ batchId, ...ingest }, 'Ingested competitor listings.');
    }

    // 2. Analyse everything we know, not just this request's payload — a wider
    //    corpus produces better clustering and more reliable saturation points.
    const corpusListings = await repos.competitors.loadCorpus(1000);
    if (corpusListings.length === 0) {
      throw new Error(
        'No competitor data available. POST listings to /api/competitors/ingest first, ' +
        'or include them in the batch request.',
      );
    }
    const corpus = analyzeCorpus(corpusListings);
    await repos.competitors.saveNiches(corpus);

    // 3. Batch-level vision analysis — done once, shared by every product.
    let visual = null;
    if (!job.data.skipVision && readiness.visionAnalysis.ready) {
      try {
        visual = await clients.vision.buildVisualReport(corpus.scored, { limit: 5 });
        await repos.competitors.saveImageAnalyses(visual.analyzed, config.openai.visionModel);
        log.info(
          { batchId, analysed: visual.analyzed.length, failed: visual.failures.length },
          'Built visual report.',
        );
      } catch (err) {
        // Art direction is an enhancement, not a prerequisite.
        log.warn({ err, batchId }, 'Vision analysis failed; continuing without art direction.');
      }
    }

    // 4. Plan.
    const plan = planBatch({
      count,
      corpus,
      brief: job.data.brief,
      visual,
      brandTemplateId:
        job.data.brandTemplateId ?? config.canva.defaultBrandTemplateId ?? 'BRAND_TEMPLATE_NOT_SET',
      taxonomyId: job.data.taxonomyId ?? config.etsy.defaultTaxonomyId,
      state: config.etsy.publishState,
    });

    for (const w of plan.warnings) log.warn({ batchId }, w);

    // 5. Safety cap. A misplaced zero in `count` should not create 100 listings.
    const capped = plan.blueprints.slice(0, config.etsy.maxListingsPerRun);
    if (capped.length < plan.blueprints.length) {
      log.warn(
        { batchId, cap: config.etsy.maxListingsPerRun },
        'Batch truncated by ETSY_MAX_LISTINGS_PER_RUN.',
      );
    }

    // 6. Fan out one job per product.
    const trimmedCorpus = trimCorpusForTransport(corpus);
    const enqueued: string[] = [];
    for (const bp of capped) {
      const { id: productId } = await repos.products.upsertFromBlueprint(bp);
      const runId = await repos.runs.createRun({
        batchId,
        productId,
        requestedCount: count,
        dryRun: config.dryRun,
      });

      await queues.product.add(
        'product',
        {
          batchId,
          runId,
          productId,
          blueprint: bp,
          corpus: trimmedCorpus,
          visual,
        },
        {
          ...defaultJobOptions(config.pipeline.maxAttempts, config.pipeline.backoffMs),
          // Deterministic job id: re-submitting the same plan will not duplicate work.
          jobId: `product:${bp.blueprintId}:${runId}`,
        },
      );
      enqueued.push(runId);
    }

    await emit({
      runId: 'batch',
      batchId,
      message: `Planned ${capped.length} product(s) from ${corpus.corpusSize} competitors.`,
      at: new Date().toISOString(),
      data: { runIds: enqueued, warnings: plan.warnings },
    });

    return {
      batchId,
      planned: capped.length,
      requested: count,
      runIds: enqueued,
      warnings: plan.warnings,
    };
  },
  { connection: connectionFrom(queues.redis), concurrency: 1 },
);

/** ─────────────────────────── Product worker ────────────────────────────── */

const productWorker = new Worker<ProductJobData>(
  QUEUE_PRODUCT,
  async (job) => {
    const { batchId, runId, productId } = job.data;
    const blueprint = job.data.blueprint as ProductBlueprint;
    const corpus = job.data.corpus as CorpusReport;

    const artifactsDir = join(ARTIFACTS_ROOT, batchId, blueprint.blueprintId);
    await mkdir(artifactsDir, { recursive: true });

    const ctx: PipelineContext = {
      runId,
      batchId,
      productId,
      blueprint,
      corpus,
      visual: (job.data.visual ?? null) as PipelineContext['visual'],
      config,
      clients,
      repos,
      readiness,
      artifactsDir,
      emit: (partial) => {
        void emit({ ...partial, runId, batchId, productId, at: new Date().toISOString() });
        // Mirrored onto the job so BullMQ's own UI shows progress too.
        if (partial.progress !== undefined) void job.updateProgress(partial.progress);
      },
      log: (level, message, extra) => log[level]({ runId, productId, ...extra }, message),
    };

    log.info({ runId, productId, attempt: job.attemptsMade + 1 }, 'Starting pipeline run.');
    const outcome = await runPipeline(ctx);

    // Rethrow so BullMQ schedules a retry. Everything already done is persisted,
    // so the next attempt resumes rather than restarting.
    if (outcome.retryableError) throw outcome.retryableError;

    return {
      runId,
      status: outcome.status,
      stages: outcome.stages,
      warnings: outcome.warnings,
    };
  },
  {
    connection: connectionFrom(queues.redis),
    concurrency: config.pipeline.concurrency,
    // Image generation can hold a job for minutes without touching Redis; the
    // default 30s lock would be considered stalled and the job re-delivered,
    // producing duplicate generation.
    lockDuration: 300_000,
    stalledInterval: 60_000,
  },
);

/** ─────────────────────────── Lifecycle ─────────────────────────────────── */

for (const [worker, name] of [
  [batchWorker, 'batch'],
  [productWorker, 'product'],
] as const) {
  worker.on('failed', (job, err) => {
    log.error(
      { queue: name, jobId: job?.id, attempt: job?.attemptsMade, err: err.message },
      'Job failed.',
    );
  });
  worker.on('completed', (job) => {
    log.info({ queue: name, jobId: job.id }, 'Job completed.');
  });
  worker.on('error', (err) => log.error({ queue: name, err }, 'Worker error.'));
}

/** Queue depth for the Grafana dashboard. */
const depthTimer = setInterval(async () => {
  try {
    for (const [name, queue] of [
      ['batch', queues.batch],
      ['product', queues.product],
    ] as const) {
      const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed');
      for (const [state, value] of Object.entries(counts)) {
        queueDepth.set({ queue: name, state }, value);
      }
    }
  } catch (err) {
    log.debug({ err }, 'Failed to sample queue depth.');
  }
}, 15_000);

/**
 * Graceful shutdown.
 *
 * `worker.close()` waits for in-flight jobs. That matters more than usual here:
 * killing a worker mid-`publish` can leave an Etsy draft with three of ten
 * images uploaded, and while the run would resume correctly, a half-built draft
 * sitting in a real shop is a bad thing to create casually.
 */
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'Shutting down; waiting for in-flight jobs.');
  clearInterval(depthTimer);
  await Promise.allSettled([batchWorker.close(), productWorker.close()]);
  await Promise.allSettled([queues.close(), publisher.quit(), prisma.$disconnect()]);
  log.info('Shutdown complete.');
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

log.info(
  {
    concurrency: config.pipeline.concurrency,
    dryRun: config.dryRun,
    publishState: config.etsy.publishState,
    artifacts: ARTIFACTS_ROOT,
  },
  'Artisan Forge worker ready.',
);

/**
 * Trims the corpus for the Redis job payload.
 *
 * Each scored listing carries its full `raw` scrape row plus a multi-kilobyte
 * description. Twenty of those is a megabyte per job, and BullMQ payloads live
 * in Redis memory — so the fields no downstream stage reads are dropped.
 */
function trimCorpusForTransport(corpus: CorpusReport): CorpusReport {
  return {
    ...corpus,
    scored: corpus.scored.map((s) => ({
      ...s,
      listing: {
        listingId: s.listing.listingId,
        title: s.listing.title,
        mainImage: s.listing.mainImage,
        price: s.listing.price,
        tags: s.listing.tags,
        shopName: s.listing.shopName,
        ehuntEstimatedSales: s.listing.ehuntEstimatedSales,
        favoritesCount: s.listing.favoritesCount,
        reviewCount: s.listing.reviewCount,
      },
    })),
  };
}

export { batchWorker, productWorker };
