/**
 * Per-listing scoring.
 *
 * Six primitive scores are computed independently, then blended into a single
 * `opportunity` number that the batch planner ranks on. Every primitive is
 * 0-100 and every blend renormalises around missing inputs, so a sparse scrape
 * produces a lower `confidence` rather than a misleadingly low score.
 *
 * The upstream feed already carries `demandScore` / `opportunityScore`. We
 * deliberately recompute rather than trust them: those numbers are tuned for
 * "is this product hot", whereas we need "can *I* profitably take share from
 * this listing", which weights incumbent sloppiness far more heavily.
 */

import type {
  CompetitorListing,
  CorpusBenchmarks,
  ListingWeakness,
  ScoreBreakdown,
} from '../types.ts';
import {
  clamp,
  isNum,
  logScore,
  mean,
  num,
  rangeScore,
  round,
  sum,
  weighted,
} from '../util/stats.ts';
import { extractHeadings, normalizeScrapedText } from '../util/text.ts';
import { ETSY_LIMITS } from '../etsy/constraints.ts';

export interface SaturationPoints {
  estimatedSales: number;
  revenue: number;
  favorites: number;
  favoritesPerDay: number;
  shopSales: number;
  tagVolumeMass: number;
  reviews: number;
}

export interface ScoringContext {
  saturation: SaturationPoints;
  benchmarks: CorpusBenchmarks;
  corpusSize: number;
  /** Corpus median price, for the price-position component. */
  medianPrice: number;
}

export const DEFAULT_SATURATION: SaturationPoints = {
  estimatedSales: 2_000,
  revenue: 10_000,
  favorites: 5_000,
  favoritesPerDay: 40,
  shopSales: 50_000,
  tagVolumeMass: 100_000_000,
  reviews: 500,
};

/** Blend weights for the final opportunity score. Documented, not magic. */
export const OPPORTUNITY_WEIGHTS = {
  demand: 0.32,
  competitiveGap: 0.3,
  momentum: 0.2,
  monetization: 0.18,
} as const;

/**
 * Etsy resets a listing's creation date when a seller renews or re-publishes
 * it. The sample feed shows this clearly: a listing with 205 reviews and a
 * 48-month-old shop reports `daysSinceListed: 2`, which then yields a nonsense
 * `favoritesPerDayLifetime` of 374. Trusting that would rank every renewed
 * listing as an explosive new entrant.
 *
 * Rule: a listing carrying meaningful review volume cannot genuinely be days
 * old, so we treat its reported age as unreliable and fall back to a
 * review-derived floor.
 */
export interface AgeAssessment {
  reportedDays: number | null;
  trustedDays: number | null;
  reliable: boolean;
  note?: string;
}

export function assessAge(l: CompetitorListing): AgeAssessment {
  const reported = isNum(l.daysSinceListed) ? l.daysSinceListed : null;
  const reviews = num(l.reviewCount, 0);

  if (reported === null) {
    return { reportedDays: null, trustedDays: null, reliable: false, note: 'No listing age reported.' };
  }
  // A listing accrues reviews slowly; >=20 reviews inside 30 days is
  // implausible for a digital template at these price points.
  if (reviews >= 20 && reported < 30) {
    // Assume an optimistic ceiling of ~1 review/day to derive a lower bound.
    const floor = Math.max(60, Math.round(reviews));
    return {
      reportedDays: reported,
      trustedDays: floor,
      reliable: false,
      note: `Reported age ${reported}d contradicts ${reviews} reviews — likely a renewed listing. Using a ${floor}d floor and ignoring lifetime-per-day rates.`,
    };
  }
  return { reportedDays: reported, trustedDays: reported, reliable: true };
}

/** Total monthly search volume across a listing's tag set. */
export function tagVolumeMass(l: CompetitorListing): number | null {
  const volumes = l.tagVolumes;
  if (!volumes) return null;
  const values = Object.values(volumes).filter(isNum);
  return values.length ? sum(values) : null;
}

/** Does the description use scannable, all-caps section headings? */
export function descriptionIsStructured(l: CompetitorListing): boolean {
  if (!l.description) return false;
  return extractHeadings(normalizeScrapedText(l.description)).length >= 3;
}

/** ─────────────────────────── Primitive scores ──────────────────────────── */

