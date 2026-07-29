#!/usr/bin/env node
/**
 * Assertion suite for @artisan-forge/core.
 *
 * Zero dependencies and no test runner — runs on Node's type stripping so it
 * works before `npm install` and inside CI without a toolchain:
 *
 *   npm run test:core
 *
 * Every case below either encodes an Etsy platform rule or locks in a bug that
 * was found by running the engine against real scraped data. The regression
 * block at the end is the important part: each one shipped garbage into a live
 * listing field before it was fixed.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ETSY_LIMITS,
  analyzeCorpus,
  assessAge,
  buildPriceBand,
  charmPrice,
  extractHeadings,
  ngrams,
  normalizeScrapedText,
  planBatch,
  sanitizeTag,
  sanitizeTags,
  sanitizeTitle,
  synthesizeSeo,
  validateListingDraft,
  winnability,
} from '../packages/core/src/index.ts';
import type { CompetitorListing } from '../packages/core/src/index.ts';

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed++;
  } else {
    failed++;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ''}`);
    return;
  }
  console.log(`  ok    ${name}`);
}

function eq<T>(name: string, actual: T, expected: T): void {
  check(name, actual === expected, `expected ${String(expected)}, got ${String(actual)}`);
}

function section(name: string): void {
  console.log(`\n── ${name} ${'─'.repeat(Math.max(0, 70 - name.length))}`);
}

const listings = JSON.parse(
  readFileSync(resolve('data/samples/competitors.sample.json'), 'utf8'),
) as CompetitorListing[];

/** ─────────────────────────── Etsy constraints ──────────────────────────── */

section('Etsy constraint enforcement');

const longTitle = sanitizeTitle('Word '.repeat(60));
check('title is truncated to Etsy maximum', longTitle.length <= ETSY_LIMITS.TITLE_MAX,
  `got ${longTitle.length}`);
check('truncated title does not end mid-word', !longTitle.endsWith('Wor'));

