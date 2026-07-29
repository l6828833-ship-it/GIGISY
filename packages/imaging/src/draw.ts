/**
 * Text drawing — bridges the stroke font onto the raster canvas.
 *
 * Kept in its own module so `font.ts` stays pure geometry and `raster.ts` stays
 * pure pixels. Neither imports the other, which means the font table can be
 * tested without a canvas and the canvas without a font.
 */

import type { Canvas } from './raster.ts';
import {
  measureText,
  textPolylines,
  type DrawTextOptions,
} from './font.ts';

/**
 * Draws text and returns the advance width.
 *
 * All polylines are stroked in a single call so overlapping glyph strokes do not
 * double-blend. At partial alpha, per-glyph stroking leaves visibly darker
 * patches wherever two paths in the same letter cross — the junction of an `A`,
 * for instance.
 */
export function drawText(
  canvas: Canvas,
  text: string,
  x: number,
  y: number,
  options: DrawTextOptions,
): number {
  if (!text) return 0;

  const weight = options.weight ?? 0.1;
  const lineWidth = Math.max(0.8, options.size * weight);
  const polylines = textPolylines(text, x, y, options);

  for (const points of polylines) {
    canvas.strokePolyline(points, options.color, lineWidth, options.alpha ?? 1);
  }

  return measureText(text, options.size, options.tracking ?? 0.06);
}

/**
 * Wraps text to `maxWidth` and draws it, returning the y after the last line.
 */
export function drawParagraph(
  canvas: Canvas,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  options: DrawTextOptions & { lineHeight?: number },
): number {
  const tracking = options.tracking ?? 0.06;
  const lineHeight = options.lineHeight ?? options.size * 1.8;
  const words = text.split(/\s+/).filter(Boolean);

  let line = '';
  let cursor = y;

  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (measureText(candidate, options.size, tracking) > maxWidth && line) {
      drawText(canvas, line, x, cursor, options);
      cursor += lineHeight;
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) {
    drawText(canvas, line, x, cursor, options);
    cursor += lineHeight;
  }
  return cursor;
}

/** Draws text centred inside a box, both axes. */
export function drawTextCentered(
  canvas: Canvas,
  text: string,
  boxX: number, boxY: number, boxW: number, boxH: number,
  options: DrawTextOptions,
): void {
  drawText(canvas, text, boxX + boxW / 2, boxY + (boxH - options.size) / 2, {
    ...options,
    align: 'center',
  });
}

export { measureText, textPolylines };
export type { DrawTextOptions };
