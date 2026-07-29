/**
 * The pipeline stages.
 *
 * Each stage returns a JSON-serialisable output that is persisted, because that
 * output is exactly what a later stage reads when a run resumes. Anything not
 * serialisable (image bytes) is written to disk and referenced by path.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ETSY_LIMITS } from '@artisan-forge/core';
import { ConnectorError } from '@artisan-forge/connectors';
import { checksum } from '@artisan-forge/db';
import { render, renderListingFiles, themeById } from '@artisan-forge/render';
import {
  SCENE_PLATE_PROMPTS,
  SLOT_PLAN,
  decodePng,
  generateSlots,
} from '@artisan-forge/imaging';
import type { PipelineContext, StageDefinition } from './context.ts';
import {
  COST_ESTIMATES,
  copyRejections,
  estimatedCost,
  imagesGenerated,
  listingsPublished,
  validationRejections,
} from '../metrics.ts';

/** ─────────────────────────── research ──────────────────────────────────── */

export interface ResearchOutput {
  corpusSize: number;
  clusterId: string | null;
  clusterLabel: string | null;
  opportunity: number;
  insights: string[];
  targets: Array<{ listingId: string; title: string; reason: string }>;
}

const research: StageDefinition<ResearchOutput> = {
  name: 'research',
  label: 'Analyse the competitive field',
  async run(ctx) {
    // The corpus analysis itself happens once per batch, before any run starts.
    // This stage persists the slice relevant to *this* product so the listing
    // carries an audit trail of why it was built.
    await ctx.repos.competitors.saveNiches(ctx.corpus);

    ctx.emit({
      stage: 'research',
      message:
        `Targeting "${ctx.blueprint.clusterLabel ?? 'whole corpus'}" ` +
        `(opportunity ${ctx.blueprint.projectedOpportunity}/100) against ${ctx.blueprint.targets.length} competitor(s).`,
    });

    return {
      corpusSize: ctx.corpus.corpusSize,
      clusterId: ctx.blueprint.clusterId,
      clusterLabel: ctx.blueprint.clusterLabel,
      opportunity: ctx.blueprint.projectedOpportunity,
      insights: ctx.corpus.insights,
      targets: ctx.blueprint.targets,
    };
  },
};

/** ─────────────────────────── vision ────────────────────────────────────── */

export interface VisionOutput {
  analysed: number;
  failures: number;
  artDirection: string;
  palette: string[];
  patterns: Array<{ pattern: string; prevalence: number }>;
}

const vision: StageDefinition<VisionOutput> = {
  name: 'vision',
  label: 'Analyse competitor imagery',
  requires: 'visionAnalysis',
  estimateCostCents: () => COST_ESTIMATES.visionAnalysis * 5,
  async run(ctx) {
    // Reuse the batch-level report when the orchestrator already built one —
    // vision is the most expensive insight per dollar and the answer is
    // identical for every product in the batch.
    if (ctx.visual) {
      return {
        analysed: ctx.visual.analyzed.length,
        failures: ctx.visual.failures.length,
        artDirection: ctx.visual.artDirection,
        palette: ctx.visual.recommendedPalette,
        patterns: ctx.visual.patterns.map((p) => ({ pattern: p.pattern, prevalence: p.prevalence })),
      };
    }

    const report = await ctx.clients.vision.buildVisualReport(ctx.corpus.scored, { limit: 5 });
    await ctx.repos.competitors.saveImageAnalyses(report.analyzed, ctx.config.openai.visionModel);
    estimatedCost.inc({ stage: 'vision' }, COST_ESTIMATES.visionAnalysis * report.analyzed.length);

    ctx.visual = report;
    for (const f of report.failures) {
      ctx.log('warn', `Vision analysis failed for listing ${f.listingId}: ${f.reason}`);
    }

    return {
      analysed: report.analyzed.length,
      failures: report.failures.length,
      artDirection: report.artDirection,
      palette: report.recommendedPalette,
      patterns: report.patterns.map((p) => ({ pattern: p.pattern, prevalence: p.prevalence })),
    };
  },
};

/** ─────────────────────────── blueprint ─────────────────────────────────── */

