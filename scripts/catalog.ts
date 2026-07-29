#!/usr/bin/env node
/**
 * Catalogue planner CLI — the answer to "how do I get to hundreds?"
 *
 *   npm run catalog                          # default: 2026 + 2027, all themes
 *   npm run catalog -- --years 2026,2027 --render 2
 *   npm run catalog -- --per-day 15 --price 4.99
 *
 * `--render N` actually generates the PDFs for the first N SKUs, so the claim
 * "zero marginal cost" is demonstrated rather than asserted.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  estimateCost,
  estimateRateLimits,
  expandCatalog,
  scheduleCatalog,
} from '../packages/core/src/index.ts';
import {
  PRODUCT_TYPE_SPECS,
  THEME_SPECS,
  productSpec,
  render,
  themeById,
} from '../packages/render/src/index.ts';

const argv = process.argv.slice(2);
const flag = (name: string, fallback?: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};

const years = (flag('years', '2026,2027') ?? '')
  .split(',')
  .map((y) => Number(y.trim()))
  .filter((y) => Number.isInteger(y) && y > 2000);
const perDay = Number(flag('per-day', '15'));
const avgPrice = Number(flag('price', '4.99'));
const renderCount = Number(flag('render', '0'));

const h1 = (s: string) => `\n${'═'.repeat(78)}\n  ${s}\n${'═'.repeat(78)}`;
const h2 = (s: string) => `\n── ${s} ${'─'.repeat(Math.max(0, 74 - s.length))}`;
const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** ─────────────────── Expand ────────────────────────────────────────────── */

const catalog = expandCatalog({
  productTypes: PRODUCT_TYPE_SPECS,
  years,
  themes: THEME_SPECS,
  orientations: ['portrait', 'landscape'],
});

console.log(h1('ARTISAN FORGE · CATALOGUE PLAN'));
console.log(`  Years            ${years.join(', ')}`);
console.log(`  Product types    ${PRODUCT_TYPE_SPECS.length}`);
console.log(`  Themes           ${THEME_SPECS.length}`);
console.log(`  Orientations     2`);
console.log('');
console.log(`  Combinations tried    ${catalog.stats.requestedCombinations}`);
console.log(`  Listings produced     ${catalog.stats.produced}`);
console.log(`  PDF files to render   ${catalog.stats.filesTotal}`);
console.log(`  Total pages           ${catalog.stats.pagesTotal.toLocaleString('en-US')}`);

console.log(h2('LISTINGS PER PRODUCT TYPE'));
for (const [id, count] of Object.entries(catalog.stats.byProductType)) {
  const spec = productSpec(id);
  console.log(
    `  ${String(count).padStart(3)} × ${spec.label.padEnd(38)} ` +
    `${spec.pagesPerFile}pp/file · ×${spec.priceMultiplier} price`,
  );
}

if (catalog.rejected.length > 0) {
  console.log(h2(`REJECTED COMBINATIONS (${catalog.rejected.length})`));
  const grouped = new Map<string, number>();
  for (const r of catalog.rejected) {
    grouped.set(r.reason, (grouped.get(r.reason) ?? 0) + 1);
  }
  for (const [reason, count] of grouped) {
    console.log(`  ${String(count).padStart(3)} × ${reason}`);
  }
}

console.log(h2('SAMPLE LISTINGS'));
for (const sku of catalog.skus.slice(0, 6)) {
  console.log(`\n  ${sku.skuId}  ${sku.differentiation}`);
  console.log(`    brief    "${sku.brief.prompt}"`);
  console.log(`    ships    ${sku.files.length} files, ${sku.totalPages} pages total`);
  for (const f of sku.files) console.log(`             · ${f.description}`);
}

/** ─────────────────── Economics ─────────────────────────────────────────── */

const cost = estimateCost({
  listings: catalog.stats.produced,
  // Three photographic scene plates — desk, wall, hands — for the entire
  // catalogue. The other seven Etsy slots are generated as vectors for free.
  scenePlates: 3,
  centsPerImage: 19,
  visionCalls: 5,
  centsPerVisionCall: 2,
  centsPerCopyCall: 3,
  etsyListingFeeCents: 20,
  avgPriceCents: Math.round(avgPrice * 100),
});

