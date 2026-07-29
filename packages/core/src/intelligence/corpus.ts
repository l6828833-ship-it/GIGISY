/**
 * Corpus-level analysis: benchmarks, price bands, description architecture,
 * and niche clustering.
 *
 * Everything here is relative. A 140-character title is only "good" against
 * the corpus median; a $7.25 price is only "high" against the band the money
 * actually sits in. Saturation points for the per-listing log scales are
 * derived from the corpus itself so the scores stay meaningful whether you feed
 * in 2 listings or 2,000.
 */

import type {
  CompetitorListing,
  CorpusBenchmarks,
  CorpusReport,
  DescriptionPattern,
  NicheCluster,
  PriceBand,
  ScoredListing,
} from '../types.ts';
import {
  clamp,
  compact,
  hash32,
  isNum,
  mean,
  median,
  num,
  percentile,
  round,
  sum,
} from '../util/stats.ts';
import {
  contentTokens,
  extractHeadings,
  normalizeScrapedText,
  stem,
  titleCaseWords,
} from '../util/text.ts';
import {
  DEFAULT_SATURATION,
  detectWeaknesses,
  scoreListing,
  type SaturationPoints,
  type ScoringContext,
} from './scoring.ts';
import { analyzeKeyphrases, analyzeTags, topTagsByFrequency } from './tags.ts';
import { ETSY_LIMITS } from '../etsy/constraints.ts';

/** ─────────────────────────── Pricing ───────────────────────────────────── */

/** Nudges a price to a charm point (.49 / .99) without leaving the band. */
export function charmPrice(value: number): number {
  const safe = Math.max(ETSY_LIMITS.PRICE_MIN, value);
  const base = Math.floor(safe);
  const candidates = [base - 0.51, base + 0.49, base + 0.99, base + 1.49]
    .filter((c) => c >= ETSY_LIMITS.PRICE_MIN);
  let best = candidates[0]!;
  for (const c of candidates) {
    if (Math.abs(c - safe) < Math.abs(best - safe)) best = c;
  }
  return round(best, 2);
}

export function buildPriceBand(listings: CompetitorListing[]): PriceBand {
  const prices = compact(
    listings.map((l) => (isNum(l.price) ? l.price : isNum(l.ehuntPrice) ? l.ehuntPrice : null)),
  );

  if (prices.length === 0) {
    return {
      count: 0, min: 0, p25: 0, median: 0, p75: 0, max: 0, mean: 0,
      recommended: 4.99,
      recommendedCompareAt: 9.99,
      reasoning: 'No competitor prices available; defaulted to a $4.99 digital-template baseline.',
    };
  }

  const p25 = percentile(prices, 0.25);
  const med = median(prices);
  const p75 = percentile(prices, 0.75);

  // Where the revenue actually is, not where the listings are. One $2.67
  // listing doing 1,882 sales/mo should outweigh a $7.25 listing doing 29.
  let weightedNum = 0;
  let weightedDen = 0;
  for (const l of listings) {
    const price = isNum(l.price) ? l.price : isNum(l.ehuntPrice) ? l.ehuntPrice : null;
    const revenue = isNum(l.ehuntEstimatedRevenue)
      ? l.ehuntEstimatedRevenue
      : price !== null && isNum(l.ehuntEstimatedSales)
        ? price * l.ehuntEstimatedSales
        : null;
    if (price === null || revenue === null || revenue <= 0) continue;
    weightedNum += price * revenue;
    weightedDen += revenue;
  }
  const revenueWeighted = weightedDen > 0 ? weightedNum / weightedDen : med;

  // Launch slightly under the money-weighted price to buy early velocity,
  // but never below the 25th percentile — that signals low quality.
  const target = Math.max(p25, revenueWeighted * 0.95);
  const recommended = charmPrice(Math.min(target, p75));

  // Mirror the corpus discount habit so the listing looks native.
  const discounts = compact(listings.map((l) => l.ehuntDiscountPercent));
  const typicalDiscount = discounts.length ? clamp(mean(discounts), 10, 60) : 30;
  const compareAt = charmPrice(recommended / (1 - typicalDiscount / 100));

  const reasoning =
    `Corpus spans $${round(Math.min(...prices))}-$${round(Math.max(...prices))} (median $${round(med)}). ` +
    `Revenue-weighted price is $${round(revenueWeighted)}, so the money sits ` +
    `${revenueWeighted < med ? 'below' : 'at or above'} the median. ` +
    `Launch at $${recommended} with a $${compareAt} compare-at (${Math.round(typicalDiscount)}% off), ` +
    `matching the ${Math.round((discounts.length / Math.max(1, listings.length)) * 100)}% of the corpus that runs a standing discount.`;

  return {
    count: prices.length,
    min: round(Math.min(...prices)),
    p25: round(p25),
    median: round(med),
    p75: round(p75),
    max: round(Math.max(...prices)),
    mean: round(mean(prices)),
    recommended,
    recommendedCompareAt: compareAt,
    reasoning,
  };
}