export interface BlueprintOutput {
  blueprintId: string;
  title: string;
  titleLength: number;
  tagCount: number;
  addressedSearchVolume: number;
  price: number;
  imageSlots: number;
  validationOk: boolean;
  warnings: string[];
}

const blueprint: StageDefinition<BlueprintOutput> = {
  name: 'blueprint',
  label: 'Commit the work order',
  async run(ctx) {
    const bp = ctx.blueprint;
    const warnings = bp.seo.validation.warnings.map((w) => `${w.field}: ${w.message}`);

    if (!bp.seo.validation.ok) {
      for (const e of bp.seo.validation.errors) validationRejections.inc({ code: e.code });
      // Our own generator produced something Etsy would reject. Retrying is
      // pointless — the same deterministic input yields the same output.
      throw new ConnectorError({
        connector: 'etsy',
        code: 'BLUEPRINT_INVALID',
        retryable: false,
        message:
          'Blueprint failed Etsy pre-flight validation: ' +
          bp.seo.validation.errors.map((e) => `${e.field} ${e.message}`).join('; '),
      });
    }

    await ctx.repos.products.setStatus(ctx.productId, 'GENERATING');
    await mkdir(ctx.artifactsDir, { recursive: true });

    return {
      blueprintId: bp.blueprintId,
      title: bp.seo.title,
      titleLength: bp.seo.titleLength,
      tagCount: bp.seo.tags.length,
      addressedSearchVolume: bp.seo.addressedSearchVolume,
      price: bp.price,
      imageSlots: bp.images.length,
      validationOk: true,
      warnings,
    };
  },
};

/** ─────────────────────────── imagegen ──────────────────────────────────── */

export interface ImagegenOutput {
  generated: Array<{ slot: number; role: string; path: string; bytes: number; cost: string }>;
  skipped: Array<{ slot: number; role: string; reason: string }>;
  /** Slots produced with no API call at all. */
  freeSlots: number;
  /** Slots that consumed a shared scene plate. */
  plateSlots: number;
  /** Plates newly generated on this run. Zero on every run after the first. */
  platesGenerated: number;
  /** Plates loaded from the shared cache. */
  platesReused: number;
  reused: number;
  estimatedCostCents: number;
}

/** Roles that need a photographic plate. */
const SCENE_ROLES = ['scene-desk', 'scene-wall', 'scene-hands'] as const;
type SceneRole = (typeof SCENE_ROLES)[number];

/**
 * Where shared scene plates live.
 *
 * Deliberately *outside* the per-product artifacts directory. These are assets
 * of the whole shop, not of one listing: a desk is the same desk whichever
 * calendar sits on it. Scoping them per product is what turns a $0.57 one-time
 * cost into $0.57 x every listing.
 */
function platesDir(): string {
  return join(process.env.ARTIFACTS_DIR ?? 'artifacts', '_plates');
}

/**
 * Loads the three shared plates, generating any that are missing.
 *
 * On a cold shop this makes three image calls, ever. On every subsequent listing
 * and every subsequent run it makes none.
 */
