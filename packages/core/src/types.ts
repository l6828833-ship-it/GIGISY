/**
 * Artisan Forge — domain types.
 *
 * `CompetitorListing` mirrors the shape produced by the eRank/eHunt-style Etsy
 * scrape that feeds this platform. Every analytic field is nullable because
 * real scrapes are sparse: a listing discovered today has no growth deltas, a
 * listing outside the "panel" has no sales estimate, and so on. The
 * intelligence engine is built to degrade gracefully rather than reject rows.
 */

export type Nullable<T> = T | null | undefined;

/** ─────────────────────────── Ingested competitor data ─────────────────── */

export interface CompetitorListing {
  listingId: string;
  url?: Nullable<string>;
  title: string;
  description?: Nullable<string>;

  // Pricing
  price?: Nullable<number>;
  currency?: Nullable<string>;
  originalPrice?: Nullable<number>;
  onSale?: Nullable<boolean>;
  availability?: Nullable<string>;

  // Media
  mainImage?: Nullable<string>;
  images?: Nullable<string[]>;
  imageCount?: Nullable<number>;

  // Catalogue placement
  categoryPath?: Nullable<string>;
  listingCreationDate?: Nullable<string>;

  // Engagement
  favoritesCount?: Nullable<number>;
  cartCount?: Nullable<number>;
  viewsCount?: Nullable<number>;
  quantityAvailable?: Nullable<number>;

  // Variations / personalisation
  variationCount?: Nullable<number>;
  variations?: Nullable<unknown>;
  isPersonalizable?: Nullable<boolean>;
  personalizationRequired?: Nullable<boolean>;
  materials?: Nullable<string[]>;

  // Tags + search volume
  tags?: Nullable<string[]>;
  tagCount?: Nullable<number>;
  tagSource?: Nullable<string>;
  /** tag -> monthly search volume (broad match). */
  tagVolumes?: Nullable<Record<string, number>>;

  // Third-party estimates
  ehuntEstimatedSales?: Nullable<number>;
  ehuntEstimatedRevenue?: Nullable<number>;
  ehuntConversionRate?: Nullable<number>;
  ehuntReviewRatio?: Nullable<number>;
  ehuntShopRating?: Nullable<number>;
  ehuntStock?: Nullable<number>;
  ehuntBestSeller?: Nullable<boolean>;
  ehuntPrice?: Nullable<number>;
  ehuntOriginalPrice?: Nullable<number>;
  ehuntDiscountPercent?: Nullable<number>;
  ehuntCurrency?: Nullable<string>;
  ehuntShipsFrom?: Nullable<string>;
  ehuntSalesGrowth?: Nullable<number>;
  ehuntRevenueGrowth?: Nullable<number>;
  ehuntViewsGrowth?: Nullable<number>;
  ehuntReviewsGrowth?: Nullable<number>;
  ehuntFavoritesGrowth?: Nullable<number>;
  ehuntShopSalesGrowth?: Nullable<number>;
  ehuntPanel?: Nullable<boolean>;

  // Product nature
  isDigital?: Nullable<boolean>;
  productType?: Nullable<string>;
  freeShipping?: Nullable<boolean>;

  // Shop
  shopName?: Nullable<string>;
  shopUrl?: Nullable<string>;
  shopTotalSales?: Nullable<number>;
  isStarSeller?: Nullable<boolean>;
  shopLocation?: Nullable<string>;
  shopMemberSince?: Nullable<string>;
  shopAgeMonths?: Nullable<number>;

  // Reviews
  rating?: Nullable<number>;
  reviewCount?: Nullable<number>;
  shopReviewCount?: Nullable<number>;
  reviewsCaptured?: Nullable<number>;

  // Tracking window
  firstScrapedAt?: Nullable<string>;
  lastScrapedAt?: Nullable<string>;
  snapshotCount?: Nullable<number>;
  daysTracked?: Nullable<number>;
  daysSinceListed?: Nullable<number>;
  favoritesDelta?: Nullable<number>;
  favoritesPerDay?: Nullable<number>;
  favoritesPerDayLifetime?: Nullable<number>;
  reviewsDelta?: Nullable<number>;
  reviewsPerDay?: Nullable<number>;

