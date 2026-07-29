/**
 * Ties title, tags, materials and description into a single validated SeoPack.
 *
 * The whole pack is validated against Etsy's constraints here, before any
 * network call and before the LLM stage runs. If validation fails at this
 * point it is a bug in our generator, not a transient API problem — which is
 * exactly the distinction that makes the pipeline debuggable.
 */

import type {
  CorpusReport,
  NicheCluster,
  ProductBrief,
  SeoPack,
} from '../types.ts';
import { round } from '../util/stats.ts';
import { addressedVolume } from '../intelligence/tags.ts';
import {
  ETSY_LIMITS,
  sanitizeMaterials,
  sanitizeTags,
  validateListingDraft,
} from '../etsy/constraints.ts';
import { buildRelevanceModel } from './relevance.ts';
import { buildPhraseCandidates, buildTitle } from './title.ts';
import { buildMaterials, buildTagCandidates, selectTags, type TagQuota } from './tags.ts';
import { buildDescription, mineBullets } from './description.ts';

export interface SynthesizeOptions {
  brief: ProductBrief;
  corpus: CorpusReport;
  cluster?: NicheCluster | null;
  price?: number;
  compareAtPrice?: number;
  currency?: string;
  isPersonalizable?: boolean;
  tagQuota?: TagQuota;
}

/** Extra keyword slots for the `materials` field on a digital listing. */
const DIGITAL_MATERIAL_SEEDS = [
  'canva template',
  'editable pdf',
  'instant download',
  'printable file',
  'digital download',
  'high resolution png',
  'us letter and a4',
];

export function synthesizeSeo(opts: SynthesizeOptions): SeoPack {
  const { brief, corpus } = opts;
  const cluster = opts.cluster ?? corpus.clusters[0] ?? null;
  const currency = opts.currency ?? 'USD';
  const price = opts.price ?? cluster?.priceBand.recommended ?? corpus.priceBand.recommended;
  const compareAtPrice =
    opts.compareAtPrice ?? cluster?.priceBand.recommendedCompareAt ?? corpus.priceBand.recommendedCompareAt;
  const isPersonalizable = opts.isPersonalizable ?? true;

  const model = buildRelevanceModel(brief, cluster);

  // The style angle is genuine sellable copy — "minimalist calendar" and "boho
  // calendar" are different products to a shopper — so it seeds phrase mining
  // alongside the prompt. This is also what differentiates two blueprints drawn
  // from the same niche. Seeds stay separate so no n-gram spans the join.
  const seeds = [brief.prompt, brief.style]
    .map((s) => s?.trim())
    .filter((s): s is string => !!s);
  // A style-qualified product phrase ("minimalist calendar") is the single most
  // valuable differentiator, and it exists in neither seed alone.
  if (brief.style && model.coreNoun) {
    seeds.push(`${brief.style} ${model.coreNoun}`);
  }

  // ── Title ────────────────────────────────────────────────────────────────
  const phraseCandidates = buildPhraseCandidates(corpus.keyphrases, model, seeds);
  const titleBuild = buildTitle(phraseCandidates, model, brief.prompt);

  // ── Tags ─────────────────────────────────────────────────────────────────
  const tagCandidates = buildTagCandidates(corpus.tags, model, seeds);
  const tagSelection = selectTags(tagCandidates, {
    mustInclude: [titleBuild.primaryKeyphrase],
    quota: opts.tagQuota,
  });
  const tags = sanitizeTags(tagSelection.tags);

  // ── Materials (free extra keyword slots on a digital listing) ────────────
  const materials = sanitizeMaterials(
    buildMaterials(tagSelection.runnersUp, tags, DIGITAL_MATERIAL_SEEDS),
  );

  // ── Description ──────────────────────────────────────────────────────────
  const minedBullets = mineBullets(corpus.scored.map((s) => s.listing));
  const descBuild = buildDescription({
    title: titleBuild.title,
    primaryKeyphrase: titleBuild.primaryKeyphrase,
    secondaryKeyphrases: titleBuild.secondaryKeyphrases,
    tags,
    patterns: corpus.descriptionPatterns,
    minedBullets,
    brief: { prompt: brief.prompt, audience: brief.audience, style: brief.style },
    price,
    compareAtPrice,
    currency,
    isPersonalizable,
  });

  // ── Validate the whole pack as a real Etsy draft ─────────────────────────
  const validation = validateListingDraft({
    quantity: ETSY_LIMITS.QUANTITY_MAX,
    title: titleBuild.title,
    description: descBuild.description,
    price,
    who_made: 'i_did',
    when_made: '2020_2026',
    taxonomy_id: 1249,
    listing_type: 'download',
    is_digital: true,
    is_personalizable: isPersonalizable,
    personalization_is_required: false,
    personalization_instructions: isPersonalizable
      ? 'Tell me any wording you would like pre-filled (name, dates, school or business name). Leave blank to edit it yourself in Canva.'
      : undefined,
    tags,
    materials,
    state: 'draft',
    should_auto_renew: true,
  });

  return {
    title: titleBuild.title,
    titleLength: titleBuild.title.length,
    primaryKeyphrase: titleBuild.primaryKeyphrase,
    secondaryKeyphrases: titleBuild.secondaryKeyphrases,
    tags,
    tagRationale: tagSelection.rationale.filter((r) => tags.includes(r.tag)),
    materials,
    description: descBuild.description,
    metaSnippet: descBuild.metaSnippet,
    validation,
    addressedSearchVolume: round(addressedVolume(tags, corpus.tags), 0),
  };
}