console.log(h2('COST'));
console.log(`  AI images        ${money(cost.imageCents).padStart(9)}   (3 shared scene plates, once for the whole catalogue)`);
console.log(`  Vision analysis  ${money(cost.visionCents).padStart(9)}   (5 calls, batch-level)`);
console.log(`  Listing copy     ${money(cost.copyCents).padStart(9)}   (1 per listing)`);
console.log(`  Etsy listing fee ${money(cost.etsyFeeCents).padStart(9)}   ($0.20 × ${catalog.stats.produced})`);
console.log(`  PDF rendering    ${money(cost.renderCents).padStart(9)}   (vector-generated, not AI)`);
console.log(`  Listing images   ${money(0).padStart(9)}   (7/10 slots pure geometry, 3/10 use the plates)`);
console.log(`  ${'─'.repeat(60)}`);
console.log(`  TOTAL            ${money(cost.totalCents).padStart(9)}   = ${money(cost.perListingCents)} per listing`);
console.log('');
console.log(`  Naive approach   ${money(cost.naiveTotalCents).padStart(9)}   (10 AI images per listing)`);
console.log(`  You save         ${money(cost.savingsCents).padStart(9)}`);
console.log('');
for (const note of cost.notes) console.log(`  · ${note}`);

/** ─────────────────── Rate limits + schedule ────────────────────────────── */

const limits = estimateRateLimits(catalog.stats.produced);
console.log(h2('RATE LIMITS'));
for (const note of limits.notes) console.log(`  · ${note}`);

const schedule = scheduleCatalog(catalog.skus, { perDay, diversify: true });
console.log(h2(`PUBLISH SCHEDULE (${perDay}/day → ${schedule.totalDays} days)`));
for (const day of schedule.days.slice(0, 7)) {
  console.log(
    `  ${day.date}   ${String(day.skuIds.length).padStart(2)} listings   ` +
    `${day.productTypeSpread} product types · ${day.themeSpread} themes`,
  );
}
if (schedule.days.length > 7) {
  console.log(`  … ${schedule.days.length - 7} more days`);
}

const allWarnings = [...catalog.warnings, ...schedule.warnings, ...(limits.notes.length ? [] : [])];
if (allWarnings.length > 0) {
  console.log(h2('WARNINGS'));
  for (const w of allWarnings) console.log(`  ! ${w}`);
}

/** ─────────────────── Optionally render, to prove the cost claim ────────── */

if (renderCount > 0) {
  const OUT = 'data/out/catalog';
  mkdirSync(OUT, { recursive: true });
  console.log(h2(`RENDERING ${renderCount} SKU(S) TO PROVE THE $0 CLAIM`));

  const started = Date.now();
  let files = 0;
  let bytes = 0;

  for (const sku of catalog.skus.slice(0, renderCount)) {
    for (const file of sku.files) {
      const result = render({
        productType: sku.productTypeId as Parameters<typeof render>[0]['productType'],
        year: sku.year ?? 2026,
        theme: themeById(sku.themeId),
        paper: file.paper,
        landscape: sku.orientation === 'landscape',
        weekStart: file.weekStart,
        markHolidays: true,
      });
      writeFileSync(join(OUT, result.filename), result.bytes);
      files++;
      bytes += result.bytes.byteLength;
    }
  }

  const elapsed = Date.now() - started;
  const perFile = elapsed / Math.max(1, files);
  console.log(`  Rendered ${files} PDFs (${(bytes / 1024 / 1024).toFixed(1)} MB) in ${elapsed}ms`);
  console.log(`  ${perFile.toFixed(1)}ms per file · $0.00 in API calls`);
  console.log(
    `  Extrapolated: all ${catalog.stats.filesTotal} files ≈ ` +
    `${((perFile * catalog.stats.filesTotal) / 1000).toFixed(1)}s of CPU, still $0.00`,
  );
  console.log(`  Written to ${OUT}/`);
}

console.log('');
