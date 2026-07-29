/**
 * Minimal PDF writer — zero dependencies.
 *
 * Why hand-roll this instead of using pdf-lib or PDFKit:
 *
 * · A calendar is deterministic geometry. Dates, grids and month names are
 *   arithmetic, not design work. Rendering them as real PDF vectors gives
 *   perfect print quality at any size, in any locale, for any year — which a
 *   design tool cannot do programmatically without an Enterprise plan.
 *
 * · Cost per product becomes zero. That is the difference between "ten
 *   products" and "hundreds of products", and it is the whole reason this file
 *   exists.
 *
 * · PDF is a plain-text container. The 14 standard Type1 fonts (Helvetica,
 *   Times, Courier and their variants) are guaranteed present in every
 *   conforming reader and need no embedding, so a genuinely useful subset is a
 *   few hundred lines rather than a dependency tree.
 *
 * Coordinate system: this module exposes a **top-left origin** with y growing
 * downward, because that is how page layout is actually reasoned about. PDF
 * itself uses a bottom-left origin, so every y is flipped on the way out. Doing
 * that conversion once here beats doing it in every renderer.
 */

/** Page geometry in PDF points (1 pt = 1/72 inch). */
export const PAGE_SIZES = {
  /** 8.5" x 11" */
  LETTER: { width: 612, height: 792 },
  /** 210mm x 297mm */
  A4: { width: 595.28, height: 841.89 },
} as const;

export type PaperSize = keyof typeof PAGE_SIZES;

export type StandardFont =
  | 'Helvetica'
  | 'Helvetica-Bold'
  | 'Helvetica-Oblique'
  | 'Times-Roman'
  | 'Times-Bold'
  | 'Times-Italic'
  | 'Courier';

/** Font resource names as they appear in the page's /Resources dictionary. */
const FONT_KEYS: Record<StandardFont, string> = {
  Helvetica: 'F1',
  'Helvetica-Bold': 'F2',
  'Helvetica-Oblique': 'F3',
  'Times-Roman': 'F4',
  'Times-Bold': 'F5',
  'Times-Italic': 'F6',
  Courier: 'F7',
};

/**
 * Glyph advance widths, per 1000 units of font size, for ASCII 32-126.
 *
 * These come from the Adobe Font Metrics for the standard fonts. Without them
 * there is no way to centre or right-align text, because the writer has no
 * layout engine — it only knows where it is told to put a baseline. Getting
 * these wrong makes every centred heading visibly off.
 */
const WIDTHS: Partial<Record<StandardFont, number[]>> = {
  Helvetica: [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
    1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
    333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
    556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
  ],
  'Helvetica-Bold': [
    278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
    975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
    333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
    611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
  ],
  'Times-Roman': [
    250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278,
    500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444,
    921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722,
    556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500,
    333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500,
    500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541,
  ],
  'Times-Bold': [
    250, 333, 555, 500, 500, 1000, 833, 278, 333, 333, 500, 570, 250, 333, 250, 278,
    500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 333, 333, 570, 570, 570, 500,
    930, 722, 667, 722, 722, 667, 611, 778, 778, 389, 500, 778, 667, 944, 722, 778,
    611, 778, 722, 556, 667, 722, 722, 1000, 722, 722, 667, 333, 278, 333, 581, 500,
    333, 500, 556, 444, 556, 444, 333, 500, 556, 278, 333, 556, 278, 833, 556, 500,
    556, 556, 444, 389, 333, 556, 500, 722, 500, 500, 444, 394, 220, 394, 520,
  ],
};

/** Fonts that reuse another font's metrics (same advance widths). */
const METRIC_ALIAS: Partial<Record<StandardFont, StandardFont>> = {
  'Helvetica-Oblique': 'Helvetica',
  'Times-Italic': 'Times-Roman',
};

