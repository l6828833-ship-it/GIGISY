/**
 * The ten Etsy listing image slots.
 *
 * The commercially important observation is in the `cost` field on each slot:
 *
 *   **Seven of the ten slots are pure geometry.** The hero, the colourway grid,
 *   the size chart, the instructions graphic, the what-you-get stack, the
 *   colour-vs-monochrome comparison and the typography close-up are all just the
 *   product drawn at different scales with labels. They contain no photographic
 *   content, so generating them with an image model is paying roughly 19c apiece
 *   for something a few hundred lines of geometry produce for nothing.
 *
 *   **Three slots need a real-world scene** — a desk, a wall, hands. But the
 *   scene does not vary with the product. A light oak desk is the same desk
 *   whether the calendar on it is boho or monochrome, and whether it is 2026 or
 *   undated. So those are *shared plates*: generate a handful once, composite
 *   every product into them forever.
 *
 * That is the whole answer to cheap images. The per-listing image cost is not
 * "ten images"; it is zero, plus a one-time scene library amortised across the
 * entire catalogue.
 */

import {
  monthGrid,
  themeById,
  type Theme,
  type WeekStart,
} from '@artisan-forge/render';
import { Canvas } from './raster.ts';
import { drawText, measureText } from './draw.ts';
import { renderMonthPage, renderUndatedPage, pageDimensions } from './page.ts';
import type { RasterData } from './png.ts';
import { SAFE_FRACTION, safeZone } from './safe-zone.ts';

/** How a slot is produced, and therefore what it costs. */
export type SlotCost =
  /** Pure geometry. No API call, no money. */
  | 'free-vector'
  /** Needs a photographic plate, shared across the whole catalogue. */
  | 'shared-plate';

export type SlotRole =
  | 'hero'
  | 'colourways'
  | 'what-you-get'
  | 'sizes'
  | 'instructions'
  | 'colour-vs-mono'
  | 'typography'
  | 'scene-desk'
  | 'scene-wall'
  | 'scene-hands';

export interface SlotSpec {
  slot: number;
  role: SlotRole;
  cost: SlotCost;
  label: string;
  /** Why this slot earns its place in the listing. */
  purpose: string;
  /**
   * How the image fills the frame, which determines how it should crop.
   *
   * `composed` images have discrete elements — panels, labels, a product on a
   * background — and every one of those must survive Etsy's crops, so their
   * content has to concentrate in the safe centre.
   *
   * `full-bleed` images are a single continuous surface, like a magnified detail
   * shot. They crop gracefully by definition: losing a third of a zoomed
   * calendar still shows a zoomed calendar. Holding them to the same
   * concentration bar as a composed image flags correct output as broken.
   */
  composition: 'composed' | 'full-bleed';
}

/**
 * Slot plan, in Etsy rank order.
 *
 * Rank 1 is the search thumbnail and decides the click, so it is the plain
 * product on a clean background — the thing buyers are actually scanning for.
 * Lifestyle scenes rank lower deliberately: they sell the product once someone
 * is already looking, but they lose thumbnail comparisons against a clear
 * product shot.
 */
export const SLOT_PLAN: SlotSpec[] = [
  { slot: 1, role: 'hero', cost: 'free-vector', composition: 'composed', label: 'Hero product', purpose: 'Search thumbnail. Must read clearly at 300x300px.' },
  { slot: 2, role: 'scene-desk', cost: 'shared-plate', composition: 'full-bleed', label: 'Desk flat-lay', purpose: 'Establishes real-world context and scale.' },
  { slot: 3, role: 'colourways', cost: 'free-vector', composition: 'composed', label: 'Colourway grid', purpose: 'Shows the range and drives cross-listing browsing.' },
  { slot: 4, role: 'scene-wall', cost: 'shared-plate', composition: 'full-bleed', label: 'Framed on a wall', purpose: 'Shows the product in its intended use.' },
  { slot: 5, role: 'what-you-get', cost: 'free-vector', composition: 'composed', label: "What you'll receive", purpose: 'Pre-empts the most common pre-purchase question.' },
  { slot: 6, role: 'sizes', cost: 'free-vector', composition: 'composed', label: 'Size comparison', purpose: 'Prevents the most common refund cause: wrong paper size.' },
  { slot: 7, role: 'instructions', cost: 'free-vector', composition: 'composed', label: 'How it works', purpose: 'Removes purchase hesitation about editing and printing.' },
  { slot: 8, role: 'typography', cost: 'free-vector', composition: 'full-bleed', label: 'Detail close-up', purpose: 'Demonstrates print quality and legibility.' },
  { slot: 9, role: 'colour-vs-mono', cost: 'free-vector', composition: 'composed', label: 'Colour and printer-friendly', purpose: 'Answers the ink-cost objection directly.' },
  { slot: 10, role: 'scene-hands', cost: 'shared-plate', composition: 'full-bleed', label: 'Held in hands', purpose: 'Final scale and tactility cue.' },
];

