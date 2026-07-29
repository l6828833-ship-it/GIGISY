/**
 * Product renderers.
 *
 * Each renderer turns (year, theme, paper, orientation) into a print-ready
 * multi-page PDF. They are pure functions of their inputs, which is what makes
 * the catalogue cheap: rendering 240 SKUs is 240 function calls, not 240 API
 * bills.
 *
 * Layout constants are in points because that is PDF's native unit and the only
 * one that avoids rounding drift across a 12-page document.
 */

import {
  PAGE_SIZES,
  PdfDocument,
  measureText,
  type PaperSize,
  type Page,
} from './pdf.ts';
import {
  academicYearGrids,
  holidaysFor,
  monthGrid,
  weekdayHeaders,
  yearGrids,
  yearLabel,
  yearWeeks,
  type MonthGrid,
  type WeekStart,
} from './calendar.ts';
import type { Theme } from './themes.ts';
import { linksForFiles, renderCoverSheet } from './instructions.ts';

export type ProductType =
  | 'monthly-calendar'
  | 'year-at-a-glance'
  | 'weekly-planner'
  | 'academic-calendar'
  | 'monthly-planner-ruled'
  | 'undated-monthly';

export interface RenderOptions {
  productType: ProductType;
  year: number;
  theme: Theme;
  paper: PaperSize;
  landscape: boolean;
  weekStart: WeekStart;
  /** Optional shop or family name rendered in the footer. */
  footerText?: string;
  /** Mark fixed holidays inside day cells. */
  markHolidays?: boolean;
  /** For academic products: the month the year begins (1-12). */
  academicStartMonth?: number;
}

export interface RenderResult {
  bytes: Uint8Array;
  pageCount: number;
  /** Suggested filename, without a directory. */
  filename: string;
  /** Human description for the listing's "what you'll receive" section. */
  description: string;
}

/** Page margins, in points. Generous enough to survive borderless-off printers. */
const MARGIN = { top: 46, right: 42, bottom: 42, left: 42 };

interface Frame {
  x: number;
  y: number;
  width: number;
  height: number;
}

function contentFrame(page: Page): Frame {
  return {
    x: MARGIN.left,
    y: MARGIN.top,
    width: page.width - MARGIN.left - MARGIN.right,
    height: page.height - MARGIN.top - MARGIN.bottom,
  };
}

/** Masthead: month or product name, plus the year. Returns the y below it. */
function drawMasthead(
  page: Page,
  theme: Theme,
  title: string,
  subtitle: string,
  frame: Frame,
): number {
  const bandHeight = 62;
  const centreX = frame.x + frame.width / 2;

  if (theme.headerBg !== theme.page && theme.headerBg !== '#ffffff') {
    page.rect(frame.x, frame.y, frame.width, bandHeight, theme.headerBg);
  }

  page.text(title.toUpperCase(), centreX, frame.y + 34, {
    font: theme.titleFont,
    size: 26,
    color: theme.headerText,
    align: 'center',
    tracking: theme.titleTracking,
  });

  if (subtitle) {
    page.text(subtitle, centreX, frame.y + 52, {
      font: theme.bodyFont,
      size: 10,
      color: theme.headerText,
      align: 'center',
      tracking: 2.5,
    });
  }

  return frame.y + bandHeight + 12;
}

function drawFooter(page: Page, theme: Theme, text: string | undefined): void {
  if (!text) return;
  page.text(text, page.width / 2, page.height - MARGIN.bottom + 22, {
    font: theme.bodyFont,
    size: 7.5,
    color: theme.mutedText,
    align: 'center',
    tracking: 1.5,
  });
}

/**
 * The month grid.
 *
 * Row height is derived from the actual row count so a 4-row February fills the
 * page as completely as a 6-row month. Cell width divides the frame exactly;
 * accumulating a rounded width per column would leave a visible sliver on the
 * right edge by column seven.
 */
