/**
 * Tag portfolio construction.
 *
 * Etsy gives you exactly 13 tag slots and they are the highest-leverage 13
 * fields in the whole listing. Filling all 13 with head terms is the classic
 * beginner error: you compete with 8M-result queries and appear nowhere.
 * Filling all 13 with ultra-niche phrases gets you ranked first for queries
 * nobody types.
 *
 * So we allocate the slots as a portfolio with explicit quotas — a few broad
 * terms for ceiling, a core of mid-tail, a heavy weighting to long-tail where a
 * new listing can actually rank on day one, and reserved slots for phrases
 * competitors use in copy but never tagged.
 */

import type { TagClass, TagIntel } from '../types.ts';
import { clamp, round } from '../util/stats.ts';
import { ngrams, sanitizeTag, stemPhrase } from '../util/text.ts';
import { ETSY_LIMITS } from '../etsy/constraints.ts';
import { relevance, type RelevanceModel } from './relevance.ts';

export interface TagQuota {
  broad: number;
  midTail: number;
  longTail: number;
  untapped: number;
}

/** Sums to less than 13; the remainder is filled by raw score. */
export const DEFAULT_TAG_QUOTA: TagQuota = {
  broad: 2,
  midTail: 4,
  longTail: 4,
  untapped: 2,
};

export interface TagCandidate extends TagIntel {
  relevance: number;
  /** 0-100 blend of efficiency and on-brief relevance. */
  combined: number;
  source: 'corpus' | 'brief';
}

/** Minimum share of a phrase that must be on-brief to be considered at all. */
export const MIN_TAG_RELEVANCE = 0.3;

export function buildTagCandidates(
  corpusTags: TagIntel[],
  model: RelevanceModel,
  /** Mined independently — see the note on `buildPhraseCandidates`. */
  seeds: string[],
): TagCandidate[] {
  const byKey = new Map<string, TagCandidate>();

  const consider = (intel: TagIntel, source: 'corpus' | 'brief') => {
    if (!intel.etsyLegal) return;
    const rel = relevance(intel.tag, model);
    if (rel < MIN_TAG_RELEVANCE) return;
    const combined = clamp(0.5 * intel.efficiency + 0.5 * rel * 100);
    const key = stemPhrase(intel.tag) || intel.tag;
    const existing = byKey.get(key);
    if (existing && existing.combined >= combined) return;
    byKey.set(key, { ...intel, relevance: round(rel, 3), combined: round(combined, 1), source });
  };

  for (const t of corpusTags) consider(t, 'corpus');

  // The brief itself is a tag source: it may describe an angle no competitor
  // has taken yet, which is precisely the differentiation we want.
  const briefPhrases = new Set<string>();
  for (const seed of seeds) {
    for (const phrase of ngrams(seed, 2, 3)) briefPhrases.add(phrase);
  }
  for (const phrase of briefPhrases) {
    const tag = sanitizeTag(phrase);
    if (!tag || !tag.includes(' ')) continue;
    consider(
      {
        tag,
        volume: null,
        corpusFrequency: 0,
        corpusShare: 0,
        meanOpportunity: 0,
        meanEstimatedSales: 0,
        // No corpus contestation at all, so treat as a strong long-tail play.
        efficiency: 68,
        tagClass: 'long-tail-gold',
        wordCount: tag.split(' ').length,
        etsyLegal: true,
        untappedInTags: true,
      },
      'brief',
    );
  }

  return [...byKey.values()].sort((a, b) => b.combined - a.combined);
}

function reasonFor(c: TagCandidate): string {
  const vol = c.volume === null ? 'volume unknown' : `${c.volume.toLocaleString('en-US')}/mo`;
  switch (c.tagClass) {
    case 'head-term':
      return `Ceiling term (${vol}). One or two of these keep you visible in the broadest query; more would be unwinnable.`;
    case 'mid-tail':
      return `Mid-tail core (${vol}), used by ${c.corpusFrequency} corpus listing(s) — realistic to rank with a well-built listing.`;
    case 'long-tail-gold':
      return c.source === 'brief'
        ? `Differentiator drawn from your brief; no competitor in the corpus tags it.`
        : `Long-tail opening (${vol}) with only ${Math.round(c.corpusShare * 100)}% corpus contestation — day-one ranking potential.`;
    case 'saturated':
      return `Saturated (${vol}); every competitor owns it. Kept only for category relevance.`;
    case 'dead-weight':
      return `Low volume (${vol}), but highly specific — cheap incremental reach.`;
  }
}

export interface TagSelection {
  tags: string[];
  rationale: Array<{ tag: string; tagClass: TagClass; reason: string }>;
  /** Candidates that were considered but lost, for UI transparency. */
  runnersUp: TagCandidate[];
}

