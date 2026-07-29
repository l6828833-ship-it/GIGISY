/**
 * Repository layer.
 *
 * Keeps Prisma calls out of the pipeline stages so a stage reads as business
 * logic rather than query building, and so the ingest/resume semantics live in
 * one place where they can be reasoned about.
 */

import type {
  CompetitorListing,
  CorpusReport,
  ImageAnalysis,
  PipelineStage as StageName,
  ProductBlueprint,
  ScoredListing,
  StageStatus as CoreStageStatus,
} from '@artisan-forge/core';
import type { PrismaClient } from './client.ts';

const toDecimal = (v: number | null | undefined): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

const toInt = (v: number | null | undefined): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null;

/** Maps core's lowercase stage status onto the Prisma enum. */
const STAGE_STATUS: Record<CoreStageStatus, 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'SKIPPED' | 'BLOCKED'> = {
  pending: 'PENDING',
  running: 'RUNNING',
  succeeded: 'SUCCEEDED',
  failed: 'FAILED',
  skipped: 'SKIPPED',
  blocked: 'BLOCKED',
};

// ─────────────────────────── Competitor ingest ──────────────────────────────

export class CompetitorRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Upserts a scrape batch and appends a snapshot per listing.
   *
   * The snapshot is the point of this method. Overwriting current metrics loses
   * the ability to compute momentum, so every ingest also writes an immutable
   * point-in-time row — after the second scrape, real velocity becomes available
   * instead of the single-snapshot estimate the engine currently falls back to.
   */
  async ingest(
    listings: CompetitorListing[],
    scored?: ScoredListing[],
  ): Promise<{ created: number; updated: number; snapshots: number }> {
    const scoreByListingId = new Map(
      (scored ?? []).map((s) => [s.listing.listingId, s]),
    );

    let created = 0;
    let updated = 0;
    let snapshots = 0;

    for (const l of listings) {
      if (!l.listingId || !l.title) continue;
      const s = scoreByListingId.get(l.listingId);

      const common = {
        url: l.url ?? null,
        title: l.title.slice(0, 1000),
        description: l.description ?? null,
        price: toDecimal(l.price),
        originalPrice: toDecimal(l.originalPrice),
        currency: l.currency ?? 'USD',
        onSale: l.onSale ?? null,
        mainImage: l.mainImage ?? null,
        imageCount: toInt(l.imageCount),
        categoryPath: l.categoryPath ?? null,
        listingCreationDate: l.listingCreationDate ? new Date(l.listingCreationDate) : null,
        favoritesCount: toInt(l.favoritesCount),
        viewsCount: toInt(l.viewsCount),
        cartCount: toInt(l.cartCount),
        isPersonalizable: l.isPersonalizable ?? null,
        isDigital: l.isDigital ?? null,
        productType: l.productType ?? null,
        tags: l.tags ?? [],
        tagVolumes: (l.tagVolumes ?? null) as never,
        estimatedSales: toInt(l.ehuntEstimatedSales),
        estimatedRevenue: toDecimal(l.ehuntEstimatedRevenue),
        discountPercent: toInt(l.ehuntDiscountPercent),
        salesGrowth: toDecimal(l.ehuntSalesGrowth),
        favoritesGrowth: toDecimal(l.ehuntFavoritesGrowth),
        reviewsGrowth: toDecimal(l.ehuntReviewsGrowth),
        shopSalesGrowth: toDecimal(l.ehuntShopSalesGrowth),
        isBestSeller: l.ehuntBestSeller ?? null,
        shopName: l.shopName ?? null,
        shopUrl: l.shopUrl ?? null,
        shopTotalSales: toInt(l.shopTotalSales),
        isStarSeller: l.isStarSeller ?? null,
        shopAgeMonths: toInt(l.shopAgeMonths),
        rating: toDecimal(l.rating),
        reviewCount: toInt(l.reviewCount),
        daysSinceListed: toInt(l.daysSinceListed),
        raw: l as never,
        // Our recomputed scores, not the upstream feed's.
        demandScore: s?.scores.demand ?? null,
        momentumScore: s?.scores.momentum ?? null,
        competitionScore: s?.scores.competition ?? null,
        competitiveGapScore: s?.scores.competitiveGap ?? null,
        monetizationScore: s?.scores.monetization ?? null,
        executionQuality: s?.scores.executionQuality ?? null,
        opportunityScore: s?.scores.opportunity ?? null,
        scoreConfidence: s?.scores.confidence ?? null,
      };

      const existing = await this.prisma.competitorListing.findUnique({
        where: { listingId: l.listingId },
        select: { id: true },
      });

      const row = existing
        ? await this.prisma.competitorListing.update({
            where: { listingId: l.listingId },
            data: common,
          })
        : await this.prisma.competitorListing.create({
            data: { listingId: l.listingId, ...common },
          });

      existing ? updated++ : created++;

      // Snapshot rows are keyed by (listingId, capturedAt). Two ingests in the
      // same millisecond would collide, so a conflict is simply skipped rather
      // than failing the whole batch.
      try {
        await this.prisma.listingSnapshot.create({
          data: {
            listingId: row.id,
            price: toDecimal(l.price),
            favoritesCount: toInt(l.favoritesCount),
            reviewCount: toInt(l.reviewCount),
            estimatedSales: toInt(l.ehuntEstimatedSales),
            estimatedRevenue: toDecimal(l.ehuntEstimatedRevenue),
            rating: toDecimal(l.rating),
            imageCount: toInt(l.imageCount),
            tagCount: toInt(l.tagCount ?? l.tags?.length),
          },
        });
        snapshots++;
      } catch {
        // Duplicate timestamp — nothing lost.
      }
    }

    return { created, updated, snapshots };
  }

  /** Persists the clustered niches from a corpus analysis. */
  async saveNiches(report: CorpusReport): Promise<void> {
    for (const cluster of report.clusters) {
      const data = {
        label: cluster.label,
        signature: cluster.signature,
        meanOpportunity: cluster.meanOpportunity,
        meanDemand: cluster.meanDemand,
        estimatedMonthlyRevenue: cluster.totalEstimatedMonthlyRevenue,
        recommendedPrice: cluster.priceBand.recommended,
        topTags: cluster.topTags,
      };
      const niche = await this.prisma.niche.upsert({
        where: { clusterId: cluster.id },
        create: { clusterId: cluster.id, ...data },
        update: data,
      });
      await this.prisma.competitorListing.updateMany({
        where: { listingId: { in: cluster.listingIds } },
        data: { nicheId: niche.id },
      });
    }
  }

  async saveImageAnalyses(analyses: ImageAnalysis[], model: string): Promise<void> {
    for (const a of analyses) {
      const listing = await this.prisma.competitorListing.findUnique({
        where: { listingId: a.listingId },
        select: { id: true },
      });
      if (!listing) continue;
      await this.prisma.imageAnalysis.create({
        data: {
          listingId: listing.id,
          imageUrl: a.imageUrl,
          width: toInt(a.width),
          height: toInt(a.height),
          bytes: toInt(a.bytes),
          composition: a.composition ?? null,
          typography: a.typography ?? null,
          palette: a.palette ?? [],
          mockupStyle: a.mockupStyle ?? null,
          textOverlay: a.textOverlay ?? null,
          takeaways: a.takeaways ?? [],
          scrollStopScore: toInt(a.scrollStopScore),
          model,
          error: a.error ?? null,
        },
      });
    }
  }

  /** Raw scrape rows, for re-running analysis after a scoring change. */
  async loadCorpus(limit = 1000): Promise<CompetitorListing[]> {
    const rows = await this.prisma.competitorListing.findMany({
      orderBy: { lastScrapedAt: 'desc' },
      take: limit,
      select: { raw: true },
    });
    return rows
      .map((r) => r.raw as CompetitorListing | null)
      .filter((r): r is CompetitorListing => !!r && !!r.listingId);
  }
}

