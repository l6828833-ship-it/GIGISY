/**
 * The instruction cover sheet.
 *
 * This is the page the buyer opens first, and commercially it is the most
 * important single page in the whole product. The scraped corpus states the
 * pattern outright: *"Instant Download PDF with clickable Canva template links +
 * step-by-step instructions (page 1)"*. That page is the delivery mechanism, the
 * onboarding, and the refund prevention, all at once.
 *
 * Three things it has to get right:
 *
 * 1. **The links must actually be clickable.** A page of URLs the buyer has to
 *    retype generates "the link doesn't work" messages, which is the most common
 *    support burden in this niche.
 *
 * 2. **It must answer the refund questions before they are asked.** Do I need
 *    Canva Pro? Which file do I print? Why does my print look different? Every
 *    question answered here is a message you do not receive and a refund you do
 *    not issue.
 *
 * 3. **It must state the licence plainly.** Personal use only, no resale. Vague
 *    licensing is what makes template shops get their work resold.
 */

import { PAGE_SIZES, PdfDocument, type PaperSize } from './pdf.ts';
import type { Theme } from './themes.ts';

export interface TemplateLink {
  /** Buyer-facing label, e.g. 'US Letter — Sunday start'. */
  label: string;
  /** The Canva (or other) template URL. Must be a share link, not an edit link. */
  url: string;
  /** Optional secondary note, e.g. '12 pages'. */
  note?: string;
}

export interface CoverSheetOptions {
  productTitle: string;
  theme: Theme;
  paper?: PaperSize;
  /** Clickable template links, one row each. */
  links: TemplateLink[];
  /** Files included in the download, for the contents list. */
  includedFiles: string[];
  shopName?: string;
  /** Contact route for support. Shown verbatim. */
  supportNote?: string;
  /** Set false for products with no Canva component (print-only PDFs). */
  editable?: boolean;
}

export interface CoverSheetResult {
  bytes: Uint8Array;
  filename: string;
  linkCount: number;
}

const MARGIN = { top: 52, right: 54, bottom: 48, left: 54 };

/**
 * Builds the cover sheet.
 *
 * Laid out as a single page deliberately. A multi-page instruction booklet reads
 * as homework; everything a buyer needs to go from download to printed calendar
 * fits on one side, and anything that does not fit is not essential.
 */
