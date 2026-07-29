/**
 * Tag + keyphrase economics.
 *
 * The scrape gives us two independent signals per tag: an external monthly
 * search volume, and how many corpus listings occupy that tag. Volume alone is
 * a trap — "monthly planner 2026" at 28M volume is unwinnable for a new shop.
 * What matters is *reach earned per unit of contestation*, which is what
 * `efficiency` measures.
 *
 * We also mine competitor titles and descriptions for phrases that appear in
 * their copy but in nobody's tag list. Those are free slots: proven-relevant
 * language that no competitor is actually bidding on.
 */

import type {
  CompetitorListing,
  KeyphraseIntel,
  ScoredListing,
  TagClass,
  TagIntel,
} from '../types.ts';
import { clamp, isNum, logScore, mean, num, round } from '../util/stats.ts';
import {
  contentTokens,
  ngrams,
  normalizeScrapedText,
  sanitizeTag,
  stemPhrase,
  tokenize,
} from '../util/text.ts';
import { containsProductNoun } from '../util/vocab.ts';
import { ETSY_LIMITS } from '../etsy/constraints.ts';

/** Volume thresholds (monthly broad-match) used to classify a tag. */
export const VOLUME_BANDS = {
  HEAD: 10_000_000,
  MID: 2_000_000,
  LONG_TAIL_FLOOR: 20_000,
  /**
   * Above this, a new listing realistically cannot rank on page one no matter
   * how well built it is. Volume past this point is decoration.
   */
  UNWINNABLE: 20_000_000,
  /** Below this, volume is good but the query is winnable outright. */
  WINNABLE_CEILING: 1_000_000,
} as const;

/**
 * A tag is only "saturated" if several listings actually contest it. Without
 * the absolute-count floor, a 2-listing corpus marks every tag on either
 * listing as saturated at 50% share — which is a sampling artifact, not a
 * market fact.
 */
const SATURATION_MIN_LISTINGS = 3;

function classify(
  volume: number | null,
  corpusShare: number,
  corpusFrequency: number,
  wordCount: number,
): TagClass {
  if (volume === null) {
    // No volume data: judge on specificity alone.
    return wordCount >= 2 ? 'long-tail-gold' : 'mid-tail';
  }
  if (
    corpusFrequency >= SATURATION_MIN_LISTINGS &&
    corpusShare >= 0.5 &&
    volume >= VOLUME_BANDS.MID
  ) {
    return 'saturated';
  }
  if (volume >= VOLUME_BANDS.HEAD) return 'head-term';
  if (volume >= VOLUME_BANDS.MID) return 'mid-tail';
  if (volume >= VOLUME_BANDS.LONG_TAIL_FLOOR) return 'long-tail-gold';
  return 'dead-weight';
}

/**
 * 0-1 estimate of whether a new listing can actually rank for this volume.
 *
 * Raw volume is an inverted-U signal, not a monotonic one: a 28M-volume query
 * is *worse* than a 900k-volume query for a shop with no authority, because the
 * first page belongs permanently to established sellers. Scoring reach linearly
 * on volume ranks unwinnable head terms first, which is exactly backwards.
 */
export function winnability(volume: number | null): number {
  if (volume === null) return 0.8;
  if (volume <= VOLUME_BANDS.WINNABLE_CEILING) return 1;
  if (volume >= VOLUME_BANDS.UNWINNABLE) return 0.05;
  const lo = Math.log10(VOLUME_BANDS.WINNABLE_CEILING);
  const hi = Math.log10(VOLUME_BANDS.UNWINNABLE);
  const v = Math.log10(volume);
  return clamp(1 - (v - lo) / (hi - lo), 0.05, 1);
}

/**
 * Builds the tag universe: every tag any competitor uses, plus high-value
 * phrases mined from their copy that nobody has tagged.
 */