export function slotCostSummary(): { free: number; plates: number; total: number } {
  const free = SLOT_PLAN.filter((s) => s.cost === 'free-vector').length;
  return { free, plates: SLOT_PLAN.length - free, total: SLOT_PLAN.length };
}

/** ─────────────────────────── Generation context ────────────────────────── */

export interface SlotContext {
  theme: Theme;
  /** Null for undated products. */
  year: number | null;
  weekStart: WeekStart;
  landscape: boolean;
  productLabel: string;
  /** Rendered small in a corner, if provided. */
  brandText?: string;
  /** Output edge length. Etsy recommends 2000px on the shortest side. */
  size?: number;
  /** Theme ids used for the colourway grid. Defaults to a sensible spread. */
  colourwayThemeIds?: string[];
  /** Decoded scene plates, keyed by role. Missing roles are skipped. */
  plates?: Partial<Record<'scene-desk' | 'scene-wall' | 'scene-hands', RasterData>>;
}

export interface GeneratedSlot {
  slot: number;
  role: SlotRole;
  cost: SlotCost;
  png: Uint8Array;
  width: number;
  height: number;
  bytes: number;
}

/** Renders the product page at a given pixel width, honouring undated products. */
function productPage(ctx: SlotContext, width: number, themeOverride?: Theme): Canvas {
  const theme = themeOverride ?? ctx.theme;
  const options = {
    width,
    theme,
    landscape: ctx.landscape,
    paper: 'LETTER' as const,
    markHolidays: true,
  };
  return ctx.year === null
    ? renderUndatedPage(ctx.weekStart, options)
    : renderMonthPage(monthGrid(ctx.year, 1, ctx.weekStart), options);
}

/** Places a page onto a canvas with a soft shadow, scaled to fit a box. */
function placePage(
  canvas: Canvas,
  page: Canvas,
  boxX: number, boxY: number, boxW: number, boxH: number,
  opts: { shadow?: boolean; shadowBlur?: number } = {},
): { x: number; y: number; w: number; h: number } {
  const scale = Math.min(boxW / page.width, boxH / page.height);
  const w = page.width * scale;
  const h = page.height * scale;
  const x = boxX + (boxW - w) / 2;
  const y = boxY + (boxH - h) / 2;

  if (opts.shadow !== false) {
    canvas.dropShadow(x, y, w, h, {
      blur: opts.shadowBlur ?? Math.round(w * 0.045),
      offsetY: Math.round(w * 0.02),
      opacity: 0.22,
    });
  }
  canvas.drawImage(page.raster, x, y, w, h);
  return { x, y, w, h };
}

/** Small caption under a composition. */
function caption(canvas: Canvas, text: string, y: number, theme: Theme, size: number): void {
  drawText(canvas, text, canvas.width / 2, y, {
    size,
    color: theme.mutedText,
    align: 'center',
    weight: 0.11,
    tracking: 0.2,
  });
}

/** ─────────────────────────── Free vector slots ─────────────────────────── */

