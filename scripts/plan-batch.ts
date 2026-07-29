#!/usr/bin/env node
/**
 * Batch planner CLI.
 *
 * Turns a competitor dump plus "I want N products" into N fully-specified,
 * Etsy-validated work orders — the exact payloads the pipeline will execute.
 * Nothing here touches the network, so you can inspect the entire plan before
 * spending a cent on image generation or publishing anything.
 *
 *   npm run plan -- --count 5
 *   npm run plan -- --count 3 --prompt "2026 minimalist calendar, watercolour floral cover"
 *   npm run plan -- --count 5 --json > plan.json
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { analyzeCorpus, planBatch } from '../packages/core/src/index.ts';
import type { CompetitorListing } from '../packages/core/src/index.ts';

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (name: string) => argv.includes(`--${name}`);

const file = argv.find((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--'))
  ?? 'data/samples/competitors.sample.json';
const count = Number(flag('count') ?? 3);
const prompt = flag('prompt');
const style = flag('style');
const audience = flag('audience');
const jsonOut = has('json');

const raw = JSON.parse(readFileSync(resolve(file), 'utf8')) as unknown;
const listings: CompetitorListing[] = Array.isArray(raw)
  ? (raw as CompetitorListing[])
  : ((raw as { listings?: CompetitorListing[] }).listings ?? []);

const corpus = analyzeCorpus(listings);
const plan = planBatch({
  count,
  corpus,
  brief: prompt ? { prompt, style, audience } : { style, audience },
  brandTemplateId: process.env.CANVA_DEFAULT_BRAND_TEMPLATE_ID ?? 'BRAND_TEMPLATE_ID_PLACEHOLDER',
  taxonomyId: Number(process.env.ETSY_DEFAULT_TAXONOMY_ID ?? 1249),
  state: 'draft',
});

if (jsonOut) {
  // Strip the embedded corpus report — it is large and already available via
  // `npm run analyze -- --json`.
  const { corpusReport, ...rest } = plan;
  console.log(JSON.stringify(rest, null, 2));
  process.exit(0);
}

const h1 = (s: string) => `\n${'═'.repeat(78)}\n  ${s}\n${'═'.repeat(78)}`;
const h2 = (s: string) => `\n── ${s} ${'─'.repeat(Math.max(0, 74 - s.length))}`;

console.log(h1('ARTISAN FORGE · BATCH PLAN'));
console.log(`  Source          ${file} (${corpus.corpusSize} competitors)`);
console.log(`  Requested       ${plan.requestedCount} products`);
console.log(`  Planned         ${plan.plannedCount} products`);
if (prompt) console.log(`  Seed brief      "${prompt}"`);

console.log(h2('SLOT ALLOCATION'));
for (const a of plan.allocation) {
  console.log(`  ${a.slots} × ${a.clusterLabel}`);
  console.log(`      ${a.reason}`);
}

for (const [i, bp] of plan.blueprints.entries()) {
  console.log(h1(`PRODUCT ${i + 1}/${plan.plannedCount} · ${bp.blueprintId}`));
  console.log(`  niche        ${bp.clusterLabel ?? '—'}`);
  console.log(`  brief        ${bp.brief.prompt}`);
  console.log(`  style        ${bp.brief.style ?? '—'}`);
  console.log(`  price        $${bp.price}  (compare-at $${bp.compareAtPrice})`);
  console.log(`  opportunity  ${bp.projectedOpportunity}/100 projected`);

  console.log(h2('TITLE'));
  console.log(`  ${bp.seo.title}`);
  console.log(`  ${bp.seo.titleLength}/140 chars · primary keyphrase: "${bp.seo.primaryKeyphrase}"`);
  if (bp.seo.secondaryKeyphrases.length) {
    console.log(`  stacked phrases: ${bp.seo.secondaryKeyphrases.map((s) => `"${s}"`).join(', ')}`);
  }

  console.log(h2(`TAGS (${bp.seo.tags.length}/13) · addressing ${bp.seo.addressedSearchVolume.toLocaleString('en-US')} searches/mo`));
  for (const r of bp.seo.tagRationale) {
    console.log(`  ${r.tag.padEnd(22)} [${r.tagClass}]`);
    console.log(`      ${r.reason}`);
  }

  console.log(h2(`MATERIALS (${bp.seo.materials.length}/13 — extra keyword slots)`));
  console.log(`  ${bp.seo.materials.join(' · ')}`);

  console.log(h2('ETSY PRE-FLIGHT VALIDATION'));
  console.log(`  ${bp.seo.validation.ok ? 'PASS — payload is Etsy-legal' : 'FAIL'}`);
  for (const e of bp.seo.validation.errors) console.log(`  ERROR   ${e.field}: ${e.message}`);
  for (const w of bp.seo.validation.warnings) console.log(`  warn    ${w.field}: ${w.message}`);

  console.log(h2('DESCRIPTION'));
  console.log(`  meta snippet (${bp.seo.metaSnippet.length} chars): ${bp.seo.metaSnippet}`);
  console.log(`  full length: ${bp.seo.description.length} chars`);
  console.log('  ┌─────────────────────────────────────────────────────────────────────────');
  for (const line of bp.seo.description.split('\n')) {
    console.log(`  │ ${line}`);
  }
  console.log('  └─────────────────────────────────────────────────────────────────────────');

  console.log(h2(`IMAGE GENERATION PLAN (${bp.images.length} slots)`));
  for (const img of bp.images) {
    console.log(`  ${String(img.slot).padStart(2)}. [${img.role.padEnd(12)}] ${img.size} ${img.quality}${img.overlayText ? ` overlay="${img.overlayText}"` : ''}`);
    console.log(`      ${img.prompt.slice(0, 150)}${img.prompt.length > 150 ? '…' : ''}`);
  }

  console.log(h2('CANVA AUTOFILL'));
  console.log(`  brand template  ${bp.canva.brandTemplateId}`);
  console.log(`  export format   ${bp.canva.exportFormat}`);
  for (const [k, v] of Object.entries(bp.canva.textData)) {
    console.log(`  text.${k.padEnd(14)} "${v}"`);
  }
  console.log(`  image fields    ${bp.canva.imageFields.join(', ')} (filled after asset upload)`);

  console.log(h2('TARGETED COMPETITORS'));
  for (const t of bp.targets) {
    console.log(`  ${t.listingId}  ${t.title.slice(0, 60)}`);
    console.log(`      ${t.reason}`);
  }
}

if (plan.warnings.length) {
  console.log(h2('WARNINGS'));
  for (const w of plan.warnings) console.log(`  ! ${w}`);
}

console.log('');