eq('illegal title characters are stripped',
  /[%:#$^*|<>{}[\]\\~`]/.test(sanitizeTitle('50% Off: Calendar #1 <best>')), false);

check('title must start alphanumeric',
  /^[A-Za-z0-9]/.test(sanitizeTitle('  ***2026 Calendar')));

eq('tag over 20 chars drops whole trailing words',
  sanitizeTag('editable printable calendar template'), 'editable printable');

eq('oversized single word is rejected outright',
  sanitizeTag('supercalifragilisticexpialidocious'), null);

eq('tag special characters are stripped', sanitizeTag('calendar! (2026)'), 'calendar 2026');
eq('ampersand becomes a word', sanitizeTag('mom & dad'), 'mom and dad');

const dupTags = sanitizeTags(['calendar', 'CALENDAR', 'Calendar ', '2026 calendar']);
eq('tags are de-duplicated case-insensitively', dupTags.length, 2);

const tooMany = sanitizeTags(Array.from({ length: 30 }, (_, i) => `tag number ${i}`));
eq('tag list is capped at 13', tooMany.length, ETSY_LIMITS.TAGS_MAX);

const badDraft = validateListingDraft({
  quantity: 0,
  title: 'x',
  description: 'short',
  price: 0.01,
  who_made: 'i_did',
  when_made: 'not_a_real_value',
  taxonomy_id: 0,
  listing_type: 'download',
  is_digital: false,
  is_personalizable: false,
  personalization_is_required: true,
  tags: Array.from({ length: 15 }, (_, i) => `t${i}`),
  materials: [],
  state: 'draft',
  should_auto_renew: true,
});
check('invalid draft is rejected', !badDraft.ok);
const codes = new Set(badDraft.errors.map((e) => e.code));
for (const expected of [
  'TITLE_TOO_SHORT', 'DESCRIPTION_TOO_SHORT', 'PRICE_TOO_LOW', 'QUANTITY_INVALID',
  'WHEN_MADE_INVALID', 'TAXONOMY_INVALID', 'DIGITAL_MISMATCH', 'TOO_MANY_TAGS',
  'PERSONALIZATION_MISMATCH',
]) {
  check(`validation reports ${expected}`, codes.has(expected));
}

/** ─────────────────────────── Data-quality guards ───────────────────────── */

section('Data-quality guards');

const renewed = assessAge({
  listingId: 'x', title: 't', daysSinceListed: 2, reviewCount: 205,
});
check('Etsy renewal date reset is detected', !renewed.reliable);
check('renewed listing gets a review-derived age floor', (renewed.trustedDays ?? 0) >= 60,
  `trustedDays=${renewed.trustedDays}`);

const genuine = assessAge({ listingId: 'y', title: 't', daysSinceListed: 400, reviewCount: 205 });
check('a genuinely old listing keeps its reported age', genuine.reliable);

const newListing = assessAge({ listingId: 'z', title: 't', daysSinceListed: 3, reviewCount: 0 });
check('a genuinely new listing is trusted', newListing.reliable);

/** ─────────────────────────── Scoring + pricing ─────────────────────────── */

section('Scoring and pricing');

const report = analyzeCorpus(listings);
eq('all listings are scored', report.scored.length, 2);
check('scores are ordered by opportunity',
  report.scored[0]!.scores.opportunity >= report.scored[1]!.scores.opportunity);
check('every score stays within 0-100', report.scored.every((s) =>
  Object.entries(s.scores)
    .filter(([k]) => !['confidence', 'rationale'].includes(k))
    .every(([, v]) => typeof v === 'number' && v >= 0 && v <= 100)));
check('the 1,882-sales listing scores high demand',
  report.scored.find((s) => s.listing.listingId === '1632602645')!.scores.demand > 80);
check('the 29-sales listing scores lower demand',
  report.scored.find((s) => s.listing.listingId === '4507953646')!.scores.demand < 80);
check('a 39,988-sale incumbent shop registers hard competition',
  report.scored.find((s) => s.listing.listingId === '1632602645')!.scores.competition > 85);

check('price band recommendation sits inside the observed range',
  report.priceBand.recommended >= report.priceBand.min * 0.85 &&
  report.priceBand.recommended <= report.priceBand.max);
check('compare-at price exceeds the sale price',
  report.priceBand.recommendedCompareAt > report.priceBand.recommended);
eq('charm pricing lands on a .49/.99 ending',
  /\.(49|99)$/.test(charmPrice(4.31).toFixed(2)), true);
check('charm price never drops below Etsy minimum',
  charmPrice(0.05) >= ETSY_LIMITS.PRICE_MIN);

const emptyBand = buildPriceBand([]);
check('empty corpus still yields a usable price', emptyBand.recommended > 0);

/** ─────────────────────────── Tag economics ─────────────────────────────── */

section('Tag economics');

const byTag = new Map(report.tags.map((t) => [t.tag, t]));
check('a 931k-volume long-tail outranks a 28M unwinnable head term',
  (byTag.get('calendar landscape')?.efficiency ?? 0) >
  (byTag.get('monthly planner 2026')?.efficiency ?? 100),
  `landscape=${byTag.get('calendar landscape')?.efficiency} vs planner2026=${byTag.get('monthly planner 2026')?.efficiency}`);

check('winnability decays as volume becomes unwinnable',
  winnability(500_000) === 1 &&
  winnability(28_000_000) < 0.1 &&
  winnability(5_000_000) < winnability(2_000_000));

check('no tag is marked saturated in a 2-listing corpus',
  report.tags.every((t) => t.tagClass !== 'saturated'),
  `saturated: ${report.tags.filter((t) => t.tagClass === 'saturated').map((t) => t.tag).join(', ')}`);

check('every mined tag respects the Etsy character limit',
  report.tags.every((t) => t.tag.length <= ETSY_LIMITS.TAG_CHARS_MAX));

/** ─────────────────────────── Description mining ────────────────────────── */

section('Description structure recovery');

const headings = extractHeadings(
  normalizeScrapedText(
    'Your purchase includes A4 and Letter Size WHAT YOU\u2019LL RECEIVE___________________________You will receive 4 PDF files',
  ),
);
check('a heading glued to the previous paragraph is recovered',
  headings.some((h) => h.includes('RECEIVE')), `got: ${headings.join(' | ')}`);

check('underline-style headings are recovered',
  extractHeadings(
    normalizeScrapedText('FEATURES_____________- Elegant, clean and minimal design'),
  ).some((h) => h.includes('FEATURES')));

check('corpus description patterns were detected',
  report.descriptionPatterns.length >= 5,
  `got ${report.descriptionPatterns.length}`);

/** ─────────────────────────── SEO synthesis ─────────────────────────────── */

section('SEO synthesis');

const seo = synthesizeSeo({
  brief: { prompt: '2026 minimalist calendar with watercolour floral cover', style: 'minimalist' },
  corpus: report,
});

check('generated listing passes Etsy pre-flight validation', seo.validation.ok,
  seo.validation.errors.map((e) => `${e.field}: ${e.message}`).join('; '));
check('title fits within 140 characters', seo.titleLength <= ETSY_LIMITS.TITLE_MAX,
  `got ${seo.titleLength}`);
check('title uses most of the available space', seo.titleLength >= 100,
  `got ${seo.titleLength}`);
eq('all 13 tag slots are filled', seo.tags.length, ETSY_LIMITS.TAGS_MAX);
check('majority of tags are multi-word long-tail',
  seo.tags.filter((t) => t.includes(' ')).length / seo.tags.length > 0.5);
check('tags stay unique', new Set(seo.tags).size === seo.tags.length);
check('meta snippet fits a search result', seo.metaSnippet.length <= 160);
check('description is substantial', seo.description.length > 1500,
  `got ${seo.description.length}`);
check('primary keyphrase appears in the title',
  seo.title.toLowerCase().includes(seo.primaryKeyphrase.toLowerCase().split(' ')[0]!));
check('primary keyphrase is also tagged',
  seo.tags.some((t) => t.includes(seo.primaryKeyphrase.split(' ').slice(-1)[0]!)));
check('description opens with the keyphrase for Google',
  seo.description.slice(0, 60).toLowerCase().includes(
    seo.primaryKeyphrase.toLowerCase().split(' ')[0]!,
  ));

const headTermCount = seo.tagRationale.filter(
  (r) => r.tagClass === 'head-term' || r.tagClass === 'saturated',
).length;
check('broad-term quota is respected even when the primary keyphrase is a head term',
  headTermCount <= 2, `got ${headTermCount} broad terms`);

/** ─────────────────────────── Regression locks ──────────────────────────── */

section('Regression locks (bugs found against real scraped data)');

const allTagText = seo.tags.join(' | ');
check('planner metadata never leaks into tags ("minimalist variation")',
  !/variation/i.test(allTagText), allTagText);
check('unit debris never becomes a phrase ("cm monday")',
  !ngrams('A4 29.7 cm x 21 cm Sunday Start Monday Start')
    .some((p) => p.split(' ').includes('cm')));
check('sliding-window duplicates are rejected ("2026 calendar 2026")',
  !ngrams('2026 Calendar 2026 Monthly Planner').includes('2026 calendar 2026'));
check('truncation never leaves a dangling stopword ("calendar with")',
  sanitizeTag('calendar with watercolour florals') !== 'calendar with',
  `got "${sanitizeTag('calendar with watercolour florals')}"`);
check('no tag ends in a stopword',
  seo.tags.every((t) => !/ (with|for|and|the|of|in|to|a|an)$/.test(t)), allTagText);
check('no tag contains a 2-letter debris token',
  seo.tags.every((t) => t.split(' ').every((w) => w.length >= 3 || /^\d/.test(w))), allTagText);

/** ─────────────────────────── Batch planning ────────────────────────────── */

section('Batch planning');

const plan = planBatch({
  count: 4,
  corpus: report,
  brandTemplateId: 'TPL_TEST',
  taxonomyId: 1249,
  state: 'draft',
});
check('every planned blueprint is Etsy-valid',
  plan.blueprints.every((b) => b.seo.validation.ok));
check('blueprints do not cannibalise each other',
  plan.blueprints.every((a, i) =>
    plan.blueprints.every((b, j) => i === j || a.seo.title !== b.seo.title)));
check('blueprint ids are unique',
  new Set(plan.blueprints.map((b) => b.blueprintId)).size === plan.blueprints.length);
check('every blueprint fills all 10 Etsy image slots',
  plan.blueprints.every((b) => b.images.length === ETSY_LIMITS.IMAGES_MAX));
check('image slots are numbered 1..10',
  plan.blueprints.every((b) => b.images.every((img, i) => img.slot === i + 1)));
check('a small corpus produces an honest warning',
  plan.warnings.some((w) => /only 2 listing|does not contain enough/i.test(w)),
  plan.warnings.join(' | '));
check('planner reports how many it could actually deliver',
  plan.plannedCount <= plan.requestedCount && plan.plannedCount > 0);

const rerun = planBatch({
  count: 4, corpus: report, brandTemplateId: 'TPL_TEST', taxonomyId: 1249, state: 'draft',
});
check('planning is deterministic (blueprint ids are stable across runs)',
  JSON.stringify(rerun.blueprints.map((b) => b.blueprintId)) ===
  JSON.stringify(plan.blueprints.map((b) => b.blueprintId)));

/** ─────────────────────────── Robustness ────────────────────────────────── */

section('Robustness against sparse input');

const sparse = analyzeCorpus([
  { listingId: '1', title: 'Minimal Calendar' },
  { listingId: '2', title: 'Another Planner', tags: ['planner'] },
]);
check('a corpus with almost no data still analyses', sparse.corpusSize === 2);
check('sparse listings report low confidence',
  sparse.scored.every((s) => s.scores.confidence < 0.6),
  sparse.scored.map((s) => s.scores.confidence).join(', '));
check('data gaps are reported to the user', sparse.dataGaps.length > 0);

const emptyReport = analyzeCorpus([]);
eq('an empty corpus does not throw', emptyReport.corpusSize, 0);

const malformed = analyzeCorpus([
  { listingId: '', title: '' } as CompetitorListing,
  { listingId: '3', title: 'Valid Calendar Template' },
]);
eq('rows without an id or title are dropped', malformed.corpusSize, 1);

/** ─────────────────────────── Summary ───────────────────────────────────── */

console.log(`\n${'═'.repeat(74)}`);
console.log(`  ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('\n  Failures:');
  for (const f of failures) console.log(`    · ${f}`);
}
console.log(`${'═'.repeat(74)}\n`);
process.exit(failed > 0 ? 1 : 0);
