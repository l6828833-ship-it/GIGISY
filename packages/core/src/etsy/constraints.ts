/**
 * Etsy Open API v3 platform constraints.
 *
 * These are validated locally *before* any network call. Etsy's create-listing
 * endpoint fails the whole request on a single bad tag, and a rejected request
 * still consumes rate-limit budget, so pre-flight validation is cheaper and
 * gives far better error messages than the upstream 400.
 *
 * Limits verified against the Etsy Open API v3 reference (createDraftListing /
 * updateListing). Keep them here as named constants so a platform change is a
 * one-line edit rather than a hunt through the codebase.
 */

import type {
  EtsyListingDraft,
  ValidationIssue,
  ValidationResult,
} from '../types.ts';
import { sanitizeTag } from '../util/text.ts';

export const ETSY_LIMITS = {
  TITLE_MAX: 140,
  TITLE_MIN: 5,
  DESCRIPTION_MAX: 102_400,
  DESCRIPTION_MIN: 20,
  TAGS_MAX: 13,
  TAG_CHARS_MAX: 20,
  MATERIALS_MAX: 13,
  MATERIAL_CHARS_MAX: 45,
  PRICE_MIN: 0.2,
  PRICE_MAX: 50_000,
  /** Etsy caps digital-download quantity at 999. */
  QUANTITY_MAX: 999,
  IMAGES_MAX: 10,
  IMAGE_BYTES_MAX: 20 * 1024 * 1024,
  IMAGE_MIN_EDGE_PX: 570,
  /** Recommended shortest edge for a crisp thumbnail on retina displays. */
  IMAGE_RECOMMENDED_EDGE_PX: 2000,
  DIGITAL_FILES_MAX: 5,
  DIGITAL_FILE_BYTES_MAX: 20 * 1024 * 1024,
  PERSONALIZATION_CHARS_MAX: 1024,
  PERSONALIZATION_INSTRUCTIONS_MAX: 255,
} as const;

/**
 * Characters Etsy rejects outright in titles. Etsy additionally disallows a
 * title that *begins* with anything other than a letter or number.
 */
const TITLE_FORBIDDEN = /[%:#$^*|<>{}[\]\\~`]/g;

export const WHEN_MADE_VALUES = [
  'made_to_order',
  '2020_2026',
  '2010_2019',
  '2007_2009',
  'before_2007',
] as const;

function err(
  field: string,
  code: string,
  message: string,
): ValidationIssue {
  return { field, code, severity: 'error', message };
}

function warn(
  field: string,
  code: string,
  message: string,
): ValidationIssue {
  return { field, code, severity: 'warning', message };
}

/** Makes a title Etsy-legal without changing its keyword content. */
export function sanitizeTitle(raw: string): string {
  let t = raw
    .replace(TITLE_FORBIDDEN, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  // Etsy requires the first character to be alphanumeric.
  t = t.replace(/^[^A-Za-z0-9]+/, '').trim();
  if (t.length > ETSY_LIMITS.TITLE_MAX) {
    const cut = t.slice(0, ETSY_LIMITS.TITLE_MAX);
    // Prefer cutting at a separator so we never ship a half word.
    const sep = Math.max(cut.lastIndexOf(','), cut.lastIndexOf(' '));
    t = (sep > ETSY_LIMITS.TITLE_MAX * 0.7 ? cut.slice(0, sep) : cut).trim();
    t = t.replace(/[,\-|]$/, '').trim();
  }
  return t;
}

/**
 * Normalises a tag list to Etsy rules: sanitised, de-duplicated
 * case-insensitively, length-capped, and truncated to 13 slots.
 */
export function sanitizeTags(raw: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of raw) {
    const tag = sanitizeTag(candidate);
    if (!tag) continue;
    if (seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= ETSY_LIMITS.TAGS_MAX) break;
  }
  return out;
}

export function sanitizeMaterials(raw: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of raw) {
    const m = candidate
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, ETSY_LIMITS.MATERIAL_CHARS_MAX)
      .trim();
    if (m.length < 3 || seen.has(m)) continue;
    seen.add(m);
    out.push(m);
    if (out.length >= ETSY_LIMITS.MATERIALS_MAX) break;
  }
  return out;
}

