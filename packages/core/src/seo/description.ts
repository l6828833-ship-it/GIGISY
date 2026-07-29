/**
 * Description architecture.
 *
 * This builds a *deterministic, SEO-correct skeleton* — correct section order,
 * front-loaded opening paragraph, keyphrase placement, licence and delivery
 * language — and hands it to the LLM copywriter as a structure to fill rather
 * than a blank page.
 *
 * That split matters. Left to free-form generation, an LLM produces pleasant
 * prose that omits the sections which actually reduce refunds ("Do I need Canva
 * Pro?") and buries keywords past the point Google truncates. Here the skeleton
 * is guaranteed and the model only improves the sentences inside it.
 */

import type { CompetitorListing, DescriptionPattern } from '../types.ts';
import { round } from '../util/stats.ts';
import {
  normalizeScrapedText,
  stemPhrase,
  titleCaseWords,
  truncateAt,
} from '../util/text.ts';

/** Sections we always ship, even when the corpus omits them. */
const MANDATORY_SECTIONS = [
  "WHAT YOU'LL RECEIVE",
  'HOW IT WORKS',
  'IMPORTANT NOTES',
] as const;

const SECTION_ORDER = [
  "WHY YOU'LL LOVE IT",
  'FEATURES',
  'PERFECT FOR',
  "WHAT YOU'LL RECEIVE",
  'SIZES INCLUDED',
  'HOW IT WORKS',
  'FAQ',
  'BUNDLE SAVINGS',
  'IMPORTANT NOTES',
  'LICENCE TERMS',
  'SUPPORT',
  'ABOUT THE SHOP',
  'CROSS-SELL LINKS',
] as const;

const SECTION_EMOJI: Record<string, string> = {
  "WHY YOU'LL LOVE IT": '❤️',
  FEATURES: '✨',
  'PERFECT FOR': '⭐',
  "WHAT YOU'LL RECEIVE": '📦',
  'SIZES INCLUDED': '📐',
  'HOW IT WORKS': '✏️',
  FAQ: '❓',
  'BUNDLE SAVINGS': '🎉',
  'IMPORTANT NOTES': '📌',
  'LICENCE TERMS': '🔒',
  SUPPORT: '🙋',
  'ABOUT THE SHOP': '💡',
  'CROSS-SELL LINKS': '🛍️',
};

/**
 * Mines recurring bullet phrases from competitor copy. These are the use cases
 * real buyers in this niche respond to — far better input than inventing them.
 */
