/**
 * A compact geometric stroke font.
 *
 * The problem this solves: putting text into a raster image normally requires a
 * font library plus a TrueType rasteriser — glyf outline parsing, quadratic
 * bezier flattening, scanline fill with anti-aliasing. That is a large amount of
 * code and a dependency, for what amounts to a few dozen words per listing image.
 *
 * A stroke font sidesteps all of it. Each glyph is a set of paths on a unit box,
 * drawn with a round-capped stroke. It is monoline by construction, which happens
 * to be exactly the aesthetic these products already use — the same geometric
 * sans look as the "minimalist" and "sage green" themes — so it reads as an
 * intentional design choice rather than a limitation.
 *
 * What it is *not*: a text-layout engine. No kerning pairs, no ligatures, no
 * lowercase descender subtleties. For headings, dates, labels and numerals on a
 * mockup, none of that is missed. The actual product PDF uses real Helvetica via
 * `@artisan-forge/render`, so buyer-facing typography is unaffected.
 *
 * Path commands, in a y-down unit box (0,0 top-left to 1,1 bottom-right):
 *   M x y              move to
 *   L x y              line to
 *   A cx cy r a0 a1    arc, degrees, 0 = east, increasing clockwise
 */

export type PathCommand =
  | ['M', number, number]
  | ['L', number, number]
  | ['A', number, number, number, number, number];

export interface Glyph {
  /** Advance width as a fraction of cap height. */
  width: number;
  paths: PathCommand[][];
}

const A = (cx: number, cy: number, r: number, a0: number, a1: number): PathCommand =>
  ['A', cx, cy, r, a0, a1];
const M = (x: number, y: number): PathCommand => ['M', x, y];
const L = (x: number, y: number): PathCommand => ['L', x, y];

/**
 * Glyph table.
 *
 * Coordinates use a 0..1 box where y=0 is the cap line and y=1 the baseline.
 * Round letters overshoot slightly (radius 0.5 centred at 0.5) because
 * mathematically-aligned circles read as visually too small next to flat-sided
 * letters — the same optical correction real typefaces apply.
 */