  // Upstream scores (kept for reconciliation; we recompute our own)
  demandScore?: Nullable<number>;
  momentumScore?: Nullable<number>;
  competitiveGapScore?: Nullable<number>;
  opportunityScore?: Nullable<number>;
  scrapedAt?: Nullable<string>;

  [extra: string]: unknown;
}

/** ─────────────────────────── Scoring output ────────────────────────────── */

export interface ScoreBreakdown {
  /** 0-100. Absolute size of the money pool this listing sits in. */
  demand: number;
  /** 0-100. Rate of change — is the pool growing right now? */
  momentum: number;
  /** 0-100. How hard it is to outrank the incumbents. Higher = harder. */
  competition: number;
  /** 0-100. How much room the incumbent leaves through sloppy execution. */
  competitiveGap: number;
  /** 0-100. Revenue per unit of effort. */
  monetization: number;
  /** 0-100. Craft quality of *this* listing (title/tag/image/desc usage). */
  executionQuality: number;
  /** 0-100. Weighted blend — the number the batch planner ranks on. */
  opportunity: number;
  /** How much of the score rests on real data vs. defaults. 0-1. */
  confidence: number;
  /** Human-readable drivers, strongest first. */
  rationale: string[];
}

export interface ScoredListing {
  listing: CompetitorListing;
  scores: ScoreBreakdown;
  /** Execution weaknesses we can exploit, strongest first. */
  weaknesses: ListingWeakness[];
}

export interface ListingWeakness {
  code: WeaknessCode;
  severity: 'low' | 'medium' | 'high';
  detail: string;
  /** What our generated listing should do instead. */
  exploit: string;
}

export type WeaknessCode =
  | 'TITLE_UNDERUSED'
  | 'TITLE_KEYWORD_STUFFED'
  | 'TAG_SLOTS_UNUSED'
  | 'TAG_SINGLE_WORD_HEAVY'
  | 'IMAGES_UNDERUSED'
  | 'DESCRIPTION_THIN'
  | 'DESCRIPTION_UNSTRUCTURED'
  | 'NO_PERSONALIZATION'
  | 'WEAK_SOCIAL_PROOF'
  | 'RATING_BELOW_PAR'
  | 'PRICE_ABOVE_BAND'
  | 'NEW_SHOP';

/** ─────────────────────────── Tag economics ─────────────────────────────── */

export type TagClass =
  | 'head-term'
  | 'mid-tail'
  | 'long-tail-gold'
  | 'saturated'
  | 'dead-weight';

export interface TagIntel {
  tag: string;
  /** Monthly broad-match search volume, when known. */
  volume: number | null;
  /** How many corpus listings use this tag. Proxy for direct competition. */
  corpusFrequency: number;
  /** corpusFrequency / corpusSize. */
  corpusShare: number;
  /** Mean opportunity score of listings using this tag. */
  meanOpportunity: number;
  /** Mean estimated monthly sales of listings using this tag. */
  meanEstimatedSales: number;
  /** 0-100. Volume earned per unit of competition. The ranking metric. */
  efficiency: number;
  tagClass: TagClass;
  wordCount: number;
  /** True when the tag fits Etsy's 20-character ceiling. */
  etsyLegal: boolean;
  /** Present in competitor titles/descriptions but never in their tag lists. */
  untappedInTags: boolean;
}

export interface KeyphraseIntel {
  phrase: string;
  /** Occurrences across competitor titles. */
  titleFrequency: number;
  /** Occurrences across competitor descriptions. */
  bodyFrequency: number;
  /** Frequency weighted by the performance of the listings that use it. */
  performanceWeight: number;
  wordCount: number;
  volume: number | null;
}

/** ─────────────────────────── Corpus analysis ───────────────────────────── */

export interface PriceBand {
  count: number;
  min: number;
  p25: number;
  median: number;
  p75: number;
  max: number;
  mean: number;
  /** Price that maximises (estimated demand x margin) across the corpus. */
  recommended: number;
  /** Anchor "compare at" price to display alongside `recommended`. */
  recommendedCompareAt: number;
  reasoning: string;
}