/** Slot 1 — the search thumbnail. */
export function renderHero(ctx: SlotContext): Canvas {
  const size = ctx.size ?? 2000;
  const theme = ctx.theme;
  const canvas = new Canvas(size, size, '#ffffff');

  // A very slight vertical wash reads as studio lighting rather than flat white,
  // which helps the product edge separate from Etsy's white grid background.
  canvas.fillGradient(0, 0, size, size, {
    from: '#ffffff',
    to: shiftToward(theme.page, '#f2efe9', 0.55),
    direction: 'vertical',
  });

  // Fit the product inside the region that survives every Etsy crop.
  //
  // Etsy shows this image at 4:3, 3:4 and 1:1 depending on the buyer's surface,
  // so a product filling the frame gets its top cropped in desktop search and
  // its sides cropped in mobile browse. The crop-safe centre is the only area
  // guaranteed visible everywhere, and slot 1 is the thumbnail that decides the
  // click — it is the last place to gamble.
  const zone = safeZone(size);
  const page = productPage(ctx, Math.round(size * 0.9));
  // 0.94 rather than 1.0 so the drop shadow lands inside the safe zone too;
  // a shadow clipped by the crop reads as a rendering fault.
  placePage(canvas, page, zone.x, zone.y, zone.width, zone.height * 0.94, {
    shadowBlur: Math.round(size * 0.024),
  });

  if (ctx.brandText) {
    drawText(canvas, ctx.brandText, size / 2, zone.y + zone.height - size * 0.008, {
      size: size * 0.019,
      color: theme.mutedText,
      align: 'center',
      weight: 0.11,
      tracking: 0.3,
    });
  }

  return canvas.flatten('#ffffff');
}

/** Slot 3 — four themes of the same product, side by side. */
export function renderColourways(ctx: SlotContext): Canvas {
  const size = ctx.size ?? 2000;
  const canvas = new Canvas(size, size, '#ffffff');
  canvas.fill(shiftToward(ctx.theme.page, '#ffffff', 0.4));

  const ids = (ctx.colourwayThemeIds ?? [
    ctx.theme.id, 'minimalist', 'boho', 'sage-green', 'terracotta', 'pastel',
  ])
    // Keep the listing's own theme first, then three others.
    .filter((id, i, arr) => arr.indexOf(id) === i)
    .slice(0, 4);

  const headerH = size * 0.1;
  drawText(canvas, `${ids.length} Colourways`, size / 2, headerH * 0.42, {
    size: size * 0.036,
    color: ctx.theme.headerText,
    align: 'center',
    weight: 0.1,
    tracking: 0.18,
  });

  const gap = size * 0.035;
  const cellW = (size - gap * 3) / 2;
  const cellH = (size - headerH - gap * 3) / 2;

  ids.forEach((id, i) => {
    let theme: Theme;
    try {
      theme = themeById(id);
    } catch {
      theme = ctx.theme;
    }
    const col = i % 2;
    const row = Math.floor(i / 2);
    const x = gap + col * (cellW + gap);
    const y = headerH + gap + row * (cellH + gap);

    const page = productPage(ctx, Math.round(cellW * 1.6), theme);
    const placed = placePage(canvas, page, x, y, cellW, cellH * 0.86, {
      shadowBlur: Math.round(cellW * 0.03),
    });
    drawText(canvas, theme.label, x + cellW / 2, placed.y + placed.h + cellH * 0.045, {
      size: size * 0.019,
      color: ctx.theme.mutedText,
      align: 'center',
      weight: 0.11,
      tracking: 0.16,
    });
  });

  return canvas.flatten('#ffffff');
}

