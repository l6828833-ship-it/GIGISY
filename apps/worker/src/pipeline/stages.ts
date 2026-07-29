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
  generated: Array<{ slot: number; role: string; path: string; bytes: number; checksum: string }>;
  failures: Array<{ slot: number; reason: string }>;
  reused: number;
}

const imagegen: StageDefinition<ImagegenOutput> = {
  name: 'imagegen',
  label: 'Generate product imagery',
  requires: 'imageGeneration',
  dependsOn: ['blueprint'],
  estimateCostCents: (ctx) =>
    ctx.blueprint.images.reduce(
      (sum, i) =>
        sum +
        (i.quality === 'high'
          ? COST_ESTIMATES.imageHigh
          : i.quality === 'medium'
            ? COST_ESTIMATES.imageMedium
            : COST_ESTIMATES.imageLow),
      0,
    ),
  async run(ctx) {
    // Images already on disk are never regenerated. This is the single most
    // valuable resume property in the pipeline: a Canva outage two stages later
    // must not cost another $1.50 of image generation on retry.
    const existing = await ctx.repos.products.existingAssets(ctx.productId);
    const existingSlots = new Set(
      existing.filter((a) => a.kind === 'IMAGE' && a.slot !== null).map((a) => a.slot as number),
    );

    const todo = ctx.blueprint.images.filter((spec) => !existingSlots.has(spec.slot));
    if (todo.length < ctx.blueprint.images.length) {
      ctx.emit({
        stage: 'imagegen',
        message: `Reusing ${ctx.blueprint.images.length - todo.length} image(s) already generated for this blueprint.`,
      });
    }

    const generated: ImagegenOutput['generated'] = [];
    for (const slot of existingSlots) {
      const asset = existing.find((a) => a.slot === slot);
      if (asset) {
        const bytes = (await readFile(asset.path)).byteLength;
        generated.push({ slot, role: 'reused', path: asset.path, bytes, checksum: '' });
      }
    }

    const { images, failures } = await ctx.clients.images.generateMany(todo, {
      concurrency: 3,
      onProgress: (done, total, spec) => {
        ctx.emit({
          stage: 'imagegen',
          progress: done / total,
          message: `Rendered ${done}/${total} — slot ${spec.slot} (${spec.role}).`,
        });
      },
    });

    for (const image of images) {
      const filename = `slot-${String(image.slot).padStart(2, '0')}-${image.role}.png`;
      const path = join(ctx.artifactsDir, filename);
      await writeFile(path, image.data);

      const sum = checksum(image.data);
      await ctx.repos.products.saveAsset({
        productId: ctx.productId,
        kind: 'IMAGE',
        slot: image.slot,
        role: image.role,
        path,
        mimeType: image.mimeType,
        bytes: image.bytes,
        checksum: sum,
        prompt: image.prompt,
        revisedPrompt: image.revisedPrompt,
        model: image.model,
      });

      const spec = ctx.blueprint.images.find((i) => i.slot === image.slot);
      imagesGenerated.inc({ role: image.role, quality: spec?.quality ?? 'unknown' });
      generated.push({ slot: image.slot, role: image.role, path, bytes: image.bytes, checksum: sum });
    }

    estimatedCost.inc({ stage: 'imagegen' }, imagegen.estimateCostCents?.(ctx) ?? 0);

    // A listing with no thumbnail cannot be published at all.
    if (generated.length === 0) {
      throw new ConnectorError({
        connector: 'openai',
        code: 'NO_IMAGES',
        retryable: failures.some((f) => !f.error.includes('rejected')),
        message: `No images were produced. Failures: ${failures.map((f) => f.error).join('; ')}`,
      });
    }

    return {
      generated: generated.sort((a, b) => a.slot - b.slot),
      failures: failures.map((f) => ({ slot: f.spec.slot, reason: f.error })),
      reused: existingSlots.size,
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
