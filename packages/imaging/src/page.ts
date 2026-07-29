/**
 * Rasterises a product page.
 *
 * This deliberately mirrors the layout the PDF renderer produces, because a
 * listing image that does not match the downloaded file is a refund waiting to
 * happen. Both read from the same `Theme` and the same date functions in
 * `@artisan-forge/render`, so a change to the grid geometry moves both together.
 *
 * The two are separate implementations rather than one shared one because their
 * output models genuinely differ: PDF draws resolution-independent vectors with
 * real Helvetica, raster draws anti-aliased pixels with the stroke font. Forcing
 * a single abstraction over both would compromise each.
 */

import {
  holidaysFor,
  monthGrid,
  weekdayHeaders,
  type MonthGrid,
  type Theme,
  type WeekStart,
} from '@artisan-forge/render';
import { Canvas } from './raster.ts';
import { drawText, measureText } from './draw.ts';

export interface PageRenderOptions {
  /** Output width in pixels. Height follows from the aspect ratio. */
  width: number;
  theme: Theme;
  landscape?: boolean;
  /** Paper aspect: US Letter is 8.5:11, A4 is 1:1.414. */
  paper?: 'LETTER' | 'A4';
  markHolidays?: boolean;
  /** Ruled writing lines inside each day cell. */
  ruled?: boolean;
  footerText?: string;
}

const ASPECT = {
  LETTER: 11 / 8.5,
  A4: 297 / 210,
} as const;

/** Page dimensions in pixels for a target width. */
export function pageDimensions(
  width: number,
  paper: 'LETTER' | 'A4' = 'LETTER',
  landscape = false,
): { width: number; height: number } {
  const ratio = ASPECT[paper];
  return landscape
    ? { width: Math.round(width), height: Math.round(width / ratio) }
    : { width: Math.round(width), height: Math.round(width * ratio) };
}

/**
 * Renders a single month page to a canvas.
 *
 * Margins and band heights are expressed as fractions of page width so the
 * output is resolution-independent: the same call at 600px and 2400px produces
 * the same composition, just sharper.
 */