/** Width of `text` in points at `size`. */
export function measureText(text: string, font: StandardFont, size: number): number {
  const table = WIDTHS[METRIC_ALIAS[font] ?? font] ?? WIDTHS.Helvetica!;
  // Courier is monospaced at 600/1000 for every glyph.
  if (font === 'Courier') return text.length * 0.6 * size;

  let total = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 32;
    // Outside the metric table, fall back to a lowercase-average advance.
    total += code >= 32 && code <= 126 ? (table[code - 32] ?? 500) : 500;
  }
  return (total / 1000) * size;
}

/**
 * Characters outside ASCII that WinAnsiEncoding can represent, mapped to their
 * single-byte codes. Etsy copy is full of typographic quotes and en dashes, and
 * emitting them raw produces mojibake in the PDF.
 */
const WIN_ANSI: Record<string, number> = {
  '\u2018': 0x91, '\u2019': 0x92, '\u201C': 0x93, '\u201D': 0x94,
  '\u2022': 0x95, '\u2013': 0x96, '\u2014': 0x97, '\u2026': 0x85,
  '\u00A0': 0x20, '\u00E9': 0xe9, '\u00E8': 0xe8, '\u00FC': 0xfc,
  '\u00F6': 0xf6, '\u00E4': 0xe4, '\u00DF': 0xdf, '\u00B0': 0xb0,
  '\u00AE': 0xae, '\u00A9': 0xa9, '\u2122': 0x99, '\u00D7': 0xd7,
};

/** Escapes and encodes a string for a PDF literal string object. */
function pdfString(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 32;
    if (char === '\\' || char === '(' || char === ')') {
      out += `\\${char}`;
    } else if (code >= 32 && code <= 126) {
      out += char;
    } else if (WIN_ANSI[char] !== undefined) {
      out += `\\${WIN_ANSI[char]!.toString(8).padStart(3, '0')}`;
    } else if (code < 256) {
      out += `\\${code.toString(8).padStart(3, '0')}`;
    }
    // Anything else has no WinAnsi representation; drop it rather than
    // emit a byte that renders as garbage.
  }
  return out;
}

/** Formats a number for a PDF content stream: no exponent, minimal digits. */
function n(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return (Math.round(value * 1000) / 1000).toString();
}

export interface RGB {
  r: number;
  g: number;
  b: number;
}

/** Parses `#rrggbb` / `#rgb` into 0-1 components. */
export function hex(color: string): RGB {
  const raw = color.replace('#', '').trim();
  const full = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw;
  const int = Number.parseInt(full.slice(0, 6).padEnd(6, '0'), 16);
  return {
    r: ((int >> 16) & 0xff) / 255,
    g: ((int >> 8) & 0xff) / 255,
    b: (int & 0xff) / 255,
  };
}

export type TextAlign = 'left' | 'center' | 'right';

export interface TextOptions {
  font?: StandardFont;
  size?: number;
  color?: string;
  align?: TextAlign;
  /** Extra space between glyphs, in points. Used for tracked-out headings. */
  tracking?: number;
  /** Rendered at this opacity. Requires an ExtGState, so kept simple: 0-1. */
  opacity?: number;
}

/**
 * A single page. Drawing calls append operators to a content stream.
 *
 * All y coordinates are top-left origin and flipped on emit.
 */
export class Page {
  private readonly ops: string[] = [];
  private readonly usedFonts = new Set<StandardFont>();
  private readonly usedAlphas = new Set<number>();
  private readonly linkAnnotations: Array<{
    x: number; y: number; w: number; h: number; url: string;
  }> = [];

  // Written out longhand rather than as constructor parameter properties:
  // Node's --experimental-strip-types runs in strip-only mode and rejects that
  // syntax, and this package must be executable directly for the render CLI to
  // work on a clean checkout.
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  /** Converts a top-left y to PDF's bottom-left y. */
  private flip(y: number): number {
    return this.height - y;
  }

  private setFill(color: string): void {
    const { r, g, b } = hex(color);
    this.ops.push(`${n(r)} ${n(g)} ${n(b)} rg`);
  }

  private setStroke(color: string): void {
    const { r, g, b } = hex(color);
    this.ops.push(`${n(r)} ${n(g)} ${n(b)} RG`);
  }