async function loadOrCreatePlates(
  ctx: PipelineContext,
): Promise<{
  plates: Partial<Record<SceneRole, ReturnType<typeof decodePng>>>;
  generated: number;
  reused: number;
  costCents: number;
}> {
  const dir = platesDir();
  await mkdir(dir, { recursive: true });

  const plates: Partial<Record<SceneRole, ReturnType<typeof decodePng>>> = {};
  let generated = 0;
  let reused = 0;
  let costCents = 0;

  for (const role of SCENE_ROLES) {
    const path = join(dir, `${role}.png`);

    // Cached from a previous listing or a previous run.
    try {
      plates[role] = decodePng(new Uint8Array(await readFile(path)));
      reused++;
      continue;
    } catch {
      // Not cached yet, or unreadable — fall through and generate.
    }

    if (!ctx.readiness.imageGeneration.ready) {
      ctx.log('warn', `No ${role} plate cached and image generation is not configured.`);
      continue;
    }

    const spec = SCENE_PLATE_PROMPTS[role];
    try {
      ctx.emit({
        stage: 'imagegen',
        message: `Generating the shared "${role}" plate — a one-time cost for the whole catalogue.`,
      });
      const image = await ctx.clients.images.generate({
        role: 'mockup',
        slot: 0,
        prompt: spec.prompt,
        size: '1024x1024',
        quality: 'high',
        background: 'opaque',
      });
      await writeFile(path, image.data);
      plates[role] = decodePng(image.data);
      generated++;
      costCents += COST_ESTIMATES.imageHigh;
      imagesGenerated.inc({ role, quality: 'high' });
    } catch (err) {
      // A missing plate costs one slot, not the listing.
      ctx.log('warn', `Could not create the ${role} plate: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { plates, generated, reused, costCents };
}

/**
 * Composes the ten Etsy listing images.
 *
 * The important property: **seven of the ten slots are pure geometry** — the
 * hero, colourway grid, size chart, instructions, what-you-get stack,
 * colour-vs-monochrome comparison and typography close-up are all the product
 * drawn at different scales with labels. Generating those with an image model
 * costs roughly 19c apiece for something local compositing produces for free.
 *
 * The three that genuinely need a photograph share a plate library across the
 * entire catalogue. So the per-listing image cost is zero, and the total image
 * cost for a 200-listing shop is three generations.
 */
const imagegen: StageDefinition<ImagegenOutput> = {
  name: 'imagegen',
  label: 'Compose the listing images',
  dependsOn: ['blueprint'],
  // Deliberately no `requires`. The free slots need no credentials, so a shop
  // with no OpenAI key still ships seven strong images rather than none.
  async run(ctx) {
    const spec = ctx.blueprint.deliverable;
    if (!spec) {
      throw new ConnectorError({
        connector: 'http',
        code: 'NO_DELIVERABLE_SPEC',
        retryable: false,
        message: 'Blueprint carries no deliverable spec, so there is nothing to illustrate.',
      });
    }

    // Never recompose images that already exist — the resume path must not
    // redo work, even free work, because it is minutes of CPU per listing.
    const existing = await ctx.repos.products.existingAssets(ctx.productId);
    const existingSlots = new Set(
      existing.filter((a) => a.kind === 'IMAGE' && a.slot !== null).map((a) => a.slot as number),
    );
    if (existingSlots.size >= SLOT_PLAN.length) {
      ctx.emit({
        stage: 'imagegen',
        message: `Reusing all ${existingSlots.size} images already composed for this blueprint.`,
      });
      return {
        generated: existing
          .filter((a) => a.kind === 'IMAGE')
          .map((a) => ({
            slot: a.slot ?? 0, role: 'reused', path: a.path, bytes: 0, cost: 'reused',
          })),
        skipped: [],
        freeSlots: existingSlots.size,
        plateSlots: 0,
        platesGenerated: 0,
        platesReused: 0,
        reused: existingSlots.size,
        estimatedCostCents: 0,
      };
    }

    const { plates, generated: platesGenerated, reused: platesReused, costCents } =
      await loadOrCreatePlates(ctx);

    const files = await ctx.repos.runs.completedStageOutput<{ files: Array<{ description: string }> }>(
      ctx.runId, 'render',
    );

    const result = generateSlots(
      {
        theme: themeById(spec.themeId),
        year: spec.year,
        weekStart: 0,
        landscape: spec.orientation === 'landscape',
        productLabel: ctx.blueprint.clusterLabel ?? 'Digital Template',
        brandText: spec.footerText,
        size: 2000,
        plates,
      },
      files?.files ?? [],
    );

    const written: ImagegenOutput['generated'] = [];
    for (const slot of result.slots) {
      const filename = `slot-${String(slot.slot).padStart(2, '0')}-${slot.role}.png`;
      const path = join(ctx.artifactsDir, filename);
      await writeFile(path, slot.png);

      await ctx.repos.products.saveAsset({
        productId: ctx.productId,
        kind: 'IMAGE',
        slot: slot.slot,
        role: slot.role,
        path,
        mimeType: 'image/png',
        bytes: slot.bytes,
        width: slot.width,
        height: slot.height,
        checksum: checksum(slot.png),
        model: slot.cost === 'free-vector' ? 'local-vector' : 'local-composite',
      });

      imagesGenerated.inc({ role: slot.role, quality: slot.cost });
      written.push({
        slot: slot.slot, role: slot.role, path, bytes: slot.bytes, cost: slot.cost,
      });
    }

    if (costCents > 0) estimatedCost.inc({ stage: 'imagegen' }, costCents);

    ctx.emit({
      stage: 'imagegen',
      message:
        `Composed ${result.slots.length} images in ${(result.elapsedMs / 1000).toFixed(1)}s — ` +
        `${result.freeCount} pure vector at zero cost, ${result.plateCount} from shared plates. ` +
        (platesGenerated > 0
          ? `${platesGenerated} plate(s) generated this run (one-time).`
          : `All plates reused from cache, so this listing cost $0.00 in images.`),
    });

    if (written.length === 0) {
      throw new ConnectorError({
        connector: 'http',
        code: 'NO_IMAGES',
        retryable: false,
        message: 'Image composition produced nothing, which should be impossible for the vector slots.',
      });
    }

    return {
      generated: written,
      skipped: result.skipped.map((s) => ({ slot: s.slot, role: s.role, reason: s.reason })),
      freeSlots: result.freeCount,
      plateSlots: result.plateCount,
      platesGenerated,
      platesReused,
      reused: existingSlots.size,
      estimatedCostCents: costCents,
    };
  },
};

/** ─────────────────────────── canva ─────────────────────────────────────── */

export interface RenderOutput {
  files: Array<{
    filename: string;
    path: string;
    bytes: number;
    pageCount: number;
    description: string;
  }>;
  totalBytes: number;
}

export interface CanvaOutput {
  designId: string;
  editUrl?: string;
  exportUrls: string[];
  deliverablePath: string;
  datasetWarnings: string[];
  /** Which path was taken: Enterprise Autofill or the Pro-compatible fallback. */
  strategy: 'autofill' | 'design-from-asset';
}

/**
 * Renders the digital deliverable locally.
 *
 * This stage exists to remove Canva from the critical path. It was originally a
 * hard dependency, which meant no Canva Enterprise plan meant no product at all
 * — and it also meant per-product API calls, which is what made hundreds of
 * listings economically impossible.
 *
 * A vector-rendered PDF is free, instant, and for calendars and planners it is
 * genuinely *better* than a design-tool export: exact date arithmetic, perfect
 * print geometry, any paper size, any year. Canva is now an optional
 * enhancement that adds an editable copy for buyers who want one.
 */
const renderStage: StageDefinition<RenderOutput> = {
  name: 'render',
  label: 'Render the print-ready files',
  dependsOn: ['blueprint'],
  async run(ctx) {
    const spec = ctx.blueprint.deliverable;
    if (!spec) {
      throw new ConnectorError({
        connector: 'http',
        code: 'NO_DELIVERABLE_SPEC',
        retryable: false,
        message:
          'Blueprint carries no deliverable spec, so there is nothing to render. ' +
          'Catalogue-driven blueprints always include one.',
      });
    }

    const files = renderListingFiles({
      productType: spec.productType as Parameters<typeof render>[0]['productType'],
      year: spec.year ?? new Date().getUTCFullYear() + 1,
      theme: themeById(spec.themeId),
      landscape: spec.orientation === 'landscape',
      markHolidays: true,
      footerText: spec.footerText,
    });

    const written: RenderOutput['files'] = [];
    for (const file of files) {
      const path = join(ctx.artifactsDir, file.filename);
      await writeFile(path, file.bytes);
      await ctx.repos.products.saveAsset({
        productId: ctx.productId,
        kind: 'DIGITAL_FILE',
        path,
        mimeType: 'application/pdf',
        bytes: file.bytes.byteLength,
        checksum: checksum(file.bytes),
      });
      written.push({
        filename: file.filename,
        path,
        bytes: file.bytes.byteLength,
        pageCount: file.pageCount,
        description: file.description,
      });
    }

    const totalBytes = written.reduce((sum, f) => sum + f.bytes, 0);
    ctx.emit({
      stage: 'render',
      message:
        `Rendered ${written.length} print-ready PDF(s), ` +
        `${written.reduce((s, f) => s + f.pageCount, 0)} pages, ` +
        `${(totalBytes / 1024 / 1024).toFixed(1)} MB — at zero API cost.`,
    });

    // Etsy caps digital files at 5 per listing and 20MB each.
    const oversized = written.filter((f) => f.bytes > 20 * 1024 * 1024);
    if (oversized.length > 0) {
      throw new ConnectorError({
        connector: 'etsy',
        code: 'FILE_TOO_LARGE',
        retryable: false,
        message:
          `${oversized.length} rendered file(s) exceed Etsy's 20MB per-file limit: ` +
          oversized.map((f) => `${f.filename} (${(f.bytes / 1024 / 1024).toFixed(1)}MB)`).join(', '),
      });
    }

    return { files: written, totalBytes };
  },
};

