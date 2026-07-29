/** Small numeric helpers. All tolerate null/undefined/NaN inputs. */

export function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function num(v: unknown, fallback = 0): number {
  return isNum(v) ? v : fallback;
}

export function clamp(v: number, lo = 0, hi = 100): number {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

export function round(v: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

export function compact(values: Array<number | null | undefined>): number[] {
  return values.filter(isNum);
}

export function sum(values: Array<number | null | undefined>): number {
  return compact(values).reduce((a, b) => a + b, 0);
}

export function mean(values: Array<number | null | undefined>): number {
  const v = compact(values);
  return v.length ? sum(v) / v.length : 0;
}

/** Linear-interpolated percentile. `p` in [0,1]. */
export function percentile(
  values: Array<number | null | undefined>,
  p: number,
): number {
  const v = compact(values).sort((a, b) => a - b);
  if (v.length === 0) return 0;
  if (v.length === 1) return v[0]!;
  const idx = clamp(p, 0, 1) * (v.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return v[lo]!;
  return v[lo]! + (v[hi]! - v[lo]!) * (idx - lo);
}

export function median(values: Array<number | null | undefined>): number {
  return percentile(values, 0.5);
}

/**
 * Maps a heavy-tailed count (sales, favorites, search volume) onto 0-100.
 * `saturationPoint` is the value that should score ~100.
 *
 * Etsy metrics span 5+ orders of magnitude, so a linear scale would collapse
 * everything below the top 1% into a single bucket. Log scaling keeps the
 * mid-market legible, which is where a new seller actually competes.
 */
export function logScore(value: unknown, saturationPoint: number): number {
  const v = num(value, 0);
  if (v <= 0) return 0;
  if (saturationPoint <= 1) return v > 0 ? 100 : 0;
  const score = (Math.log10(1 + v) / Math.log10(1 + saturationPoint)) * 100;
  return clamp(score);
}

/** Maps a value onto 0-100 within an explicit linear range. */
export function rangeScore(value: unknown, lo: number, hi: number): number {
  const v = num(value, lo);
  if (hi <= lo) return 0;
  return clamp(((v - lo) / (hi - lo)) * 100);
}

/**
 * Weighted average that ignores null components and renormalises the weights,
 * so a missing signal dilutes confidence instead of silently scoring zero.
 */
export function weighted(
  parts: Array<{ value: number | null | undefined; weight: number }>,
): { score: number; coverage: number } {
  let acc = 0;
  let usedWeight = 0;
  let totalWeight = 0;
  for (const p of parts) {
    totalWeight += p.weight;
    if (isNum(p.value)) {
      acc += p.value * p.weight;
      usedWeight += p.weight;
    }
  }
  if (usedWeight === 0) return { score: 0, coverage: 0 };
  return {
    score: clamp(acc / usedWeight),
    coverage: totalWeight === 0 ? 0 : usedWeight / totalWeight,
  };
}

/** Deterministic 32-bit hash — used for stable blueprint ids. */
export function hash32(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
