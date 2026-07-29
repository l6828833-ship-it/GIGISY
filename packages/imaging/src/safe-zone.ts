/**
 * Etsy crop safety.
 *
 * Etsy does not display listing images at one aspect ratio. As of 2026 it crops
 * to 4:3, 3:4 and 1:1 depending on whether the buyer is in mobile browse,
 * desktop search, or looking at your shop page. There is therefore no "correct"
 * ratio to design for — there is only a region that survives every crop.
 *
 * For a square source, centre-cropping to 4:3 removes the top and bottom bands,
 * and cropping to 3:4 removes the left and right bands. The intersection of all
 * three crops is a centred square whose side is 3/4 of the image. Anything
 * outside that is content you are gambling will be visible.
 *
 * The practical failure this prevents: a hero image whose product fills the frame
 * looks perfect in the editor and then has its title cropped off in mobile
 * search — which is the one surface where the thumbnail decides the click.
 *
 * Reference: Etsy's image requirements recommend at least 2000x2000px
 * (https://help.etsy.com/hc/en-us/articles/115015663347), and the multi-ratio
 * cropping behaviour is documented at
 * https://www.designkit.com/blog/etsy-listing-photo-size-guide
 *
 * Content was rephrased for compliance with licensing restrictions.
 */

import { Canvas } from './raster.ts';
import type { RasterData } from './png.ts';

/** The aspect ratios Etsy is known to crop listing images to. */
export const ETSY_CROP_RATIOS: Array<{ label: string; ratio: number; surface: string }> = [
  { label: '4:3', ratio: 4 / 3, surface: 'desktop search' },
  { label: '3:4', ratio: 3 / 4, surface: 'mobile browse' },
  { label: '1:1', ratio: 1, surface: 'shop page and desktop thumbnail' },
];

/**
 * Fraction of a square image guaranteed visible under every Etsy crop.
 *
 * 0.75 is not a safety margin plucked from the air: it is exactly the width of
 * the 3:4 crop of a square, and exactly the height of the 4:3 crop. Critical
 * content inside it survives all three ratios by construction.
 */
export const SAFE_FRACTION = 0.75;