function drawMonthGrid(
  page: Page,
  theme: Theme,
  grid: MonthGrid,
  frame: Frame,
  top: number,
  options: { markHolidays?: boolean; ruled?: boolean; dayNumberSize?: number },
): void {
  const headerHeight = 24;
  const gridTop = top + headerHeight;
  const gridHeight = frame.y + frame.height - gridTop;
  const cellWidth = frame.width / 7;
  const rowHeight = gridHeight / grid.rowCount;
  const headers = weekdayHeaders(grid.weekStart, cellWidth < 62 ? 'min' : 'short');
  const holidays = options.markHolidays ? holidaysFor(grid.month) : new Map<number, string>();

  // ── Weekday header row ──────────────────────────────────────────────────
  if (theme.weekdayBand) {
    page.rect(frame.x, top, frame.width, headerHeight, theme.weekdayBg);
  }
  headers.forEach((label, col) => {
    page.text(
      label.toUpperCase(),
      frame.x + cellWidth * col + cellWidth / 2,
      top + headerHeight / 2 + 3.5,
      {
        font: theme.bodyFont,
        size: 8.5,
        color: theme.weekdayText,
        align: 'center',
        tracking: 1.2,
      },
    );
  });

  // ── Weekend shading, drawn first so grid lines sit on top ───────────────
  if (theme.shadeWeekends) {
    for (let col = 0; col < 7; col++) {
      const weekday = (col + grid.weekStart) % 7;
      if (weekday !== 0 && weekday !== 6) continue;
      page.rect(
        frame.x + cellWidth * col,
        gridTop,
        cellWidth,
        rowHeight * grid.rowCount,
        theme.ruleLine,
      );
    }
  }

  // ── Grid lines ──────────────────────────────────────────────────────────
  for (let row = 0; row <= grid.rowCount; row++) {
    const y = gridTop + rowHeight * row;
    page.line(frame.x, y, frame.x + frame.width, y, theme.gridLine, 0.6);
  }
  for (let col = 0; col <= 7; col++) {
    const x = frame.x + cellWidth * col;
    page.line(x, gridTop, x, gridTop + rowHeight * grid.rowCount, theme.gridLine, 0.6);
  }
  if (theme.gridOutline) {
    page.rectOutline(
      frame.x, gridTop, frame.width, rowHeight * grid.rowCount, theme.gridLine, 1.2,
    );
  }

  // ── Day numerals and cell contents ──────────────────────────────────────
  const numberSize = options.dayNumberSize ?? (rowHeight > 70 ? 13 : 11);

  grid.weeks.forEach((week, row) => {
    week.forEach((day, col) => {
      if (day === null) return;
      const cellX = frame.x + cellWidth * col;
      const cellY = gridTop + rowHeight * row;
      const weekday = (col + grid.weekStart) % 7;
      const isWeekend = weekday === 0 || weekday === 6;

      page.text(String(day), cellX + 6, cellY + numberSize + 4, {
        font: theme.bodyFont,
        size: numberSize,
        color: isWeekend ? theme.weekendText : theme.dayText,
      });

      const holiday = holidays.get(day);
      if (holiday && cellWidth > 70) {
        // Only render the holiday name if it actually fits; a clipped label
        // looks like a rendering bug rather than a feature.
        const size = 6.2;
        if (measureText(holiday, theme.bodyFont, size) <= cellWidth - 12) {
          page.text(holiday, cellX + 6, cellY + numberSize + 14, {
            font: theme.bodyFont,
            size,
            color: theme.accent,
          });
        }
      }

      if (options.ruled && rowHeight > 52) {
        // Faint writing lines, starting below the numeral.
        const firstLine = cellY + numberSize + 14;
        for (let ly = firstLine; ly < cellY + rowHeight - 6; ly += 11) {
          page.line(cellX + 5, ly, cellX + cellWidth - 5, ly, theme.ruleLine, 0.4);
        }
      }
    });
  });
}

/** Renders one page per month. */
function renderMonthlyPages(
  doc: PdfDocument,
  grids: MonthGrid[],
  options: RenderOptions,
  ruled: boolean,
): void {
  const { theme, paper, landscape } = options;

  for (const grid of grids) {
    const page = doc.addPage(paper, landscape);
    if (theme.page !== '#ffffff') {
      page.rect(0, 0, page.width, page.height, theme.page);
    }
    const frame = contentFrame(page);
    const top = drawMasthead(page, theme, grid.monthName, String(grid.year), frame);
    drawMonthGrid(page, theme, grid, frame, top, {
      markHolidays: options.markHolidays,
      ruled,
    });
    drawFooter(page, theme, options.footerText);
  }
}