function scoreDemand(l: CompetitorListing, ctx: ScoringContext) {
  const s = ctx.saturation;
  return weighted([
    { value: isNum(l.ehuntEstimatedSales) ? logScore(l.ehuntEstimatedSales, s.estimatedSales) : null, weight: 0.34 },
    { value: isNum(l.ehuntEstimatedRevenue) ? logScore(l.ehuntEstimatedRevenue, s.revenue) : null, weight: 0.2 },
    { value: isNum(l.favoritesCount) ? logScore(l.favoritesCount, s.favorites) : null, weight: 0.2 },
    { value: (() => { const m = tagVolumeMass(l); return m === null ? null : logScore(m, s.tagVolumeMass); })(), weight: 0.16 },
    { value: isNum(l.reviewCount) ? logScore(l.reviewCount, s.reviews) : null, weight: 0.1 },
  ]);
}

function scoreMomentum(l: CompetitorListing, ctx: ScoringContext, age: AgeAssessment) {
  // Lifetime per-day rates are only meaningful when the age is trustworthy.
  const perDay = age.reliable && isNum(l.favoritesPerDayLifetime)
    ? logScore(l.favoritesPerDayLifetime, ctx.saturation.favoritesPerDay)
    : isNum(l.favoritesPerDay)
      ? logScore(l.favoritesPerDay, ctx.saturation.favoritesPerDay)
      : null;

  return weighted([
    { value: isNum(l.ehuntSalesGrowth) ? rangeScore(l.ehuntSalesGrowth, -10, 40) : null, weight: 0.3 },
    { value: isNum(l.ehuntFavoritesGrowth) ? rangeScore(l.ehuntFavoritesGrowth, -10, 40) : null, weight: 0.24 },
    { value: isNum(l.ehuntReviewsGrowth) ? rangeScore(l.ehuntReviewsGrowth, 0, 20) : null, weight: 0.12 },
    { value: isNum(l.ehuntShopSalesGrowth) ? rangeScore(l.ehuntShopSalesGrowth, 0, 120) : null, weight: 0.14 },
    { value: perDay, weight: 0.2 },
  ]);
}

function scoreCompetition(l: CompetitorListing, ctx: ScoringContext) {
  const s = ctx.saturation;
  const volumeMass = tagVolumeMass(l);
  return weighted([
    // Incumbent shop authority is the single hardest thing to out-compete.
    { value: isNum(l.shopTotalSales) ? logScore(l.shopTotalSales, s.shopSales) : null, weight: 0.26 },
    { value: isNum(l.reviewCount) ? logScore(l.reviewCount, s.reviews) : null, weight: 0.2 },
    { value: volumeMass === null ? null : logScore(volumeMass, s.tagVolumeMass), weight: 0.22 },
    { value: l.isStarSeller === true ? 100 : l.isStarSeller === false ? 25 : null, weight: 0.1 },
    { value: l.ehuntBestSeller === true ? 100 : l.ehuntBestSeller === false ? 20 : null, weight: 0.1 },
    { value: isNum(l.shopAgeMonths) ? rangeScore(l.shopAgeMonths, 0, 60) : null, weight: 0.12 },
  ]);
}

function scoreExecutionQuality(l: CompetitorListing) {
  const titleLen = l.title?.length ?? 0;
  const tagCount = isNum(l.tagCount) ? l.tagCount : l.tags?.length ?? null;
  // Scrapes over-count images (variation thumbnails); cap at Etsy's real max.
  const imageCount = isNum(l.imageCount) ? Math.min(l.imageCount, ETSY_LIMITS.IMAGES_MAX) : null;
  const descLen = l.description?.length ?? null;

  return weighted([
    { value: titleLen > 0 ? rangeScore(titleLen, 40, ETSY_LIMITS.TITLE_MAX) : null, weight: 0.2 },
    { value: tagCount === null ? null : rangeScore(tagCount, 0, ETSY_LIMITS.TAGS_MAX), weight: 0.16 },
    { value: imageCount === null ? null : rangeScore(imageCount, 3, ETSY_LIMITS.IMAGES_MAX), weight: 0.15 },
    { value: descLen === null ? null : rangeScore(descLen, 400, 4_000), weight: 0.18 },
    { value: l.description ? (descriptionIsStructured(l) ? 100 : 30) : null, weight: 0.11 },
    { value: l.isPersonalizable === true ? 100 : l.isPersonalizable === false ? 40 : null, weight: 0.1 },
    { value: isNum(l.rating) ? rangeScore(l.rating, 4.0, 5.0) : null, weight: 0.1 },
  ]);
}