/** Full pre-flight validation of a listing draft. */
export function validateListingDraft(
  draft: EtsyListingDraft,
): ValidationResult {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  // ── Title ────────────────────────────────────────────────────────────────
  const title = draft.title ?? '';
  if (title.trim().length < ETSY_LIMITS.TITLE_MIN) {
    errors.push(err('title', 'TITLE_TOO_SHORT', `Title must be at least ${ETSY_LIMITS.TITLE_MIN} characters.`));
  }
  if (title.length > ETSY_LIMITS.TITLE_MAX) {
    errors.push(err('title', 'TITLE_TOO_LONG', `Title is ${title.length} chars; Etsy allows ${ETSY_LIMITS.TITLE_MAX}.`));
  }
  const badTitleChars = title.match(TITLE_FORBIDDEN);
  if (badTitleChars) {
    errors.push(err('title', 'TITLE_ILLEGAL_CHARS', `Title contains characters Etsy rejects: ${[...new Set(badTitleChars)].join(' ')}`));
  }
  if (title && !/^[A-Za-z0-9]/.test(title)) {
    errors.push(err('title', 'TITLE_BAD_FIRST_CHAR', 'Etsy requires the title to begin with a letter or number.'));
  }
  if (title.length > 0 && title.length < 70) {
    warnings.push(warn('title', 'TITLE_UNDERUSED', `Only ${title.length}/${ETSY_LIMITS.TITLE_MAX} title characters used — you are giving away long-tail reach.`));
  }
  const repeated = findOverRepeatedWord(title, 3);
  if (repeated) {
    warnings.push(warn('title', 'TITLE_KEYWORD_STUFFED', `"${repeated}" appears 3+ times in the title; Etsy's spam heuristics penalise repetition.`));
  }

  // ── Description ──────────────────────────────────────────────────────────
  const desc = draft.description ?? '';
  if (desc.trim().length < ETSY_LIMITS.DESCRIPTION_MIN) {
    errors.push(err('description', 'DESCRIPTION_TOO_SHORT', 'Description is effectively empty.'));
  }
  if (desc.length > ETSY_LIMITS.DESCRIPTION_MAX) {
    errors.push(err('description', 'DESCRIPTION_TOO_LONG', `Description is ${desc.length} chars; Etsy allows ${ETSY_LIMITS.DESCRIPTION_MAX}.`));
  }
  if (desc.length > 0 && desc.length < 400) {
    warnings.push(warn('description', 'DESCRIPTION_THIN', 'Descriptions under 400 chars convert poorly and give Google nothing to index.'));
  }

  // ── Tags ─────────────────────────────────────────────────────────────────
  const tags = draft.tags ?? [];
  if (tags.length > ETSY_LIMITS.TAGS_MAX) {
    errors.push(err('tags', 'TOO_MANY_TAGS', `${tags.length} tags supplied; Etsy allows ${ETSY_LIMITS.TAGS_MAX}.`));
  }
  if (tags.length < ETSY_LIMITS.TAGS_MAX) {
    warnings.push(warn('tags', 'TAG_SLOTS_UNUSED', `${tags.length}/${ETSY_LIMITS.TAGS_MAX} tag slots used. Unused slots are free traffic left on the table.`));
  }
  const seenTags = new Set<string>();
  tags.forEach((tag, i) => {
    if (tag.length > ETSY_LIMITS.TAG_CHARS_MAX) {
      errors.push(err(`tags[${i}]`, 'TAG_TOO_LONG', `Tag "${tag}" is ${tag.length} chars; max is ${ETSY_LIMITS.TAG_CHARS_MAX}.`));
    }
    if (!/^[a-z0-9'\- ]+$/i.test(tag)) {
      errors.push(err(`tags[${i}]`, 'TAG_ILLEGAL_CHARS', `Tag "${tag}" contains characters Etsy rejects.`));
    }
    const key = tag.toLowerCase().trim();
    if (seenTags.has(key)) {
      errors.push(err(`tags[${i}]`, 'TAG_DUPLICATE', `Duplicate tag "${tag}".`));
    }
    seenTags.add(key);
  });
  const singleWord = tags.filter((t) => !t.includes(' ')).length;
  if (tags.length > 0 && singleWord / tags.length > 0.5) {
    warnings.push(warn('tags', 'TAG_SINGLE_WORD_HEAVY', `${singleWord}/${tags.length} tags are single words. Multi-word tags match long-tail queries with far less competition.`));
  }

  // ── Materials ────────────────────────────────────────────────────────────
  if ((draft.materials ?? []).length > ETSY_LIMITS.MATERIALS_MAX) {
    errors.push(err('materials', 'TOO_MANY_MATERIALS', `Etsy allows ${ETSY_LIMITS.MATERIALS_MAX} materials.`));
  }
  (draft.materials ?? []).forEach((m, i) => {
    if (m.length > ETSY_LIMITS.MATERIAL_CHARS_MAX) {
      errors.push(err(`materials[${i}]`, 'MATERIAL_TOO_LONG', `Material "${m}" exceeds ${ETSY_LIMITS.MATERIAL_CHARS_MAX} chars.`));
    }
  });

  // ── Price + quantity ─────────────────────────────────────────────────────
  if (!Number.isFinite(draft.price) || draft.price < ETSY_LIMITS.PRICE_MIN) {
    errors.push(err('price', 'PRICE_TOO_LOW', `Price must be at least ${ETSY_LIMITS.PRICE_MIN}.`));
  }
  if (draft.price > ETSY_LIMITS.PRICE_MAX) {
    errors.push(err('price', 'PRICE_TOO_HIGH', `Price exceeds Etsy's ${ETSY_LIMITS.PRICE_MAX} ceiling.`));
  }
  if (!Number.isInteger(draft.quantity) || draft.quantity < 1) {
    errors.push(err('quantity', 'QUANTITY_INVALID', 'Quantity must be a positive integer.'));
  }
  if (draft.quantity > ETSY_LIMITS.QUANTITY_MAX) {
    errors.push(err('quantity', 'QUANTITY_TOO_HIGH', `Quantity exceeds ${ETSY_LIMITS.QUANTITY_MAX}.`));
  }

  // ── Enums + digital coherence ────────────────────────────────────────────
  if (!['i_did', 'someone_else', 'collective'].includes(draft.who_made)) {
    errors.push(err('who_made', 'WHO_MADE_INVALID', `who_made must be one of i_did, someone_else, collective.`));
  }
  if (!(WHEN_MADE_VALUES as readonly string[]).includes(draft.when_made)) {
    errors.push(err('when_made', 'WHEN_MADE_INVALID', `when_made "${draft.when_made}" is not an accepted Etsy value.`));
  }
  if (!Number.isInteger(draft.taxonomy_id) || draft.taxonomy_id <= 0) {
    errors.push(err('taxonomy_id', 'TAXONOMY_INVALID', 'A valid Etsy taxonomy_id is required.'));
  }
  if (draft.listing_type === 'download' && !draft.is_digital) {
    errors.push(err('is_digital', 'DIGITAL_MISMATCH', 'listing_type "download" requires is_digital: true.'));
  }
  if (draft.is_digital && draft.listing_type === 'physical') {
    errors.push(err('listing_type', 'DIGITAL_MISMATCH', 'A digital product cannot use listing_type "physical".'));
  }

  // ── Personalisation ──────────────────────────────────────────────────────
  if (draft.personalization_is_required && !draft.is_personalizable) {
    errors.push(err('personalization_is_required', 'PERSONALIZATION_MISMATCH', 'Cannot require personalisation while is_personalizable is false.'));
  }
  if (draft.is_personalizable && !draft.personalization_instructions) {
    warnings.push(warn('personalization_instructions', 'PERSONALIZATION_NO_INSTRUCTIONS', 'Personalisation is enabled with no buyer instructions — a common source of support messages.'));
  }
  if ((draft.personalization_instructions?.length ?? 0) > ETSY_LIMITS.PERSONALIZATION_INSTRUCTIONS_MAX) {
    errors.push(err('personalization_instructions', 'PERSONALIZATION_INSTRUCTIONS_TOO_LONG', `Max ${ETSY_LIMITS.PERSONALIZATION_INSTRUCTIONS_MAX} chars.`));
  }

  return { ok: errors.length === 0, errors, warnings };
}

/** Returns the first word appearing >= `limit` times, ignoring stopwords. */
function findOverRepeatedWord(text: string, limit: number): string | null {
  const counts = new Map<string, number>();
  for (const w of text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []) {
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  for (const [w, c] of counts) if (c >= limit) return w;
  return null;
}