const canva: StageDefinition<CanvaOutput> = {
  name: 'canva',
  label: 'Build the Canva deliverable (optional)',
  requires: 'canvaAutofill',
  dependsOn: ['imagegen'],
  async run(ctx) {
    const assets = await ctx.repos.products.existingAssets(ctx.productId);
    const imageAssets = assets
      .filter((a) => a.kind === 'IMAGE' && a.slot !== null)
      .sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));

    // Map our generated images onto the template's image fields in slot order:
    // the hero (slot 1) becomes hero_image, the next becomes background_image.
    const fields = ctx.blueprint.canva.imageFields;
    const uploads: Array<{ field: string; name: string; data: Uint8Array; mimeType: string }> = [];
    for (const [i, field] of fields.entries()) {
      const asset = imageAssets[i];
      if (!asset) continue;
      uploads.push({
        field,
        name: `${ctx.blueprint.blueprintId}-${field}.png`,
        data: new Uint8Array(await readFile(asset.path)),
        mimeType: 'image/png',
      });
    }

    // Decide the strategy before spending a call. A Canva Pro account cannot
    // use Brand Template Autofill, and discovering that via a mid-run 403 would
    // fail a listing that the Pro path could have completed.
    const support = await ctx.clients.canva.detectAutofillSupport();
    ctx.log('info', `Canva strategy: ${support.strategy} — ${support.reason}`);

    let result: {
      design: { id: string; editUrl?: string };
      exportUrls: string[];
      datasetWarnings: string[];
    };

    if (support.strategy === 'autofill') {
      ctx.emit({ stage: 'canva', message: `Uploading ${uploads.length} asset(s) and running Autofill…` });
      result = await ctx.clients.canva.buildDeliverable(ctx.blueprint, uploads);
    } else {
      // Pro path: wrap the hero render in a design so the buyer still gets an
      // editable Canva copy, without needing Enterprise.
      ctx.emit({
        stage: 'canva',
        message: `Autofill unavailable (${support.reason}) — using the Canva Pro design-from-asset path.`,
      });
      const hero = uploads[0];
      if (!hero) {
        throw new ConnectorError({
          connector: 'canva', code: 'NO_ASSET_TO_WRAP', retryable: false,
          message: 'No generated image available to wrap in a Canva design.',
        });
      }
      const pro = await ctx.clients.canva.buildDeliverableFromRender(
        ctx.blueprint.seo.title,
        { name: hero.name, data: hero.data, mimeType: hero.mimeType },
        ctx.blueprint.canva.exportFormat,
      );
      result = {
        design: pro.design,
        exportUrls: pro.exportUrls,
        datasetWarnings: [support.reason],
      };
    }

    for (const w of result.datasetWarnings) ctx.log('warn', `Canva: ${w}`);

    // Download the export so the Etsy stage has real bytes to upload; Canva's
    // URLs are short-lived and would expire between a failed and retried run.
    const exportUrl = result.exportUrls[0];
    if (!exportUrl) {
      throw new ConnectorError({
        connector: 'canva', code: 'NO_EXPORT_URL', retryable: true,
        message: 'Canva export produced no downloadable URL.',
      });
    }
    const response = await fetch(exportUrl);
    if (!response.ok) {
      throw new ConnectorError({
        connector: 'canva', code: `EXPORT_DOWNLOAD_${response.status}`, retryable: true,
        message: `Could not download the Canva export: ${response.status} ${response.statusText}`,
      });
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const deliverablePath = join(
      ctx.artifactsDir,
      `deliverable.${ctx.blueprint.canva.exportFormat}`,
    );
    await writeFile(deliverablePath, bytes);

    await ctx.repos.products.saveAsset({
      productId: ctx.productId,
      kind: 'DIGITAL_FILE',
      path: deliverablePath,
      mimeType: ctx.blueprint.canva.exportFormat === 'pdf' ? 'application/pdf' : 'image/png',
      bytes: bytes.byteLength,
      checksum: checksum(bytes),
    });
    await ctx.repos.products.recordCanva(
      ctx.productId,
      result.design.id,
      result.design.editUrl,
      result.exportUrls,
    );

    return {
      designId: result.design.id,
      editUrl: result.design.editUrl,
      exportUrls: result.exportUrls,
      deliverablePath,
      datasetWarnings: result.datasetWarnings,
      strategy: support.strategy,
    };
  },
};

