/**
 * @artisan-forge/core — public surface.
 *
 * Deliberately dependency-free. Everything here is pure computation over plain
 * objects, which means the whole intelligence layer can be unit-tested, run in
 * a CLI, executed in a worker, or imported into the Next.js app without
 * dragging a database, queue or HTTP client along with it.
 */

export * from './types.ts';

// Etsy platform rules
export {
  ETSY_LIMITS,
  WHEN_MADE_VALUES,
  sanitizeTitle,
  sanitizeTags,
  sanitizeMaterials,
  validateListingDraft,
} from './etsy/constraints.ts';

// Market intelligence
export {
  DEFAULT_SATURATION,
  OPPORTUNITY_WEIGHTS,
  assessAge,
  descriptionIsStructured,
  detectWeaknesses,
  scoreListing,
  tagVolumeMass,
  type AgeAssessment,
  type SaturationPoints,
  type ScoringContext,
} from './intelligence/scoring.ts';

export {
  VOLUME_BANDS,
  addressedVolume,
  analyzeKeyphrases,
  analyzeTags,
  findTagGaps,
  keepMaximalPhrases,
  topTagsByFrequency,
  winnability,
} from './intelligence/tags.ts';

export {
  analyzeCorpus,
  analyzeDescriptionPatterns,
  buildBenchmarks,
  buildPriceBand,
  charmPrice,
  clusterListings,
  deriveSaturation,
  formatVolume,
} from './intelligence/corpus.ts';

// SEO synthesis
export {
  buildRelevanceModel,
  mentionsCoreNoun,
  relevance,
  type RelevanceModel,
} from './seo/relevance.ts';

export {
  MIN_TITLE_PHRASE_RELEVANCE,
  buildPhraseCandidates,
  buildTitle,
  type PhraseCandidate,
  type TitleBuild,
} from './seo/title.ts';

export {
  DEFAULT_TAG_QUOTA,
  MIN_TAG_RELEVANCE,
  buildMaterials,
  buildTagCandidates,
  selectTags,
  type TagCandidate,
  type TagQuota,
  type TagSelection,
} from './seo/tags.ts';

export {
  buildDescription,
  frontLoadDensity,
  mineBullets,
  type DescriptionBuild,
  type DescriptionInput,
} from './seo/description.ts';

export { synthesizeSeo, type SynthesizeOptions } from './seo/synthesize.ts';

// Catalogue expansion, scheduling and economics
export {
  disambiguateTitles,
  estimateCost,
  estimateRateLimits,
  expandCatalog,
  scheduleCatalog,
  type CatalogAxes,
  type CatalogFile,
  type CatalogResult,
  type CatalogSku,
  type CostModel,
  type CostModelInput,
  type ProductTypeSpec,
  type RateLimitModel,
  type Schedule,
  type ScheduleOptions,
  type ScheduledDay,
  type ThemeSpec,
  type TitleAssignment,
} from './catalog.ts';

// Blueprints + batch planning
export {
  CANVA_IMAGE_FIELDS,
  CANVA_TEXT_FIELDS,
  buildBlueprint,
  buildEtsyDraft,
  deriveStyleAngles,
  detectStyleFromText,
  planBatch,
  planCanva,
  planImages,
  resolveCanvaAutofill,
  type BatchPlanOptions,
  type BlueprintOptions,
  type EtsyDraftOptions,
  type ImagePlanContext,
} from './blueprint.ts';

// Utilities worth sharing across packages
export {
  contentTokens,
  extractHeadings,
  ngrams,
  normalizeScrapedText,
  sanitizeTag,
  similarity,
  stem,
  stemPhrase,
  stripEmoji,
  titleCaseWords,
  tokenize,
  trimStopwordEdges,
  truncateAt,
} from './util/text.ts';

export { PRODUCT_NOUNS, STYLE_VOCAB, containsProductNoun } from './util/vocab.ts';

export { clamp, logScore, median, percentile, rangeScore, round } from './util/stats.ts';