/** ─────────────────────────── Description architecture ──────────────────── */

const HEADING_CANON: Array<[RegExp, string]> = [
  [/RECEIVE|WHAT YOU.?LL GET|WHAT.S INCLUDED|YOU WILL RECEIVE/, "WHAT YOU'LL RECEIVE"],
  [/HOW IT WORKS|HOW TO|INSTRUCTION/, 'HOW IT WORKS'],
  [/FREQUENTLY ASKED|FAQ/, 'FAQ'],
  [/IMPORTANT|PLEASE NOTE|NOTES/, 'IMPORTANT NOTES'],
  [/LOVE IT|WHY YOU/, "WHY YOU'LL LOVE IT"],
  [/PERFECT FOR|GREAT FOR|IDEAL FOR/, 'PERFECT FOR'],
  [/FEATURE/, 'FEATURES'],
  [/ABOUT/, 'ABOUT THE SHOP'],
  [/NEED HELP|SUPPORT|CONTACT/, 'SUPPORT'],
  [/BONUS|SAVINGS|BUNDLE|COUPON|DISCOUNT/, 'BUNDLE SAVINGS'],
  [/MORE |FAVORITE|SHOP THE|ALSO/, 'CROSS-SELL LINKS'],
  [/SIZE|DIMENSION/, 'SIZES INCLUDED'],
  [/LICENSE|PERSONAL USE|TERMS|COPYRIGHT/, 'LICENCE TERMS'],
];

function canonHeading(raw: string): string | null {
  const upper = raw.toUpperCase();
  for (const [re, canon] of HEADING_CANON) {
    if (re.test(upper)) return canon;
  }
  return null;
}

export function analyzeDescriptionPatterns(
  listings: CompetitorListing[],
): DescriptionPattern[] {
  const withDesc = listings.filter((l) => !!l.description);
  if (withDesc.length === 0) return [];

  const acc = new Map<string, { count: number; examples: Set<string> }>();
  for (const l of withDesc) {
    const headings = extractHeadings(normalizeScrapedText(l.description!));
    const canonSeen = new Set<string>();
    for (const h of headings) {
      const canon = canonHeading(h);
      if (!canon || canonSeen.has(canon)) continue;
      canonSeen.add(canon);
      const entry = acc.get(canon) ?? { count: 0, examples: new Set<string>() };
      entry.count += 1;
      if (entry.examples.size < 3) entry.examples.add(h);
      acc.set(canon, entry);
    }
  }

  return [...acc.entries()]
    .map(([heading, v]) => ({
      heading,
      prevalence: round(v.count / withDesc.length, 3),
      examples: [...v.examples],
    }))
    .sort((a, b) => b.prevalence - a.prevalence);
}

/** ─────────────────────────── Clustering ────────────────────────────────── */