/** Slot 5 — an overlapping fan of pages with a file summary. */
export function renderWhatYouGet(
  ctx: SlotContext,
  files: Array<{ description: string }>,
): Canvas {
  const size = ctx.size ?? 2000;
  const canvas = new Canvas(size, size, '#ffffff');
  canvas.fillGradient(0, 0, size, size, {
    from: '#ffffff',
    to: shiftToward(ctx.theme.page, '#eeeae2', 0.6),
    direction: 'vertical',
  });

  drawText(canvas, "What You'll Receive", size / 2, size * 0.062, {
    size: size * 0.038,
    color: ctx.theme.headerText,
    align: 'center',
    weight: 0.1,
    tracking: 0.14,
  });

  // Fan three copies with a slight offset and rotation for depth.
  const page = productPage(ctx, Math.round(size * 0.52));
  const baseW = size * 0.36;
  const baseH = baseW * (page.height / page.width);
  const cx = size / 2;
  const cy = size * 0.38;

  for (let i = 2; i >= 0; i--) {
    const angle = (i - 1) * 0.055;
    const offsetX = (i - 1) * size * 0.055;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const scale = baseW / page.width;

    // Rotate about the page centre, then translate into place.
    const halfW = baseW / 2;
    const halfH = baseH / 2;
    const e = cx + offsetX - (cos * halfW - sin * halfH);
    const f = cy - (sin * halfW + cos * halfH);

    canvas.dropShadow(cx + offsetX - halfW, cy - halfH, baseW, baseH, {
      blur: Math.round(size * 0.02),
      offsetY: Math.round(size * 0.008),
      opacity: 0.18,
    });
    canvas.drawImageTransformed(page.raster, {
      a: cos * scale, b: sin * scale,
      c: -sin * scale, d: cos * scale,
      e, f,
    });
  }

  // File list, kept inside the crop-safe centre. Previously it ran to 90% of
  // the height and over half of it was cropped on desktop search — losing
  // exactly the information this slot exists to convey.
  const listTop = size * 0.63;
  const lineH = size * 0.037;
  const bullets = files.slice(0, 5).map((f) => f.description);
  bullets.forEach((text, i) => {
    const y = listTop + i * lineH;
    canvas.fillRoundRect(size * 0.18, y + size * 0.007, size * 0.011, size * 0.011, size * 0.0055, ctx.theme.accent);
    drawText(canvas, text, size * 0.215, y, {
      size: size * 0.0175,
      color: ctx.theme.dayText,
      weight: 0.1,
      tracking: 0.05,
    });
  });

  return canvas.flatten('#ffffff');
}

/** Slot 6 — US Letter beside A4, to scale, with dimensions. */
export function renderSizeChart(ctx: SlotContext): Canvas {
  const size = ctx.size ?? 2000;
  const theme = ctx.theme;
  const canvas = new Canvas(size, size, '#ffffff');
  canvas.fill(shiftToward(theme.page, '#ffffff', 0.35));

  drawText(canvas, 'Two Sizes Included', size / 2, size * 0.075, {
    size: size * 0.038,
    color: theme.headerText,
    align: 'center',
    weight: 0.1,
    tracking: 0.14,
  });

  // Draw both sheets at their true relative proportions.
  const letterRatio = 11 / 8.5;
  const a4Ratio = 297 / 210;
  const maxH = size * 0.5;
  const letterH = maxH;
  const letterW = letterH / letterRatio;
  const a4H = maxH * 1.02; // A4 is slightly taller and narrower than Letter.
  const a4W = a4H / a4Ratio;

  const gap = size * 0.07;
  const totalW = letterW + a4W + gap;
  const startX = (size - totalW) / 2;
  const baseY = size * 0.24;

  const sheets: Array<{ x: number; w: number; h: number; title: string; dims: string }> = [
    { x: startX, w: letterW, h: letterH, title: 'US Letter', dims: '8.5" x 11"' },
    { x: startX + letterW + gap, w: a4W, h: a4H, title: 'A4', dims: '210 x 297 mm' },
  ];

  for (const sheet of sheets) {
    canvas.dropShadow(sheet.x, baseY, sheet.w, sheet.h, {
      blur: Math.round(size * 0.016), offsetY: Math.round(size * 0.006), opacity: 0.2,
    });
    canvas.fillRect(sheet.x, baseY, sheet.w, sheet.h, '#ffffff');
    canvas.strokeRect(sheet.x, baseY, sheet.w, sheet.h, theme.gridLine, Math.max(1.5, size * 0.0016));

    // A miniature grid hints at the content without competing with the labels.
    const inset = sheet.w * 0.12;
    const gridTop = baseY + sheet.h * 0.26;
    const gridH = sheet.h * 0.56;
    const cols = 7;
    const rows = 5;
    const cw = (sheet.w - inset * 2) / cols;
    const ch = gridH / rows;
    for (let r = 0; r <= rows; r++) {
      const y = gridTop + ch * r;
      canvas.strokeLine(sheet.x + inset, y, sheet.x + sheet.w - inset, y, theme.gridLine, 1, 0.6);
    }
    for (let c = 0; c <= cols; c++) {
      const x = sheet.x + inset + cw * c;
      canvas.strokeLine(x, gridTop, x, gridTop + gridH, theme.gridLine, 1, 0.6);
    }
    canvas.fillRect(sheet.x + inset, baseY + sheet.h * 0.14, sheet.w - inset * 2, ch * 0.5, theme.headerBg);

    drawText(canvas, sheet.title, sheet.x + sheet.w / 2, baseY + sheet.h + size * 0.035, {
      size: size * 0.026, color: theme.headerText, align: 'center', weight: 0.12, tracking: 0.12,
    });
    drawText(canvas, sheet.dims, sheet.x + sheet.w / 2, baseY + sheet.h + size * 0.075, {
      size: size * 0.019, color: theme.mutedText, align: 'center', weight: 0.1, tracking: 0.1,
    });
  }

  caption(canvas, 'Both sizes in every download', size * 0.87, theme, size * 0.021);
  return canvas.flatten('#ffffff');
}