export function mineBullets(listings: CompetitorListing[]): string[] {
  const counts = new Map<string, { text: string; n: number }>();
  for (const l of listings) {
    if (!l.description) continue;
    const lines = normalizeScrapedText(l.description).split('\n');
    for (const raw of lines) {
      if (!raw.trimStart().startsWith('•')) continue;
      const text = raw.replace(/^\s*•\s*/, '').trim();
      const words = text.split(/\s+/);
      if (words.length < 2 || words.length > 7) continue;
      if (/https?:|\betsy\b|\bcode\b/i.test(text)) continue;
      if (text.length > 60) continue;
      const key = stemPhrase(text);
      if (!key) continue;
      const cur = counts.get(key);
      counts.set(key, { text, n: (cur?.n ?? 0) + 1 });
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.n - a.n || a.text.length - b.text.length)
    .map((c) => c.text);
}

export interface DescriptionInput {
  title: string;
  primaryKeyphrase: string;
  secondaryKeyphrases: string[];
  tags: string[];
  /** Sections observed in the corpus, with prevalence. */
  patterns: DescriptionPattern[];
  /** Bullet phrases mined from competitor copy. */
  minedBullets: string[];
  brief: { prompt: string; audience?: string; style?: string };
  price: number;
  compareAtPrice: number;
  currency: string;
  isPersonalizable: boolean;
}

export interface DescriptionBuild {
  description: string;
  metaSnippet: string;
  sections: string[];
}

export function buildDescription(input: DescriptionInput): DescriptionBuild {
  const primary = input.primaryKeyphrase;
  const primaryTitled = titleCaseWords(primary);
  const secondary = input.secondaryKeyphrases.slice(0, 4);
  const audience = input.brief.audience?.trim() || inferAudience(input.tags);

  // Sections present in >=30% of the corpus, union the mandatory set.
  const corpusSections = new Set(
    input.patterns.filter((p) => p.prevalence >= 0.3).map((p) => p.heading),
  );
  for (const m of MANDATORY_SECTIONS) corpusSections.add(m);
  const sections = SECTION_ORDER.filter((s) => corpusSections.has(s));

  // ── Opening: the only text Google reliably shows. Keyphrase first. ────────
  const opening =
    `${primaryTitled} — an instantly downloadable, fully editable Canva template ` +
    `designed for ${audience}. ${capitalise(secondary[0] ?? primary)} in minutes: ` +
    `open the link, change the text, download, print or share. No design skills, ` +
    `no software to install, and a free Canva account is all you need.`;

  const bullets = pickBullets(input.minedBullets, input.tags, input.brief.style);

  const body: string[] = [opening];

  for (const heading of sections) {
    const emoji = SECTION_EMOJI[heading] ?? '•';
    const content = renderSection(heading, { ...input, audience, bullets, secondary });
    if (!content) continue;
    body.push('', `${emoji} ${heading}`, content);
  }

  const description = body.join('\n').trim();
  return {
    description,
    metaSnippet: truncateAt(opening, 160),
    sections: [...sections],
  };
}

function renderSection(
  heading: string,
  ctx: DescriptionInput & { audience: string; bullets: string[]; secondary: string[] },
): string | null {
  const li = (items: string[]) => items.map((i) => `• ${i}`).join('\n');
  const discount = ctx.compareAtPrice > ctx.price
    ? Math.round((1 - ctx.price / ctx.compareAtPrice) * 100)
    : 0;

  switch (heading) {
    case "WHY YOU'LL LOVE IT":
      return li([
        'Fully editable in Canva — a FREE account is all you need',
        'Change every word, colour and font in seconds',
        'Print at home, at a copy shop, or share digitally',
        'Professional, balanced layout with no design skills required',
        'Reusable year after year — buy once, use forever',
      ]);

    case 'FEATURES':
      return li([
        `${titleCaseWords(ctx.primaryKeyphrase)} layout, print-ready at 300 DPI`,
        ...ctx.secondary.slice(0, 3).map((s) => titleCaseWords(s)),
        'Editable text, colours, fonts and graphics',
        'Clean, uncluttered typography that stays legible when printed',
      ].filter(Boolean));

    case 'PERFECT FOR':
      return ctx.bullets.length ? li(ctx.bullets.slice(0, 10)) : null;

    case "WHAT YOU'LL RECEIVE":
      return li([
        'Instant-download PDF containing your clickable Canva template link',
        'Step-by-step setup instructions on page 1',
        'US Letter (8.5" x 11") and A4 (210 x 297 mm) sizes',
        'Print-ready PDF plus high-resolution PNG export options',
        'No physical item is shipped — everything is delivered digitally',
      ]);

    case 'SIZES INCLUDED':
      return li(['US Letter — 8.5" x 11"', 'A4 — 210 x 297 mm']);

    case 'HOW IT WORKS':
      return [
        '1. Download your PDF from Etsy (Purchases & Reviews). Guest checkout? The link is emailed to you.',
        '2. Click the template link to open it in Canva with a free account.',
        '3. Edit the text, colours and fonts. Canva autosaves as you go.',
        '4. Download as “PDF Print” and tick “Flatten PDF” for the crispest result.',
      ].join('\n');

    case 'FAQ':
      return [
        'Do I need Canva Pro? No — a free Canva account is enough.',
        'Can I edit everything? Yes: text, colours, fonts and graphics are all editable.',
        'Can I reuse it? Yes, as many times as you like, for as long as you like.',
        'Can I share it digitally? Yes — export as PNG or JPG for email, text or social.',
        'Can I resell it? No. This template is licensed for personal use only.',
        ctx.isPersonalizable
          ? 'Can you customise it for me? Yes — add your details in the personalisation box at checkout.'
          : '',
      ].filter(Boolean).join('\n');

    case 'BUNDLE SAVINGS':
      return discount > 0
        ? `Currently ${discount}% off — ${ctx.currency} ${ctx.price.toFixed(2)} instead of ${ctx.currency} ${ctx.compareAtPrice.toFixed(2)}.`
        : null;

    case 'IMPORTANT NOTES':
      return li([
        'This is a digital product — nothing will be shipped',
        'Because files are delivered instantly, all sales are final',
        'Colours may vary slightly between screens and printers',
        'Template dimensions are fixed to preserve the layout',
      ]);

    case 'LICENCE TERMS':
      return li([
        'Personal use only',
        'Reselling, redistributing or sharing the template file is not permitted',
        'You may print as many copies as you need for your own use',
      ]);

    case 'SUPPORT':
      return 'Questions before or after buying? Send a message — replies usually go out the same day, and the goal is that you are completely happy with your purchase.';

    case 'ABOUT THE SHOP':
      return null; // Shop-specific; the copywriter stage fills this from settings.

    case 'CROSS-SELL LINKS':
      return null; // Populated post-publish once sibling listing URLs exist.

    default:
      return null;
  }
}

/** Chooses use-case bullets: corpus-mined first, then tag-derived fallbacks. */
function pickBullets(mined: string[], tags: string[], style?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (text: string) => {
    const key = stemPhrase(text);
    if (!key || seen.has(key) || out.length >= 10) return;
    seen.add(key);
    out.push(text);
  };

  for (const m of mined) push(capitalise(m));
  for (const t of tags) {
    if (t.split(' ').length >= 2) push(titleCaseWords(t));
  }
  if (style) push(`${titleCaseWords(style)} aesthetic`);
  return out;
}

function inferAudience(tags: string[]): string {
  const joined = tags.join(' ').toLowerCase();
  if (/teacher|school|classroom|pta|pto|student/.test(joined)) {
    return 'teachers, schools and PTA/PTO organisers';
  }
  if (/wedding|bride|bridal|engagement/.test(joined)) return 'couples planning a wedding';
  if (/baby|shower|nursery/.test(joined)) return 'new and expecting parents';
  if (/business|small business|boutique|shop|invoice/.test(joined)) {
    return 'small business owners';
  }
  if (/planner|calendar|schedule|organiz|organis/.test(joined)) {
    return 'anyone who wants their year organised at a glance';
  }
  return 'busy people who want a polished result fast';
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Share of the description's first 200 chars occupied by keyphrase tokens. */
export function frontLoadDensity(description: string, primary: string): number {
  const head = description.slice(0, 200).toLowerCase();
  const tokens = primary.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 0;
  const hits = tokens.filter((t) => head.includes(t)).length;
  return round(hits / tokens.length, 2);
}