/** ─────────────────────────── copy ──────────────────────────────────────── */

export interface CopyOutput {
  title: string;
  /**
   * Persisted in full, not just its length. A resumed run must republish the
   * *refined* description, and the orchestrator can only restore what the stage
   * output actually carries.
   */
  description: string;
  titleChanged: boolean;
  descriptionChanged: boolean;
  descriptionLength: number;
  provider: string;
  model: string;
  rejections: string[];
}

const copy: StageDefinition<CopyOutput> = {
  name: 'copy',
  label: 'Refine the listing copy',
  requires: 'copywriting',
  dependsOn: ['blueprint'],
  estimateCostCents: () => COST_ESTIMATES.copyRefine,
  async run(ctx) {
    const weaknesses = ctx.corpus.scored
      .filter((s) => ctx.blueprint.targets.some((t) => t.listingId === s.listing.listingId))
      .flatMap((s) => s.weaknesses.slice(0, 3).map((w) => w.exploit));

    const result = await ctx.clients.copy.refine(ctx.blueprint.seo, ctx.blueprint.brief, {
      price: ctx.blueprint.price,
      currency: ctx.blueprint.currency,
      competitorWeaknesses: weaknesses,
      taxonomyId: ctx.blueprint.etsy.taxonomy_id,
    });

    for (const r of result.rejections) {
      // Surfaced as a metric because a rising rejection rate means the prompt
      // or the model has drifted, which is invisible from the output alone.
      copyRejections.inc({ reason: classifyRejection(r) });
      ctx.log('warn', `Copy rejected: ${r}`);
    }

    // The refined copy replaces the blueprint's, and downstream stages read the
    // blueprint — so the mutation has to happen here, not in `assemble`.
    ctx.blueprint.seo.title = result.title;
    ctx.blueprint.seo.description = result.description;
    ctx.blueprint.etsy.title = result.title;
    ctx.blueprint.etsy.description = result.description;

    await ctx.repos.products.recordCopy(ctx.productId, result.title, result.description);
    estimatedCost.inc({ stage: 'copy' }, COST_ESTIMATES.copyRefine);

    return {
      title: result.title,
      description: result.description,
      titleChanged: result.titleChanged,
      descriptionChanged: result.descriptionChanged,
      descriptionLength: result.description.length,
      provider: result.provider,
      model: result.model,
      rejections: result.rejections,
    };
  },
};

