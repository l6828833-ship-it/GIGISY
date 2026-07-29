#!/usr/bin/env node
/**
 * Lean daily publisher — no Postgres, no Redis, no web app.
 *
 * You were right that the full platform is heavier than this workflow needs. For
 * a one-operator shop putting out 15 listings a day, the entire job is: pick the
 * next N SKUs, render their files and images, push them to Etsy, remember what
 * you did. That is a cron job and a JSON file, not a distributed system.
 *
 * The queue, database and dashboard earn their place when several people share a
 * shop, when you want live monitoring, or when a batch can fail halfway and needs
 * operator intervention. Until then this is the whole system:
 *
 *   npm run catalog -- --csv catalogue.csv     # plan once
 *   npm run publish -- --dry-run               # inspect what would happen
 *   npm run publish -- --count 15              # publish today's batch
 *
 * State lives in `data/out/ledger.json`. It is the only thing you need to back
 * up, and it makes the command idempotent: a SKU already published is never
 * published twice, so re-running after a crash is safe.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  disambiguateTitles,
  estimateCost,
  expandCatalog,
  scheduleCatalog,
  synthesizeSeo,
  analyzeCorpus,
  type CatalogSku,
  type CompetitorListing,
  type CorpusReport,
} from '../packages/core/src/index.ts';
import {
  PRODUCT_TYPE_SPECS,
  THEME_SPECS,
  productSpec,
  render,
  renderListingFiles,
  themeById,
} from '../packages/render/src/index.ts';
import { SLOT_PLAN, decodePng, generateSlots } from '../packages/imaging/src/index.ts';
import {
  EtsyClient,
  FileTokenPersistence,
  loadConfig,
} from '../packages/connectors/src/index.ts';

const argv = process.argv.slice(2);
const flag = (name: string, fallback?: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] ?? fallback) : fallback;
};
const has = (name: string) => argv.includes(`--${name}`);

const count = Number(flag('count', '15'));
const years = (flag('years', '2026,2027') ?? '').split(',').map(Number).filter(Number.isFinite);
const dryRun = has('dry-run') || !has('live');
const imageSize = Number(flag('image-size', '2000'));
const csvPath = flag('csv');

/**
 * Directory holding everything that must survive between runs.
 *
 * `RAILWAY_VOLUME_MOUNT_PATH` is checked first because Railway sets it
 * automatically to wherever the volume is actually mounted. Hardcoding a path
 * instead is the classic way to build a cron job that appears to work while
 * silently losing state: the writes succeed, they just land on the container
 * filesystem rather than the volume, so the ledger is empty next run and every
 * SKU republishes.
 */
const DATA_DIR =
  process.env.RAILWAY_VOLUME_MOUNT_PATH ?? process.env.DATA_DIR ?? 'data';

const OUT = flag('out', join(DATA_DIR, 'out', 'publish'))!;
const LEDGER = process.env.LEDGER_FILE ?? join(DATA_DIR, 'ledger.json');

mkdirSync(OUT, { recursive: true });
mkdirSync(dirname(LEDGER), { recursive: true });

/** ─────────────────── Ledger ────────────────────────────────────────────── */

interface LedgerEntry {
  skuId: string;
  title: string;
  publishedAt: string;
  etsyListingId: number | null;
  state: string;
  dryRun: boolean;
  imageCount: number;
  fileCount: number;
}

interface Ledger {
  version: 1;
  entries: Record<string, LedgerEntry>;
}

function loadLedger(): Ledger {
  if (!existsSync(LEDGER)) return { version: 1, entries: {} };
  try {
    const parsed = JSON.parse(readFileSync(LEDGER, 'utf8')) as Ledger;
    return parsed.entries ? parsed : { version: 1, entries: {} };
  } catch {
    // A corrupt ledger must not cause republishing. Refuse rather than guess.
    throw new Error(
      `${LEDGER} exists but could not be parsed. Fix or move it before publishing — ` +
      `continuing would risk creating duplicate listings.`,
    );
  }
}

function saveLedger(ledger: Ledger): void {
  writeFileSync(LEDGER, `${JSON.stringify(ledger, null, 2)}\n`);
}

/** ─────────────────── Catalogue + SEO ───────────────────────────────────── */

const catalog = expandCatalog({
  productTypes: PRODUCT_TYPE_SPECS,
  years,
  themes: THEME_SPECS,
  orientations: ['portrait', 'landscape'],
});

