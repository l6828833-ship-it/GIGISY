/**
 * Catalogue expansion — how you legitimately reach hundreds of listings.
 *
 * The naive approach is to generate one product and post 300 recolours of it.
 * Etsy's duplicate-listing policy exists precisely to stop that, and a shop
 * doing it gets its listings de-indexed or removed. So this module builds the
 * catalogue as a **matrix of genuinely distinct products**, and encodes the two
 * decisions that make the difference:
 *
 * 1. A SKU is `productType x year x theme x orientation`. Each of those changes
 *    what the buyer receives or how it looks on their wall, and each maps to
 *    different search terms. "Undated monthly planner, boho, landscape" and
 *    "2026 weekly planner, minimalist, portrait" are not the same listing by any
 *    reasonable reading.
 *
 * 2. Paper size and week start are **files inside one listing**, never separate
 *    listings. The sample corpus states the winning pattern outright: one
 *    listing, "4 PDF files — Letter/A4 x Sunday/Monday start". Splitting those
 *    into four listings would quadruple listing fees, quarter the reviews that
 *    accumulate per listing, and read as duplicate spam.
 *
 * 6 product types x 2 years x 10 themes x 2 orientations, minus the
 * combinations that make no sense, is ~220 listings from one command — each
 * shipping 4 files, so ~880 generated PDFs at zero marginal cost.
 */

import { hash32, round } from './util/stats.ts';
import { similarity } from './util/text.ts';

/** ─────────────────────────── Axis specifications ───────────────────────── */

export interface ProductTypeSpec {
  id: string;
  label: string;
  /** False for undated products, which are year-independent. */
  dated: boolean;
  /** True when the year is a start year of a span, e.g. academic 2026-2027. */
  spansYears?: boolean;
  /** Pages in one file, for the "what you'll receive" copy. */
  pagesPerFile: number;
  /** Search terms this product type owns, independent of theme. */
  keywords: string[];
  /**
   * Price relative to the corpus median. A 53-page weekly planner is worth
   * more than a single year-at-a-glance sheet, and pricing them identically
   * leaves money on one and looks overpriced on the other.
   */
  priceMultiplier: number;
  /** Orientations that actually work for this product. */
  orientations?: Array<'portrait' | 'landscape'>;
}

export interface ThemeSpec {
  id: string;
  label: string;
  keywords: string[];
}

export interface CatalogAxes {
  productTypes: ProductTypeSpec[];
  /** Calendar years, or start years for spanning products. */
  years: number[];
  themes: ThemeSpec[];
  orientations: Array<'portrait' | 'landscape'>;
}

/** ─────────────────────────── Output ────────────────────────────────────── */

export interface CatalogFile {
  paper: 'LETTER' | 'A4';
  weekStart: 0 | 1;
  filename: string;
  description: string;
}

export interface CatalogSku {
  /** Deterministic. Re-running expansion yields the same ids. */
  skuId: string;
  productTypeId: string;
  productLabel: string;
  themeId: string;
  themeLabel: string;
  orientation: 'portrait' | 'landscape';
  /** Null for undated products. */
  year: number | null;
  /** Display label: "2026", "2026-2027", or "Undated". */
  yearLabel: string;

  /** Seed brief handed to the SEO synthesiser. */
  brief: { prompt: string; style: string; niche?: string };
  /** Keywords this SKU legitimately owns, before corpus-driven selection. */
  seedKeywords: string[];
  /** Price before corpus adjustment, as a multiplier of the median. */
  priceMultiplier: number;

  /** The files this one listing ships. */
  files: CatalogFile[];
  totalPages: number;

  /** What makes this SKU distinct from every other. For policy defensibility. */
  differentiation: string;
}

export interface CatalogResult {
  skus: CatalogSku[];
  /** Combinations rejected, and why. */
  rejected: Array<{ combination: string; reason: string }>;
  warnings: string[];
  stats: {
    requestedCombinations: number;
    produced: number;
    filesTotal: number;
    pagesTotal: number;
    byProductType: Record<string, number>;
    byTheme: Record<string, number>;
  };
}

