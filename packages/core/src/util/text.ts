/**
 * Text mining helpers for Etsy listing corpora.
 *
 * Scraped Etsy descriptions arrive with structure destroyed: newlines are
 * stripped, so `...easy-to-read format.Use this yearly school calendar...`
 * appears as one run. Bullet glyphs and emoji headings survive, which is what
 * makes section recovery possible at all. `normalizeScrapedText` repairs the
 * damage before any analysis happens.
 */

/** Words that carry no ranking signal on Etsy. */
const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can',
  'do', 'does', 'for', 'from', 'get', 'had', 'has', 'have', 'how', 'i', 'if',
  'in', 'into', 'is', 'it', 'its', 'just', 'me', 'my', 'no', 'not', 'of',
  'on', 'or', 'our', 's', 'so', 't', 'that', 'the', 'their', 'them', 'then',
  'there', 'these', 'they', 'this', 'to', 'up', 'use', 'very', 'was', 'we',
  'what', 'when', 'which', 'who', 'will', 'with', 'you', 'your', 'yours',
  'all', 'also', 'any', 'more', 'most', 'other', 'out', 'over', 'own', 'same',
  'some', 'such', 'than', 'too', 'via', 'each', 'here', 'about',
]);

/**
 * Etsy-specific noise: transactional boilerplate that appears in nearly every
 * digital listing and would otherwise dominate n-gram frequency counts.
 */
const CORPUS_NOISE = new Set([
  'instant', 'download', 'digital', 'file', 'files', 'item', 'items',
  'purchase', 'purchased', 'shipped', 'shipping', 'refund', 'refunds',
  'returns', 'learn', 'note', 'please', 'nope', 'yes', 'absolutely',
  'click', 'https', 'http', 'www', 'etsy', 'com', 'listing', 'shop',
  'available', 'included', 'includes', 'including', 'receive', 'need',
  'needed', 'required', 'account', 'free', 'email', 'emailed', 'page',
  'pages', 'size', 'sizes', 'version', 'versions', 'perfect', 'love',
  'help', 'questions', 'message', 'happy', 'make', 'sure', 'want',
  'nature', 'due', 'code', 'save', 'buy', 'bonus', 'savings',
]);

const EMOJI_AND_BULLETS =
  /[\u2000-\u206F\u2190-\u2BFF\u2600-\u27BF\uE000-\uF8FF\uFE00-\uFE0F\u{1F000}-\u{1FAFF}]/gu;

