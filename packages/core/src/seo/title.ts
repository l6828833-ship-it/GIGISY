/**
 * Title construction.
 *
 * Etsy weights the opening of the title most heavily and uses the whole 140
 * characters for long-tail matching. The corpus consistently shows the winning
 * shape: an exact primary keyphrase first, then comma-separated distinct
 * phrases that each introduce new query tokens.
 *
 * Two hard rules keep this out of spam territory:
 *   1. Every appended phrase must contribute at least one *new* token —
 *      otherwise it is pure padding.
 *   2. No token may appear more than twice across the whole title.
 */

import type { KeyphraseIntel } from '../types.ts';
import { clamp, logScore, round } from '../util/stats.ts';
import { contentTokens, ngrams, stem, stemPhrase, titleCaseWords } from '../util/text.ts';
import { ETSY_LIMITS, sanitizeTitle } from '../etsy/constraints.ts';
import { mentionsCoreNoun, relevance, type RelevanceModel } from './relevance.ts';

export interface PhraseCandidate {
  phrase: string;
  score: number;
  relevance: number;
  volume: number | null;
  source: 'corpus' | 'brief';
}

export const MIN_TITLE_PHRASE_RELEVANCE = 0.34;
const MAX_TOKEN_REPEATS = 2;

export function buildPhraseCandidates(
  keyphrases: KeyphraseIntel[],
  model: RelevanceModel,
  /**
   * Seed texts mined independently. They must not be concatenated by the
   * caller: an n-gram window spanning the join of "…floral cover" and
   * "minimalist" invents the phrase "cover minimalist", which nobody searches.
   */
  seeds: string[],
): PhraseCandidate[] {
  const maxWeight = Math.max(1, ...keyphrases.map((k) => k.performanceWeight));
  const maxVolume = Math.max(1, ...keyphrases.map((k) => k.volume ?? 0));
  const byKey = new Map<string, PhraseCandidate>();

  const consider = (
    phrase: string,
    performanceWeight: number,
    volume: number | null,
    source: 'corpus' | 'brief',
  ) => {
    const words = phrase.trim().split(/\s+/).length;
    if (words < 2 || words > 5) return;
    const rel = relevance(phrase, model);
    if (rel < MIN_TITLE_PHRASE_RELEVANCE) return;

    const perfScore = (performanceWeight / maxWeight) * 100;
    const volScore = volume === null ? 40 : logScore(volume, maxVolume);
    const score = clamp(0.42 * perfScore + 0.33 * rel * 100 + 0.25 * volScore);

    const key = stemPhrase(phrase) || phrase;
    const prev = byKey.get(key);
    if (prev && prev.score >= score) return;
    byKey.set(key, { phrase, score: round(score, 1), relevance: round(rel, 3), volume, source });
  };

  for (const k of keyphrases) consider(k.phrase, k.performanceWeight, k.volume, 'corpus');
  // Brief phrases get a mid-tier performance weight: unproven in the corpus but
  // guaranteed on-brief.
  for (const seed of seeds) {
    for (const p of new Set(ngrams(seed, 2, 4))) {
      consider(p, maxWeight * 0.45, null, 'brief');
    }
  }

  return [...byKey.values()].sort((a, b) => b.score - a.score);
}

export interface TitleBuild {
  title: string;
  primaryKeyphrase: string;
  secondaryKeyphrases: string[];
  usedChars: number;
}

export function buildTitle(
  candidates: PhraseCandidate[],
  model: RelevanceModel,
  fallbackPrompt: string,
): TitleBuild {
  // ── Primary: the strongest phrase that names the product category ────────
  let primary =
    candidates.find((c) => mentionsCoreNoun(c.phrase, model) && c.relevance >= 0.5)?.phrase ??
    candidates.find((c) => mentionsCoreNoun(c.phrase, model))?.phrase ??
    candidates[0]?.phrase ??
    null;

  if (!primary) {
    const tokens = contentTokens(fallbackPrompt).slice(0, 4);
    primary = tokens.length ? tokens.join(' ') : 'Digital Download Template';
  }

  const tokenCounts = new Map<string, number>();
  const bumpTokens = (phrase: string) => {
    for (const t of contentTokens(phrase)) {
      const k = stem(t);
      tokenCounts.set(k, (tokenCounts.get(k) ?? 0) + 1);
    }
  };

  const parts: string[] = [titleCaseWords(primary)];
  bumpTokens(primary);
  const secondary: string[] = [];
  const usedPhraseKeys = new Set([stemPhrase(primary) || primary]);

  const currentLength = () => parts.join(', ').length;

  for (const c of candidates) {
    if (currentLength() >= ETSY_LIMITS.TITLE_MAX - 8) break;

    const key = stemPhrase(c.phrase) || c.phrase;
    if (usedPhraseKeys.has(key)) continue;

    const tokens = contentTokens(c.phrase).map(stem);
    if (tokens.length === 0) continue;

    // Rule 1: must contribute something new.
    const introducesNew = tokens.some((t) => !tokenCounts.has(t));
    if (!introducesNew) continue;

    // Rule 2: respect the repetition ceiling.
    const wouldOverRepeat = tokens.some((t) => (tokenCounts.get(t) ?? 0) >= MAX_TOKEN_REPEATS);
    if (wouldOverRepeat) continue;

    const titled = titleCaseWords(c.phrase);
    if ([...parts, titled].join(', ').length > ETSY_LIMITS.TITLE_MAX) continue;

    parts.push(titled);
    secondary.push(c.phrase);
    usedPhraseKeys.add(key);
    bumpTokens(c.phrase);
  }

  const title = sanitizeTitle(parts.join(', '));
  return {
    title,
    primaryKeyphrase: primary,
    secondaryKeyphrases: secondary,
    usedChars: title.length,
  };
}