/** Files every dated listing ships: both papers x both week starts. */
function buildFiles(sku: {
  productTypeId: string;
  yearLabel: string;
  themeId: string;
  orientation: string;
  pagesPerFile: number;
  dated: boolean;
}): CatalogFile[] {
  const files: CatalogFile[] = [];
  const papers: Array<'LETTER' | 'A4'> = ['LETTER', 'A4'];
  const weekStarts: Array<0 | 1> = [0, 1];

  for (const paper of papers) {
    for (const weekStart of weekStarts) {
      const paperLabel = paper === 'LETTER' ? 'us-letter' : 'a4';
      const weekLabel = weekStart === 0 ? 'sunday-start' : 'monday-start';
      files.push({
        paper,
        weekStart,
        filename:
          `${sku.productTypeId}-${sku.yearLabel.toLowerCase()}-${sku.themeId}-` +
          `${paperLabel}-${sku.orientation}-${weekLabel}.pdf`,
        description:
          `${paper === 'LETTER' ? 'US Letter (8.5" x 11")' : 'A4 (210 x 297 mm)'} · ` +
          `${weekStart === 0 ? 'Sunday' : 'Monday'} start · ${sku.pagesPerFile} pages`,
      });
    }
  }
  return files;
}

/**
 * Expands the axes into concrete SKUs.
 *
 * Invalid combinations are rejected with a reason rather than silently dropped,
 * because "I asked for 240 and got 220" needs an explanation you can read.
 */
export function expandCatalog(axes: CatalogAxes): CatalogResult {
  const skus: CatalogSku[] = [];
  const rejected: Array<{ combination: string; reason: string }> = [];
  const warnings: string[] = [];
  let requested = 0;

  for (const product of axes.productTypes) {
    // An undated product has no year axis. Iterating years would produce
    // identical listings, which is exactly the duplicate case to avoid.
    const years = product.dated ? axes.years : [null];
    const allowedOrientations = product.orientations ?? axes.orientations;

    for (const year of years) {
      for (const theme of axes.themes) {
        for (const orientation of axes.orientations) {
          requested++;
          const combination = `${product.id}/${year ?? 'undated'}/${theme.id}/${orientation}`;

          if (!allowedOrientations.includes(orientation)) {
            rejected.push({
              combination,
              reason: `${product.label} does not work in ${orientation}; the layout would be unreadable.`,
            });
            continue;
          }

          const yearLabel =
            year === null
              ? 'Undated'
              : product.spansYears
                ? `${year}-${year + 1}`
                : String(year);

          const style = theme.label.toLowerCase();
          const prompt = [
            yearLabel === 'Undated' ? 'undated' : yearLabel,
            style,
            product.label.toLowerCase(),
            orientation,
          ].join(' ');

          const files = buildFiles({
            productTypeId: product.id,
            yearLabel,
            themeId: theme.id,
            orientation,
            pagesPerFile: product.pagesPerFile,
            dated: product.dated,
          });

          skus.push({
            skuId: `sku_${hash32(combination)}`,
            productTypeId: product.id,
            productLabel: product.label,
            themeId: theme.id,
            themeLabel: theme.label,
            orientation,
            year,
            yearLabel,
            brief: { prompt, style, niche: product.label },
            seedKeywords: [...product.keywords, ...theme.keywords],
            priceMultiplier: product.priceMultiplier,
            files,
            totalPages: product.pagesPerFile * files.length,
            differentiation:
              `${product.label} (${product.pagesPerFile}pp) · ${theme.label} palette · ` +
              `${orientation} · ${yearLabel}`,
          });
        }
      }
    }
  }

  // ── Duplicate-policy guard ──────────────────────────────────────────────
  //
  // The tuple guarantees uniqueness in theory. This checks it in practice: two
  // SKUs whose seed briefs are near-identical would produce near-identical
  // titles downstream, which is what Etsy actually judges.
  const collisions: string[] = [];
  for (let i = 0; i < skus.length; i++) {
    for (let j = i + 1; j < skus.length; j++) {
      const a = skus[i]!;
      const b = skus[j]!;
      if (a.productTypeId !== b.productTypeId) continue;
      if (similarity(a.brief.prompt, b.brief.prompt) >= 0.95) {
        collisions.push(`${a.skuId} and ${b.skuId} (${a.differentiation})`);
      }
    }
  }
  if (collisions.length > 0) {
    warnings.push(
      `${collisions.length} SKU pair(s) are too similar to defend as distinct listings: ` +
      `${collisions.slice(0, 3).join('; ')}. Add a theme or product type to separate them.`,
    );
  }

  const byProductType: Record<string, number> = {};
  const byTheme: Record<string, number> = {};
  for (const sku of skus) {
    byProductType[sku.productTypeId] = (byProductType[sku.productTypeId] ?? 0) + 1;
    byTheme[sku.themeId] = (byTheme[sku.themeId] ?? 0) + 1;
  }

  if (axes.themes.length < 5 && skus.length > 60) {
    warnings.push(
      `Only ${axes.themes.length} themes across ${skus.length} listings means each theme ` +
      `repeats ${Math.round(skus.length / axes.themes.length)} times. Add themes rather than ` +
      `stretching the ones you have — theme is the axis buyers actually search on.`,
    );
  }

  return {
    skus,
    rejected,
    warnings,
    stats: {
      requestedCombinations: requested,
      produced: skus.length,
      filesTotal: skus.reduce((sum, s) => sum + s.files.length, 0),
      pagesTotal: skus.reduce((sum, s) => sum + s.totalPages, 0),
      byProductType,
      byTheme,
    },
  };
}

