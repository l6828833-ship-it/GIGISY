#!/usr/bin/env node
/**
 * Competitor corpus analyser.
 *
 * Runs the whole intelligence layer over a scraped listing dump and prints a
 * readable report. Zero dependencies — runs straight off Node's type stripping:
 *
 *   npm run analyze -- data/samples/competitors.sample.json
 *   npm run analyze -- data/samples/competitors.sample.json --json > report.json
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { analyzeCorpus, formatVolume } from '../packages/core/src/index.ts';
import type { CompetitorListing } from '../packages/core/src/index.ts';

const args = process.argv.slice(2);
const jsonOut = args.includes('--json');
const file = args.find((a) => !a.startsWith('--')) ?? 'data/samples/competitors.sample.json';

function loadListings(path: string): CompetitorListing[] {
  const raw = readFileSync(resolve(path), 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  if (Array.isArray(parsed)) return parsed as CompetitorListing[];
  if (parsed && typeof parsed === 'object') {
    for (const key of ['listings', 'items', 'results', 'data']) {
      const v = (parsed as Record<string, unknown>)[key];
      if (Array.isArray(v)) return v as CompetitorListing[];
    }
  }
  throw new Error(`Could not find a listings array in ${path}`);
}

const bar = (v: number, width = 24) => {
  const filled = Math.round((Math.max(0, Math.min(100, v)) / 100) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
};
const h1 = (s: string) => `\n${'═'.repeat(78)}\n  ${s}\n${'═'.repeat(78)}`;
const h2 = (s: string) => `\n── ${s} ${'─'.repeat(Math.max(0, 74 - s.length))}`;
const pad = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n));

const listings = loadListings(file);
const report = analyzeCorpus(listings);

if (jsonOut) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

console.log(h1('ARTISAN FORGE · COMPETITOR INTELLIGENCE'));
console.log(`  Source        ${file}`);
console.log(`  Corpus        ${report.corpusSize} listings (${Math.round(report.digitalShare * 100)}% digital)`);
console.log(`  Generated     ${report.generatedAt}`);

console.log(h2('SCORED LISTINGS (ranked by opportunity)'));
for (const s of report.scored) {
  const l = s.listing;
  console.log(`\n  ${l.listingId}  ${pad(l.title, 62)}`);
  console.log(`    shop=${pad(l.shopName ?? '?', 22)} price=$${l.price ?? '?'}  est.sales=${l.ehuntEstimatedSales ?? '?'}/mo  favs=${l.favoritesCount ?? '?'}`);
  console.log(`    opportunity  ${bar(s.scores.opportunity)} ${String(s.scores.opportunity).padStart(5)}   (upstream: ${l.opportunityScore ?? '—'})`);
  console.log(`    demand       ${bar(s.scores.demand)} ${String(s.scores.demand).padStart(5)}   (upstream: ${l.demandScore ?? '—'})`);
  console.log(`    momentum     ${bar(s.scores.momentum)} ${String(s.scores.momentum).padStart(5)}`);
  console.log(`    competition  ${bar(s.scores.competition)} ${String(s.scores.competition).padStart(5)}  (higher = harder)`);
  console.log(`    exec. gap    ${bar(s.scores.competitiveGap)} ${String(s.scores.competitiveGap).padStart(5)}   (upstream: ${l.competitiveGapScore ?? '—'})`);
  console.log(`    exec quality ${bar(s.scores.executionQuality)} ${String(s.scores.executionQuality).padStart(5)}`);
  console.log(`    monetization ${bar(s.scores.monetization)} ${String(s.scores.monetization).padStart(5)}`);
  console.log(`    confidence   ${Math.round(s.scores.confidence * 100)}% signal coverage`);
  if (s.scores.rationale.length) {
    console.log('    why:');
    for (const r of s.scores.rationale) console.log(`      · ${r}`);
  }
  if (s.weaknesses.length) {
    console.log('    exploitable weaknesses:');
    for (const w of s.weaknesses.slice(0, 5)) {
      console.log(`      [${w.severity.toUpperCase().padEnd(6)}] ${w.code}: ${w.detail}`);
      console.log(`               → ${w.exploit}`);
    }
  }
}

console.log(h2('BENCHMARKS'));
const b = report.benchmarks;
console.log(`  median title length      ${b.medianTitleLength} chars   (top quartile: ${b.topQuartileTitleLength})`);
console.log(`  median tag count         ${b.medianTagCount}/13`);
console.log(`  median image count       ${b.medianImageCount}/10   (top quartile: ${b.topQuartileImageCount})`);
console.log(`  median description       ${b.medianDescriptionLength} chars`);
console.log(`  median favourites        ${b.medianFavorites}`);
console.log(`  median est. sales        ${b.medianEstimatedSales}/mo`);
console.log(`  median rating            ${b.medianRating}`);
console.log(`  star sellers             ${Math.round(b.starSellerShare * 100)}%`);
console.log(`  personalisation enabled  ${Math.round(b.personalizableShare * 100)}%`);
console.log(`  running a discount       ${Math.round(b.onSaleShare * 100)}%`);

console.log(h2('PRICE BAND'));
const p = report.priceBand;
console.log(`  min $${p.min}   p25 $${p.p25}   median $${p.median}   p75 $${p.p75}   max $${p.max}`);
console.log(`  → recommended $${p.recommended} with $${p.recommendedCompareAt} compare-at`);
console.log(`  ${p.reasoning}`);

console.log(h2('TAG ECONOMICS (top 20 by efficiency)'));
console.log(`  ${pad('TAG', 24)} ${pad('CLASS', 16)} ${'VOLUME'.padStart(8)} ${'CORPUS'.padStart(7)} ${'EFF'.padStart(5)}  NOTE`);
for (const t of report.tags.slice(0, 20)) {
  const note = t.untappedInTags ? 'untagged by competitors' : '';
  console.log(
    `  ${pad(t.tag, 24)} ${pad(t.tagClass, 16)} ${(t.volume === null ? '—' : formatVolume(t.volume)).padStart(8)} ${`${t.corpusFrequency}/${report.corpusSize}`.padStart(7)} ${String(t.efficiency).padStart(5)}  ${note}`,
  );
}

console.log(h2('TOP KEYPHRASES (performance-weighted)'));
for (const k of report.keyphrases.slice(0, 15)) {
  console.log(
    `  ${pad(k.phrase, 34)} weight=${String(k.performanceWeight).padStart(6)}  titles=${k.titleFrequency}  body=${k.bodyFrequency}  vol=${k.volume === null ? '—' : formatVolume(k.volume)}`,
  );
}

console.log(h2('DESCRIPTION ARCHITECTURE (what the market ships)'));
for (const d of report.descriptionPatterns) {
  console.log(`  ${bar(d.prevalence * 100, 12)} ${String(Math.round(d.prevalence * 100)).padStart(3)}%  ${d.heading}`);
}

console.log(h2('NICHE CLUSTERS'));
for (const c of report.clusters) {
  console.log(`\n  ${c.label}  [${c.id}]`);
  console.log(`    listings   ${c.size} (${c.listingIds.join(', ')})`);
  console.log(`    signature  ${c.signature.join(' · ')}`);
  console.log(`    opportunity ${c.meanOpportunity}/100   demand ${c.meanDemand}/100`);
  console.log(`    revenue    ~$${c.totalEstimatedMonthlyRevenue}/mo tracked`);
  console.log(`    price      $${c.priceBand.min}–$${c.priceBand.max} → recommend $${c.priceBand.recommended}`);
  console.log(`    top tags   ${c.topTags.join(', ')}`);
}

console.log(h2('ACTIONABLE INSIGHTS'));
report.insights.forEach((i, n) => console.log(`  ${n + 1}. ${i}`));

if (report.dataGaps.length) {
  console.log(h2('DATA GAPS (what would sharpen this)'));
  for (const g of report.dataGaps) console.log(`  ! ${g}`);
}

console.log('');