export function renderMonthPage(
  grid: MonthGrid,
  options: PageRenderOptions,
): Canvas {
  const paper = options.paper ?? 'LETTER';
  const { width, height } = pageDimensions(options.width, paper, options.landscape);
  const theme = options.theme;
  const canvas = new Canvas(width, height, theme.page);

  const unit = width / 100;
  const margin = {
    top: unit * 7,
    right: unit * 6.5,
    bottom: unit * 6.5,
    left: unit * 6.5,
  };
  const frame = {
    x: margin.left,
    y: margin.top,
    width: width - margin.left - margin.right,
    height: height - margin.top - margin.bottom,
  };

  // ── Masthead ────────────────────────────────────────────────────────────
  const bandHeight = unit * 9.5;
  if (theme.headerBg !== theme.page && theme.headerBg !== '#ffffff') {
    canvas.fillRect(frame.x, frame.y, frame.width, bandHeight, theme.headerBg);
  }

  const titleSize = unit * 4.4;
  drawText(canvas, grid.monthName, frame.x + frame.width / 2, frame.y + unit * 1.6, {
    size: titleSize,
    color: theme.headerText,
    align: 'center',
    weight: theme.titleFont.includes('Bold') ? 0.13 : 0.085,
    tracking: theme.titleTracking / 26,
  });

  if (grid.year > 0) {
    drawText(canvas, String(grid.year), frame.x + frame.width / 2, frame.y + unit * 7, {
      size: unit * 1.7,
      color: theme.headerText,
      align: 'center',
      weight: 0.11,
      tracking: 0.26,
    });
  }

  // ── Weekday headers ─────────────────────────────────────────────────────
  const gridTop = frame.y + bandHeight + unit * 2;
  const headerHeight = unit * 4;
  const cellWidth = frame.width / 7;

  if (theme.weekdayBand) {
    canvas.fillRect(frame.x, gridTop, frame.width, headerHeight, theme.weekdayBg);
  }

  const headers = weekdayHeaders(grid.weekStart, cellWidth < unit * 10 ? 'min' : 'short');
  headers.forEach((label, col) => {
    drawText(
      canvas, label,
      frame.x + cellWidth * col + cellWidth / 2,
      gridTop + headerHeight / 2 - unit * 0.75,
      {
        size: unit * 1.5,
        color: theme.weekdayText,
        align: 'center',
        weight: 0.12,
        tracking: 0.2,
      },
    );
  });

  // ── Grid ────────────────────────────────────────────────────────────────
  const cellsTop = gridTop + headerHeight;
  const gridHeight = frame.y + frame.height - cellsTop;
  const rowHeight = gridHeight / grid.rowCount;
  const lineWidth = Math.max(1, unit * 0.13);

  if (theme.shadeWeekends) {
    for (let col = 0; col < 7; col++) {
      const weekday = (col + grid.weekStart) % 7;
      if (weekday !== 0 && weekday !== 6) continue;
      canvas.fillRect(
        frame.x + cellWidth * col, cellsTop,
        cellWidth, rowHeight * grid.rowCount,
        theme.ruleLine,
      );
    }
  }

  for (let row = 0; row <= grid.rowCount; row++) {
    const y = cellsTop + rowHeight * row;
    canvas.strokeLine(frame.x, y, frame.x + frame.width, y, theme.gridLine, lineWidth);
  }
  for (let col = 0; col <= 7; col++) {
    const x = frame.x + cellWidth * col;
    canvas.strokeLine(x, cellsTop, x, cellsTop + rowHeight * grid.rowCount, theme.gridLine, lineWidth);
  }
  if (theme.gridOutline) {
    canvas.strokeRect(
      frame.x, cellsTop, frame.width, rowHeight * grid.rowCount,
      theme.gridLine, lineWidth * 2,
    );
  }

  // ── Day numerals ────────────────────────────────────────────────────────
  const numberSize = unit * 2.2;
  const holidays = options.markHolidays ? holidaysFor(grid.month) : new Map<number, string>();

  grid.weeks.forEach((week, row) => {
    week.forEach((day, col) => {
      if (day === null) return;
      const cellX = frame.x + cellWidth * col;
      const cellY = cellsTop + rowHeight * row;
      const weekday = (col + grid.weekStart) % 7;
      const isWeekend = weekday === 0 || weekday === 6;

      drawText(canvas, String(day), cellX + unit * 1.1, cellY + unit * 1.1, {
        size: numberSize,
        color: isWeekend ? theme.weekendText : theme.dayText,
        weight: 0.1,
      });

      const holiday = holidays.get(day);
      if (holiday) {
        const size = unit * 0.95;
        // Only draw it if it genuinely fits; a clipped label looks like a bug.
        if (measureText(holiday, size) <= cellWidth - unit * 2.2) {
          drawText(canvas, holiday, cellX + unit * 1.1, cellY + unit * 4.2, {
            size,
            color: theme.accent,
            weight: 0.13,
          });
        }
      }

      if ((options.ruled ?? theme.ruledCells) && rowHeight > unit * 9) {
        const first = cellY + unit * 4.4;
        for (let ly = first; ly < cellY + rowHeight - unit * 1; ly += unit * 1.9) {
          canvas.strokeLine(
            cellX + unit * 0.9, ly, cellX + cellWidth - unit * 0.9, ly,
            theme.ruleLine, Math.max(0.8, unit * 0.08),
          );
        }
      }
    });
  });

  // ── Footer ──────────────────────────────────────────────────────────────
  if (options.footerText) {
    drawText(canvas, options.footerText, width / 2, height - margin.bottom + unit * 2.4, {
      size: unit * 1.15,
      color: theme.mutedText,
      align: 'center',
      weight: 0.1,
      tracking: 0.22,
    });
  }

  return canvas;
}

/** Convenience: renders January of `year` as the representative page. */
export function renderRepresentativePage(
  year: number,
  weekStart: WeekStart,
  options: PageRenderOptions,
): Canvas {
  // January is the right choice for a hero: it is the month buyers picture when
  // they think "2026 calendar", and its grid is typically full rather than a
  // sparse 4-row February.
  return renderMonthPage(monthGrid(year, 1, weekStart), options);
}

/** Renders a blank undated grid, for the undated product type. */
export function renderUndatedPage(
  weekStart: WeekStart,
  options: PageRenderOptions,
): Canvas {
  const blank: MonthGrid = {
    year: 0,
    month: 0,
    monthName: 'Month',
    weekStart,
    weeks: Array.from({ length: 6 }, () => Array.from({ length: 7 }, () => null)),
    rowCount: 6,
    dayCount: 0,
  };
  return renderMonthPage(blank, { ...options, ruled: true });
}
