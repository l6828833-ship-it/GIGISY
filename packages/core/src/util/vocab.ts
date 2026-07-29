/**
 * Shared vocabulary.
 *
 * Lives in `util` rather than beside its consumers because both the
 * intelligence layer (filtering mined n-grams) and the SEO layer (identifying
 * the core product noun) need the same lists, and duplicating them would let
 * them drift apart.
 */

/**
 * Nouns that name a digital product category. Used for two things: picking the
 * core noun a title must contain, and rejecting n-grams that are sliding-window
 * noise rather than real buyer queries.
 */
export const PRODUCT_NOUNS = [
  'calendar', 'planner', 'template', 'flyer', 'invitation', 'invite',
  'poster', 'printable', 'journal', 'tracker', 'checklist', 'newsletter',
  'worksheet', 'binder', 'sign', 'card', 'label', 'menu', 'resume',
  'lookbook', 'workbook', 'bundle', 'kit', 'chart', 'schedule', 'organizer',
  'organiser', 'packet', 'handout', 'planner', 'agenda', 'diary', 'sticker',
  'wallpaper', 'ebook', 'guide', 'course', 'bookmark', 'gift tag',
] as const;

/**
 * Aesthetic descriptors. Etsy buyers shop by style as much as by product, so
 * these drive both niche differentiation and image-generation prompts.
 */
export const STYLE_VOCAB = [
  'minimalist', 'boho', 'watercolor', 'watercolour', 'floral', 'modern',
  'elegant', 'colorful', 'colourful', 'retro', 'vintage', 'pastel',
  'scandinavian', 'rustic', 'whimsical', 'monochrome', 'neutral', 'earthy',
  'geometric', 'hand drawn', 'botanical', 'terracotta', 'sage', 'gold foil',
  'aesthetic', 'cottagecore', 'art deco', 'mid century',
] as const;

const PRODUCT_NOUN_SET = new Set<string>(PRODUCT_NOUNS);

/** True when any token of `phrase` names a product category. */
export function containsProductNoun(tokens: string[]): boolean {
  for (const t of tokens) {
    if (PRODUCT_NOUN_SET.has(t)) return true;
    // Tolerate simple plurals without pulling in a full stemmer.
    if (t.endsWith('s') && PRODUCT_NOUN_SET.has(t.slice(0, -1))) return true;
  }
  return false;
}