/** ─────────────────────── year-at-a-glance ──────────────────────────────── */

/**
 * All twelve months on one page.
 *
 * A 4x3 arrangement in portrait and 6x2 in landscape, because a 3x4 portrait
 * grid produces month blocks too narrow for two-character day numerals at any
 * readable size.
 */
function renderYearAtAGlance(
  doc: PdfDocument,
  grids: MonthGrid[],
  options: RenderOptions,
): void {
  const { theme, paper, landscape } = options;
  const page = doc.addPage(paper, landscape);
  if (theme.page !== '#ffffff') page.rect(0, 0, page.width, page.height, theme.page);

  const frame = contentFrame(page);
  const top = drawMasthead(
    page, theme, yearLabel(grids), 'YEAR AT A GLANCE', frame,
  );

  const cols = landscape ? 6 : 3;
  const rows = Math.ceil(grids.length / cols);
  const blockWidth = frame.width / cols;
  const available = frame.y + frame.height - top;
  const blockHeight = available / rows;

  grids.forEach((grid, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const bx = frame.x + blockWidth * col;
    const by = top + blockHeight * row;

    const innerPad = 6;
    const ix = bx + innerPad;
    const iw = blockWidth - innerPad * 2;

    page.text(grid.monthName.toUpperCase(), ix + iw / 2, by + 12, {
      font: theme.titleFont,
      size: 9,
      color: theme.headerText,
      align: 'center',
      tracking: 1.2,
    });

    const miniCellW = iw / 7;
    const headerY = by + 24;
    const headers = weekdayHeaders(grid.weekStart, 'min');
    headers.forEach((label, c) => {
      page.text(label, ix + miniCellW * c + miniCellW / 2, headerY, {
        font: theme.bodyFont,
        size: 5.4,
        color: theme.weekdayText,
        align: 'center',
      });
    });

    const gridStart = headerY + 6;
    const remaining = by + blockHeight - gridStart - 10;
    const miniRowH = Math.min(9.5, remaining / Math.max(1, grid.rowCount));

    grid.weeks.forEach((week, r) => {
      week.forEach((day, c) => {
        if (day === null) return;
        const weekday = (c + grid.weekStart) % 7;
        page.text(
          String(day),
          ix + miniCellW * c + miniCellW / 2,
          gridStart + miniRowH * (r + 1),
          {
            font: theme.bodyFont,
            size: 5.8,
            color: weekday === 0 || weekday === 6 ? theme.weekendText : theme.dayText,
            align: 'center',
          },
        );
      });
    });
  });

  drawFooter(page, theme, options.footerText);
}

/** ─────────────────────── weekly planner ────────────────────────────────── */

/**
 * One page per week, seven day blocks plus a notes column.
 *
 * 53 weeks is a lot of pages, so this renders a *dated* year. The undated
 * variant is a separate product type precisely because "undated weekly planner"
 * is its own search term with its own buyers.
 */