function classifyRejection(reason: string): string {
  if (/dropped section/i.test(reason)) return 'dropped_section';
  if (/bullet/i.test(reason)) return 'dropped_bullets';
  if (/keyphrase/i.test(reason)) return 'lost_keyphrase';
  if (/chars|shrank|exceeded/i.test(reason)) return 'length';
  if (/URL/i.test(reason)) return 'injected_url';
  if (/JSON/i.test(reason)) return 'bad_json';
  if (/validation/i.test(reason)) return 'failed_validation';
  return 'other';
}

/** ─────────────────────────── assemble ──────────────────────────────────── */

export interface AssembleOutput {
  imageCount: number;
  fileCount: number;
  validationOk: boolean;
  errors: string[];
  warnings: string[];
  readyToPublish: boolean;
}

const assemble: StageDefinition<AssembleOutput> = {
  name: 'assemble',
  label: 'Final pre-flight check',
  dependsOn: ['blueprint'],
  async run(ctx) {
    const assets = await ctx.repos.products.existingAssets(ctx.productId);
    const imageCount = assets.filter((a) => a.kind === 'IMAGE').length;
    const fileCount = assets.filter((a) => a.kind === 'DIGITAL_FILE').length;

    // Re-validate after the LLM touched the copy. The copywriter already
    // reverts invalid output, but this is the last gate before a live shop and
    // the cost of being wrong here is a policy strike.
    const validation = ctx.clients.etsy.preflight(ctx.blueprint.etsy);
    for (const e of validation.errors) validationRejections.inc({ code: e.code });

    const errors = validation.errors.map((e) => `${e.field}: ${e.message}`);
    const warnings = validation.warnings.map((w) => `${w.field}: ${w.message}`);

    if (imageCount === 0) errors.push('No images available to upload.');
    if (fileCount === 0) {
      warnings.push(
        'No digital file available. Etsy cannot activate a download listing without one, so it will ' +
        'stay a draft. The render stage should have produced these — check whether it was skipped.',
      );
    }

    const readyToPublish = validation.ok && imageCount > 0;
    if (readyToPublish) await ctx.repos.products.setStatus(ctx.productId, 'READY');

    return { imageCount, fileCount, validationOk: validation.ok, errors, warnings, readyToPublish };
  },
};