  /** Registers an alpha value and emits the graphics-state operator. */
  private setAlpha(opacity: number): void {
    const alpha = Math.max(0, Math.min(1, opacity));
    if (alpha >= 1) return;
    const key = Math.round(alpha * 100);
    this.usedAlphas.add(key);
    this.ops.push(`/GS${key} gs`);
  }

  rect(x: number, y: number, w: number, h: number, fill: string): this {
    this.ops.push('q');
    this.setFill(fill);
    // A top-left rect of height h occupies flip(y) - h upward in PDF space.
    this.ops.push(`${n(x)} ${n(this.flip(y) - h)} ${n(w)} ${n(h)} re f`);
    this.ops.push('Q');
    return this;
  }

  rectOutline(
    x: number, y: number, w: number, h: number,
    color: string, lineWidth = 0.75,
  ): this {
    this.ops.push('q');
    this.setStroke(color);
    this.ops.push(`${n(lineWidth)} w`);
    this.ops.push(`${n(x)} ${n(this.flip(y) - h)} ${n(w)} ${n(h)} re S`);
    this.ops.push('Q');
    return this;
  }

  line(
    x1: number, y1: number, x2: number, y2: number,
    color: string, lineWidth = 0.75,
    opacity = 1,
  ): this {
    this.ops.push('q');
    this.setAlpha(opacity);
    this.setStroke(color);
    this.ops.push(`${n(lineWidth)} w`);
    this.ops.push(`${n(x1)} ${n(this.flip(y1))} m ${n(x2)} ${n(this.flip(y2))} l S`);
    this.ops.push('Q');
    return this;
  }

  /**
   * Draws text with `y` as the **baseline**, top-left origin.
   *
   * Alignment is resolved here using the font metrics, so `x` means left edge,
   * centre point, or right edge depending on `align`.
   */
  text(content: string, x: number, y: number, options: TextOptions = {}): this {
    if (!content) return this;

    const font = options.font ?? 'Helvetica';
    const size = options.size ?? 11;
    const color = options.color ?? '#000000';
    const tracking = options.tracking ?? 0;

    this.usedFonts.add(font);

    const width = measureText(content, font, size) + tracking * Math.max(0, content.length - 1);
    const startX =
      options.align === 'center' ? x - width / 2
      : options.align === 'right' ? x - width
      : x;

    this.ops.push('q');
    if (options.opacity !== undefined) this.setAlpha(options.opacity);
    this.setFill(color);
    this.ops.push('BT');
    this.ops.push(`/${FONT_KEYS[font]} ${n(size)} Tf`);
    if (tracking !== 0) this.ops.push(`${n(tracking)} Tc`);
    this.ops.push(`${n(startX)} ${n(this.flip(y))} Td`);
    this.ops.push(`(${pdfString(content)}) Tj`);
    this.ops.push('ET');
    this.ops.push('Q');
    return this;
  }

  /**
   * Wraps `content` to `maxWidth` and draws it, returning the y after the last
   * line. Used for description blocks and notes panels.
   */
  paragraph(
    content: string,
    x: number, y: number, maxWidth: number,
    options: TextOptions & { lineHeight?: number } = {},
  ): number {
    const font = options.font ?? 'Helvetica';
    const size = options.size ?? 10;
    const lineHeight = options.lineHeight ?? size * 1.45;

    const words = content.split(/\s+/).filter(Boolean);
    let line = '';
    let cursor = y;

    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (measureText(candidate, font, size) > maxWidth && line) {
        this.text(line, x, cursor, options);
        cursor += lineHeight;
        line = word;
      } else {
        line = candidate;
      }
    }
    if (line) {
      this.text(line, x, cursor, options);
      cursor += lineHeight;
    }
    return cursor;
  }

  /** Font resources this page actually referenced. */
  /**
   * Registers a clickable hyperlink over a rectangle.
   *
   * This is the mechanism the entire "editable Canva template" niche depends on.
   * What the buyer downloads is a PDF whose first page carries clickable links
   * to the templates — without working link annotations the delivery file is
   * just a page of URLs the buyer has to retype, which is the single most common
   * source of "the link doesn't work" support messages.
   *
   * Coordinates are top-left origin like every other drawing call; the flip to
   * PDF space happens on emit.
   */
  link(x: number, y: number, w: number, h: number, url: string): this {
    if (!url) return this;
    this.linkAnnotations.push({ x, y, w, h, url });
    return this;
  }

  /** Link annotations on this page, in PDF (bottom-left origin) coordinates. */
  get annotations(): Array<{ rect: [number, number, number, number]; url: string }> {
    return this.linkAnnotations.map((a) => ({
      // PDF rects are [llx, lly, urx, ury] with y growing upward.
      rect: [a.x, this.flip(a.y + a.h), a.x + a.w, this.flip(a.y)] as [number, number, number, number],
      url: a.url,
    }));
  }

  get fonts(): StandardFont[] {
    return [...this.usedFonts];
  }

  /** Alpha graphics states this page referenced, as integer percentages. */
  get alphas(): number[] {
    return [...this.usedAlphas];
  }

  get contentStream(): string {
    return this.ops.join('\n');
  }
}