/** Slot 7 — three numbered steps. */
export function renderInstructions(ctx: SlotContext): Canvas {
  const size = ctx.size ?? 2000;
  const theme = ctx.theme;
  const canvas = new Canvas(size, size, '#ffffff');
  canvas.fill(shiftToward(theme.page, '#ffffff', 0.3));

  drawText(canvas, 'How It Works', size / 2, size * 0.075, {
    size: size * 0.038, color: theme.headerText, align: 'center', weight: 0.1, tracking: 0.14,
  });

  const steps: Array<[string, string]> = [
    ['Download', 'Instant PDF after checkout'],
    ['Print', 'At home or a copy shop'],
    ['Use', 'Reuse the file any time'],
  ];

  const panelH = size * 0.2;
  const gap = size * 0.045;
  const top = size * 0.19;

  steps.forEach(([title, subtitle], i) => {
    const y = top + i * (panelH + gap);
    canvas.fillRoundRect(size * 0.1, y, size * 0.8, panelH, size * 0.02, '#ffffff');
    canvas.strokeRect(size * 0.1, y, size * 0.8, panelH, theme.gridLine, Math.max(1.2, size * 0.0012), 0.7);

    // Numbered disc.
    const discR = panelH * 0.3;
    const discX = size * 0.1 + panelH * 0.5;
    const discY = y + panelH / 2;
    canvas.fillRoundRect(discX - discR, discY - discR, discR * 2, discR * 2, discR, theme.accent);
    drawText(canvas, String(i + 1), discX, discY - discR * 0.55, {
      size: discR * 1.1, color: '#ffffff', align: 'center', weight: 0.14,
    });

    drawText(canvas, title, size * 0.1 + panelH * 0.95, y + panelH * 0.29, {
      size: size * 0.032, color: theme.headerText, weight: 0.11, tracking: 0.08,
    });
    drawText(canvas, subtitle, size * 0.1 + panelH * 0.95, y + panelH * 0.6, {
      size: size * 0.019, color: theme.mutedText, weight: 0.1, tracking: 0.06,
    });
  });

  caption(canvas, 'No software to install', size * 0.9, theme, size * 0.021);
  return canvas.flatten('#ffffff');
}

