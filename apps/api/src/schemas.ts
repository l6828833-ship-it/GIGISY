/**
 * Request validation.
 *
 * The competitor-ingest schema is deliberately permissive. The scrape feed is a
 * moving target — providers add and rename fields without notice — and rejecting
 * a 500-listing payload because one row gained an unrecognised key would be
 * actively harmful. So required fields are only the two we genuinely cannot work
 * without (`listingId`, `title`), everything analytic is optional, and unknown
 * keys pass through into the `raw` column where a future scoring change can use
 * them.
 */

import { z } from 'zod';

const nullableNumber = z.number().finite().nullish();
const nullableString = z.string().nullish();
const nullableBool = z.boolean().nullish();

export const competitorListingSchema = z
  .object({
    listingId: z.union([z.string(), z.number()]).transform(String),
    title: z.string().min(1),

    url: nullableString,
    description: nullableString,
    price: nullableNumber,
    originalPrice: nullableNumber,
    currency: nullableString,
    onSale: nullableBool,
    availability: nullableString,
    mainImage: nullableString,
    imageCount: nullableNumber,
    categoryPath: nullableString,
    listingCreationDate: nullableString,
    favoritesCount: nullableNumber,
    cartCount: nullableNumber,
    viewsCount: nullableNumber,
    quantityAvailable: nullableNumber,
    variationCount: nullableNumber,
    isPersonalizable: nullableBool,
    personalizationRequired: nullableBool,
    materials: z.array(z.string()).nullish(),
    tags: z.array(z.string()).nullish(),
    tagCount: nullableNumber,
    tagSource: nullableString,
    tagVolumes: z.record(z.string(), z.number()).nullish(),

    ehuntEstimatedSales: nullableNumber,
    ehuntEstimatedRevenue: nullableNumber,
    ehuntReviewRatio: nullableNumber,
    ehuntShopRating: nullableNumber,
    ehuntBestSeller: nullableBool,
    ehuntPrice: nullableNumber,
    ehuntOriginalPrice: nullableNumber,
    ehuntDiscountPercent: nullableNumber,
    ehuntSalesGrowth: nullableNumber,
    ehuntFavoritesGrowth: nullableNumber,
    ehuntReviewsGrowth: nullableNumber,
    ehuntShopSalesGrowth: nullableNumber,
    ehuntPanel: nullableBool,

    isDigital: nullableBool,
    productType: nullableString,
    shopName: nullableString,
    shopUrl: nullableString,
    shopTotalSales: nullableNumber,
    isStarSeller: nullableBool,
    shopAgeMonths: nullableNumber,
    rating: nullableNumber,
    reviewCount: nullableNumber,
    daysSinceListed: nullableNumber,
    favoritesPerDayLifetime: nullableNumber,
    favoritesPerDay: nullableNumber,
    snapshotCount: nullableNumber,
    daysTracked: nullableNumber,
    scrapedAt: nullableString,
  })
  // Unknown keys are preserved rather than stripped — see the note above.
  .passthrough();

export const ingestSchema = z.object({
  listings: z.array(competitorListingSchema).min(1).max(5_000),
});

export const analyzeSchema = z.object({
  /** Analyse an inline payload instead of what is already stored. */
  listings: z.array(competitorListingSchema).optional(),
  limit: z.number().int().positive().max(5_000).default(1_000),
});

export const planSchema = z.object({
  count: z.number().int().min(1).max(50),
  prompt: z.string().max(500).optional(),
  niche: z.string().max(200).optional(),
  style: z.string().max(200).optional(),
  audience: z.string().max(200).optional(),
  priceOverride: z.number().positive().max(50_000).optional(),
  listings: z.array(competitorListingSchema).optional(),
  brandTemplateId: z.string().max(200).optional(),
  taxonomyId: z.number().int().positive().optional(),
  skipVision: z.boolean().default(false),
  /**
   * Must be sent explicitly as `false` to publish. Defaulting this to the
   * server's DRY_RUN would make "did I just create 10 live listings?" depend on
   * an environment variable the caller cannot see.
   */
  dryRun: z.boolean().default(true),
});

export const previewSchema = z.object({
  count: z.number().int().min(1).max(20).default(3),
  prompt: z.string().max(500).optional(),
  style: z.string().max(200).optional(),
  audience: z.string().max(200).optional(),
  listings: z.array(competitorListingSchema).optional(),
});

export type IngestBody = z.infer<typeof ingestSchema>;
export type PlanBody = z.infer<typeof planSchema>;
export type PreviewBody = z.infer<typeof previewSchema>;
export type AnalyzeBody = z.infer<typeof analyzeSchema>;