/** ─────────────────────────── publish ───────────────────────────────────── */

export interface PublishOutput {
  listingId: number;
  state: string;
  url: string;
  imagesUploaded: number;
  imageFailures: Array<{ slot: number; reason: string }>;
  filesUploaded: number;
  dryRun: boolean;
  warnings: string[];
}

const publish: StageDefinition<PublishOutput> = {
  name: 'publish',
  label: 'Publish to Etsy',
  requires: 'etsyPublishing',
  dependsOn: ['assemble'],
  async run(ctx) {
    const assets = await ctx.repos.products.existingAssets(ctx.productId);

    const images = await Promise.all(
      assets
        .filter((a) => a.kind === 'IMAGE' && a.slot !== null)
        .sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0))
        .slice(0, ETSY_LIMITS.IMAGES_MAX)
        .map(async (a) => ({
          slot: a.slot as number,
          data: new Uint8Array(await readFile(a.path)),
          filename: `image-${a.slot}.png`,
          mimeType: 'image/png',
          altText: ctx.blueprint.seo.title.slice(0, 250),
        })),
    );

    const files = await Promise.all(
      assets
        .filter((a) => a.kind === 'DIGITAL_FILE')
        .slice(0, ETSY_LIMITS.DIGITAL_FILES_MAX)
        .map(async (a) => ({
          data: new Uint8Array(await readFile(a.path)),
          filename: `${slugify(ctx.blueprint.seo.primaryKeyphrase)}.pdf`,
        })),
    );

    ctx.emit({
      stage: 'publish',
      message: ctx.config.dryRun
        ? 'DRY_RUN is on — validating the payload without contacting Etsy.'
        : `Creating the listing with ${images.length} image(s) and ${files.length} file(s)…`,
    });

    const result = await ctx.clients.etsy.publishListing(ctx.blueprint.etsy, images, files);

    if (!result.dryRun) {
      await ctx.repos.products.recordPublish(
        ctx.productId,
        result.listingId,
        result.state,
        result.url,
      );
    }
    listingsPublished.inc({ state: result.dryRun ? 'dry_run' : result.state });

    for (const f of result.imageFailures) {
      ctx.log('warn', `Image slot ${f.slot} failed to upload: ${f.reason}`);
    }

    return result;
  },
};

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'template';
}

/** ─────────────────────────── Registry ──────────────────────────────────── */

export const STAGES: StageDefinition[] = [
  research as StageDefinition,
  vision as StageDefinition,
  blueprint as StageDefinition,
  // Render before imagegen: the sellable file is produced locally and for free,
  // so a listing is viable even if image generation is blocked or fails.
  renderStage as StageDefinition,
  imagegen as StageDefinition,
  canva as StageDefinition,
  copy as StageDefinition,
  assemble as StageDefinition,
  publish as StageDefinition,
];

export const STAGE_MAP = new Map(STAGES.map((s) => [s.name, s]));