export function renderCoverSheet(options: CoverSheetOptions): CoverSheetResult {
  const paper = options.paper ?? 'LETTER';
  const theme = options.theme;
  const editable = options.editable ?? true;

  const doc = new PdfDocument(`${options.productTitle} — Start Here`);
  const page = doc.addPage(paper);
  const dims = PAGE_SIZES[paper];

  if (theme.page !== '#ffffff') {
    page.rect(0, 0, dims.width, dims.height, theme.page);
  }

  const frame = {
    x: MARGIN.left,
    y: MARGIN.top,
    width: dims.width - MARGIN.left - MARGIN.right,
    height: dims.height - MARGIN.top - MARGIN.bottom,
  };
  const centreX = frame.x + frame.width / 2;
  let cursor = frame.y;

  // ── Masthead ────────────────────────────────────────────────────────────
  page.rect(frame.x, cursor, frame.width, 66, theme.headerBg);
  page.text('START HERE', centreX, cursor + 28, {
    font: theme.titleFont, size: 20, color: theme.headerText,
    align: 'center', tracking: 5,
  });
  page.text('Thank you for your purchase', centreX, cursor + 48, {
    font: theme.bodyFont, size: 9, color: theme.headerText,
    align: 'center', tracking: 1.6,
  });
  cursor += 66 + 20;

  page.text(options.productTitle, centreX, cursor + 4, {
    font: theme.bodyFont, size: 10.5, color: theme.mutedText, align: 'center',
  });
  cursor += 26;

  /** Section heading with a hairline rule beneath. */
  const section = (title: string): void => {
    page.text(title.toUpperCase(), frame.x, cursor + 9, {
      font: theme.bodyFont, size: 8.5, color: theme.accent, tracking: 2,
    });
    page.line(frame.x, cursor + 15, frame.x + frame.width, cursor + 15, theme.gridLine, 0.6);
    cursor += 28;
  };

  const bullet = (text: string, size = 9.5): void => {
    page.text('•', frame.x + 2, cursor, { font: theme.bodyFont, size, color: theme.accent });
    cursor = page.paragraph(text, frame.x + 14, cursor, frame.width - 14, {
      font: theme.bodyFont, size, color: theme.dayText, lineHeight: size * 1.5,
    });
    cursor += 3;
  };

  // ── Template links ──────────────────────────────────────────────────────
  if (editable && options.links.length > 0) {
    section('1 · Open your template');
    cursor = page.paragraph(
      'Click a link below to open the template in Canva. A free Canva account is all you need — ' +
      'Canva Pro is not required. Canva will make your own private copy, so you can edit it as ' +
      'much as you like and come back to it any time.',
      frame.x, cursor, frame.width,
      { font: theme.bodyFont, size: 9.5, color: theme.dayText, lineHeight: 14 },
    );
    cursor += 12;

    for (const link of options.links) {
      const rowHeight = 30;

      // A filled row makes the clickable area obvious. Buyers routinely miss
      // plain blue text in a PDF, then message asking where the link is.
      page.rect(frame.x, cursor, frame.width, rowHeight, theme.weekdayBg);

      page.text(link.label, frame.x + 12, cursor + 13, {
        font: theme.bodyFont, size: 10, color: theme.headerText,
      });
      if (link.note) {
        page.text(link.note, frame.x + 12, cursor + 24, {
          font: theme.bodyFont, size: 7.5, color: theme.mutedText,
        });
      }

      page.text('OPEN IN CANVA  ▸', frame.x + frame.width - 12, cursor + 18, {
        font: theme.bodyFont, size: 9, color: theme.accent,
        align: 'right', tracking: 0.8,
      });

      // The whole row is the hit target, not just the label.
      page.link(frame.x, cursor, frame.width, rowHeight, link.url);

      cursor += rowHeight + 7;
    }
    cursor += 8;
  }

  // ── Editing ─────────────────────────────────────────────────────────────
  if (editable) {
    section('2 · Make it yours');
    bullet('Click any text to edit it. Change the wording, colours and fonts freely.');
    bullet('Canva saves automatically — there is no save button to hunt for.');
    bullet('To change a colour across the whole design, select the element and use the colour swatch in the toolbar.');
    cursor += 6;
  }

  // ── Printing ────────────────────────────────────────────────────────────
  section(editable ? '3 · Download and print' : '1 · Print');
  bullet('In Canva choose Share → Download → PDF Print, and tick "Flatten PDF" for the sharpest result.');
  bullet('Print at 100% or "Actual size". Choosing "Fit to page" adds a white margin and shrinks the design.');
  bullet('Use the file that matches your paper: US Letter in North America, A4 almost everywhere else.');
  bullet('Heavier paper (32lb / 120gsm or above) makes a noticeable difference for a wall calendar.');
  cursor += 6;

  // ── Contents ────────────────────────────────────────────────────────────
  if (options.includedFiles.length > 0) {
    section('What is included');
    for (const file of options.includedFiles.slice(0, 8)) {
      bullet(file, 9);
    }
    cursor += 6;
  }

  // ── FAQ ─────────────────────────────────────────────────────────────────
  section('Quick answers');
  const faqs: Array<[string, string]> = [
    ['Do I need Canva Pro?', 'No. A free Canva account opens and edits everything here.'],
    ['My printed colours look different.', 'Screens are backlit and printers are not. Colours will always print slightly softer — this is normal, not a fault with the file.'],
    ['Can I use it again next year?', 'The file is yours permanently. Undated designs can be reused directly; dated ones are specific to their year.'],
    ['Can I resell it?', 'No. This design is licensed for your personal use only.'],
  ];
  for (const [question, answer] of faqs) {
    page.text(question, frame.x, cursor, {
      font: theme.bodyFont, size: 9, color: theme.headerText,
    });
    cursor = page.paragraph(answer, frame.x, cursor + 12, frame.width, {
      font: theme.bodyFont, size: 8.5, color: theme.mutedText, lineHeight: 12,
    });
    cursor += 6;
  }

  // ── Footer: licence and support, pinned to the bottom ───────────────────
  const footerTop = dims.height - MARGIN.bottom - 46;
  page.line(frame.x, footerTop, frame.x + frame.width, footerTop, theme.gridLine, 0.6);

  page.paragraph(
    options.supportNote ??
      'Something not working? Send me a message before leaving a review — I would much rather fix it for you.',
    frame.x, footerTop + 14, frame.width,
    { font: theme.bodyFont, size: 8.5, color: theme.dayText, lineHeight: 12 },
  );

  page.text(
    `Personal use only. Reselling, redistributing or sharing this file is not permitted.` +
    (options.shopName ? `  ·  © ${options.shopName}` : ''),
    frame.x, footerTop + 40,
    { font: theme.bodyFont, size: 7, color: theme.mutedText },
  );

  const bytes = doc.toBuffer();
  return {
    bytes,
    filename: '00-START-HERE-instructions.pdf',
    linkCount: editable ? options.links.length : 0,
  };
}

/**
 * Builds cover-sheet links from a rendered file set.
 *
 * `templateUrls` maps a filename to its Canva share link. Filenames without a
 * mapping are skipped rather than rendered as dead rows — a link row that goes
 * nowhere is worse than no row, because the buyer clicks it and nothing happens.
 */
export function linksForFiles(
  files: Array<{ filename: string; description: string }>,
  templateUrls: Record<string, string>,
): TemplateLink[] {
  const links: TemplateLink[] = [];
  for (const file of files) {
    const url = templateUrls[file.filename];
    if (!url) continue;
    // "US Letter (8.5" x 11") · Sunday start · 12 pages" -> label + note
    const parts = file.description.split('·').map((p) => p.trim());
    links.push({
      label: parts.slice(0, 2).join(' · ') || file.filename,
      url,
      note: parts[2],
    });
  }
  return links;
}