function renderWeeklyPlanner(
  doc: PdfDocument,
  options: RenderOptions,
): void {
  const { theme, paper, landscape, year, weekStart } = options;
  const weeks = yearWeeks(year, weekStart).filter(
    (w) => new Date(w.dates[0]!).getUTCFullYear() === year ||
           new Date(w.dates[6]!).getUTCFullYear() === year,
  );

  for (const week of weeks) {
    const page = doc.addPage(paper, landscape);
    if (theme.page !== '#ffffff') page.rect(0, 0, page.width, page.height, theme.page);

    const frame = contentFrame(page);
    const top = drawMasthead(page, theme, 'Week Of', week.label, frame);

    // Seven day rows plus a notes block occupying the final quarter.
    const notesHeight = (frame.y + frame.height - top) * 0.18;
    const dayArea = frame.y + frame.height - top - notesHeight - 10;
    const rowHeight = dayArea / 7;
    const labelWidth = 74;
    const dayLabels = weekdayHeaders(weekStart, 'long');

    for (let i = 0; i < 7; i++) {
      const ry = top + rowHeight * i;
      page.line(frame.x, ry, frame.x + frame.width, ry, theme.gridLine, 0.6);

      page.text(dayLabels[i]!.toUpperCase(), frame.x + 4, ry + 14, {
        font: theme.bodyFont,
        size: 8,
        color: theme.weekdayText,
        tracking: 1,
      });
      page.text(String(week.days[i]), frame.x + 4, ry + 30, {
        font: theme.titleFont,
        size: 15,
        color: theme.dayText,
      });

      // Writing lines to the right of the day label.
      for (let ly = ry + 12; ly < ry + rowHeight - 4; ly += 13) {
        page.line(
          frame.x + labelWidth, ly, frame.x + frame.width - 4, ly,
          theme.ruleLine, 0.4,
        );
      }
    }
    const dayAreaBottom = top + rowHeight * 7;
    page.line(frame.x, dayAreaBottom, frame.x + frame.width, dayAreaBottom, theme.gridLine, 0.6);

    const notesTop = dayAreaBottom + 10;
    page.text('NOTES', frame.x + 4, notesTop + 10, {
      font: theme.bodyFont,
      size: 8,
      color: theme.weekdayText,
      tracking: 1.4,
    });
    for (let ly = notesTop + 22; ly < notesTop + notesHeight; ly += 13) {
      page.line(frame.x + 4, ly, frame.x + frame.width - 4, ly, theme.ruleLine, 0.4);
    }

    drawFooter(page, theme, options.footerText);
  }
}

/** ─────────────────────── undated monthly ───────────────────────────────── */

/**
 * A blank month grid with no dates and no month name.
 *
 * Genuinely different product, not a stripped-down calendar: it never expires,
 * which is the entire selling proposition and why it warrants its own listing.
 */
function renderUndatedMonthly(doc: PdfDocument, options: RenderOptions): void {
  const { theme, paper, landscape, weekStart } = options;
  const page = doc.addPage(paper, landscape);
  if (theme.page !== '#ffffff') page.rect(0, 0, page.width, page.height, theme.page);

  const frame = contentFrame(page);
  const bandHeight = 62;
  const centreX = frame.x + frame.width / 2;

  if (theme.headerBg !== theme.page && theme.headerBg !== '#ffffff') {
    page.rect(frame.x, frame.y, frame.width, bandHeight, theme.headerBg);
  }
  // A ruled blank where the month name goes, so the buyer writes it in.
  page.line(centreX - 110, frame.y + 38, centreX + 110, frame.y + 38, theme.headerText, 0.8);
  page.text('MONTH', centreX, frame.y + 52, {
    font: theme.bodyFont, size: 7.5, color: theme.mutedText,
    align: 'center', tracking: 2,
  });

  const top = frame.y + bandHeight + 12;
  // Six rows: an undated grid must accommodate any month, including a 31-day
  // month starting on the last day of the week.
  const blank: MonthGrid = {
    year: 0,
    month: 0,
    monthName: '',
    weekStart,
    weeks: Array.from({ length: 6 }, () => Array.from({ length: 7 }, () => null)),
    rowCount: 6,
    dayCount: 0,
  };
  drawMonthGrid(page, theme, blank, frame, top, { ruled: true });
  drawFooter(page, theme, options.footerText);
}

/** ─────────────────────── public entry point ────────────────────────────── */

const PRODUCT_LABELS: Record<ProductType, string> = {
  'monthly-calendar': 'Monthly Calendar',
  'year-at-a-glance': 'Year At A Glance Calendar',
  'weekly-planner': 'Weekly Planner',
  'academic-calendar': 'Academic Year Calendar',
  'monthly-planner-ruled': 'Monthly Planner With Writing Space',
  'undated-monthly': 'Undated Monthly Planner',
};

export function productLabel(type: ProductType): string {
  return PRODUCT_LABELS[type];
}