// ─────────────────────────── Products ───────────────────────────────────────

export class ProductRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Creates or returns the product for a blueprint.
   *
   * `blueprintId` is a deterministic hash of the brief, niche and title, so a
   * re-run of the same plan reuses this row instead of publishing a duplicate
   * listing to Etsy. That is the whole idempotency story for the pipeline.
   */
  async upsertFromBlueprint(bp: ProductBlueprint): Promise<{ id: string; isNew: boolean }> {
    const existing = await this.prisma.product.findUnique({
      where: { blueprintId: bp.blueprintId },
      select: { id: true },
    });
    if (existing) return { id: existing.id, isNew: false };

    const niche = bp.clusterId
      ? await this.prisma.niche.findUnique({ where: { clusterId: bp.clusterId }, select: { id: true } })
      : null;

    const product = await this.prisma.product.create({
      data: {
        blueprintId: bp.blueprintId,
        status: 'PLANNED',
        briefPrompt: bp.brief.prompt,
        briefStyle: bp.brief.style ?? null,
        briefAudience: bp.brief.audience ?? null,
        nicheId: niche?.id ?? null,
        title: bp.seo.title,
        description: bp.seo.description,
        metaSnippet: bp.seo.metaSnippet,
        primaryKeyphrase: bp.seo.primaryKeyphrase,
        secondaryKeyphrases: bp.seo.secondaryKeyphrases,
        tags: bp.seo.tags,
        materials: bp.seo.materials,
        addressedVolume: BigInt(Math.round(bp.seo.addressedSearchVolume)),
        tagRationale: bp.seo.tagRationale as never,
        price: bp.price,
        compareAtPrice: bp.compareAtPrice,
        currency: bp.currency,
        projectedOpportunity: bp.projectedOpportunity,
        targets: bp.targets as never,
        canvaBrandTemplateId: bp.canva.brandTemplateId,
        blueprint: bp as never,
      },
      select: { id: true },
    });
    return { id: product.id, isNew: true };
  }

  async setStatus(
    productId: string,
    status: 'PLANNED' | 'GENERATING' | 'READY' | 'PUBLISHED' | 'FAILED' | 'ARCHIVED',
  ): Promise<void> {
    await this.prisma.product.update({ where: { id: productId }, data: { status } });
  }

  async recordCopy(productId: string, title: string, description: string): Promise<void> {
    await this.prisma.product.update({
      where: { id: productId },
      data: { title, description },
    });
  }

  async recordCanva(
    productId: string,
    designId: string,
    editUrl: string | undefined,
    exportUrls: string[],
  ): Promise<void> {
    await this.prisma.product.update({
      where: { id: productId },
      data: { canvaDesignId: designId, canvaEditUrl: editUrl ?? null, canvaExportUrls: exportUrls },
    });
  }

  async recordPublish(
    productId: string,
    etsyListingId: number,
    state: string,
    url: string,
  ): Promise<void> {
    await this.prisma.product.update({
      where: { id: productId },
      data: {
        etsyListingId,
        etsyState: state,
        etsyUrl: url,
        status: state === 'active' ? 'PUBLISHED' : 'READY',
        publishedAt: state === 'active' ? new Date() : null,
      },
    });
  }

  /** Records a generated asset, keyed so a retry overwrites rather than duplicates. */
  async saveAsset(asset: {
    productId: string;
    kind: 'IMAGE' | 'CANVA_EXPORT' | 'DIGITAL_FILE';
    slot?: number;
    role?: string;
    path: string;
    mimeType: string;
    bytes: number;
    width?: number;
    height?: number;
    checksum?: string;
    prompt?: string;
    revisedPrompt?: string;
    model?: string;
  }): Promise<void> {
    const key = {
      productId: asset.productId,
      kind: asset.kind,
      slot: asset.slot ?? null,
    };
    const data = {
      role: asset.role ?? null,
      path: asset.path,
      mimeType: asset.mimeType,
      bytes: asset.bytes,
      width: asset.width ?? null,
      height: asset.height ?? null,
      checksum: asset.checksum ?? null,
      prompt: asset.prompt ?? null,
      revisedPrompt: asset.revisedPrompt ?? null,
      model: asset.model ?? null,
    };
    await this.prisma.generatedAsset.upsert({
      where: { productId_kind_slot: key },
      create: { ...key, ...data },
      update: data,
    });
  }

  /** Assets already on disk, so `imagegen` can skip what it already produced. */
  async existingAssets(productId: string): Promise<Array<{ slot: number | null; path: string; kind: string }>> {
    return this.prisma.generatedAsset.findMany({
      where: { productId },
      select: { slot: true, path: true, kind: true },
    });
  }
}