export function analyzeTags(scored: ScoredListing[]): TagIntel[] {
  const corpusSize = Math.max(1, scored.length);

  // Volume lookup merged across all listings that reported one.
  const volumeIndex = new Map<string, number>();
  for (const { listing } of scored) {
    for (const [tag, vol] of Object.entries(listing.tagVolumes ?? {})) {
      if (!isNum(vol)) continue;
      const key = tag.toLowerCase().trim();
      volumeIndex.set(key, Math.max(volumeIndex.get(key) ?? 0, vol));
    }
  }

  interface Acc {
    tag: string;
    frequency: number;
    opportunities: number[];
    sales: number[];
    fromTagList: boolean;
  }
  const acc = new Map<string, Acc>();
  const upsert = (raw: string, fromTagList: boolean): Acc | null => {
    const tag = sanitizeTag(raw);
    if (!tag) return null;
    const key = stemPhrase(tag) || tag;
    let entry = acc.get(key);
    if (!entry) {
      entry = { tag, frequency: 0, opportunities: [], sales: [], fromTagList };
      acc.set(key, entry);
    }
    // A real tag always wins the display form over a mined phrase.
    if (fromTagList && !entry.fromTagList) {
      entry.tag = tag;
      entry.fromTagList = true;
    }
    return entry;
  };

  // 1. Tags actually in use.
  for (const { listing, scores } of scored) {
    const seenThisListing = new Set<string>();
    for (const raw of listing.tags ?? []) {
      const entry = upsert(raw, true);
      if (!entry) continue;
      const key = stemPhrase(entry.tag) || entry.tag;
      if (seenThisListing.has(key)) continue;
      seenThisListing.add(key);
      entry.frequency += 1;
      entry.opportunities.push(scores.opportunity);
      entry.sales.push(num(listing.ehuntEstimatedSales, 0));
    }
  }

  // 2. Phrases mined from titles — proven relevant, possibly untagged.
  const titlePhraseCount = new Map<string, { phrase: string; n: number }>();
  for (const { listing } of scored) {
    for (const phrase of new Set(ngrams(listing.title ?? '', 2, 3))) {
      const key = stemPhrase(phrase) || phrase;
      const cur = titlePhraseCount.get(key);
      titlePhraseCount.set(key, { phrase, n: (cur?.n ?? 0) + 1 });
    }
  }
  const minedCandidates: string[] = [];
  for (const [key, { phrase }] of titlePhraseCount) {
    if (acc.has(key)) continue;
    const tag = sanitizeTag(phrase);
    if (!tag || tag.length < 6) continue;
    // Only keep mined phrases that read like a buyer query (>= 2 words)...
    if (!tag.includes(' ')) continue;
    // ...and that name the product. A sliding window over a keyword-stuffed
    // title yields fragments like "sunday start monday" that nobody searches;
    // requiring a product noun ("2026 wall calendar") filters them out.
    if (!containsProductNoun(tokenize(tag))) continue;
    minedCandidates.push(tag);
  }
  // Keep only maximal phrases. A sliding window emits "canva flyer",
  // "canva flyer digital" and "editable canva flyer" from one title; the
  // shorter ones add no distinct query, they just crowd the ranking.
  for (const tag of keepMaximalPhrases(minedCandidates)) upsert(tag, false);

  const out: TagIntel[] = [];
  for (const entry of acc.values()) {
    const volume = volumeIndex.get(entry.tag.toLowerCase()) ?? null;
    const corpusShare = entry.frequency / corpusSize;
    const wordCount = entry.tag.split(/\s+/).length;

    const maxVolume = Math.max(...[...volumeIndex.values(), 1]);
    // An unmeasured phrase gets a conservative reach estimate: it might be a
    // genuine gap, or it might be a phrase nobody searches. We must not let
    // speculation outrank a tag with a real, measured volume.
    const reach = volume === null ? 30 : logScore(volume, maxVolume);
    // Reach you can actually convert, not reach that exists in theory.
    const effectiveReach = reach * (0.2 + 0.8 * winnability(volume));
    const contestation = clamp(corpusShare * 100);
    const specificity = wordCount >= 3 ? 100 : wordCount === 2 ? 72 : 25;
    // Uncertainty discount for phrases with no volume evidence at all.
    const evidenceFactor = volume === null ? 0.85 : 1;

    const efficiency = clamp(
      (0.45 * effectiveReach + 0.3 * (100 - contestation) + 0.25 * specificity) *
        evidenceFactor,
    );

    out.push({
      tag: entry.tag,
      volume,
      corpusFrequency: entry.frequency,
      corpusShare: round(corpusShare, 3),
      meanOpportunity: round(mean(entry.opportunities), 1),
      meanEstimatedSales: round(mean(entry.sales), 1),
      efficiency: round(efficiency, 1),
      tagClass: classify(volume, corpusShare, entry.frequency, wordCount),
      wordCount,
      etsyLegal: entry.tag.length <= ETSY_LIMITS.TAG_CHARS_MAX,
      untappedInTags: !entry.fromTagList,
    });
  }

  return out.sort((a, b) => b.efficiency - a.efficiency);
}

/**
 * Ranks phrases from competitor copy by *performance-weighted* frequency, so a
 * phrase used by one 1,882-sales listing outranks one used by three dead ones.
 */