/** Token signature used for niche similarity: title + tags, stemmed. */
function signatureOf(l: CompetitorListing): Set<string> {
  const tokens = new Set<string>();
  for (const t of contentTokens(l.title ?? '')) tokens.add(stem(t));
  for (const tag of l.tags ?? []) {
    for (const t of contentTokens(tag)) tokens.add(stem(t));
  }
  return tokens;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * Single-linkage agglomerative clustering on token signatures. Chosen over
 * k-means because we cannot know k up front, the corpus is small, and single
 * linkage naturally chains "2026 calendar" variants together while keeping
 * "school year calendar" separate.
 */
export function clusterListings(
  scored: ScoredListing[],
  threshold = 0.22,
): NicheCluster[] {
  if (scored.length === 0) return [];

  const sigs = scored.map((s) => signatureOf(s.listing));
  const parent = scored.map((_, i) => i);
  const find = (i: number): number => {
    let r = i;
    while (parent[r] !== r) r = parent[r]!;
    while (parent[i] !== r) { const next = parent[i]!; parent[i] = r; i = next; }
    return r;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < scored.length; i++) {
    for (let j = i + 1; j < scored.length; j++) {
      if (jaccard(sigs[i]!, sigs[j]!) >= threshold) union(i, j);
    }
  }

  const groups = new Map<number, number[]>();
  for (let i = 0; i < scored.length; i++) {
    const root = find(i);
    const g = groups.get(root) ?? [];
    g.push(i);
    groups.set(root, g);
  }

  const clusters: NicheCluster[] = [];
  for (const members of groups.values()) {
    const items = members.map((i) => scored[i]!);
    const listings = items.map((s) => s.listing);

    // Signature = tokens shared by the largest share of members.
    const tokenCounts = new Map<string, number>();
    for (const i of members) {
      for (const t of sigs[i]!) tokenCounts.set(t, (tokenCounts.get(t) ?? 0) + 1);
    }
    const signature = [...tokenCounts.entries()]
      .filter(([, n]) => n >= Math.max(1, Math.ceil(members.length * 0.5)))
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([t]) => t);

    const revenue = sum(
      listings.map((l) =>
        isNum(l.ehuntEstimatedRevenue)
          ? l.ehuntEstimatedRevenue
          : isNum(l.price) && isNum(l.ehuntEstimatedSales)
            ? l.price * l.ehuntEstimatedSales
            : null,
      ),
    );

    const label = titleCaseWords(signature.slice(0, 3).join(' ')) || 'Unclustered';

    clusters.push({
      id: `nc_${hash32(signature.join('|') || members.join(','))}`,
      label,
      signature,
      listingIds: listings.map((l) => l.listingId),
      size: members.length,
      meanOpportunity: round(mean(items.map((s) => s.scores.opportunity)), 1),
      meanDemand: round(mean(items.map((s) => s.scores.demand)), 1),
      totalEstimatedMonthlyRevenue: round(revenue),
      priceBand: buildPriceBand(listings),
      topTags: topTagsByFrequency(listings, 8),
    });
  }

  return clusters.sort((a, b) => b.meanOpportunity - a.meanOpportunity);
}

/** ─────────────────────────── Benchmarks ────────────────────────────────── */

export function buildBenchmarks(
  listings: CompetitorListing[],
  scored: ScoredListing[],
): CorpusBenchmarks {
  const topQuartile = [...scored]
    .sort((a, b) => b.scores.opportunity - a.scores.opportunity)
    .slice(0, Math.max(1, Math.ceil(scored.length / 4)))
    .map((s) => s.listing);

  const boolShare = (pick: (l: CompetitorListing) => boolean | null | undefined) => {
    const known = listings.filter((l) => typeof pick(l) === 'boolean');
    if (known.length === 0) return 0;
    return round(known.filter((l) => pick(l) === true).length / known.length, 3);
  };

  return {
    medianTitleLength: round(median(listings.map((l) => l.title?.length ?? null)), 0),
    medianTagCount: round(median(listings.map((l) => (isNum(l.tagCount) ? l.tagCount : l.tags?.length ?? null))), 0),
    medianImageCount: round(median(listings.map((l) => (isNum(l.imageCount) ? Math.min(l.imageCount, ETSY_LIMITS.IMAGES_MAX) : null))), 0),
    medianDescriptionLength: round(median(listings.map((l) => l.description?.length ?? null)), 0),
    medianFavorites: round(median(listings.map((l) => l.favoritesCount)), 0),
    medianEstimatedSales: round(median(listings.map((l) => l.ehuntEstimatedSales)), 0),
    medianRating: round(median(listings.map((l) => l.rating)), 2),
    starSellerShare: boolShare((l) => l.isStarSeller),
    personalizableShare: boolShare((l) => l.isPersonalizable),
    onSaleShare: boolShare((l) => l.onSale),
    topQuartileTitleLength: round(median(topQuartile.map((l) => l.title?.length ?? null)), 0),
    topQuartileImageCount: round(median(topQuartile.map((l) => (isNum(l.imageCount) ? Math.min(l.imageCount, ETSY_LIMITS.IMAGES_MAX) : null))), 0),
  };
}

/**
 * Derives log-scale saturation points from the corpus so scores stay spread
 * out. Falls back to global defaults when the corpus is too small or sparse to
 * establish a ceiling.
 */