export interface SafeZone {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The region of a square image that survives every Etsy crop. */
export function safeZone(size: number): SafeZone {
  const side = size * SAFE_FRACTION;
  const inset = (size - side) / 2;
  return { x: inset, y: inset, width: side, height: side };
}

/** Rectangle Etsy would show at a given ratio, centre-cropped. */
export function cropRect(
  width: number,
  height: number,
  ratio: number,
): SafeZone {
  const sourceRatio = width / height;
  if (sourceRatio > ratio) {
    // Source is wider than the target: crop the sides.
    const w = height * ratio;
    return { x: (width - w) / 2, y: 0, width: w, height };
  }
  // Source is taller: crop the top and bottom.
  const h = width / ratio;
  return { x: 0, y: (height - h) / 2, width, height: h };
}

/** Produces the crop Etsy would display, for visual inspection. */
export function applyCrop(source: RasterData, ratio: number): Canvas {
  const rect = cropRect(source.width, source.height, ratio);
  const canvas = Canvas.from(source);
  return canvas.cropped(
    Math.round(rect.x), Math.round(rect.y),
    Math.round(rect.width), Math.round(rect.height),
  );
}

export interface InkCoverage {
  /** Count of sampled pixels meaningfully darker than the page background. */
  inkPixels: number;
  /** Pixels sampled, so counts from different regions can be compared. */
  sampled: number;
  /** inkPixels / sampled. */
  inkFraction: number;
  /** Distinct colours found, as a crude "is there content here" signal. */
  distinctColours: number;
}

const luminanceAt = (source: RasterData, x: number, y: number): number => {
  const cx = Math.max(0, Math.min(source.width - 1, x));
  const cy = Math.max(0, Math.min(source.height - 1, y));
  const i = (cy * source.width + cx) * 4;
  return 0.299 * source.data[i]! + 0.587 * source.data[i + 1]! + 0.114 * source.data[i + 2]!;
};

/**
 * Counts *structural* content in a region, via local contrast.
 *
 * Measuring darkness was wrong, and two failing runs were needed to see why.
 * These compositions use soft background gradients and vignettes for depth, and
 * an absolute luminance threshold counts every one of those as content — so a
 * page with a gradient darkening toward the bottom looked "edge-weighted" and
 * failed crop safety, when in fact the bottom of the image held nothing but a
 * slightly darker white.
 *
 * Local contrast fixes it exactly: a smooth gradient has near-zero difference
 * between neighbouring pixels, while a grid line, a numeral or a panel edge has a
 * large one. So this counts the things a buyer can actually see and ignores the
 * things they cannot.
 */
export function measureInk(
  source: RasterData,
  region?: SafeZone,
  options: { stride?: number; contrastThreshold?: number } = {},
): InkCoverage {
  const stride = options.stride ?? 3;
  // 10 luminance levels across a 2-pixel span: comfortably above the couple of
  // levels a gradient shifts, comfortably below an anti-aliased line edge.
  const threshold = options.contrastThreshold ?? 10;
  const r = region ?? { x: 0, y: 0, width: source.width, height: source.height };

  const rawX0 = Math.max(0, Math.floor(r.x));
  const rawY0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(source.width, Math.ceil(r.x + r.width));
  const y1 = Math.min(source.height, Math.ceil(r.y + r.height));

  // Align sampling to a global lattice rather than starting at the region's own
  // origin. Without this, two regions sample two *different* sets of pixels and
  // their counts are not comparable — which produced a retention figure above
  // 100%, i.e. a crop appearing to contain more content than the whole image.
  const x0 = Math.ceil(rawX0 / stride) * stride;
  const y0 = Math.ceil(rawY0 / stride) * stride;

  let sampled = 0;
  let ink = 0;
  const colours = new Set<number>();

  for (let y = y0; y < y1; y += stride) {
    for (let x = x0; x < x1; x += stride) {
      const i = (y * source.width + x) * 4;
      sampled++;

      // Central-difference gradient magnitude, which ignores smooth ramps.
      const contrast =
        Math.abs(luminanceAt(source, x + 1, y) - luminanceAt(source, x - 1, y)) +
        Math.abs(luminanceAt(source, x, y + 1) - luminanceAt(source, x, y - 1));
      if (contrast > threshold) ink++;

      if (colours.size < 64) {
        colours.add((source.data[i]! << 16) | (source.data[i + 1]! << 8) | source.data[i + 2]!);
      }
    }
  }

  return {
    inkPixels: ink,
    sampled,
    inkFraction: sampled === 0 ? 0 : ink / sampled,
    distinctColours: colours.size,
  };
}

export interface CropSafetyReport {
  safe: boolean;
  /** Share of the image's total content that falls inside the safe centre. */
  safeZoneRetention: number;
  /** Per-ratio share of total content that survives the crop. */
  crops: Array<{
    label: string;
    surface: string;
    retention: number;
    ok: boolean;
  }>;
  warnings: string[];
}

/**
 * Verifies an image still communicates under every Etsy crop.
 *
 * The metric is **retention**, not absolute coverage: what share of the image's
 * total content still falls inside the region Etsy displays.
 *
 * Absolute coverage is the wrong test and it took a failing run to see why. A
 * calendar page is line art — thin grid rules and small numerals over white — so
 * it legitimately has only 1-3% dark pixels. Judged on absolute coverage, every
 * correctly-centred calendar looks "nearly empty", while a badly-centred one with
 * a heavy dark band along one edge would pass. Retention inverts that: a
 * well-centred design keeps nearly all its content in every crop, regardless of
 * how sparse that content is.
 *
 * A 1:1 crop of a square image removes nothing, so its retention should be
 * exactly 1.0 — which makes it a free correctness check on the metric itself.
 */
export function checkCropSafety(
  source: RasterData,
  options: {
    minRetention?: number;
    /**
     * A single continuous surface rather than discrete composed elements.
     *
     * Full-bleed images crop gracefully: a magnified calendar that loses a third
     * of its frame is still a magnified calendar. They are judged on whether
     * detail is at least *uniformly* distributed — i.e. the crop loses no more
     * than its share of the area — rather than on concentrating content centrally.
     */
    fullBleed?: boolean;
  } = {},
): CropSafetyReport {
  const minRetention = options.minRetention ?? 0.6;
  const fullBleed = options.fullBleed ?? false;

  /** Pass criterion for a region covering `areaFraction` of the image. */
  const passes = (retention: number, areaFraction: number): boolean =>
    fullBleed
      // Allow a 10% tolerance below strictly uniform, for anti-aliasing noise.
      ? retention >= areaFraction * 0.9
      : retention >= minRetention;
  const warnings: string[] = [];

  // One threshold for every region, so the counts are directly comparable.
  const threshold = 10;
  const total = measureInk(source, undefined, { contrastThreshold: threshold });

  if (total.inkPixels === 0) {
    return {
      safe: false,
      safeZoneRetention: 0,
      crops: ETSY_CROP_RATIOS.map((e) => ({
        label: e.label, surface: e.surface, retention: 0, ok: false,
      })),
      warnings: ['The image is blank — no structural detail detected anywhere.'],
    };
  }

  const zone = source.width === source.height
    ? safeZone(source.width)
    : { x: 0, y: 0, width: source.width, height: source.height };
  const safeRetention =
    measureInk(source, zone, { contrastThreshold: threshold }).inkPixels / total.inkPixels;

  const safeArea = (zone.width * zone.height) / (source.width * source.height);
  if (!passes(safeRetention, safeArea)) {
    warnings.push(
      `Only ${(safeRetention * 100).toFixed(0)}% of this image's content sits in the ` +
      `crop-safe centre (which is ${(safeArea * 100).toFixed(0)}% of the area), so ` +
      `${(100 - safeRetention * 100).toFixed(0)}% of it can be cut on some Etsy surface. ` +
      `Move key elements inward.`,
    );
  }

  const crops = ETSY_CROP_RATIOS.map((entry) => {
    const rect = cropRect(source.width, source.height, entry.ratio);
    const retention =
      measureInk(source, rect, { contrastThreshold: threshold }).inkPixels / total.inkPixels;
    const area = (rect.width * rect.height) / (source.width * source.height);
    const ok = passes(retention, area);
    if (!ok) {
      warnings.push(
        `The ${entry.label} crop (${entry.surface}) loses ` +
        `${((1 - retention) * 100).toFixed(0)}% of the image's content.`,
      );
    }
    return { label: entry.label, surface: entry.surface, retention, ok };
  });

  return { safe: warnings.length === 0, safeZoneRetention: safeRetention, crops, warnings };
}

/**
 * Draws the safe zone and crop boundaries onto a copy, for eyeballing a layout.
 *
 * Diagnostic only — never composited into a listing image.
 */
export function annotateCropGuides(source: RasterData): Canvas {
  const canvas = Canvas.from(source);
  const size = Math.min(source.width, source.height);
  const line = Math.max(2, size * 0.004);

  for (const entry of ETSY_CROP_RATIOS) {
    const rect = cropRect(source.width, source.height, entry.ratio);
    canvas.strokeRect(rect.x, rect.y, rect.width, rect.height, '#ff3b30', line, 0.55);
  }

  if (source.width === source.height) {
    const zone = safeZone(source.width);
    canvas.strokeRect(zone.x, zone.y, zone.width, zone.height, '#34c759', line * 1.4, 0.9);
  }

  return canvas;
}