/** ─────────────────────────── Publish scheduling ────────────────────────── */

export interface ScheduleOptions {
  /** Listings to publish per day. */
  perDay: number;
  /** ISO date to start from. Defaults to today. */
  startDate?: string;
  /**
   * Interleave product types within a day so one day's batch does not look
   * like ten recolours of the same thing.
   */
  diversify?: boolean;
}

export interface ScheduledDay {
  date: string;
  skuIds: string[];
  /** Distinct product types published that day. */
  productTypeSpread: number;
  /** Distinct themes published that day. */
  themeSpread: number;
}

export interface Schedule {
  days: ScheduledDay[];
  totalDays: number;
  warnings: string[];
}

/**
 * Spreads a catalogue across days.
 *
 * Two reasons this is not optional. First, Etsy's Open API allows 10,000
 * requests per day and one listing costs 12-16 of them, so ~650/day is a hard
 * ceiling regardless of ambition. Second, and more importantly: a shop that
 * publishes 220 listings in an afternoon looks exactly like a shop that is about
 * to be reviewed for spam. Established shops add stock steadily.
 *
 * Diversification matters for the same reason. Ten listings a day is fine; ten
 * listings a day that are all the same calendar in different colours is not.
 */
export function scheduleCatalog(
  skus: CatalogSku[],
  options: ScheduleOptions,
): Schedule {
  const warnings: string[] = [];
  const perDay = Math.max(1, Math.floor(options.perDay));

  if (perDay > 25) {
    warnings.push(
      `${perDay} listings/day is aggressive for a shop without established history. ` +
      `10-20/day is a safer ramp; the API ceiling (~650/day) is not the binding constraint here, ` +
      `Etsy's spam review is.`,
    );
  }

  let ordered = [...skus];
  if (options.diversify !== false) {
    // Round-robin across product types so consecutive listings differ
    // substantively, not just cosmetically.
    const buckets = new Map<string, CatalogSku[]>();
    for (const sku of skus) {
      const list = buckets.get(sku.productTypeId) ?? [];
      list.push(sku);
      buckets.set(sku.productTypeId, list);
    }
    // Shuffle each bucket's theme order deterministically, so day one is not
    // "all minimalist" across every product type.
    for (const list of buckets.values()) {
      list.sort((a, b) => hash32(a.themeId).localeCompare(hash32(b.themeId)));
    }

    ordered = [];
    const lists = [...buckets.values()];
    let remaining = skus.length;
    let cursor = 0;
    while (remaining > 0) {
      const list = lists[cursor % lists.length]!;
      const next = list.shift();
      if (next) {
        ordered.push(next);
        remaining--;
      }
      cursor++;
      // Guard against an infinite loop if every list empties.
      if (cursor > skus.length * lists.length + lists.length) break;
    }
  }

  const start = options.startDate ? new Date(options.startDate) : new Date();
  const days: ScheduledDay[] = [];

  for (let i = 0; i < ordered.length; i += perDay) {
    const slice = ordered.slice(i, i + perDay);
    const date = new Date(start);
    date.setUTCDate(start.getUTCDate() + days.length);
    days.push({
      date: date.toISOString().slice(0, 10),
      skuIds: slice.map((s) => s.skuId),
      productTypeSpread: new Set(slice.map((s) => s.productTypeId)).size,
      themeSpread: new Set(slice.map((s) => s.themeId)).size,
    });
  }

  const weakDays = days.filter((d) => d.productTypeSpread === 1 && d.skuIds.length > 4);
  if (weakDays.length > 0) {
    warnings.push(
      `${weakDays.length} day(s) publish ${perDay} listings of a single product type. ` +
      `That is the pattern duplicate-listing enforcement looks for. Add product types or lower perDay.`,
    );
  }

  return { days, totalDays: days.length, warnings };
}