function scoreMonetization(l: CompetitorListing, ctx: ScoringContext) {
  const price = isNum(l.price) ? l.price : isNum(l.ehuntPrice) ? l.ehuntPrice : null;
  const revenue = isNum(l.ehuntEstimatedRevenue)
    ? l.ehuntEstimatedRevenue
    : price !== null && isNum(l.ehuntEstimatedSales)
      ? price * l.ehuntEstimatedSales
      : null;

  // Deep, permanent discounting signals a price war — bad for a new entrant.
  const discount = isNum(l.ehuntDiscountPercent) ? l.ehuntDiscountPercent : null;

  return weighted([
    { value: revenue === null ? null : logScore(revenue, ctx.saturation.revenue), weight: 0.5 },
    { value: price === null ? null : rangeScore(price, 1, Math.max(3, ctx.medianPrice * 3)), weight: 0.26 },
    { value: discount === null ? null : 100 - rangeScore(discount, 0, 70), weight: 0.24 },
  ]);
}

/** ─────────────────────────── Weakness detection ────────────────────────── */

export function detectWeaknesses(
  l: CompetitorListing,
  ctx: ScoringContext,
): ListingWeakness[] {
  const out: ListingWeakness[] = [];
  const titleLen = l.title?.length ?? 0;
  const tagCount = isNum(l.tagCount) ? l.tagCount : l.tags?.length ?? 0;
  const imageCount = isNum(l.imageCount) ? Math.min(l.imageCount, ETSY_LIMITS.IMAGES_MAX) : 0;
  const descLen = l.description?.length ?? 0;

  if (titleLen > 0 && titleLen < 100) {
    out.push({
      code: 'TITLE_UNDERUSED',
      severity: titleLen < 75 ? 'high' : 'medium',
      detail: `Title uses ${titleLen}/${ETSY_LIMITS.TITLE_MAX} characters.`,
      exploit: `Ship a ${ETSY_LIMITS.TITLE_MAX}-character title stacking ${Math.floor((ETSY_LIMITS.TITLE_MAX - titleLen) / 22)}+ extra long-tail phrases this listing cannot match.`,
    });
  }
  if (tagCount > 0 && tagCount < ETSY_LIMITS.TAGS_MAX) {
    out.push({
      code: 'TAG_SLOTS_UNUSED',
      severity: tagCount <= 9 ? 'high' : 'low',
      detail: `Uses ${tagCount}/${ETSY_LIMITS.TAGS_MAX} tag slots.`,
      exploit: `Fill all ${ETSY_LIMITS.TAGS_MAX} slots; the ${ETSY_LIMITS.TAGS_MAX - tagCount} unused slots are queries they never appear in.`,
    });
  }
  const singleWordShare = l.tags?.length
    ? l.tags.filter((t) => !t.trim().includes(' ')).length / l.tags.length
    : null;
  if (singleWordShare !== null && singleWordShare > 0.35) {
    out.push({
      code: 'TAG_SINGLE_WORD_HEAVY',
      severity: singleWordShare > 0.55 ? 'medium' : 'low',
      detail: `${Math.round(singleWordShare * 100)}% of their tags are single words.`,
      exploit: 'Use 2-4 word tags that mirror full buyer queries, where competition is a fraction of the head term.',
    });
  }
  if (imageCount > 0 && imageCount < ETSY_LIMITS.IMAGES_MAX) {
    out.push({
      code: 'IMAGES_UNDERUSED',
      severity: imageCount < 6 ? 'medium' : 'low',
      detail: `${imageCount}/${ETSY_LIMITS.IMAGES_MAX} image slots used.`,
      exploit: `Publish all ${ETSY_LIMITS.IMAGES_MAX} slots: hero, in-situ mockups, size chart, editing walkthrough, and an explicit "what you get" grid.`,
    });
  }
  if (descLen > 0 && descLen < 900) {
    out.push({
      code: 'DESCRIPTION_THIN',
      severity: descLen < 500 ? 'high' : 'medium',
      detail: `Description is only ${descLen} characters.`,
      exploit: 'Publish a long, sectioned description — it wins the Google long tail and pre-empts the questions that cause refunds.',
    });
  }
  if (l.description && !descriptionIsStructured(l)) {
    out.push({
      code: 'DESCRIPTION_UNSTRUCTURED',
      severity: 'medium',
      detail: 'Description has no scannable section headings.',
      exploit: 'Use capitalised, emoji-anchored sections so mobile buyers can skim to "what you get" in one thumb-swipe.',
    });
  }
  if (l.isPersonalizable === false) {
    out.push({
      code: 'NO_PERSONALIZATION',
      severity: 'medium',
      detail: 'Personalisation is switched off.',
      exploit: 'Enable personalisation — it justifies a higher price and surfaces you in "custom"/"personalized" queries they are absent from.',
    });
  }
  if (isNum(l.reviewCount) && l.reviewCount < 15) {
    out.push({
      code: 'WEAK_SOCIAL_PROOF',
      severity: l.reviewCount < 5 ? 'high' : 'medium',
      detail: `Only ${l.reviewCount} reviews on the listing.`,
      exploit: 'Their ranking rests on shop authority, not listing proof. A well-optimised new listing can out-convert them on the same query.',
    });
  }
  if (isNum(l.rating) && l.rating < 4.8) {
    out.push({
      code: 'RATING_BELOW_PAR',
      severity: l.rating < 4.5 ? 'high' : 'low',
      detail: `Listing rating is ${l.rating}.`,
      exploit: 'Read their negative reviews and solve the complaint explicitly in your description and file structure.',
    });
  }
  if (isNum(l.price) && ctx.medianPrice > 0 && l.price > ctx.medianPrice * 1.8) {
    out.push({
      code: 'PRICE_ABOVE_BAND',
      severity: 'low',
      detail: `Priced at ${round(l.price)} vs corpus median ${round(ctx.medianPrice)}.`,
      exploit: 'Undercut into the median band for launch velocity, then raise once reviews land.',
    });
  }
  if (isNum(l.shopAgeMonths) && l.shopAgeMonths < 12) {
    out.push({
      code: 'NEW_SHOP',
      severity: 'low',
      detail: `Incumbent shop is only ${l.shopAgeMonths} months old.`,
      exploit: 'No entrenched authority advantage here — this niche is winnable on listing quality alone.',
    });
  }

  const rank = { high: 0, medium: 1, low: 2 } as const;
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

/** ─────────────────────────── Public entry point ────────────────────────── */

export function scoreListing(
  l: CompetitorListing,
  ctx: ScoringContext,
): ScoreBreakdown {
  const age = assessAge(l);

  const demand = scoreDemand(l, ctx);
  const momentum = scoreMomentum(l, ctx, age);
  const competition = scoreCompetition(l, ctx);
  const execution = scoreExecutionQuality(l);
  const monetization = scoreMonetization(l, ctx);

  // Room to win = the incumbent's own sloppiness, plus the absence of moat.
  const competitiveGap = clamp(
    0.55 * (100 - execution.score) + 0.45 * (100 - competition.score),
  );

  const opportunity = clamp(
    demand.score * OPPORTUNITY_WEIGHTS.demand +
      competitiveGap * OPPORTUNITY_WEIGHTS.competitiveGap +
      momentum.score * OPPORTUNITY_WEIGHTS.momentum +
      monetization.score * OPPORTUNITY_WEIGHTS.monetization,
  );

  const confidence = round(
    mean([
      demand.coverage,
      momentum.coverage,
      competition.coverage,
      execution.coverage,
      monetization.coverage,
    ]) * (age.reliable ? 1 : 0.85),
    3,
  );

  const rationale: string[] = [];
  const push = (cond: boolean, msg: string) => { if (cond) rationale.push(msg); };
  push(demand.score >= 65, `Strong demand (${round(demand.score, 0)}/100): ~${num(l.ehuntEstimatedSales)} est. monthly sales, ${num(l.favoritesCount)} favourites.`);
  push(demand.score < 40, `Thin demand signal (${round(demand.score, 0)}/100) — verify before committing inventory of attention.`);
  push(competitiveGap >= 60, `Wide execution gap (${round(competitiveGap, 0)}/100): incumbent scores only ${round(execution.score, 0)}/100 on listing craft.`);
  push(competition.score >= 70, `Hard competitive field (${round(competition.score, 0)}/100) — incumbent shop has ${num(l.shopTotalSales)} lifetime sales.`);
  push(momentum.score >= 60, `Positive momentum (${round(momentum.score, 0)}/100): sales growth ${num(l.ehuntSalesGrowth)}%, favourites growth ${num(l.ehuntFavoritesGrowth)}%.`);
  push(monetization.score < 40, `Weak monetisation (${round(monetization.score, 0)}/100) — low price and/or heavy discounting compress margin.`);
  push(!age.reliable && !!age.note, age.note ?? '');
  push(confidence < 0.7, `Only ${Math.round(confidence * 100)}% signal coverage — several analytic fields were absent from the scrape.`);

  return {
    demand: round(demand.score, 1),
    momentum: round(momentum.score, 1),
    competition: round(competition.score, 1),
    competitiveGap: round(competitiveGap, 1),
    monetization: round(monetization.score, 1),
    executionQuality: round(execution.score, 1),
    opportunity: round(opportunity, 1),
    confidence,
    rationale,
  };
}