const GLYPHS: Record<string, Glyph> = {
  ' ': { width: 0.34, paths: [] },

  // ── Digits ──────────────────────────────────────────────────────────────
  '0': { width: 0.62, paths: [[A(0.31, 0.5, 0.31, 0, 360)]] },
  '1': { width: 0.4, paths: [[M(0.06, 0.2), L(0.24, 0.05), L(0.24, 1)], [M(0.02, 1), L(0.4, 1)]] },
  '2': {
    width: 0.62,
    paths: [[A(0.31, 0.28, 0.28, 200, 360), L(0.59, 0.36), L(0.04, 1), L(0.6, 1)]],
  },
  '3': {
    width: 0.62,
    paths: [
      [M(0.06, 0.06), L(0.5, 0.06), L(0.24, 0.42)],
      [A(0.3, 0.68, 0.3, 290, 610)],
    ],
  },
  '4': { width: 0.62, paths: [[M(0.42, 1), L(0.42, 0.04), L(0.03, 0.72), L(0.6, 0.72)]] },
  '5': {
    width: 0.62,
    paths: [
      [M(0.56, 0.05), L(0.14, 0.05), L(0.1, 0.42), L(0.28, 0.38)],
      [A(0.31, 0.69, 0.31, 300, 620)],
    ],
  },
  '6': {
    width: 0.62,
    paths: [[M(0.55, 0.06), L(0.18, 0.5)], [A(0.32, 0.68, 0.3, 0, 360)]],
  },
  '7': { width: 0.58, paths: [[M(0.03, 0.05), L(0.55, 0.05), L(0.22, 1)]] },
  '8': {
    width: 0.62,
    paths: [[A(0.31, 0.25, 0.24, 0, 360)], [A(0.31, 0.7, 0.29, 0, 360)]],
  },
  '9': {
    width: 0.62,
    paths: [[A(0.3, 0.31, 0.3, 0, 360)], [M(0.6, 0.31), L(0.28, 1)]],
  },

  // ── Uppercase ───────────────────────────────────────────────────────────
  A: { width: 0.68, paths: [[M(0.02, 1), L(0.34, 0.04), L(0.66, 1)], [M(0.14, 0.66), L(0.54, 0.66)]] },
  B: {
    width: 0.64,
    paths: [
      [M(0.08, 0.04), L(0.08, 1)],
      [M(0.08, 0.04), L(0.36, 0.04), A(0.36, 0.26, 0.22, -90, 90), L(0.08, 0.48)],
      [M(0.08, 0.48), L(0.38, 0.48), A(0.38, 0.74, 0.26, -90, 90), L(0.08, 1)],
    ],
  },
  C: { width: 0.66, paths: [[A(0.34, 0.5, 0.32, 40, 320)]] },
  D: {
    width: 0.68,
    paths: [[M(0.08, 0.04), L(0.08, 1)], [M(0.08, 0.04), L(0.32, 0.04), A(0.32, 0.52, 0.48, -90, 90), L(0.08, 1)]],
  },
  E: {
    width: 0.58,
    paths: [[M(0.54, 0.04), L(0.08, 0.04), L(0.08, 1), L(0.56, 1)], [M(0.08, 0.5), L(0.44, 0.5)]],
  },
  F: { width: 0.56, paths: [[M(0.54, 0.04), L(0.08, 0.04), L(0.08, 1)], [M(0.08, 0.5), L(0.44, 0.5)]] },
  G: {
    width: 0.7,
    paths: [[A(0.34, 0.5, 0.32, 40, 340), L(0.66, 0.56), L(0.42, 0.56)]],
  },
  H: { width: 0.68, paths: [[M(0.08, 0.04), L(0.08, 1)], [M(0.6, 0.04), L(0.6, 1)], [M(0.08, 0.5), L(0.6, 0.5)]] },
  I: { width: 0.24, paths: [[M(0.12, 0.04), L(0.12, 1)]] },
  J: { width: 0.5, paths: [[M(0.42, 0.04), L(0.42, 0.74), A(0.22, 0.74, 0.2, 0, 180)]] },
  K: { width: 0.64, paths: [[M(0.08, 0.04), L(0.08, 1)], [M(0.58, 0.04), L(0.08, 0.56)], [M(0.26, 0.4), L(0.6, 1)]] },
  L: { width: 0.54, paths: [[M(0.08, 0.04), L(0.08, 1), L(0.52, 1)]] },
  M: { width: 0.82, paths: [[M(0.08, 1), L(0.08, 0.04), L(0.4, 0.62), L(0.72, 0.04), L(0.72, 1)]] },
  N: { width: 0.7, paths: [[M(0.08, 1), L(0.08, 0.04), L(0.62, 1), L(0.62, 0.04)]] },
  O: { width: 0.72, paths: [[A(0.36, 0.5, 0.34, 0, 360)]] },
  P: {
    width: 0.62,
    paths: [[M(0.08, 1), L(0.08, 0.04), L(0.34, 0.04), A(0.34, 0.28, 0.24, -90, 90), L(0.08, 0.52)]],
  },
  Q: { width: 0.74, paths: [[A(0.36, 0.5, 0.34, 0, 360)], [M(0.5, 0.74), L(0.7, 1.02)]] },
  R: {
    width: 0.64,
    paths: [
      [M(0.08, 1), L(0.08, 0.04), L(0.34, 0.04), A(0.34, 0.28, 0.24, -90, 90), L(0.08, 0.52)],
      [M(0.3, 0.52), L(0.6, 1)],
    ],
  },
  S: {
    width: 0.6,
    paths: [[A(0.3, 0.26, 0.24, 30, 260), A(0.3, 0.72, 0.26, 200, 430)]],
  },
  T: { width: 0.6, paths: [[M(0.02, 0.04), L(0.58, 0.04)], [M(0.3, 0.04), L(0.3, 1)]] },
  U: { width: 0.68, paths: [[M(0.08, 0.04), L(0.08, 0.66), A(0.34, 0.66, 0.26, 180, 360), L(0.6, 0.04)]] },
  V: { width: 0.66, paths: [[M(0.02, 0.04), L(0.33, 1), L(0.64, 0.04)]] },
  W: { width: 0.94, paths: [[M(0.02, 0.04), L(0.24, 1), L(0.46, 0.28), L(0.68, 1), L(0.9, 0.04)]] },
  X: { width: 0.64, paths: [[M(0.04, 0.04), L(0.6, 1)], [M(0.6, 0.04), L(0.04, 1)]] },
  Y: { width: 0.62, paths: [[M(0.03, 0.04), L(0.31, 0.5), L(0.59, 0.04)], [M(0.31, 0.5), L(0.31, 1)]] },
  Z: { width: 0.6, paths: [[M(0.04, 0.04), L(0.56, 0.04), L(0.04, 1), L(0.58, 1)]] },

  // ── Punctuation ─────────────────────────────────────────────────────────
  '-': { width: 0.44, paths: [[M(0.06, 0.56), L(0.38, 0.56)]] },
  '\u2013': { width: 0.58, paths: [[M(0.04, 0.56), L(0.54, 0.56)]] },
  '.': { width: 0.24, paths: [[M(0.12, 0.97), L(0.12, 1)]] },
  ',': { width: 0.24, paths: [[M(0.14, 0.94), L(0.06, 1.08)]] },
  ':': { width: 0.24, paths: [[M(0.12, 0.34), L(0.12, 0.37)], [M(0.12, 0.97), L(0.12, 1)]] },
  '/': { width: 0.5, paths: [[M(0.04, 1), L(0.44, 0.02)]] },
  '(': { width: 0.34, paths: [[A(0.36, 0.5, 0.5, 145, 215)]] },
  ')': { width: 0.34, paths: [[A(-0.04, 0.5, 0.5, -35, 35)]] },
  '&': {
    width: 0.72,
    paths: [[A(0.28, 0.24, 0.2, 90, 340), L(0.62, 1), M(0.44, 0.06), A(0.3, 0.72, 0.3, 300, 560)]],
  },
  '+': { width: 0.56, paths: [[M(0.1, 0.54), L(0.46, 0.54)], [M(0.28, 0.36), L(0.28, 0.72)]] },
  '"': { width: 0.3, paths: [[M(0.08, 0.04), L(0.06, 0.22)], [M(0.22, 0.04), L(0.2, 0.22)]] },
  "'": { width: 0.18, paths: [[M(0.09, 0.04), L(0.07, 0.22)]] },
  '!': { width: 0.24, paths: [[M(0.12, 0.04), L(0.12, 0.66)], [M(0.12, 0.97), L(0.12, 1)]] },
  '?': { width: 0.54, paths: [[A(0.27, 0.24, 0.21, 180, 400), L(0.27, 0.66)], [M(0.27, 0.97), L(0.27, 1)]] },
  '\u00d7': { width: 0.5, paths: [[M(0.1, 0.4), L(0.4, 0.7)], [M(0.4, 0.4), L(0.1, 0.7)]] },
};