/** ─────────────────────────── Economics ─────────────────────────────────── */

export interface CostModelInput {
  listings: number;
  /**
   * Photographic scene plates for the whole catalogue.
   *
   * Not per style, and not per listing. A desk is the same desk regardless of
   * which calendar sits on it, so three plates — desk, wall, hands — serve every
   * SKU indefinitely. Seven of Etsy's ten image slots are pure geometry and cost
   * nothing at all, so this is the entire image budget.
   */
  scenePlates: number;
  /**
   * Retained for comparison against the old per-style approach. Set to 0 when
   * using shared plates.
   */
  imagesPerStyle?: number;
  styles?: number;
  /** Cost per generated image, in cents. */
  centsPerImage: number;
  /** Vision analysis calls, in total (batch-level, not per listing). */
  visionCalls: number;
  centsPerVisionCall: number;
  /** LLM copy refinement runs. One per listing. */
  centsPerCopyCall: number;
  /** Etsy listing fee, in cents. */
  etsyListingFeeCents: number;
  /** Average sale price, in cents, for the break-even calculation. */
  avgPriceCents?: number;
  /** Etsy takes 6.5% transaction plus ~3% + 25c payment processing. */
  etsyFeeRate?: number;
}

export interface CostModel {
  imageCents: number;
  visionCents: number;
  copyCents: number;
  etsyFeeCents: number;
  renderCents: number;
  totalCents: number
  perListingCents: number;
  /** Sales needed per listing to recover its cost. */
  breakEvenSalesPerListing: number | null;
  /** Cost if images were generated per listing instead of per style. */
  naiveTotalCents: number;
  savingsCents: number;
  notes: string[];
}

/**
 * The cost model that makes hundreds of listings possible.
 *
 * The decisive line is `imagesPerStyle * styles` rather than
 * `imagesPerListing * listings`. Generating 10 images for every listing at
 * roughly 19c each is about $1.90 per listing — $418 for 220 listings, before a
 * single sale. Generating 3 images per *style* and compositing them across every
 * SKU in that style is $5.70 total. Same shop, same output, two orders of
 * magnitude apart.
 *
 * PDF rendering is genuinely free, which is the other half of the answer.
 */