/** Competitor corpus, if one has been ingested. SEO is far better with it. */
function loadCorpus(): CorpusReport | null {
  const path = 'data/samples/competitors.sample.json';
  if (!existsSync(path)) return null;
  try {
    const listings = JSON.parse(readFileSync(path, 'utf8')) as CompetitorListing[];
    return analyzeCorpus(listings);
  } catch {
    return null;
  }
}

const corpus = loadCorpus();

/** Builds the SEO pack for one SKU, using the corpus when available. */
function seoFor(sku: CatalogSku) {
  const spec = productSpec(sku.productTypeId);
  if (!corpus || corpus.corpusSize === 0) {
    // Without competitor data, fall back to the SKU's own seed keywords. This is
    // materially worse SEO and the CSV records it, so it is visible rather than
    // silent.
    const title = `${sku.yearLabel} ${sku.themeLabel} ${sku.productLabel}`.slice(0, 140);
    return {
      title,
      tags: sku.seedKeywords.slice(0, 13),
      description: `${title}. Instant download, print at home.`,
      materials: [] as string[],
      validation: { ok: title.length >= 5, errors: [], warnings: [] },
      fromCorpus: false,
    };
  }
  const pack = synthesizeSeo({
    brief: { prompt: sku.brief.prompt, style: sku.brief.style, niche: sku.brief.niche },
    corpus,
    price: Number((corpus.priceBand.recommended * sku.priceMultiplier).toFixed(2)),
  });
  return { ...pack, fromCorpus: true };
}

/**
 * Titles for every SKU, guaranteed unique.
 *
 * Computed across the whole catalogue up front rather than per SKU, because
 * uniqueness is a global property — you cannot tell whether a title collides
 * without seeing every other title.
 */
const seoCache = new Map<string, ReturnType<typeof seoFor>>();
function seoCached(sku: CatalogSku) {
  let cached = seoCache.get(sku.skuId);
  if (!cached) {
    cached = seoFor(sku);
    seoCache.set(sku.skuId, cached);
  }
  return cached;
}

const titleAssignments = disambiguateTitles(
  catalog.skus.map((sku) => ({
    skuId: sku.skuId,
    title: seoCached(sku).title,
    orientation: sku.orientation,
    themeLabel: sku.themeLabel,
    yearLabel: sku.yearLabel,
    productLabel: sku.productLabel,
    productShortLabel: sku.productShortLabel,
  })),
);
const titleBySku = new Map(titleAssignments.map((a) => [a.skuId, a]));
const collisionsFixed = titleAssignments.filter((a) => a.changed).length;
const collisionsUnresolved = titleAssignments.filter((a) => !a.changed && a.reason).length;

const titleFor = (sku: CatalogSku): string =>
  titleBySku.get(sku.skuId)?.title ?? seoCached(sku).title;

const priceFor = (sku: CatalogSku): number => {
  const base = corpus?.priceBand.recommended ?? 4.99;
  return Number((base * sku.priceMultiplier).toFixed(2));
};

/** ─────────────────── CSV export ────────────────────────────────────────── */