/** Fallback so an unmapped character never crashes a render. */
const MISSING: Glyph = { width: 0.5, paths: [[M(0.08, 0.04), L(0.42, 0.04), L(0.42, 1), L(0.08, 1), L(0.08, 0.04)]] };

/** Degrees to radians, in the y-down screen convention. */
const rad = (deg: number): number => (deg * Math.PI) / 180;

/** Flattens an arc into a polyline, with segment count scaled to its size. */
function flattenArc(
  cx: number, cy: number, r: number, a0: number, a1: number,
  scale: number,
): number[] {
  const sweep = Math.abs(a1 - a0);
  // Roughly one segment per 3 degrees, bounded so tiny arcs stay cheap and
  // large ones stay smooth at high raster sizes.
  const steps = Math.max(4, Math.min(96, Math.ceil((sweep / 360) * Math.max(16, r * scale * 0.9))));
  const points: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = a0 + ((a1 - a0) * i) / steps;
    points.push(cx + Math.cos(rad(t)) * r, cy + Math.sin(rad(t)) * r);
  }
  return points;
}

export interface TextMetrics {
  width: number;
  height: number;
}

export interface DrawTextOptions {
  /** Cap height in pixels. */
  size: number;
  color: string;
  /** Stroke weight as a fraction of size. 0.1 reads as regular, 0.16 as bold. */
  weight?: number;
  /** Extra advance between glyphs, as a fraction of size. */
  tracking?: number;
  align?: 'left' | 'center' | 'right';
  alpha?: number;
}