/** Slot 9 — the themed version beside a printer-friendly monochrome one. */
export function renderColourVsMono(ctx: SlotContext): Canvas {
  const size = ctx.size ?? 2000;
  const theme = ctx.theme;
  const canvas = new Canvas(size, size, '#ffffff');
  canvas.fill('#fbfbfb');

  drawText(canvas, 'Colour + Printer Friendly', size / 2, size * 0.07, {
    size: size * 0.034, color: theme.headerText, align: 'center', weight: 0.1, tracking: 0.12,
  });

  const mono = themeById('monochrome-bold');
  const gap = size * 0.045;
  const cellW = (size - gap * 3) / 2;
  const cellH = size * 0.6;
  const y = size * 0.16;

  const pair: Array<[Theme, string]> = [
    [theme, theme.label],
    [mono, 'Ink-saving mono'],
  ];

  pair.forEach(([t, label], i) => {
    const x = gap + i * (cellW + gap);
    const page = productPage(ctx, Math.round(cellW * 1.5), t);
    const placed = placePage(canvas, page, x, y, cellW, cellH, {
      shadowBlur: Math.round(cellW * 0.035),
    });
    drawText(canvas, label, x + cellW / 2, placed.y + placed.h + size * 0.032, {
      size: size * 0.022, color: theme.mutedText, align: 'center', weight: 0.11, tracking: 0.12,
    });
  });

  caption(canvas, 'Both versions included', size * 0.9, theme, size * 0.021);
  return canvas.flatten('#ffffff');
}

/** Slot 8 — a magnified crop, to show print quality. */
export function renderTypographyDetail(ctx: SlotContext): Canvas {
  const size = ctx.size ?? 2000;
  const theme = ctx.theme;
  const canvas = new Canvas(size, size, '#ffffff');

  // Render large, then crop the masthead and first grid rows. Rendering at 2.2x
  // the output means the crop is genuinely sharp rather than an upscale.
  const page = productPage(ctx, Math.round(size * 2.2));
  const cropW = Math.round(page.width * 0.62);
  const cropH = cropW;
  const cropX = Math.round(page.width * 0.19);
  // Start below the masthead, on the weekday headers and numerals.
  //
  // Cropping from the top instead put the large month name in frame, which is
  // both less informative — the point of this slot is legibility of the *grid*,
  // not of a 40pt heading — and badly behaved under Etsy's 4:3 crop, where
  // losing the top band removed the single highest-contrast element and made the
  // image lose more content than its share of the area.
  const cropY = Math.round(page.height * 0.2);
  const crop = page.cropped(cropX, cropY, cropW, cropH);

  canvas.drawImage(crop.raster, 0, 0, size, size);

  // A soft vignette focuses the eye and hides the hard crop edges.
  const band = Math.round(size * 0.16);
  canvas.shade(0, 0, size, band, 0.97);
  canvas.shade(0, size - band, size, band, 0.96);

  // The caption band sits inside the crop-safe zone, not flush to the bottom
  // edge. Pinned to the edge it was the first thing Etsy's 4:3 crop removed —
  // which meant the one slot whose entire job is proving print quality lost the
  // sentence that says so.
  const zone = safeZone(size);
  const labelH = size * 0.1;
  const labelY = zone.y + zone.height - labelH;
  canvas.fillRect(zone.x, labelY, zone.width, labelH, theme.headerBg);
  drawText(canvas, 'Crisp 300 DPI print quality', size / 2, labelY + labelH * 0.34, {
    size: size * 0.026, color: theme.headerText, align: 'center', weight: 0.11, tracking: 0.14,
  });

  return canvas.flatten('#ffffff');
}

/** ─────────────────────────── Shared-plate slots ────────────────────────── */

/**
 * Placement of the product within a scene plate.
 *
 * Expressed as fractions of the plate so one description works at any plate
 * resolution. The rotation is what makes a composite read as photographed rather
 * than pasted — a perfectly axis-aligned product on an angled desk is the single
 * clearest tell of a fake mockup.
 */
export interface PlatePlacement {
  /** Centre of the product, as a fraction of plate width/height. */
  cx: number;
  cy: number;
  /** Product width as a fraction of plate width. */
  width: number;
  /** Rotation in degrees. */
  rotation: number;
  /** Shadow strength, 0-1. */
  shadow?: number;
}