const csvCell = (value: unknown): string => {
  const s = String(value ?? '');
  // Quote if the value contains a delimiter, quote or newline; double inner quotes.
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

if (csvPath) {
  const schedule = scheduleCatalog(catalog.skus, { perDay: count, diversify: true });
  const dayBySku = new Map<string, string>();
  for (const day of schedule.days) {
    for (const id of day.skuIds) dayBySku.set(id, day.date);
  }

  const header = [
    'sku_id', 'publish_date', 'product_type', 'theme', 'orientation', 'year_label',
    'title', 'title_length', 'price', 'tags', 'materials', 'file_count', 'page_count',
    'seo_source', 'validation_ok', 'description',
  ];
  const rows: string[] = [header.join(',')];

  for (const sku of catalog.skus) {
    const seo = seoCached(sku);
    const title = titleFor(sku);
    rows.push([
      sku.skuId,
      dayBySku.get(sku.skuId) ?? '',
      sku.productTypeId,
      sku.themeId,
      sku.orientation,
      sku.yearLabel,
      title,
      title.length,
      priceFor(sku).toFixed(2),
      seo.tags.join('|'),
      (seo.materials ?? []).join('|'),
      sku.files.length,
      sku.totalPages,
      seo.fromCorpus ? 'corpus' : 'seed-keywords',
      seo.validation.ok ? 'yes' : 'no',
      seo.description,
    ].map(csvCell).join(','));
  }

  writeFileSync(csvPath, `${rows.join('\n')}\n`);
  console.log(`Wrote ${catalog.skus.length} rows to ${csvPath}`);
  console.log(`Tags are pipe-separated so the field survives CSV parsing.`);
  if (collisionsFixed > 0) {
    console.log(
      `Disambiguated ${collisionsFixed} colliding title(s) by injecting orientation, ` +
      `theme or product type — duplicate titles are an Etsy de-indexing risk.`,
    );
  }
  if (collisionsUnresolved > 0) {
    console.log(
      `WARNING: ${collisionsUnresolved} title(s) still collide and need a human decision. ` +
      `Search the CSV for repeated titles.`,
    );
  }
  process.exit(0);
}

/** ─────────────────── Publish ───────────────────────────────────────────── */

const config = loadConfig();
const ledger = loadLedger();
const published = new Set(Object.keys(ledger.entries));

const pending = catalog.skus.filter((s) => !published.has(s.skuId));
const batch = pending.slice(0, count);

const h1 = (s: string) => `\n${'═'.repeat(74)}\n  ${s}\n${'═'.repeat(74)}`;

console.log(h1('ARTISAN FORGE · DAILY PUBLISH'));
console.log(`  Catalogue        ${catalog.skus.length} SKUs`);
console.log(`  Already done     ${published.size}`);
console.log(`  Remaining        ${pending.length}`);
console.log(`  This run         ${batch.length}`);
console.log(`  Mode             ${dryRun ? 'DRY RUN — nothing sent to Etsy' : 'LIVE — listings will be created'}`);
console.log(`  SEO source       ${corpus ? `competitor corpus (${corpus.corpusSize} listings)` : 'seed keywords only (ingest competitors for better SEO)'}`);
// Printed every run because a wrong path is invisible otherwise: the job
// succeeds, writes nothing durable, and republishes everything tomorrow.
console.log(`  Data dir         ${DATA_DIR}${process.env.RAILWAY_VOLUME_MOUNT_PATH ? '  (from RAILWAY_VOLUME_MOUNT_PATH)' : ''}`);
console.log(`  Ledger           ${LEDGER}${existsSync(LEDGER) ? '' : '  (new — no prior runs found here)'}`);
if (!process.env.RAILWAY_VOLUME_MOUNT_PATH && !process.env.DATA_DIR && !dryRun) {
  console.log(
    `  WARNING          Neither RAILWAY_VOLUME_MOUNT_PATH nor DATA_DIR is set, so state\n` +
    `                   is being written to "./data". If this is a container without a\n` +
    `                   mounted volume, every SKU will republish on the next run.`,
  );
}

if (batch.length === 0) {
  console.log('\n  Nothing left to publish. The catalogue is complete.\n');
  process.exit(0);
}

// Live publishing needs credentials *and* an authorised token. Check before
// spending minutes of CPU rendering files we cannot upload.
let etsy: EtsyClient | null = null;
if (!dryRun) {
  if (!config.etsy.keystring || !config.etsy.shopId) {
    console.error(
      '\n  Cannot publish live: set ETSY_KEYSTRING and ETSY_SHOP_ID in .env, ' +
      'and complete the OAuth flow first.\n',
    );
    process.exit(1);
  }
  // File-backed and encrypted, so the token survives between runs and refreshes
  // itself. This is what makes the publisher a standalone cron job rather than
  // something that needs the API and a database alongside it.
  let persistence: FileTokenPersistence;
  try {
    persistence = new FileTokenPersistence(
      process.env.TOKEN_FILE ?? join(DATA_DIR, '.tokens.json'),
    );
  } catch (err) {
    console.error(`\n  ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  if (persistence.status().length === 0) {
    console.error(
      '\n  Etsy is not authorised yet. Run this once:\n\n    npm run auth etsy\n',
    );
    process.exit(1);
  }
  etsy = new EtsyClient(config, persistence);
}

let succeeded = 0;
let failed = 0;
const started = Date.now();

for (const [index, sku] of batch.entries()) {
  const label = `[${index + 1}/${batch.length}] ${sku.differentiation}`;
  console.log(`\n${label}`);

  try {
    const theme = themeById(sku.themeId);
    const seo = seoCached(sku);
    const title = titleFor(sku);
    const price = priceFor(sku);

    if (!seo.validation.ok) {
      console.log(`  SKIPPED — failed Etsy pre-flight: ${seo.validation.errors.map((e) => e.message).join('; ')}`);
      failed++;
      continue;
    }

    // 1. Files.
    const files = renderListingFiles({
      productType: sku.productTypeId as Parameters<typeof render>[0]['productType'],
      year: sku.year ?? years[0]!,
      theme,
      landscape: sku.orientation === 'landscape',
      markHolidays: true,
      includeCoverSheet: true,
    });
    const fileBytes = files.reduce((n, f) => n + f.bytes.byteLength, 0);
    console.log(`  files   ${files.length} PDFs, ${files.reduce((n, f) => n + f.pageCount, 0)} pages, ${(fileBytes / 1024 / 1024).toFixed(1)} MB`);

    // 2. Images.
    const images = generateSlots(
      {
        theme,
        year: sku.year,
        weekStart: 0,
        landscape: sku.orientation === 'landscape',
        productLabel: sku.productLabel,
        size: imageSize,
      },
      files.map((f) => ({ description: f.description })),
    );
    console.log(`  images  ${images.slots.length} PNGs (${images.freeCount} free vector), ${(images.totalBytes / 1024 / 1024).toFixed(1)} MB, ${(images.elapsedMs / 1000).toFixed(1)}s`);
    console.log(`  title   ${title.length}/140  ${title.slice(0, 68)}${title.length > 68 ? '…' : ''}`);
    console.log(`  price   $${price.toFixed(2)}   tags ${seo.tags.length}/13`);

    const skuDir = join(OUT, sku.skuId);
    mkdirSync(skuDir, { recursive: true });
    for (const f of files) writeFileSync(join(skuDir, f.filename), f.bytes);
    for (const img of images.slots) {
      writeFileSync(join(skuDir, `slot-${String(img.slot).padStart(2, '0')}-${img.role}.png`), img.png);
    }

    // 3. Publish.
    let listingId: number | null = null;
    let state = 'dry_run';

    if (etsy) {
      const result = await etsy.publishListing(
        {
          quantity: 999,
          title,
          description: seo.description,
          price,
          who_made: 'i_did',
          when_made: '2020_2026',
          taxonomy_id: config.etsy.defaultTaxonomyId,
          listing_type: 'download',
          is_digital: true,
          is_personalizable: false,
          personalization_is_required: false,
          tags: seo.tags,
          materials: seo.materials ?? [],
          state: config.etsy.publishState,
          should_auto_renew: true,
        },
        images.slots.map((img) => ({
          slot: img.slot,
          data: img.png,
          filename: `slot-${img.slot}.png`,
          mimeType: 'image/png',
        })),
        // Etsy caps digital files at 5, which is exactly what a listing ships.
        files.slice(0, 5).map((f) => ({ data: f.bytes, filename: f.filename })),
      );
      listingId = result.listingId || null;
      state = result.state;
      console.log(`  etsy    listing ${listingId} (${state}), ${result.imagesUploaded} images, ${result.filesUploaded} files`);
      for (const w of result.warnings) console.log(`          ! ${w}`);
    } else {
      console.log(`  etsy    skipped (dry run) — artifacts written to ${skuDir}`);
    }

    // 4. Record. Written after every SKU, not at the end, so a crash mid-batch
    //    does not lose the record of listings that were actually created.
    ledger.entries[sku.skuId] = {
      skuId: sku.skuId,
      title,
      publishedAt: new Date().toISOString(),
      etsyListingId: listingId,
      state,
      dryRun,
      imageCount: images.slots.length,
      fileCount: files.length,
    };
    saveLedger(ledger);
    succeeded++;
  } catch (err) {
    console.log(`  FAILED  ${err instanceof Error ? err.message : String(err)}`);
    failed++;
  }
}

const elapsed = (Date.now() - started) / 1000;
const cost = estimateCost({
  listings: batch.length,
  scenePlates: 0,
  centsPerImage: 13,
  visionCalls: 0,
  centsPerVisionCall: 2,
  centsPerCopyCall: 0,
  etsyListingFeeCents: dryRun ? 0 : 20,
});

console.log(h1('SUMMARY'));
console.log(`  Published        ${succeeded}`);
console.log(`  Failed           ${failed}`);
console.log(`  Elapsed          ${elapsed.toFixed(1)}s (${(elapsed / Math.max(1, batch.length)).toFixed(1)}s per listing)`);
console.log(`  Spend this run   $${(cost.totalCents / 100).toFixed(2)}${dryRun ? ' (dry run — no Etsy fees)' : ''}`);
console.log(`  Remaining        ${pending.length - succeeded} SKUs`);
console.log(`  Ledger           ${LEDGER}`);
if (dryRun) {
  console.log(`\n  This was a dry run. Add --live to publish for real.`);
}
console.log('');
process.exit(failed > 0 && succeeded === 0 ? 1 : 0);