export interface DescriptionPattern {
  /** Normalised section heading, e.g. "WHAT YOU'LL RECEIVE". */
  heading: string;
  /** Share of corpus descriptions containing it, 0-1. */
  prevalence: number;
  /** Representative raw headings observed. */
  examples: string[];
}

export interface NicheCluster {
  id: string;
  label: string;
  /** Tokens that define the cluster. */
  signature: string[];
  listingIds: string[];
  size: number;
  meanOpportunity: number;
  meanDemand: number;
  totalEstimatedMonthlyRevenue: number;
  priceBand: PriceBand;
  topTags: string[];
}

export interface CorpusReport {
  corpusSize: number;
  digitalShare: number;
  generatedAt: string;

  scored: ScoredListing[];
  tags: TagIntel[];
  keyphrases: KeyphraseIntel[];
  priceBand: PriceBand;
  descriptionPatterns: DescriptionPattern[];
  clusters: NicheCluster[];

  benchmarks: CorpusBenchmarks;
  /** Cross-corpus observations worth acting on. */
  insights: string[];
  /** Fields that were missing often enough to weaken conclusions. */
  dataGaps: string[];
}

export interface CorpusBenchmarks {
  medianTitleLength: number;
  medianTagCount: number;
  medianImageCount: number;
  medianDescriptionLength: number;
  medianFavorites: number;
  medianEstimatedSales: number;
  medianRating: number;
  starSellerShare: number;
  personalizableShare: number;
  onSaleShare: number;
  /** Title length of the top-quartile performers specifically. */
  topQuartileTitleLength: number;
  topQuartileImageCount: number;
}

/** ─────────────────────────── SEO output ────────────────────────────────── */

export interface SeoPack {
  title: string;
  titleLength: number;
  /** Primary keyphrase, front-loaded into the title. */
  primaryKeyphrase: string;
  secondaryKeyphrases: string[];
  tags: string[];
  /** Why each tag earned its slot. */
  tagRationale: Array<{ tag: string; tagClass: TagClass; reason: string }>;
  materials: string[];
  description: string;
  /** First 160 chars — what Google shows. */
  metaSnippet: string;
  /** Etsy-conformance result for the whole pack. */
  validation: ValidationResult;
  /** Aggregate monthly search volume addressed by the tag set. */
  addressedSearchVolume: number;
}

/** ─────────────────────────── Blueprint / planning ──────────────────────── */

export interface ProductBrief {
  /** Free-text intent, e.g. "2026 minimalist calendar, watercolour florals". */
  prompt: string;
  /** Optional explicit niche to target; otherwise inferred from the corpus. */
  niche?: string;
  /** Visual style directive applied to image generation. */
  style?: string;
  audience?: string;
  /** Force a price instead of using the corpus recommendation. */
  priceOverride?: number;
}

export interface ImageSpec {
  role: 'hero' | 'mockup' | 'detail' | 'variant' | 'instructions';
  slot: number;
  prompt: string;
  size: '1024x1024' | '1536x1024' | '1024x1536';
  quality: 'low' | 'medium' | 'high';
  background: 'transparent' | 'opaque' | 'auto';
  /** Text that must render legibly in the image, if any. */
  overlayText?: string;
}

export interface CanvaAutofillSpec {
  brandTemplateId: string;
  /** Canva Autofill dataset: field name -> typed value. */
  data: Record<string, CanvaAutofillField>;
  exportFormat: 'pdf' | 'png' | 'jpg';
  pages?: number[];
}

export type CanvaAutofillField =
  | { type: 'text'; text: string }
  | { type: 'image'; asset_id: string }
  | { type: 'chart'; chart_data: unknown };

/**
 * What the buyer actually downloads.
 *
 * Present on catalogue-driven blueprints. This is what lets the pipeline produce
 * a sellable file with no external API call at all — the difference between ten
 * products and hundreds.
 */