// ─────────────────────────── Pipeline runs ──────────────────────────────────

export class RunRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async createRun(opts: {
    batchId: string;
    productId?: string;
    requestedCount?: number;
    dryRun: boolean;
  }): Promise<string> {
    const run = await this.prisma.pipelineRun.create({
      data: {
        batchId: opts.batchId,
        productId: opts.productId ?? null,
        requestedCount: opts.requestedCount ?? null,
        dryRun: opts.dryRun,
        status: 'QUEUED',
      },
      select: { id: true },
    });
    return run.id;
  }

  async startStage(runId: string, stage: StageName, maxAttempts: number): Promise<void> {
    await this.prisma.pipelineStage.upsert({
      where: { runId_stage: { runId, stage } },
      create: {
        runId, stage, status: 'RUNNING', attempt: 1, maxAttempts, startedAt: new Date(),
      },
      update: {
        status: 'RUNNING',
        attempt: { increment: 1 },
        startedAt: new Date(),
        errorMessage: null,
        errorCode: null,
        blockedReason: null,
      },
    });
    await this.prisma.pipelineRun.update({
      where: { id: runId },
      data: { status: 'RUNNING' },
    });
  }

  async finishStage(
    runId: string,
    stage: StageName,
    result: {
      status: CoreStageStatus;
      output?: unknown;
      errorMessage?: string;
      errorCode?: string;
      errorRetryable?: boolean;
      blockedReason?: string;
      costCents?: number;
      durationMs?: number;
    },
  ): Promise<void> {
    await this.prisma.pipelineStage.update({
      where: { runId_stage: { runId, stage } },
      data: {
        status: STAGE_STATUS[result.status],
        finishedAt: new Date(),
        durationMs: result.durationMs ?? null,
        output: (result.output ?? null) as never,
        errorMessage: result.errorMessage ?? null,
        errorCode: result.errorCode ?? null,
        errorRetryable: result.errorRetryable ?? null,
        blockedReason: result.blockedReason ?? null,
        costCents: result.costCents ?? null,
      },
    });
  }

  /**
   * Output of a previously succeeded stage.
   *
   * This is what makes a run resumable: a job that died at `canva` reads the
   * `imagegen` output and continues, rather than regenerating ten images that
   * are already sitting on disk and already paid for.
   */
  async completedStageOutput<T>(runId: string, stage: StageName): Promise<T | null> {
    const row = await this.prisma.pipelineStage.findUnique({
      where: { runId_stage: { runId, stage } },
      select: { status: true, output: true },
    });
    if (!row || row.status !== 'SUCCEEDED') return null;
    return (row.output ?? null) as T | null;
  }

  async finishRun(
    runId: string,
    status: 'SUCCEEDED' | 'PARTIAL' | 'FAILED' | 'CANCELLED',
    opts: { error?: string; warnings?: string[]; costCents?: number } = {},
  ): Promise<void> {
    const run = await this.prisma.pipelineRun.findUnique({
      where: { id: runId },
      select: { startedAt: true },
    });
    await this.prisma.pipelineRun.update({
      where: { id: runId },
      data: {
        status,
        finishedAt: new Date(),
        durationMs: run ? Date.now() - run.startedAt.getTime() : null,
        error: opts.error ?? null,
        warnings: opts.warnings ?? [],
        costCents: opts.costCents ?? null,
      },
    });
  }

  /** Run detail with stages, for the monitoring view. */
  async getRun(runId: string) {
    return this.prisma.pipelineRun.findUnique({
      where: { id: runId },
      include: {
        stages: { orderBy: { startedAt: 'asc' } },
        product: {
          select: {
            id: true, title: true, status: true, price: true, tags: true,
            etsyUrl: true, etsyState: true, canvaEditUrl: true,
          },
        },
      },
    });
  }

  async listBatch(batchId: string) {
    return this.prisma.pipelineRun.findMany({
      where: { batchId },
      include: {
        stages: { select: { stage: true, status: true, durationMs: true, blockedReason: true, errorMessage: true } },
        product: { select: { id: true, title: true, status: true, etsyUrl: true } },
      },
      orderBy: { startedAt: 'asc' },
    });
  }

  async recentRuns(limit = 50) {
    return this.prisma.pipelineRun.findMany({
      take: limit,
      orderBy: { startedAt: 'desc' },
      include: {
        stages: { select: { stage: true, status: true } },
        product: { select: { id: true, title: true, status: true, etsyUrl: true } },
      },
    });
  }
}

export class Repositories {
  readonly competitors: CompetitorRepository;
  readonly products: ProductRepository;
  readonly runs: RunRepository;

  constructor(prisma: PrismaClient) {
    this.competitors = new CompetitorRepository(prisma);
    this.products = new ProductRepository(prisma);
    this.runs = new RunRepository(prisma);
  }
}