/** Advance width of `text`, in pixels, before any alignment. */
export function measureText(text: string, size: number, tracking = 0.06): number {
  const upper = text.toUpperCase();
  let total = 0;
  for (const char of upper) {
    const glyph = GLYPHS[char] ?? MISSING;
    total += (glyph.width + tracking) * size;
  }
  // The final glyph contributes no trailing tracking.
  return Math.max(0, total - tracking * size);
}

export function textMetrics(text: string, size: number, tracking = 0.06): TextMetrics {
  return { width: measureText(text, size, tracking), height: size };
}

/**
 * Converts `text` into stroke polylines positioned at (x, y).
 *
 * `y` is the **cap line**, not the baseline: for the short all-caps strings
 * these images use, aligning to the top of the letters is what makes rows line
 * up predictably against grid cells and panel edges.
 *
 * Returned separately from drawing so callers can measure, transform or reuse
 * the geometry — the mockup slots place text onto angled surfaces.
 */
export function textPolylines(
  text: string,
  x: number, y: number,
  options: DrawTextOptions,
): number[][] {
  const size = options.size;
  const tracking = options.tracking ?? 0.06;
  const upper = text.toUpperCase();

  const total = measureText(upper, size, tracking);
  let cursor =
    options.align === 'center' ? x - total / 2
    : options.align === 'right' ? x - total
    : x;

  const out: number[][] = [];

  for (const char of upper) {
    const glyph = GLYPHS[char] ?? MISSING;

    for (const path of glyph.paths) {
      let points: number[] = [];
      for (const cmd of path) {
        if (cmd[0] === 'M') {
          // A move starts a new polyline; flush whatever preceded it.
          if (points.length >= 4) out.push(points);
          points = [cursor + cmd[1] * size, y + cmd[2] * size];
        } else if (cmd[0] === 'L') {
          points.push(cursor + cmd[1] * size, y + cmd[2] * size);
        } else {
          const arc = flattenArc(cmd[1], cmd[2], cmd[3], cmd[4], cmd[5], size);
          for (let i = 0; i < arc.length; i += 2) {
            points.push(cursor + arc[i]! * size, y + arc[i + 1]! * size);
          }
        }
      }
      if (points.length >= 4) out.push(points);
    }

    cursor += (glyph.width + tracking) * size;
  }

  return out;
}

/** True when every character in `text` has a real glyph. */
export function isFullySupported(text: string): boolean {
  for (const char of text.toUpperCase()) {
    if (!GLYPHS[char]) return false;
  }
  return true;
}

/** Characters with no glyph, for diagnostics. */
export function unsupportedCharacters(text: string): string[] {
  const missing = new Set<string>();
  for (const char of text.toUpperCase()) {
    if (!GLYPHS[char]) missing.add(char);
  }
  return [...missing];
}

export function glyphCount(): number {
  return Object.keys(GLYPHS).length;
}