export interface DeliverableSpec {
  productType: string;
  themeId: string;
  orientation: 'portrait' | 'landscape';
  /** Null for undated products. */
  year: number | null;
  /** Optional shop name rendered in the page footer. */
  footerText?: string;
}

export interface ProductBlueprint {
  /** Deterministic id derived from the brief + cluster, for idempotency. */
  blueprintId: string;
  /** Set when the blueprint came from catalogue expansion. */
  deliverable?: DeliverableSpec;
  brief: ProductBrief;
  clusterId: string | null;
  clusterLabel: string | null;
  seo: SeoPack;
  price: number;
  compareAtPrice: number;
  currency: string;
  images: ImageSpec[];
  canva: Omit<CanvaAutofillSpec, 'data'> & {
    /** Text fields resolved now; image asset ids filled after upload. */
    textData: Record<string, string>;
    imageFields: string[];
  };
  etsy: EtsyListingDraft;
  /** Opportunity score inherited from the cluster this targets. */
  projectedOpportunity: number;
  /** Competitors this blueprint is explicitly designed to beat. */
  targets: Array<{ listingId: string; title: string; reason: string }>;
}

export interface BatchPlan {
  requestedCount: number
  plannedCount: number;
  blueprints: ProductBlueprint[];
  /** Cluster -> how many slots it received and why. */
  allocation: Array<{
    clusterId: string;
    clusterLabel: string;
    slots: number;
    reason: string;
  }>;
  warnings: string[];
  corpusReport: CorpusReport;
}

/** ─────────────────────────── Etsy draft + validation ───────────────────── */

export interface EtsyListingDraft {
  quantity: number;
  title: string;
  description: string;
  price: number;
  who_made: 'i_did' | 'someone_else' | 'collective';
  when_made: string;
  taxonomy_id: number;
  listing_type: 'physical' | 'download' | 'both';
  /** Etsy expects `is_digital` alongside `listing_type: 'download'`. */
  is_digital: boolean;
  is_personalizable: boolean;
  personalization_is_required: boolean;
  personalization_instructions?: string;
  personalization_char_count_max?: number;
  tags: string[];
  materials: string[];
  state: 'draft' | 'active';
  shop_section_id?: number;
  should_auto_renew: boolean;
}

export interface ValidationIssue {
  field: string;
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

/** ─────────────────────────── Vision analysis ───────────────────────────── */

export interface VisualPattern {
  /** e.g. "flat-lay mockup on wood desk". */
  pattern: string;
  prevalence: number;
  /** Mean opportunity score of listings exhibiting it. */
  meanOpportunity: number;
}

export interface ImageAnalysis {
  listingId: string;
  imageUrl: string;
  localPath?: string;
  width?: number;
  height?: number;
  bytes?: number;
  /** Model-produced structured read of the image. */
  composition?: string;
  typography?: string;
  palette?: string[];
  mockupStyle?: string;
  textOverlay?: string;
  /** Concrete, actionable notes for our own hero image. */
  takeaways?: string[];
  /** 0-100 model judgement of thumbnail stopping power. */
  scrollStopScore?: number;
  error?: string;
}

export interface VisualReport {
  analyzed: ImageAnalysis[];
  patterns: VisualPattern[];
  /** Distilled art direction for the image-generation stage. */
  artDirection: string;
  recommendedPalette: string[];
  failures: Array<{ listingId: string; reason: string }>;
}

/** ─────────────────────────── Pipeline ──────────────────────────────────── */

export type PipelineStage =
  | 'ingest'
  | 'research'
  | 'vision'
  | 'blueprint'
  /** Local, free, vector PDF generation. Replaced Canva as the critical path. */
  | 'render'
  | 'imagegen'
  | 'canva'
  | 'copy'
  | 'assemble'
  | 'publish';

export type StageStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'blocked';

export interface StageResult<T = unknown> {
  stage: PipelineStage;
  status: StageStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  attempt: number;
  output?: T;
  error?: { message: string; code?: string; retryable: boolean };
  /** Why a stage was blocked, e.g. "OPENAI_API_KEY not configured". */
  blockedReason?: string;
}