export function analyzeKeyphrases(scored: ScoredListing[]): KeyphraseIntel[] {
  interface Acc {
    phrase: string;
    titleFrequency: number;
    bodyFrequency: number;
    performanceWeight: number;
  }
  const acc = new Map<string, Acc>();

  const volumeIndex = new Map<string, number>();
  for (const { listing } of scored) {
    for (const [tag, vol] of Object.entries(listing.tagVolumes ?? {})) {
      if (isNum(vol)) volumeIndex.set(tag.toLowerCase().trim(), vol);
    }
  }

  const bump = (
    phrase: string,
    where: 'title' | 'body',
    weight: number,
  ) => {
    const key = stemPhrase(phrase) || phrase;
    if (!key) return;
    let entry = acc.get(key);
    if (!entry) {
      entry = { phrase, titleFrequency: 0, bodyFrequency: 0, performanceWeight: 0 };
      acc.set(key, entry);
    }
    if (where === 'title') entry.titleFrequency += 1;
    else entry.bodyFrequency += 1;
    entry.performanceWeight += weight;
  };

  for (const { listing, scores } of scored) {
    // Titles are the strongest relevance signal a seller emits, so weight them
    // an order of magnitude above body copy.
    const perf = 0.25 + (scores.opportunity / 100) * 0.75;
    for (const phrase of new Set(ngrams(listing.title ?? '', 1, 4))) {
      bump(phrase, 'title', perf * 3);
    }
    if (listing.description) {
      const body = normalizeScrapedText(listing.description).slice(0, 4_000);
      for (const phrase of new Set(ngrams(body, 2, 3))) {
        bump(phrase, 'body', perf);
      }
    }
  }

  return [...acc.values()]
    .filter((e) => {
      const words = e.phrase.split(' ').length;
      // Single tokens are only interesting if they are substantive nouns.
      if (words === 1) return contentTokens(e.phrase).length === 1 && e.titleFrequency > 0;
      return true;
    })
    .map((e) => ({
      phrase: e.phrase,
      titleFrequency: e.titleFrequency,
      bodyFrequency: e.bodyFrequency,
      performanceWeight: round(e.performanceWeight, 2),
      wordCount: e.phrase.split(' ').length,
      volume: volumeIndex.get(e.phrase.toLowerCase()) ?? null,
    }))
    .sort((a, b) => b.performanceWeight - a.performanceWeight);
}

/**
 * Tags used by top-quartile performers that the bottom half never touch.
 * These are the highest-signal additions available: proven at the top of the
 * market, absent from the listings we intend to displace.
 */
export function findTagGaps(
  scored: ScoredListing[],
  tags: TagIntel[],
): TagIntel[] {
  if (scored.length < 2) return tags.filter((t) => t.untappedInTags).slice(0, 20);

  const ranked = [...scored].sort((a, b) => b.scores.opportunity - a.scores.opportunity);
  const cutoff = Math.max(1, Math.ceil(ranked.length / 4));
  const topTags = new Set<string>();
  const restTags = new Set<string>();

  ranked.forEach((s, i) => {
    const bucket = i < cutoff ? topTags : restTags;
    for (const raw of s.listing.tags ?? []) {
      const t = sanitizeTag(raw);
      if (t) bucket.add(stemPhrase(t) || t);
    }
  });

  return tags.filter((t) => {
    const key = stemPhrase(t.tag) || t.tag;
    if (t.untappedInTags) return true;
    return topTags.has(key) && !restTags.has(key);
  });
}

/**
 * Drops phrases that are a contiguous sub-phrase of another phrase in the list.
 * Etsy tags are matched as whole phrases, so "canva flyer" carries no query
 * that "editable canva flyer" does not already reach more specifically.
 */
export function keepMaximalPhrases(phrases: string[]): string[] {
  const unique = [...new Set(phrases)];
  // Longest first so a shorter phrase is always tested against a longer one.
  const sorted = unique.sort((a, b) => b.split(' ').length - a.split(' ').length);
  const kept: string[] = [];
  for (const phrase of sorted) {
    const needle = ` ${phrase} `;
    const covered = kept.some((k) => k !== phrase && ` ${k} `.includes(needle));
    if (!covered) kept.push(phrase);
  }
  return kept;
}

/** Aggregate monthly volume a tag set addresses, ignoring unknowns. */
export function addressedVolume(
  chosen: string[],
  tags: TagIntel[],
): number {
  const index = new Map(tags.map((t) => [stemPhrase(t.tag) || t.tag, t.volume]));
  let total = 0;
  for (const tag of chosen) {
    const v = index.get(stemPhrase(tag) || tag);
    if (isNum(v)) total += v;
  }
  return total;
}

/** Convenience: the corpus's most-used tags, ordered by frequency. */
export function topTagsByFrequency(
  listings: CompetitorListing[],
  limit = 10,
): string[] {
  const counts = new Map<string, { tag: string; n: number }>();
  for (const l of listings) {
    for (const raw of l.tags ?? []) {
      const tag = sanitizeTag(raw);
      if (!tag) continue;
      const key = stemPhrase(tag) || tag;
      const cur = counts.get(key);
      counts.set(key, { tag, n: (cur?.n ?? 0) + 1 });
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.n - a.n)
    .slice(0, limit)
    .map((c) => c.tag);
}