export function deriveSaturation(listings: CompetitorListing[]): SaturationPoints {
  const pick = (
    values: Array<number | null | undefined>,
    fallback: number,
  ): number => {
    const v = compact(values);
    if (v.length < 2) return fallback;
    // p90 as the ceiling keeps a single outlier from flattening everything.
    return Math.max(fallback * 0.25, percentile(v, 0.9));
  };

  return {
    estimatedSales: pick(listings.map((l) => l.ehuntEstimatedSales), DEFAULT_SATURATION.estimatedSales),
    revenue: pick(listings.map((l) => l.ehuntEstimatedRevenue), DEFAULT_SATURATION.revenue),
    favorites: pick(listings.map((l) => l.favoritesCount), DEFAULT_SATURATION.favorites),
    favoritesPerDay: pick(listings.map((l) => l.favoritesPerDay), DEFAULT_SATURATION.favoritesPerDay),
    shopSales: pick(listings.map((l) => l.shopTotalSales), DEFAULT_SATURATION.shopSales),
    tagVolumeMass: pick(
      listings.map((l) => {
        const vals = Object.values(l.tagVolumes ?? {}).filter(isNum);
        return vals.length ? sum(vals) : null;
      }),
      DEFAULT_SATURATION.tagVolumeMass,
    ),
    reviews: pick(listings.map((l) => l.reviewCount), DEFAULT_SATURATION.reviews),
  };
}

/** ─────────────────────────── Main entry point ──────────────────────────── */

export function analyzeCorpus(listings: CompetitorListing[]): CorpusReport {
  const clean = listings.filter((l) => !!l && !!l.listingId && !!l.title);
  const priceBand = buildPriceBand(clean);
  const saturation = deriveSaturation(clean);

  // Benchmarks feed scoring, but scoring feeds the top-quartile benchmarks.
  // Resolve with a cheap two-pass: score with provisional benchmarks, then
  // rebuild benchmarks from the result.
  const provisionalCtx: ScoringContext = {
    saturation,
    corpusSize: clean.length,
    medianPrice: priceBand.median,
    benchmarks: buildBenchmarks(clean, []),
  };
  const provisional: ScoredListing[] = clean.map((listing) => ({
    listing,
    scores: scoreListing(listing, provisionalCtx),
    weaknesses: [],
  }));

  const benchmarks = buildBenchmarks(clean, provisional);
  const ctx: ScoringContext = { saturation, corpusSize: clean.length, medianPrice: priceBand.median, benchmarks };

  const scored: ScoredListing[] = clean
    .map((listing) => ({
      listing,
      scores: scoreListing(listing, ctx),
      weaknesses: detectWeaknesses(listing, ctx),
    }))
    .sort((a, b) => b.scores.opportunity - a.scores.opportunity);

  const tags = analyzeTags(scored);
  const keyphrases = analyzeKeyphrases(scored);
  const clusters = clusterListings(scored);
  const descriptionPatterns = analyzeDescriptionPatterns(clean);

  const digitalKnown = clean.filter((l) => typeof l.isDigital === 'boolean');
  const digitalShare = digitalKnown.length
    ? round(digitalKnown.filter((l) => l.isDigital).length / digitalKnown.length, 3)
    : 0;

  return {
    corpusSize: clean.length,
    digitalShare,
    generatedAt: new Date().toISOString(),
    scored,
    tags,
    keyphrases,
    priceBand,
    descriptionPatterns,
    clusters,
    benchmarks,
    insights: buildInsights(scored, tags, benchmarks, priceBand, clusters),
    dataGaps: findDataGaps(clean),
  };
}