/** Sensible default placements for the three scene roles. */
export const DEFAULT_PLACEMENTS: Record<'scene-desk' | 'scene-wall' | 'scene-hands', PlatePlacement> = {
  'scene-desk': { cx: 0.5, cy: 0.52, width: 0.46, rotation: -3.5, shadow: 0.3 },
  'scene-wall': { cx: 0.5, cy: 0.44, width: 0.34, rotation: 0, shadow: 0.35 },
  'scene-hands': { cx: 0.5, cy: 0.5, width: 0.44, rotation: 2, shadow: 0.22 },
};

/**
 * Composites the product into a photographic plate.
 *
 * When no plate is supplied this returns null rather than inventing one. A
 * synthesised "desk" drawn from rectangles looks worse than having nine images
 * instead of ten, and a visibly fake mockup costs more in trust than the slot
 * gains in completeness.
 */
export function renderScene(
  ctx: SlotContext,
  role: 'scene-desk' | 'scene-wall' | 'scene-hands',
  placement: PlatePlacement = DEFAULT_PLACEMENTS[role],
): Canvas | null {
  const plate = ctx.plates?.[role];
  if (!plate) return null;

  const size = ctx.size ?? 2000;
  const canvas = new Canvas(size, size, '#ffffff');

  // Cover-fit the plate, cropping the overflow.
  const scale = Math.max(size / plate.width, size / plate.height);
  const pw = plate.width * scale;
  const ph = plate.height * scale;
  canvas.drawImage(plate, (size - pw) / 2, (size - ph) / 2, pw, ph);

  const page = productPage(ctx, Math.round(size * 0.8));
  const targetW = size * placement.width;
  const targetH = targetW * (page.height / page.width);
  const angle = (placement.rotation * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const pageScale = targetW / page.width;

  const centreX = size * placement.cx;
  const centreY = size * placement.cy;
  const halfW = targetW / 2;
  const halfH = targetH / 2;

  canvas.dropShadow(centreX - halfW, centreY - halfH + targetH * 0.01, targetW, targetH, {
    blur: Math.round(size * 0.022),
    offsetY: Math.round(size * 0.01),
    opacity: placement.shadow ?? 0.28,
  });

  canvas.drawImageTransformed(page.raster, {
    a: cos * pageScale, b: sin * pageScale,
    c: -sin * pageScale, d: cos * pageScale,
    e: centreX - (cos * halfW - sin * halfH),
    f: centreY - (sin * halfW + cos * halfH),
  });

  return canvas.flatten('#ffffff');
}

/** ─────────────────────────── Orchestration ─────────────────────────────── */

export interface GenerateSlotsResult {
  slots: GeneratedSlot[];
  /** Slots that were planned but could not be produced. */
  skipped: Array<{ slot: number; role: SlotRole; reason: string }>;
  /** Images produced with no API call. */
  freeCount: number;
  /** Images that consumed a shared plate. */
  plateCount: number;
  totalBytes: number;
  elapsedMs: number;
}

/**
 * Generates every slot it can.
 *
 * Free slots always succeed. Scene slots are skipped with a reason when their
 * plate is absent, so a listing with no plates still ships seven strong images
 * rather than failing outright.
 */
export function generateSlots(
  ctx: SlotContext,
  files: Array<{ description: string }>,
  options: { pngLevel?: number } = {},
): GenerateSlotsResult {
  const started = Date.now();
  const slots: GeneratedSlot[] = [];
  const skipped: GenerateSlotsResult['skipped'] = [];

  const encode = (canvas: Canvas, spec: SlotSpec): void => {
    // Etsy images are opaque, so alpha is stripped: a quarter fewer bytes
    // before compression, for no visible difference.
    const png = canvas.toPng({ stripAlpha: true, level: options.pngLevel ?? 6 });
    slots.push({
      slot: spec.slot,
      role: spec.role,
      cost: spec.cost,
      png,
      width: canvas.width,
      height: canvas.height,
      bytes: png.byteLength,
    });
  };

  for (const spec of SLOT_PLAN) {
    switch (spec.role) {
      case 'hero': encode(renderHero(ctx), spec); break;
      case 'colourways': encode(renderColourways(ctx), spec); break;
      case 'what-you-get': encode(renderWhatYouGet(ctx, files), spec); break;
      case 'sizes': encode(renderSizeChart(ctx), spec); break;
      case 'instructions': encode(renderInstructions(ctx), spec); break;
      case 'colour-vs-mono': encode(renderColourVsMono(ctx), spec); break;
      case 'typography': encode(renderTypographyDetail(ctx), spec); break;
      case 'scene-desk':
      case 'scene-wall':
      case 'scene-hands': {
        const canvas = renderScene(ctx, spec.role);
        if (canvas) encode(canvas, spec);
        else {
          skipped.push({
            slot: spec.slot,
            role: spec.role,
            reason:
              `No "${spec.role}" plate available. Generate one shared plate per scene ` +
              `(see the scene prompts in this module) and it will be reused for every listing.`,
          });
        }
        break;
      }
    }
  }

  return {
    slots: slots.sort((a, b) => a.slot - b.slot),
    skipped,
    freeCount: slots.filter((s) => s.cost === 'free-vector').length,
    plateCount: slots.filter((s) => s.cost === 'shared-plate').length,
    totalBytes: slots.reduce((sum, s) => sum + s.bytes, 0),
    elapsedMs: Date.now() - started,
  };
}

/**
 * Prompts for the three shared scene plates.
 *
 * Note what these deliberately omit: any mention of a calendar, a year, a
 * colour palette or a style. The plate is an empty stage. Baking product
 * specifics into it would make it single-use and put you straight back to paying
 * per listing.
 *
 * Generate these once — three images, about 57 cents total — and they serve the
 * entire catalogue indefinitely. Free stock photography under a commercial
 * licence works equally well, as does a one-off purchased mockup pack.
 */
export const SCENE_PLATE_PROMPTS: Record<
  'scene-desk' | 'scene-wall' | 'scene-hands',
  { prompt: string; note: string }
> = {
  'scene-desk': {
    prompt:
      'Overhead flat-lay photograph of a light oak desk surface with a white ceramic mug, ' +
      'a slim brass pen and a small trailing plant arranged around the edges. ' +
      'Bright soft daylight from the upper left, gentle natural shadows. ' +
      'The centre of the frame is completely empty desk surface, unobstructed. ' +
      'No paper, no documents, no text, no calendar, no screens. Photorealistic, shallow depth of field.',
    note: 'Centre must be empty — the product is composited there.',
  },
  'scene-wall': {
    prompt:
      'Interior photograph of a warm white plaster wall with an empty thin natural-oak picture ' +
      'frame hanging at eye level, soft daylight raking from the left, a hint of a linen sofa ' +
      'edge at the bottom of the frame. The inside of the frame is plain empty white mount board. ' +
      'No artwork, no text, no poster. Photorealistic, styled interior photography.',
    note: 'Frame interior must be blank white so the product can be placed inside it.',
  },
  'scene-hands': {
    prompt:
      'Photograph of two hands holding a blank sheet of white paper at a slight angle, ' +
      'softly blurred bright home interior behind, natural window light. ' +
      'The sheet is completely blank white with no printing, no text, no lines. ' +
      'Photorealistic, natural skin tones, neutral sleeves.',
    note: 'The held sheet must be blank — it is replaced by the product render.',
  },
};

/** ─────────────────────────── Colour helpers ────────────────────────────── */

/** Mixes `color` toward `target` by `amount` (0-1). Returns `#rrggbb`. */
function shiftToward(color: string, target: string, amount: number): string {
  const parse = (c: string): [number, number, number] => {
    const raw = c.replace('#', '');
    const full = raw.length === 3 ? raw.split('').map((x) => x + x).join('') : raw;
    const int = Number.parseInt(full.slice(0, 6).padEnd(6, '0'), 16);
    return [(int >> 16) & 0xff, (int >> 8) & 0xff, int & 0xff];
  };
  const [r1, g1, b1] = parse(color);
  const [r2, g2, b2] = parse(target);
  const mix = (a: number, b: number) => Math.round(a + (b - a) * amount);
  return `#${[mix(r1, r2), mix(g1, g2), mix(b1, b2)]
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')}`;
}
