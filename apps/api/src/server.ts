/**
 * Fastify application.
 *
 * Route groups:
 *   /api/competitors   ingest scrape data, browse the opportunity table
 *   /api/analysis      corpus intelligence (scores, tags, niches, price band)
 *   /api/plan          preview a batch (free, no network) or execute it
 *   /api/runs          run + batch monitoring
 *   /api/events        Server-Sent Events stream of live pipeline progress
 *   /api/status        credential readiness for the dashboard
 *   /oauth/*           Canva and Etsy authorization callbacks
 *   /metrics           Prometheus scrape endpoint
 *
 * The preview/execute split is the important one. Preview runs the full
 * intelligence and SEO pipeline with zero external calls, so you can inspect
 * exactly what would be published — titles, all 13 tags, the description, the
 * image prompts — before authorising any spend.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { randomUUID } from 'node:crypto';
import {
  analyzeCorpus,
  planBatch,
  type CompetitorListing,
  type CorpusReport,
} from '@artisan-forge/core';
import {
  CanvaClient,
  EtsyClient,
  checkReadiness,
  loadConfig,
  verifyState,
} from '@artisan-forge/connectors';
import { PrismaTokenPersistence, Repositories, prisma } from '@artisan-forge/db';
import {
  EVENT_CHANNEL,
  createQueues,
  defaultJobOptions,
} from '@artisan-forge/worker/queues';
import { registry } from '@artisan-forge/worker/metrics';
import {
  analyzeSchema,
  ingestSchema,
  planSchema,
  previewSchema,
} from './schemas.ts';

export async function buildServer(): Promise<FastifyInstance> {
  const config = loadConfig();
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
    // Competitor payloads of a few thousand listings are legitimately large.
    bodyLimit: 32 * 1024 * 1024,
  });

  await app.register(cors, {
    origin: process.env.WEB_PUBLIC_URL ?? true,
    credentials: true,
  });

  const repos = new Repositories(prisma);
  const tokens = new PrismaTokenPersistence(prisma, process.env.ENCRYPTION_KEY);
  const queues = createQueues();
  const canva = new CanvaClient(config, tokens);
  const etsy = new EtsyClient(config, tokens);

  const stateSecret = process.env.OAUTH_STATE_SECRET ?? process.env.ENCRYPTION_KEY ?? '';

  /** In-memory cache of the last corpus analysis, keyed by corpus size + hash. */
  let corpusCache: { report: CorpusReport; at: number } | null = null;
  const CORPUS_TTL_MS = 60_000;

  async function getCorpus(limit = 1_000, inline?: CompetitorListing[]): Promise<CorpusReport> {
    if (inline?.length) return analyzeCorpus(inline);
    if (corpusCache && Date.now() - corpusCache.at < CORPUS_TTL_MS) return corpusCache.report;
    const listings = await repos.competitors.loadCorpus(limit);
    const report = analyzeCorpus(listings);
    corpusCache = { report, at: Date.now() };
    return report;
  }

  /** ── Health + readiness ────────────────────────────────────────────────── */

  app.get('/health', async () => {
    const checks: Record<string, 'ok' | 'error'> = {};
    try {
      await prisma.$queryRaw`SELECT 1`;
      checks.postgres = 'ok';
    } catch {
      checks.postgres = 'error';
    }
    try {
      await queues.redis.ping();
      checks.redis = 'ok';
    } catch {
      checks.redis = 'error';
    }
    const healthy = Object.values(checks).every((v) => v === 'ok');
    return { status: healthy ? 'ok' : 'degraded', checks };
  });

  app.get('/api/status', async () => {
    const readiness = checkReadiness(config);
    return {
      dryRun: config.dryRun,
      publishState: config.etsy.publishState,
      maxListingsPerRun: config.etsy.maxListingsPerRun,
      copyProvider: config.copyProvider,
      imageModel: config.openai.imageModel,
      capabilities: readiness,
      connections: await tokens.status(),
      /** Everything the operator still has to do before a real publish. */
      blockers: Object.entries(readiness)
        .filter(([, v]) => !v.ready)
        .map(([capability, v]) => ({ capability, missing: v.missing })),
    };
  });

  app.get('/metrics', async (_req, reply) => {
    reply.header('Content-Type', registry.contentType);
    return registry.metrics();
  });

  /** ── Competitors ───────────────────────────────────────────────────────── */

  app.post('/api/competitors/ingest', async (request, reply) => {
    const parsed = ingestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid payload', issues: parsed.error.issues });
    }
    const listings = parsed.data.listings as unknown as CompetitorListing[];

    // Score during ingest so the opportunity table is queryable immediately.
    const report = analyzeCorpus(listings);
    const result = await repos.competitors.ingest(listings, report.scored);
    await repos.competitors.saveNiches(report);
    corpusCache = null;

    return {
      ...result,
      received: listings.length,
      corpusSize: report.corpusSize,
      insights: report.insights,
      dataGaps: report.dataGaps,
    };
  });

  app.get('/api/competitors', async (request) => {
    const { limit = '100' } = request.query as { limit?: string };
    return prisma.competitorListing.findMany({
      take: Math.min(Number(limit) || 100, 500),
      orderBy: { opportunityScore: 'desc' },
      select: {
        listingId: true, title: true, url: true, mainImage: true, price: true,
        shopName: true, favoritesCount: true, reviewCount: true, rating: true,
        estimatedSales: true, estimatedRevenue: true, tags: true,
        demandScore: true, momentumScore: true, competitionScore: true,
        competitiveGapScore: true, opportunityScore: true, scoreConfidence: true,
        niche: { select: { label: true, clusterId: true } },
      },
    });
  });

  /** ── Analysis ──────────────────────────────────────────────────────────── */

  app.post('/api/analysis', async (request, reply) => {
    const parsed = analyzeSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid payload', issues: parsed.error.issues });
    }
    const report = await getCorpus(
      parsed.data.limit,
      parsed.data.listings as unknown as CompetitorListing[] | undefined,
    );

    // The full report embeds every scored listing's raw row; the dashboard only
    // needs the analytic surface.
    return {
      corpusSize: report.corpusSize,
      digitalShare: report.digitalShare,
      generatedAt: report.generatedAt,
      benchmarks: report.benchmarks,
      priceBand: report.priceBand,
      descriptionPatterns: report.descriptionPatterns,
      clusters: report.clusters,
      insights: report.insights,
      dataGaps: report.dataGaps,
      tags: report.tags.slice(0, 100),
      keyphrases: report.keyphrases.slice(0, 60),
      scored: report.scored.map((s) => ({
        listingId: s.listing.listingId,
        title: s.listing.title,
        url: s.listing.url,
        mainImage: s.listing.mainImage,
        shopName: s.listing.shopName,
        price: s.listing.price,
        estimatedSales: s.listing.ehuntEstimatedSales,
        favoritesCount: s.listing.favoritesCount,
        scores: s.scores,
        weaknesses: s.weaknesses,
      })),
    };
  });

  /** ── Plan: preview (free) then execute ─────────────────────────────────── */

  app.post('/api/plan/preview', async (request, reply) => {
    const parsed = previewSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid payload', issues: parsed.error.issues });
    }
    const body = parsed.data;
    const report = await getCorpus(1_000, body.listings as unknown as CompetitorListing[] | undefined);
    if (report.corpusSize === 0) {
      return reply.status(409).send({
        error: 'No competitor data available. Ingest listings first via POST /api/competitors/ingest.',
      });
    }

    const plan = planBatch({
      count: body.count,
      corpus: report,
      brief: body.prompt ? { prompt: body.prompt, style: body.style, audience: body.audience } : { style: body.style, audience: body.audience },
      brandTemplateId: config.canva.defaultBrandTemplateId ?? 'BRAND_TEMPLATE_NOT_SET',
      taxonomyId: config.etsy.defaultTaxonomyId,
      state: config.etsy.publishState,
    });

    return {
      requestedCount: plan.requestedCount,
      plannedCount: plan.plannedCount,
      allocation: plan.allocation,
      warnings: plan.warnings,
      blueprints: plan.blueprints.map((bp) => ({
        blueprintId: bp.blueprintId,
        clusterLabel: bp.clusterLabel,
        brief: bp.brief,
        price: bp.price,
        compareAtPrice: bp.compareAtPrice,
        currency: bp.currency,
        projectedOpportunity: bp.projectedOpportunity,
        seo: bp.seo,
        images: bp.images,
        canva: bp.canva,
        targets: bp.targets,
      })),
    };
  });

  app.post('/api/plan/execute', async (request, reply) => {
    const parsed = planSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid payload', issues: parsed.error.issues });
    }
    const body = parsed.data;

    // Publishing for real requires two independent opt-ins: the request must say
    // dryRun:false AND the server must be configured with DRY_RUN=false. Either
        // one alone keeps the run safe.
    const effectiveDryRun = body.dryRun || config.dryRun;

    if (!effectiveDryRun) {
      const readiness = checkReadiness(config);
      if (!readiness.etsyPublishing.ready) {
        return reply.status(409).send({
          error: 'Cannot publish: Etsy is not configured.',
          missing: readiness.etsyPublishing.missing,
        });
      }
    }

    const batchId = randomUUID();
    const job = await queues.batch.add(
      'batch',
      {
        batchId,
        count: body.count,
        brief: {
          prompt: body.prompt,
          niche: body.niche,
          style: body.style,
          audience: body.audience,
          priceOverride: body.priceOverride,
        },
        listings: body.listings as unknown as CompetitorListing[] | undefined,
        brandTemplateId: body.brandTemplateId,
        taxonomyId: body.taxonomyId,
        dryRun: effectiveDryRun,
        skipVision: body.skipVision,
      },
      {
        ...defaultJobOptions(config.pipeline.maxAttempts, config.pipeline.backoffMs),
        jobId: `batch:${batchId}`,
      },
    );

    return reply.status(202).send({
      batchId,
      jobId: job.id,
      dryRun: effectiveDryRun,
      requestedCount: body.count,
      cap: config.etsy.maxListingsPerRun,
      monitor: {
        batch: `/api/runs/batch/${batchId}`,
        events: `/api/events?batchId=${batchId}`,
      },
      note: effectiveDryRun
        ? 'Dry run: every stage executes except the Etsy write.'
        : 'Live run: listings will be created in your Etsy shop.',
    });
  });

  /** ── Runs ──────────────────────────────────────────────────────────────── */

  app.get('/api/runs', async (request) => {
    const { limit = '50' } = request.query as { limit?: string };
    return repos.runs.recentRuns(Math.min(Number(limit) || 50, 200));
  });

  app.get('/api/runs/batch/:batchId', async (request, reply) => {
    const { batchId } = request.params as { batchId: string };
    const runs = await repos.runs.listBatch(batchId);
    if (runs.length === 0) {
      // The batch job may be queued but not yet fanned out.
      const job = await queues.batch.getJob(`batch:${batchId}`);
      if (!job) return reply.status(404).send({ error: 'Unknown batch.' });
      return { batchId, status: await job.getState(), runs: [] };
    }
    return { batchId, runs };
  });

  app.get('/api/runs/:runId', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const run = await repos.runs.getRun(runId);
    if (!run) return reply.status(404).send({ error: 'Unknown run.' });
    return run;
  });

  app.get('/api/products/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const product = await prisma.product.findUnique({
      where: { id },
      include: {
        assets: { select: { kind: true, slot: true, role: true, path: true, bytes: true, width: true, height: true } },
        niche: { select: { label: true } },
        runs: { select: { id: true, status: true, startedAt: true } },
      },
    });
    if (!product) return reply.status(404).send({ error: 'Unknown product.' });
    // BigInt is not JSON-serialisable.
    return { ...product, addressedVolume: product.addressedVolume?.toString() ?? null };
  });

  /** ── Live event stream ─────────────────────────────────────────────────── */

  /**
   * Server-Sent Events rather than WebSockets: the stream is one-directional,
   * SSE survives proxies without an upgrade handshake, and browsers reconnect
   * automatically. A WebSocket would add a protocol for no benefit here.
   */
  app.get('/api/events', async (request, reply) => {
    const { batchId, runId } = request.query as { batchId?: string; runId?: string };

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Nginx buffers SSE by default, which makes progress arrive in one lump.
      'X-Accel-Buffering': 'no',
    });
    reply.raw.write(`retry: 3000\n\n`);

    const subscriber = queues.redis.duplicate();
    await subscriber.subscribe(EVENT_CHANNEL);

    const onMessage = (_channel: string, message: string) => {
      try {
        const event = JSON.parse(message) as { batchId?: string; runId?: string };
        if (batchId && event.batchId !== batchId) return;
        if (runId && event.runId !== runId) return;
        reply.raw.write(`data: ${message}\n\n`);
      } catch {
        // Ignore malformed messages rather than killing the stream.
      }
    };
    subscriber.on('message', onMessage);

    // Comment frames keep intermediaries from timing out an idle connection.
    const heartbeat = setInterval(() => reply.raw.write(': keep-alive\n\n'), 20_000);

    request.raw.on('close', () => {
      clearInterval(heartbeat);
      subscriber.off('message', onMessage);
      void subscriber.quit();
    });
  });

  /** ── OAuth ─────────────────────────────────────────────────────────────── */

  const oauthStores = new Map<string, string>();

  app.get('/oauth/:provider/start', async (request, reply) => {
    const { provider } = request.params as { provider: string };
    if (!stateSecret) {
      return reply.status(500).send({
        error: 'OAUTH_STATE_SECRET (or ENCRYPTION_KEY) must be set before connecting a provider.',
      });
    }
    try {
      const client = provider === 'canva' ? canva : provider === 'etsy' ? etsy : null;
      if (!client) return reply.status(404).send({ error: `Unknown provider "${provider}".` });

      const { url, codeVerifier, state } = client.buildAuthorizationUrl(stateSecret);
      // The verifier is also inside the signed state; this map is a fast path.
      oauthStores.set(state, codeVerifier);
      return reply.redirect(url);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/oauth/:provider/callback', async (request, reply) => {
    const { provider } = request.params as { provider: string };
    const { code, state, error, error_description } = request.query as Record<string, string | undefined>;

    if (error) {
      return reply.status(400).send({ error, description: error_description });
    }
    if (!code || !state) {
      return reply.status(400).send({ error: 'Missing `code` or `state`.' });
    }

    try {
      // The signed state is authoritative — it proves this callback originated
      // from our own /start and carries the PKCE verifier without a session.
      const payload = verifyState<{ connector: string; codeVerifier: string }>(state, stateSecret);
      if (payload.connector !== provider) {
        return reply.status(400).send({ error: 'State does not match the callback provider.' });
      }
      const codeVerifier = payload.codeVerifier ?? oauthStores.get(state);
      if (!codeVerifier) return reply.status(400).send({ error: 'Missing PKCE verifier.' });

      const client = provider === 'canva' ? canva : provider === 'etsy' ? etsy : null;
      if (!client) return reply.status(404).send({ error: `Unknown provider "${provider}".` });

      await client.completeAuthorization(code, codeVerifier);
      oauthStores.delete(state);

      const webUrl = process.env.WEB_PUBLIC_URL ?? 'http://localhost:3000';
      return reply.redirect(`${webUrl}/settings?connected=${provider}`);
    } catch (err) {
      app.log.error({ err, provider }, 'OAuth callback failed.');
      return reply.status(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/etsy/taxonomy', async (_req, reply) => {
    try {
      return await etsy.getSellerTaxonomy();
    } catch (err) {
      return reply.status(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.addHook('onClose', async () => {
    await Promise.allSettled([queues.close(), prisma.$disconnect()]);
  });

  return app;
}