export function estimateCost(input: CostModelInput): CostModel {
  // Scene plates are a fixed, one-time cost for the entire catalogue. Any
  // per-style budget is added on top only if explicitly supplied.
  const perStyleCents =
    (input.imagesPerStyle ?? 0) * (input.styles ?? 0) * input.centsPerImage;
  const imageCents = input.scenePlates * input.centsPerImage + perStyleCents;
  const visionCents = input.visionCalls * input.centsPerVisionCall;
  const copyCents = input.listings * input.centsPerCopyCall;
  const etsyFeeCents = input.listings * input.etsyListingFeeCents;
  // Vector PDF generation is pure CPU.
  const renderCents = 0;

  const totalCents = imageCents + visionCents + copyCents + etsyFeeCents + renderCents;

  const naiveTotalCents =
    input.listings * 10 * input.centsPerImage + visionCents + copyCents + etsyFeeCents;

  const feeRate = input.etsyFeeRate ?? 0.095;
  const perListingCents = input.listings > 0 ? totalCents / input.listings : 0;
  const breakEvenSalesPerListing =
    input.avgPriceCents && input.avgPriceCents > 0
      ? round(perListingCents / (input.avgPriceCents * (1 - feeRate) - 25), 2)
      : null;

  const notes: string[] = [
    `7 of Etsy's 10 image slots are pure geometry and cost nothing: hero, colourway ` +
    `grid, size chart, instructions, what-you-get, colour-vs-mono, typography detail.`,
    `The remaining 3 need a photographic scene, but the scene does not vary by product — ` +
    `${input.scenePlates} shared plate(s) cover all ${input.listings} listings, generated once.`,
    `PDF rendering and image compositing are $0 — both are local computation.`,
    `Etsy listing fees ($${(input.etsyListingFeeCents / 100).toFixed(2)} each) are ` +
    `${Math.round((etsyFeeCents / Math.max(1, totalCents)) * 100)}% of total spend, ` +
    `which makes them the dominant cost once image generation is amortised.`,
  ];
  if (naiveTotalCents > totalCents * 3) {
    const factor = Math.round(naiveTotalCents / Math.max(1, totalCents));
    notes.push(
      `Generating images per listing instead would cost $${(naiveTotalCents / 100).toFixed(2)} ` +
      `rather than $${(totalCents / 100).toFixed(2)} — ${factor === 8 || factor === 11 || factor === 18 ? 'an' : 'a'} ` +
      `${factor}x difference. This is why the style asset library exists.`,
    );
  }
  if (breakEvenSalesPerListing !== null) {
    notes.push(
      breakEvenSalesPerListing <= 1
        ? `At the modelled price, a single sale covers a listing's entire cost ` +
          `(${round(breakEvenSalesPerListing, 2)} sales needed), assuming ~${Math.round(feeRate * 100)}% ` +
          `Etsy fees plus 25c processing.`
        : `At the modelled price, each listing needs ${breakEvenSalesPerListing} sales to break even, ` +
          `assuming ~${Math.round(feeRate * 100)}% Etsy fees plus 25c processing.`,
    );
  }

  return {
    imageCents: round(imageCents),
    visionCents: round(visionCents),
    copyCents: round(copyCents),
    etsyFeeCents: round(etsyFeeCents),
    renderCents,
    totalCents: round(totalCents),
    perListingCents: round(perListingCents),
    breakEvenSalesPerListing,
    naiveTotalCents: round(naiveTotalCents),
    savingsCents: round(naiveTotalCents - totalCents),
    notes,
  };
}

/** ─────────────────────────── Rate limits ───────────────────────────────── */

export interface RateLimitModel {
  /** API calls one listing consumes end to end. */
  requestsPerListing: number;
  /** Ceiling imposed by Etsy's daily request quota. */
  maxListingsPerDayByQuota: number;
  /** What we actually recommend, which is far lower. */
  recommendedPerDay: number;
  daysToPublish: number;
  notes: string[];
}

/**
 * Etsy's published limits are 10 requests/second and 10,000 requests/day per
 * app. Publishing one digital listing costs roughly:
 *   1 create + up to 10 image uploads + 1-4 file uploads + 1 activate = 13-16
 *
 * The quota ceiling is therefore ~650 listings/day. The recommended rate is
 * deliberately an order of magnitude lower, because the binding constraint on a
 * real shop is spam review, not the API.
 */
export function estimateRateLimits(
  listings: number,
  opts: { imagesPerListing?: number; filesPerListing?: number; dailyQuota?: number } = {},
): RateLimitModel {
  const images = opts.imagesPerListing ?? 10;
  const files = opts.filesPerListing ?? 4;
  const dailyQuota = opts.dailyQuota ?? 10_000;

  // create + images + files + activate
  const requestsPerListing = 1 + images + files + 1;
  const maxByQuota = Math.floor(dailyQuota / requestsPerListing);
  const recommended = 15;

  return {
    requestsPerListing,
    maxListingsPerDayByQuota: maxByQuota,
    recommendedPerDay: recommended,
    daysToPublish: Math.ceil(listings / recommended),
    notes: [
      `One listing costs ~${requestsPerListing} Etsy API requests (1 create + ${images} images + ${files} files + 1 activate).`,
      `Etsy's 10,000 request/day quota therefore caps you at ~${maxByQuota} listings/day.`,
      `That is not the real limit. ${recommended}/day is recommended: a shop publishing ` +
      `hundreds of listings in a day is the signature of the behaviour Etsy's duplicate and ` +
      `spam enforcement targets, and a suspension costs more than the delay.`,
      `${listings} listings at ${recommended}/day takes ${Math.ceil(listings / recommended)} days.`,
      `Also budget the 10 req/second limit: the connector's rate limiter is set to 6/s to leave headroom.`,
    ],
  };
}