function buildInsights(
  scored: ScoredListing[],
  tags: CorpusReport['tags'],
  b: CorpusBenchmarks,
  price: PriceBand,
  clusters: NicheCluster[],
): string[] {
  const out: string[] = [];
  const n = Math.max(1, scored.length);

  const shortTitles = scored.filter((s) => (s.listing.title?.length ?? 0) < 100).length;
  if (shortTitles > 0) {
    out.push(
      `${shortTitles}/${n} competitors waste title real estate (corpus median ${b.medianTitleLength}/${ETSY_LIMITS.TITLE_MAX} chars). ` +
      `Shipping full-length titles is the cheapest structural edge in this niche.`,
    );
  }

  const underTagged = scored.filter((s) => {
    const c = isNum(s.listing.tagCount) ? s.listing.tagCount : s.listing.tags?.length ?? 0;
    return c > 0 && c < ETSY_LIMITS.TAGS_MAX;
  }).length;
  if (underTagged > 0) {
    out.push(`${underTagged}/${n} competitors leave tag slots empty (median ${b.medianTagCount}/${ETSY_LIMITS.TAGS_MAX}).`);
  }

  const saturated = tags.filter((t) => t.tagClass === 'saturated');
  if (saturated.length) {
    out.push(
      `Avoid as primary targets — saturated head terms every competitor already owns: ` +
      `${saturated.slice(0, 6).map((t) => `"${t.tag}"`).join(', ')}.`,
    );
  }

  const gold = tags.filter((t) => t.tagClass === 'long-tail-gold' && t.volume !== null);
  if (gold.length) {
    out.push(
      `Long-tail openings with real volume and low contestation: ` +
      `${gold.slice(0, 6).map((t) => `"${t.tag}" (${formatVolume(t.volume!)}/mo)`).join(', ')}.`,
    );
  }

  const untapped = tags.filter((t) => t.untappedInTags);
  if (untapped.length) {
    out.push(
      `${untapped.length} phrases appear in competitor titles but in nobody's tag list — ` +
      `free slots: ${untapped.slice(0, 5).map((t) => `"${t.tag}"`).join(', ')}.`,
    );
  }

  if (b.onSaleShare >= 0.5) {
    out.push(`${Math.round(b.onSaleShare * 100)}% of the corpus runs a standing discount. A full-price listing will read as overpriced next to them.`);
  }
  if (b.personalizableShare < 0.6) {
    out.push(`Only ${Math.round(b.personalizableShare * 100)}% enable personalisation — enabling it unlocks "custom"/"personalized" queries at no cost.`);
  }
  if (b.starSellerShare >= 0.5) {
    out.push(`${Math.round(b.starSellerShare * 100)}% are Star Sellers, so you will not out-authority them. Win on listing craft and long-tail coverage instead.`);
  }

  out.push(price.reasoning);

  if (clusters.length > 1) {
    const top = clusters[0]!;
    out.push(
      `${clusters.length} distinct niches detected. Best risk-adjusted entry: "${top.label}" ` +
      `(opportunity ${top.meanOpportunity}/100, ~$${top.totalEstimatedMonthlyRevenue}/mo tracked revenue across ${top.size} listing(s)).`,
    );
  }

  const imageGap = ETSY_LIMITS.IMAGES_MAX - b.medianImageCount;
  if (imageGap > 0) {
    out.push(`Median competitor publishes ${b.medianImageCount}/${ETSY_LIMITS.IMAGES_MAX} images; top performers publish ${b.topQuartileImageCount}. Fill every slot.`);
  }

  return out;
}

function findDataGaps(listings: CompetitorListing[]): string[] {
  const n = Math.max(1, listings.length);
  const gaps: string[] = [];
  const missing = (
    label: string,
    pick: (l: CompetitorListing) => unknown,
    impact: string,
  ) => {
    const absent = listings.filter((l) => {
      const v = pick(l);
      return v === null || v === undefined;
    }).length;
    if (absent / n >= 0.5) {
      gaps.push(`${label}: missing on ${absent}/${n} listings — ${impact}`);
    }
  };

  missing('viewsCount', (l) => l.viewsCount, 'true conversion rate cannot be computed, so demand is inferred from favourites and sales estimates.');
  missing('cartCount', (l) => l.cartCount, 'purchase intent is unmeasurable; momentum leans on favourites growth.');
  missing('ehuntConversionRate', (l) => l.ehuntConversionRate, 'listing efficiency cannot be compared directly.');
  missing('momentumScore', (l) => l.momentumScore, 'upstream momentum unavailable; recomputed from growth deltas.');
  missing('favoritesDelta / reviewsDelta', (l) => l.favoritesDelta, 'only a single snapshot exists, so trend direction is an estimate. Re-scrape in 7 days for real velocity.');
  missing('variations', (l) => l.variations, 'variation strategy of competitors is unknown.');
  missing('materials', (l) => l.materials, 'no material keyword signal (low impact for digital products).');

  const singleSnapshot = listings.filter((l) => num(l.snapshotCount, 0) <= 1).length;
  if (singleSnapshot / n >= 0.5) {
    gaps.push(`${singleSnapshot}/${n} listings have a single snapshot (daysTracked = 0). Momentum scores are provisional until a second scrape lands.`);
  }

  return gaps;
}

export function formatVolume(v: number): string {
  if (v >= 1_000_000) return `${round(v / 1_000_000, 1)}M`;
  if (v >= 1_000) return `${round(v / 1_000, 1)}k`;
  return String(round(v));
}