/** Repairs newline-stripped scrape output into analysable prose. */
export function normalizeScrapedText(input: string): string {
  return (
    input
      // Sentence glued to next sentence: "format.Use" -> "format. Use"
      .replace(/([.!?,:;])(?=[A-Z\u{1F000}-\u{1FAFF}])/gu, '$1 ')
      // lowercase glued to an uppercase word start: "designWith" -> "design With"
      .replace(/([a-z])(?=[A-Z]{1}[a-z]{2,})/g, '$1 ')
      // Underline runs ("FEATURES_______") are a heading style in the wild
      .replace(/_{3,}/g, '\n')
      // Asterisk-wrapped emphasis blocks also delimit sections
      .replace(/\*+/g, '\n')
      // Bullet glyphs become line breaks so sections survive
      .replace(/\s*[•·▪●–—]\s*/g, '\n• ')
      // Leading hyphen bullets ("- Elegant, clean...") are extremely common
      .replace(/(^|\n)\s*-\s+/g, '$1• ')
      // Emoji headings begin a new line
      .replace(/\s*([\u{1F300}-\u{1FAFF}\u2600-\u27BF\u2B50\u2764]\uFE0F?)\s*/gu, '\n$1 ')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

export function stripEmoji(input: string): string {
  return input.replace(EMOJI_AND_BULLETS, ' ').replace(/\s{2,}/g, ' ').trim();
}

/** Lowercase alphanumeric tokens; keeps 4-digit years and hyphenates. */
export function tokenize(input: string): string[] {
  return stripEmoji(input)
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9'\-\s]/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[-']+|[-']+$/g, ''))
    .filter((t) => t.length > 0);
}

export function isStopword(token: string): boolean {
  return STOPWORDS.has(token);
}

export function isCorpusNoise(token: string): boolean {
  return CORPUS_NOISE.has(token);
}

/** Content tokens: no stopwords, no boilerplate, length >= 2 or a year. */
export function contentTokens(input: string): string[] {
  return tokenize(input).filter(
    (t) =>
      !isStopword(t) &&
      !isCorpusNoise(t) &&
      (t.length >= 3 || /^\d{4}$/.test(t)),
  );
}

/**
 * Very light suffix normaliser. Deliberately not a real stemmer: aggressive
 * stemming merges Etsy terms that shoppers search differently ("planner" vs
 * "planning"), which would corrupt tag dedupe.
 */
export function stem(token: string): string {
  if (token.length <= 4) return token;
  for (const suffix of ['ies', 'es', 's']) {
    if (token.endsWith(suffix) && token.length - suffix.length >= 3) {
      return suffix === 'ies' ? `${token.slice(0, -3)}y` : token.slice(0, -suffix.length);
    }
  }
  return token;
}

export function stemPhrase(phrase: string): string {
  return tokenize(phrase).map(stem).sort().join(' ');
}

/**
 * Contiguous n-grams that do not start or end on a stopword — those make
 * useless search phrases ("the 2026", "calendar for").
 */
export function ngrams(input: string, minN = 1, maxN = 4): string[] {
  const tokens = tokenize(input);
  const out: string[] = [];
  for (let n = minN; n <= maxN; n++) {
    for (let i = 0; i + n <= tokens.length; i++) {
      const slice = tokens.slice(i, i + n);
      const first = slice[0]!;
      const last = slice[n - 1]!;
      if (isStopword(first) || isStopword(last)) continue;
      if (slice.every((t) => isStopword(t) || isCorpusNoise(t))) continue;
      // Reject fragments containing unit/abbreviation debris. Descriptions are
      // full of "A4 (29.7 cm x 21 cm)", which otherwise yields phrases like
      // "cm monday" that read as plausible only because the 2-letter token gets
      // dropped downstream. Numeric-leading tokens (2026, 8x10) are kept.
      if (slice.some((t) => t.length < 3 && !/^\d/.test(t))) continue;
      // Reject windows with a repeated token ("2026 calendar 2026", "start
      // monday start"). Keyword-stuffed Etsy titles generate these by the
      // dozen and they are never real buyer queries.
      if (new Set(slice).size !== slice.length) continue;
      out.push(slice.join(' '));
    }
  }
  return out;
}

export function titleCaseWords(input: string): string {
  return input
    .split(/\s+/)
    .map((w) => {
      if (/^\d/.test(w)) return w;
      if (w.length <= 2 && !/^(a|i)$/i.test(w)) return w.toUpperCase();
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(' ');
}

/** Jaccard overlap of stemmed content tokens. Used for near-duplicate checks. */
export function similarity(a: string, b: string): number {
  const A = new Set(contentTokens(a).map(stem));
  const B = new Set(contentTokens(b).map(stem));
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * Etsy tag sanitiser. Etsy rejects tags over 20 characters and disallows most
 * punctuation; it permits letters, numbers, spaces, hyphens and apostrophes.
 * Returns null when nothing legal survives.
 */
export function sanitizeTag(raw: string): string | null {
  const cleaned = stripEmoji(raw)
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9'\-\s]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= 20) return trimStopwordEdges(cleaned);

  // Too long: drop trailing words until it fits rather than hard-truncating,
  // because a severed word matches no search query.
  const words = cleaned.split(' ');
  let out = '';
  for (const w of words) {
    const next = out ? `${out} ${w}` : w;
    if (next.length > 20) break;
    out = next;
  }
  // Word-dropping can leave a dangling preposition ("calendar with watercolour"
  // -> "calendar with"), which is a phrase no shopper ever types.
  const trimmed = trimStopwordEdges(out);
  return trimmed && trimmed.length >= 3 ? trimmed : null;
}

/** Removes leading and trailing stopwords from a phrase. */
export function trimStopwordEdges(phrase: string): string {
  let words = phrase.split(/\s+/).filter(Boolean);
  while (words.length > 1 && isStopword(words[0]!)) words = words.slice(1);
  while (words.length > 1 && isStopword(words[words.length - 1]!)) words = words.slice(0, -1);
  const out = words.join(' ');
  return words.length === 1 && isStopword(out) ? '' : out;
}

/**
 * Extracts probable section headings from a normalised description.
 *
 * Two passes are needed. Whole-line detection catches well-formed listings, but
 * scraped Etsy copy frequently glues a heading onto the tail of the previous
 * paragraph ("...includes A4 and Letter Size WHAT YOU'LL RECEIVE"). Since Etsy
 * sellers almost universally capitalise headings, an inline all-caps-run scan
 * recovers those — without it, well-structured listings get scored as
 * unstructured purely because of how they were scraped.
 */
export function extractHeadings(normalized: string): string[] {
  const found = new Set<string>();

  const accept = (candidate: string) => {
    const bare = stripEmoji(candidate).replace(/[:•_]/g, ' ').replace(/\s{2,}/g, ' ').trim();
    const letters = bare.replace(/[^A-Za-z]/g, '');
    if (letters.length < 4 && bare.toUpperCase() !== 'FAQ') return;
    if (bare.length > 60) return;
    found.add(bare.toUpperCase());
  };

  // Pass 1 — whole lines that are predominantly upper case.
  for (const line of normalized.split('\n')) {
    const bare = stripEmoji(line).replace(/[:•]/g, '').trim();
    if (bare.length < 3 || bare.length > 60) continue;
    const letters = bare.replace(/[^A-Za-z]/g, '');
    if (letters.length < 3) continue;
    const upperRatio =
      letters.split('').filter((c) => c === c.toUpperCase()).length / letters.length;
    if (upperRatio > 0.8) accept(bare);
  }

  // Pass 2 — all-caps runs embedded mid-line.
  const inline = normalized.match(/[A-Z][A-Z'’]{2,}(?:[ &][A-Z'’]{2,})*/g) ?? [];
  for (const run of inline) accept(run);

  return [...found];
}

export function truncateAt(input: string, max: number): string {
  if (input.length <= max) return input;
  const cut = input.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trim();
}