export function render(options: RenderOptions): RenderResult {
  const { productType, year, theme, paper, landscape, weekStart } = options;
  const doc = new PdfDocument(
    `${PRODUCT_LABELS[productType]} ${year} — ${theme.label}`,
  );

  switch (productType) {
    case 'monthly-calendar':
      renderMonthlyPages(doc, yearGrids(year, weekStart), options, theme.ruledCells);
      break;
    case 'monthly-planner-ruled':
      renderMonthlyPages(doc, yearGrids(year, weekStart), options, true);
      break;
    case 'academic-calendar':
      renderMonthlyPages(
        doc,
        academicYearGrids(year, options.academicStartMonth ?? 8, 12, weekStart),
        options,
        theme.ruledCells,
      );
      break;
    case 'year-at-a-glance':
      renderYearAtAGlance(doc, yearGrids(year, weekStart), options);
      break;
    case 'weekly-planner':
      renderWeeklyPlanner(doc, options);
      break;
    case 'undated-monthly':
      renderUndatedMonthly(doc, options);
      break;
  }

  const bytes = doc.toBuffer();
  const startLabel =
    productType === 'academic-calendar'
      ? `${year}-${year + 1}`
      : productType === 'undated-monthly'
        ? 'undated'
        : String(year);
  const weekLabel = weekStart === 0 ? 'sunday-start' : 'monday-start';
  const paperLabel = paper === 'LETTER' ? 'us-letter' : 'a4';
  const orientation = landscape ? 'landscape' : 'portrait';

  return {
    bytes,
    pageCount: doc.pageCount,
    filename: `${productType}-${startLabel}-${theme.id}-${paperLabel}-${orientation}-${weekLabel}.pdf`,
    description:
      `${PRODUCT_LABELS[productType]}${startLabel === 'undated' ? '' : ` ${startLabel}`} · ` +
      `${theme.label} · ${paper === 'LETTER' ? 'US Letter 8.5" x 11"' : 'A4 210 x 297mm'} · ` +
      `${landscape ? 'Landscape' : 'Portrait'} · ${weekStart === 0 ? 'Sunday' : 'Monday'} start · ` +
      `${doc.pageCount} page${doc.pageCount === 1 ? '' : 's'}`,
  };
}

/**
 * Renders the complete file set for one listing.
 *
 * This is the important function commercially. The sample corpus shows the
 * winning pattern plainly: one listing ships "4 PDF files — Letter/A4 x
 * Sunday/Monday start". Those are *file variants inside a single listing*, not
 * four listings. Splitting them into separate listings would quadruple the
 * listing fees, quarter the reviews per listing, and read as duplicate spam to
 * Etsy.
 */
export function renderListingFiles(
  base: Omit<RenderOptions, 'paper' | 'weekStart'> & {
    /**
     * Filename -> Canva share link. When supplied, a clickable cover sheet is
     * prepended as file 1 — the page the buyer actually opens first.
     */
    templateUrls?: Record<string, string>;
    shopName?: string;
    /** Include the cover sheet even with no links (print-only products). */
    includeCoverSheet?: boolean;
  },
): RenderResult[] {
  const files: RenderResult[] = [];
  const papers: PaperSize[] = ['LETTER', 'A4'];
  const weekStarts: WeekStart[] =
    // An undated grid's week start still matters, but a year-at-a-glance sheet
    // is compact enough that shipping both starts doubles pages for little gain.
    base.productType === 'year-at-a-glance' ? [0, 1] : [0, 1];

  for (const paper of papers) {
    for (const weekStart of weekStarts) {
      files.push(render({ ...base, paper, weekStart }));
    }
  }

  // Prepend the cover sheet.
  //
  // Etsy caps a listing at 5 digital files and we already use 4, so the cover
  // sheet takes the fifth slot. It is named to sort first, because a buyer who
  // opens a calendar page before the instructions is a buyer who has already
  // missed the template links.
  const wantsCover = base.includeCoverSheet ?? !!base.templateUrls;
  if (wantsCover) {
    const links = linksForFiles(
      files.map((f) => ({ filename: f.filename, description: f.description })),
      base.templateUrls ?? {},
    );
    const cover = renderCoverSheet({
      productTitle: `${productLabel(base.productType)} ${base.year}`,
      theme: base.theme,
      paper: 'LETTER',
      links,
      includedFiles: files.map((f) => f.description),
      shopName: base.shopName,
      editable: links.length > 0,
    });
    files.unshift({
      bytes: cover.bytes,
      pageCount: 1,
      filename: cover.filename,
      description: `Start here — instructions${links.length > 0 ? ` and ${links.length} clickable template link(s)` : ''}`,
    });
  }

  return files;
}

export { PAGE_SIZES };