/**
 * A PDF document.
 *
 * Object numbering and the cross-reference table are the fiddly part: xref
 * offsets are absolute byte positions, so the file is assembled in one pass
 * while tracking lengths. Everything is written as latin1 so one character is
 * always one byte and offsets stay exact.
 */
export class PdfDocument {
  private readonly pages: Page[] = [];
  private readonly title: string;

  constructor(title = 'Artisan Forge') {
    this.title = title;
  }

  addPage(size: PaperSize | { width: number; height: number }, landscape = false): Page {
    const dims = typeof size === 'string' ? PAGE_SIZES[size] : size;
    const page = landscape
      ? new Page(dims.height, dims.width)
      : new Page(dims.width, dims.height);
    this.pages.push(page);
    return page;
  }

  get pageCount(): number {
    return this.pages.length;
  }

  /** Serialises the document. */
  toBuffer(): Uint8Array {
    if (this.pages.length === 0) {
      // A zero-page PDF is invalid; a blank page is a better failure mode than
      // a corrupt file that a buyer cannot open.
      this.addPage('LETTER');
    }

    const fontsUsed = new Set<StandardFont>();
    const alphasUsed = new Set<number>();
    for (const page of this.pages) {
      for (const f of page.fonts) fontsUsed.add(f);
      for (const a of page.alphas) alphasUsed.add(a);
    }
    // Always include a base font so /Resources is never empty.
    fontsUsed.add('Helvetica');

    const fontList = [...fontsUsed];
    const alphaList = [...alphasUsed];

    // ── Object numbering ────────────────────────────────────────────────────
    // 1: catalog, 2: pages tree, 3: info
    // then, per page: page object + content stream (2 objects each)
    // then: one object per font, one per alpha state
    const firstPageObj = 4;
    const pageObjNum = (i: number) => firstPageObj + i * 2;
    const contentObjNum = (i: number) => firstPageObj + i * 2 + 1;
    const fontObjBase = firstPageObj + this.pages.length * 2;
    const fontObjNum = (i: number) => fontObjBase + i;
    const alphaObjBase = fontObjBase + fontList.length;
    const alphaObjNum = (i: number) => alphaObjBase + i;

    // Link annotations are one object each, laid out after the alphas. The
    // offsets are precomputed per page so a page's /Annots array can reference
    // objects that have not been written yet — PDF permits forward references,
    // but only if the numbering is decided up front.
    const annotationsByPage = this.pages.map((page) => page.annotations);
    const annotationObjBase = alphaObjBase + alphaList.length;
    const annotationStart: number[] = [];
    let annotationCursor = annotationObjBase;
    for (const annots of annotationsByPage) {
      annotationStart.push(annotationCursor);
      annotationCursor += annots.length;
    }
    const totalAnnotations = annotationCursor - annotationObjBase;
    const totalObjects = annotationObjBase + totalAnnotations - 1;

    const chunks: string[] = [];
    const offsets: number[] = [];
    let cursor = 0;

    const push = (text: string) => {
      chunks.push(text);
      cursor += Buffer.byteLength(text, 'latin1');
    };
    const pushObject = (num: number, body: string) => {
      offsets[num] = cursor;
      push(`${num} 0 obj\n${body}\nendobj\n`);
    };

    push('%PDF-1.7\n');
    // A binary comment marks the file as containing binary data, which stops
    // naive tools from mangling it as text on transfer.
    push('%\xE2\xE3\xCF\xD3\n');

    pushObject(1, '<< /Type /Catalog /Pages 2 0 R >>');

    const kids = this.pages.map((_, i) => `${pageObjNum(i)} 0 R`).join(' ');
    pushObject(2, `<< /Type /Pages /Kids [${kids}] /Count ${this.pages.length} >>`);

    const stamp = pdfDate(new Date());
    pushObject(
      3,
      `<< /Title (${pdfString(this.title)}) /Producer (Artisan Forge) ` +
      `/Creator (Artisan Forge) /CreationDate (${stamp}) /ModDate (${stamp}) >>`,
    );

    const fontRes = fontList
      .map((f, i) => `/${FONT_KEYS[f]} ${fontObjNum(i)} 0 R`)
      .join(' ');
    const alphaRes = alphaList
      .map((a, i) => `/GS${a} ${alphaObjNum(i)} 0 R`)
      .join(' ');
    const resources =
      `<< /Font << ${fontRes} >>` +
      (alphaRes ? ` /ExtGState << ${alphaRes} >>` : '') +
      ' >>';

    this.pages.forEach((page, i) => {
      pushObject(
        pageObjNum(i),
        `<< /Type /Page /Parent 2 0 R ` +
        `/MediaBox [0 0 ${n(page.width)} ${n(page.height)}] ` +
        `/Resources ${resources} /Contents ${contentObjNum(i)} 0 R` +
        (annotationsByPage[i]!.length > 0
          ? ` /Annots [${annotationsByPage[i]!
              .map((_, ai) => `${annotationStart[i]! + ai} 0 R`)
              .join(' ')}]`
          : '') +
        ` >>`,
      );

      const stream = page.contentStream;
      offsets[contentObjNum(i)] = cursor;
      push(
        `${contentObjNum(i)} 0 obj\n` +
        `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\n` +
        `stream\n${stream}\nendstream\nendobj\n`,
      );
    });

    fontList.forEach((font, i) => {
      pushObject(
        fontObjNum(i),
        `<< /Type /Font /Subtype /Type1 /BaseFont /${font} ` +
        `/Encoding /WinAnsiEncoding >>`,
      );
    });

    alphaList.forEach((alpha, i) => {
      const value = n(alpha / 100);
      pushObject(alphaObjNum(i), `<< /Type /ExtGState /ca ${value} /CA ${value} >>`);
    });

    annotationsByPage.forEach((annots, pageIndex) => {
      annots.forEach((annot, ai) => {
        pushObject(
          annotationStart[pageIndex]! + ai,
          `<< /Type /Annot /Subtype /Link ` +
          `/Rect [${annot.rect.map((v) => n(v)).join(' ')}] ` +
          // Border [0 0 0] suppresses the ugly default blue box that some
          // readers draw around every link.
          `/Border [0 0 0] /F 4 ` +
          `/A << /S /URI /URI (${pdfString(annot.url)}) >> >>`,
        );
      });
    });

    // ── Cross-reference table ───────────────────────────────────────────────
    const xrefOffset = cursor;
    let xref = `xref\n0 ${totalObjects + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= totalObjects; i++) {
      // Every entry is exactly 20 bytes, including the trailing space.
      xref += `${String(offsets[i] ?? 0).padStart(10, '0')} 00000 n \n`;
    }
    push(xref);
    push(
      `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R /Info 3 0 R >>\n` +
      `startxref\n${xrefOffset}\n%%EOF\n`,
    );

    return new Uint8Array(Buffer.from(chunks.join(''), 'latin1'));
  }
}

/** PDF date format: D:YYYYMMDDHHmmSS. */
function pdfDate(date: Date): string {
  const pad = (v: number) => String(v).padStart(2, '0');
  return (
    `D:${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}