export function selectTags(
  candidates: TagCandidate[],
  opts: {
    /** Forced into slot 1 — normally the title's primary keyphrase. */
    mustInclude?: string[];
    quota?: TagQuota;
  } = {},
): TagSelection {
  const quota = opts.quota ?? DEFAULT_TAG_QUOTA;
  const chosen: TagCandidate[] = [];
  const usedKeys = new Set<string>();

  const take = (c: TagCandidate): boolean => {
    if (chosen.length >= ETSY_LIMITS.TAGS_MAX) return false;
    const key = stemPhrase(c.tag) || c.tag;
    if (usedKeys.has(key)) return false;
    usedKeys.add(key);
    chosen.push(c);
    return true;
  };

  // 0. Forced inclusions (primary keyphrase must be tagged, not just titled).
  for (const raw of opts.mustInclude ?? []) {
    const tag = sanitizeTag(raw);
    if (!tag) continue;
    const key = stemPhrase(tag) || tag;
    const match = candidates.find((c) => (stemPhrase(c.tag) || c.tag) === key);
    take(
      match ?? {
        tag,
        volume: null,
        corpusFrequency: 0,
        corpusShare: 0,
        meanOpportunity: 0,
        meanEstimatedSales: 0,
        efficiency: 70,
        tagClass: 'long-tail-gold',
        wordCount: tag.split(' ').length,
        etsyLegal: tag.length <= ETSY_LIMITS.TAG_CHARS_MAX,
        untappedInTags: true,
        relevance: 1,
        combined: 85,
        source: 'brief',
      },
    );
  }

  const pool = (pred: (c: TagCandidate) => boolean) =>
    candidates.filter((c) => pred(c) && !usedKeys.has(stemPhrase(c.tag) || c.tag));

  const isBroad = (c: TagCandidate) => c.tagClass === 'head-term' || c.tagClass === 'saturated';

  // Forced inclusions already consumed slots, and they count against the
  // quotas. Without this, a head-term primary keyphrase plus quota.broad = 2
  // ships three unwinnable ceiling terms.
  const alreadyTaken = {
    broad: chosen.filter(isBroad).length,
    midTail: chosen.filter((c) => c.tagClass === 'mid-tail').length,
    longTail: chosen.filter((c) => c.tagClass === 'long-tail-gold').length,
    untapped: chosen.filter((c) => c.untappedInTags).length,
  };
  const remainingQuota = (bucket: keyof TagQuota, taken: number) =>
    Math.max(0, quota[bucket] - taken);

  // 1. Broad ceiling terms.
  for (const c of pool(isBroad).slice(0, remainingQuota('broad', alreadyTaken.broad))) take(c);
  // 2. Mid-tail core.
  for (const c of pool((x) => x.tagClass === 'mid-tail').slice(0, remainingQuota('midTail', alreadyTaken.midTail))) take(c);
  // 3. Long-tail where a new listing actually ranks.
  for (const c of pool((x) => x.tagClass === 'long-tail-gold').slice(0, remainingQuota('longTail', alreadyTaken.longTail))) take(c);
  // 4. Phrases competitors never tagged.
  for (const c of pool((x) => x.untappedInTags).slice(0, remainingQuota('untapped', alreadyTaken.untapped))) take(c);
  // 5. Fill any remaining slots purely on merit.
  for (const c of pool(() => true)) {
    if (chosen.length >= ETSY_LIMITS.TAGS_MAX) break;
    take(c);
  }

  const chosenKeys = new Set(chosen.map((c) => stemPhrase(c.tag) || c.tag));

  return {
    tags: chosen.map((c) => c.tag),
    rationale: chosen.map((c) => ({ tag: c.tag, tagClass: c.tagClass, reason: reasonFor(c) })),
    runnersUp: candidates
      .filter((c) => !chosenKeys.has(stemPhrase(c.tag) || c.tag))
      .slice(0, 15),
  };
}

/**
 * Etsy indexes `materials` as keywords. For a digital product there are no real
 * materials, so the field becomes 13 free keyword slots — we fill it with
 * format/delivery language that would waste a precious tag slot.
 */
export function buildMaterials(
  candidates: TagCandidate[],
  chosenTags: string[],
  extras: string[] = [],
): string[] {
  const used = new Set(chosenTags.map((t) => stemPhrase(t) || t));
  const out: string[] = [];
  const push = (v: string) => {
    const key = stemPhrase(v) || v;
    if (!v || used.has(key) || out.length >= ETSY_LIMITS.MATERIALS_MAX) return;
    used.add(key);
    out.push(v);
  };

  for (const e of extras) push(e);
  for (const c of candidates) push(c.tag);
  return out;
}
