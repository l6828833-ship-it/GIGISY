/**
 * Brief-relevance scoring.
 *
 * The corpus tells us what *ranks*; the brief tells us what we are actually
 * selling. A tag can be a beautiful long-tail opening and still be wrong — a
 * "school year calendar" tag on a watercolour wall calendar earns clicks that
 * bounce, which Etsy punishes harder than never ranking at all.
 *
 * So every candidate phrase is scored on two axes and only the intersection
 * survives.
 */

import type { NicheCluster, ProductBrief } from '../types.ts';
import { clamp } from '../util/stats.ts';
import { contentTokens, stem } from '../util/text.ts';
import { PRODUCT_NOUNS } from '../util/vocab.ts';

export interface RelevanceModel {
  /** stemmed token -> importance weight. */
  weights: Map<string, number>;
  /** The dominant product noun, e.g. "calendar". Must appear in the title. */
  coreNoun: string | null;
  briefTokens: string[];
}

export function buildRelevanceModel(
  brief: ProductBrief,
  cluster?: NicheCluster | null,
): RelevanceModel {
  const weights = new Map<string, number>();
  const add = (tokens: string[], weight: number) => {
    for (const t of tokens) {
      const key = stem(t);
      weights.set(key, Math.max(weights.get(key) ?? 0, weight));
    }
  };

  const briefTokens = contentTokens(
    [brief.prompt, brief.niche ?? '', brief.style ?? '', brief.audience ?? ''].join(' '),
  );

  // The brief is authoritative.
  add(contentTokens(brief.prompt), 1);
  add(contentTokens(brief.niche ?? ''), 0.9);
  add(contentTokens(brief.audience ?? ''), 0.7);
  add(contentTokens(brief.style ?? ''), 0.6);
  // The cluster supplies proven adjacent language.
  if (cluster) add(cluster.signature, 0.55);

  let coreNoun: string | null = null;
  const stemmedBrief = briefTokens.map(stem);
  for (const noun of PRODUCT_NOUNS) {
    if (stemmedBrief.includes(stem(noun))) { coreNoun = noun; break; }
  }
  if (!coreNoun && cluster) {
    for (const noun of PRODUCT_NOUNS) {
      if (cluster.signature.includes(stem(noun))) { coreNoun = noun; break; }
    }
  }

  return { weights, coreNoun, briefTokens };
}

/**
 * 0-1. The share of a candidate phrase's tokens that are on-brief, weighted by
 * importance. Dividing by the candidate's own length is deliberate: it punishes
 * phrases padded with off-topic words ("school year calendar" scores poorly
 * against a watercolour-calendar brief) rather than rewarding them for merely
 * containing the core noun.
 */
export function relevance(phrase: string, model: RelevanceModel): number {
  const tokens = contentTokens(phrase);
  if (tokens.length === 0) return 0;
  let matched = 0;
  for (const t of tokens) {
    matched += model.weights.get(stem(t)) ?? 0;
  }
  return clamp(matched / tokens.length, 0, 1);
}

/** True when the phrase mentions the product category at all. */
export function mentionsCoreNoun(phrase: string, model: RelevanceModel): boolean {
  if (!model.coreNoun) return true;
  return contentTokens(phrase).map(stem).includes(stem(model.coreNoun));
}
