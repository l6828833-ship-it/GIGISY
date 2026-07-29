/**
 * RGBA raster canvas.
 *
 * Anti-aliasing here is coverage-based rather than supersampled: for each pixel
 * in a shape's bounding box, the exact distance to the shape is computed and
 * converted to a coverage value in 0..1. That is both faster and cleaner than
 * rendering at 4x and downsampling, and for the geometry we draw — straight grid
 * lines, stroked glyph paths, rounded rectangles — the distance function is
 * cheap and exact.
 *
 * Round caps and joins come free from the same distance formulation, which is
 * why stroked text looks correct without any join handling.
 */

import { encodePng, type EncodeOptions, type RasterData } from './png.ts';

export interface RGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** Parses `#rgb`, `#rrggbb` or `#rrggbbaa` into 0-255 components. */
export function parseColor(color: string, alpha = 1): RGBA {
  const raw = color.replace('#', '').trim();
  const full =
    raw.length === 3 ? raw.split('').map((c) => c + c).join('')
    : raw.length === 4 ? raw.split('').map((c) => c + c).join('')
    : raw;

  const r = Number.parseInt(full.slice(0, 2) || '00', 16);
  const g = Number.parseInt(full.slice(2, 4) || '00', 16);
  const b = Number.parseInt(full.slice(4, 6) || '00', 16);
  const a = full.length >= 8 ? Number.parseInt(full.slice(6, 8), 16) / 255 : 1;

  return { r, g, b, a: Math.max(0, Math.min(1, a * alpha)) };
}

/** Squared distance from a point to a line segment. Avoids the sqrt in tests. */
function distanceToSegment(
  px: number, py: number,
  x1: number, y1: number, x2: number, y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) return Math.hypot(px - x1, py - y1);
  // Project onto the segment, clamped to its ends — this is what produces
  // round caps rather than the infinite-line result.
  let t = ((px - x1) * dx + (py - y1) * dy) / lengthSq;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export interface Gradient {
  from: string;
  to: string;
  /** 'vertical' | 'horizontal' | 'radial' */
  direction?: 'vertical' | 'horizontal' | 'radial';
}

export class Canvas {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;

  constructor(width: number, height: number, background = '#ffffff') {
    this.width = Math.max(1, Math.round(width));
    this.height = Math.max(1, Math.round(height));
    this.data = new Uint8ClampedArray(this.width * this.height * 4);
    if (background) this.fill(background);
  }

  static from(raster: RasterData): Canvas {
    const canvas = new Canvas(raster.width, raster.height, '');
    canvas.data.set(raster.data);
    return canvas;
  }

  get raster(): RasterData {
    return { width: this.width, height: this.height, data: this.data };
  }

  toPng(options?: EncodeOptions): Uint8Array {
    return encodePng(this.raster, options);
  }

  /** ── Pixel access ─────────────────────────────────────────────────────── */

  /**
   * Source-over alpha composite of one pixel.
   *
   * `coverage` multiplies the source alpha, which is how anti-aliasing is
   * applied: a pixel 40% covered by a line blends at 40% of the line's alpha.
   */
  blend(x: number, y: number, color: RGBA, coverage = 1): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const alpha = color.a * coverage;
    if (alpha <= 0) return;

    const i = (y * this.width + x) * 4;
    if (alpha >= 1) {
      this.data[i] = color.r;
      this.data[i + 1] = color.g;
      this.data[i + 2] = color.b;
      this.data[i + 3] = 255;
      return;
    }

    const dstA = this.data[i + 3]! / 255;
    const outA = alpha + dstA * (1 - alpha);
    if (outA <= 0) {
      this.data[i + 3] = 0;
      return;
    }
    // Standard source-over, un-premultiplied.
    this.data[i] = (color.r * alpha + this.data[i]! * dstA * (1 - alpha)) / outA;
    this.data[i + 1] = (color.g * alpha + this.data[i + 1]! * dstA * (1 - alpha)) / outA;
    this.data[i + 2] = (color.b * alpha + this.data[i + 2]! * dstA * (1 - alpha)) / outA;
    this.data[i + 3] = outA * 255;
  }

  getPixel(x: number, y: number): RGBA {
    const cx = Math.max(0, Math.min(this.width - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(this.height - 1, Math.round(y)));
    const i = (cy * this.width + cx) * 4;
    return {
      r: this.data[i]!,
      g: this.data[i + 1]!,
      b: this.data[i + 2]!,
      a: this.data[i + 3]! / 255,
    };
  }

  /** ── Fills ────────────────────────────────────────────────────────────── */

  fill(color: string): this {
    const c = parseColor(color);
    for (let i = 0; i < this.data.length; i += 4) {
      this.data[i] = c.r;
      this.data[i + 1] = c.g;
      this.data[i + 2] = c.b;
      this.data[i + 3] = c.a * 255;
    }
    return this;
  }

  fillRect(x: number, y: number, w: number, h: number, color: string, alpha = 1): this {
    const c = parseColor(color, alpha);
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));

    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        // Coverage from partial overlap on each axis, so sub-pixel rects and
        // fractional grid positions do not shimmer.
        const cx = Math.min(px + 1, x + w) - Math.max(px, x);
        const cy = Math.min(py + 1, y + h) - Math.max(py, y);
        const coverage = Math.max(0, Math.min(1, cx)) * Math.max(0, Math.min(1, cy));
        if (coverage > 0) this.blend(px, py, c, coverage);
      }
    }
    return this;
  }

  /** Axis-aligned rectangle with a linear or radial gradient. */
  fillGradient(
    x: number, y: number, w: number, h: number,
    gradient: Gradient,
  ): this {
    const from = parseColor(gradient.from);
    const to = parseColor(gradient.to);
    const direction = gradient.direction ?? 'vertical';
    const cx = x + w / 2;
    const cy = y + h / 2;
    const maxR = Math.hypot(w / 2, h / 2);

    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));

    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        let t: number;
        if (direction === 'horizontal') t = (px - x) / Math.max(1, w);
        else if (direction === 'radial') t = Math.hypot(px - cx, py - cy) / Math.max(1, maxR);
        else t = (py - y) / Math.max(1, h);
        t = Math.max(0, Math.min(1, t));

        this.blend(px, py, {
          r: from.r + (to.r - from.r) * t,
          g: from.g + (to.g - from.g) * t,
          b: from.b + (to.b - from.b) * t,
          a: from.a + (to.a - from.a) * t,
        });
      }
    }
    return this;
  }

  /** Rounded rectangle, anti-aliased on the corner arcs. */
  fillRoundRect(
    x: number, y: number, w: number, h: number,
    radius: number, color: string, alpha = 1,
  ): this {
    const c = parseColor(color, alpha);
    const r = Math.max(0, Math.min(radius, Math.min(w, h) / 2));
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));

    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const sx = px + 0.5;
        const sy = py + 0.5;

        // Distance into the nearest corner circle, if we are in a corner box.
        const dx = Math.max(x + r - sx, 0, sx - (x + w - r));
        const dy = Math.max(y + r - sy, 0, sy - (y + h - r));
        const dist = Math.hypot(dx, dy);
        const coverage = Math.max(0, Math.min(1, r - dist + 0.5));

        if (coverage > 0) this.blend(px, py, c, coverage);
      }
    }
    return this;
  }

  /** ── Strokes ──────────────────────────────────────────────────────────── */

  /** Anti-aliased line with round caps. */
  strokeLine(
    x1: number, y1: number, x2: number, y2: number,
    color: string, lineWidth = 1, alpha = 1,
  ): this {
    const c = parseColor(color, alpha);
    const half = Math.max(0.35, lineWidth / 2);
    const pad = Math.ceil(half + 1);

    const minX = Math.max(0, Math.floor(Math.min(x1, x2) - pad));
    const maxX = Math.min(this.width, Math.ceil(Math.max(x1, x2) + pad));
    const minY = Math.max(0, Math.floor(Math.min(y1, y2) - pad));
    const maxY = Math.min(this.height, Math.ceil(Math.max(y1, y2) + pad));

    for (let py = minY; py < maxY; py++) {
      for (let px = minX; px < maxX; px++) {
        const dist = distanceToSegment(px + 0.5, py + 0.5, x1, y1, x2, y2);
        // Coverage ramps over one pixel at the edge.
        const coverage = Math.max(0, Math.min(1, half - dist + 0.5));
        if (coverage > 0) this.blend(px, py, c, coverage);
      }
    }
    return this;
  }

  /**
   * Strokes a polyline as a single shape.
   *
   * Done in one pass over the union of segments rather than one call per
   * segment: stroking segments individually double-blends every joint, which on
   * a semi-transparent stroke leaves visible dark pips at each vertex.
   */
  strokePolyline(
    points: number[],
    color: string, lineWidth = 1, alpha = 1,
  ): this {
    if (points.length < 4) return this;
    const c = parseColor(color, alpha);
    const half = Math.max(0.35, lineWidth / 2);
    const pad = Math.ceil(half + 1);

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < points.length; i += 2) {
      minX = Math.min(minX, points[i]!);
      maxX = Math.max(maxX, points[i]!);
      minY = Math.min(minY, points[i + 1]!);
      maxY = Math.max(maxY, points[i + 1]!);
    }

    const x0 = Math.max(0, Math.floor(minX - pad));
    const x1 = Math.min(this.width, Math.ceil(maxX + pad));
    const y0 = Math.max(0, Math.floor(minY - pad));
    const y1 = Math.min(this.height, Math.ceil(maxY + pad));

    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const sx = px + 0.5;
        const sy = py + 0.5;
        let nearest = Infinity;
        for (let i = 0; i + 3 < points.length; i += 2) {
          const d = distanceToSegment(
            sx, sy, points[i]!, points[i + 1]!, points[i + 2]!, points[i + 3]!,
          );
          if (d < nearest) nearest = d;
          if (nearest <= 0) break;
        }
        const coverage = Math.max(0, Math.min(1, half - nearest + 0.5));
        if (coverage > 0) this.blend(px, py, c, coverage);
      }
    }
    return this;
  }

  strokeRect(
    x: number, y: number, w: number, h: number,
    color: string, lineWidth = 1, alpha = 1,
  ): this {
    return this.strokePolyline(
      [x, y, x + w, y, x + w, y + h, x, y + h, x, y],
      color, lineWidth, alpha,
    );
  }

  /** ── Compositing ──────────────────────────────────────────────────────── */

  /**
   * Draws `src` scaled into a destination rectangle, sampled bilinearly.
   *
   * Bilinear rather than nearest-neighbour because these images are almost
   * always being downscaled — a 2000px render into a 600px mockup slot — and
   * nearest-neighbour downsampling of a thin grid line produces aliasing that
   * looks like a rendering fault in the product itself.
   */
  drawImage(
    src: RasterData,
    dstX: number, dstY: number, dstW: number, dstH: number,
    alpha = 1,
  ): this {
    const x0 = Math.max(0, Math.floor(dstX));
    const y0 = Math.max(0, Math.floor(dstY));
    const x1 = Math.min(this.width, Math.ceil(dstX + dstW));
    const y1 = Math.min(this.height, Math.ceil(dstY + dstH));
    if (dstW <= 0 || dstH <= 0) return this;

    // When minifying, average over the source footprint of each destination
    // pixel so detail is not dropped between samples.
    const scaleX = src.width / dstW;
    const scaleY = src.height / dstH;
    const boxX = Math.max(1, Math.floor(scaleX));
    const boxY = Math.max(1, Math.floor(scaleY));

    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const u = (px + 0.5 - dstX) * scaleX;
        const v = (py + 0.5 - dstY) * scaleY;

        let r = 0, g = 0, b = 0, a = 0, n = 0;
        for (let sy = 0; sy < boxY; sy++) {
          for (let sx = 0; sx < boxX; sx++) {
            const s = sampleBilinear(src, u + sx - boxX / 2, v + sy - boxY / 2);
            r += s.r; g += s.g; b += s.b; a += s.a;
            n++;
          }
        }
        if (n === 0) continue;
        this.blend(px, py, { r: r / n, g: g / n, b: b / n, a: (a / n) * alpha });
      }
    }
    return this;
  }

  /**
   * Draws `src` under an affine transform, by inverse-mapping destination
   * pixels back into source space.
   *
   * Forward-mapping source pixels leaves gaps when the transform expands, so
   * inverse mapping is the only approach that produces a solid result. Used to
   * place a flat product render onto an angled surface in a mockup scene.
   */
  drawImageTransformed(
    src: RasterData,
    transform: { a: number; b: number; c: number; d: number; e: number; f: number },
    alpha = 1,
  ): this {
    const { a, b, c, d, e, f } = transform;
    const det = a * d - b * c;
    if (Math.abs(det) < 1e-9) return this;

    // Inverse of the 2x3 affine matrix.
    const ia = d / det;
    const ib = -b / det;
    const ic = -c / det;
    const id = a / det;
    const ie = (c * f - d * e) / det;
    const iff = (b * e - a * f) / det;

    // Destination bounding box: transform the source corners.
    const corners = [
      [0, 0], [src.width, 0], [src.width, src.height], [0, src.height],
    ].map(([sx, sy]) => [a * sx! + c * sy! + e, b * sx! + d * sy! + f]);

    const x0 = Math.max(0, Math.floor(Math.min(...corners.map((p) => p[0]!))));
    const x1 = Math.min(this.width, Math.ceil(Math.max(...corners.map((p) => p[0]!))));
    const y0 = Math.max(0, Math.floor(Math.min(...corners.map((p) => p[1]!))));
    const y1 = Math.min(this.height, Math.ceil(Math.max(...corners.map((p) => p[1]!))));

    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const dx = px + 0.5;
        const dy = py + 0.5;
        const u = ia * dx + ic * dy + ie;
        const v = ib * dx + id * dy + iff;
        if (u < 0 || v < 0 || u >= src.width || v >= src.height) continue;

        const s = sampleBilinear(src, u, v);
        this.blend(px, py, { r: s.r, g: s.g, b: s.b, a: s.a * alpha });
      }
    }
    return this;
  }

  /** ── Effects ──────────────────────────────────────────────────────────── */

  /**
   * Box blur, applied `passes` times.
   *
   * Three passes of a box blur approximates a Gaussian closely enough to be
   * visually indistinguishable at shadow radii, and each pass is O(n) with a
   * running sum rather than O(n·r).
   */
  blur(radius: number, passes = 3): this {
    const r = Math.max(1, Math.round(radius));
    for (let pass = 0; pass < passes; pass++) {
      this.boxBlurPass(r, true);
      this.boxBlurPass(r, false);
    }
    return this;
  }

  private boxBlurPass(radius: number, horizontal: boolean): void {
    const { width, height, data } = this;
    const outer = horizontal ? height : width;
    const inner = horizontal ? width : height;
    const line = new Float32Array(inner * 4);
    const window = radius * 2 + 1;

    for (let o = 0; o < outer; o++) {
      // Read the row/column into a scratch buffer.
      for (let i = 0; i < inner; i++) {
        const idx = horizontal ? (o * width + i) * 4 : (i * width + o) * 4;
        line[i * 4] = data[idx]!;
        line[i * 4 + 1] = data[idx + 1]!;
        line[i * 4 + 2] = data[idx + 2]!;
        line[i * 4 + 3] = data[idx + 3]!;
      }

      let sr = 0, sg = 0, sb = 0, sa = 0;
      // Prime the running sum, clamping at the edges.
      for (let i = -radius; i <= radius; i++) {
        const k = Math.max(0, Math.min(inner - 1, i)) * 4;
        sr += line[k]!; sg += line[k + 1]!; sb += line[k + 2]!; sa += line[k + 3]!;
      }

      for (let i = 0; i < inner; i++) {
        const idx = horizontal ? (o * width + i) * 4 : (i * width + o) * 4;
        data[idx] = sr / window;
        data[idx + 1] = sg / window;
        data[idx + 2] = sb / window;
        data[idx + 3] = sa / window;

        const outIdx = Math.max(0, Math.min(inner - 1, i - radius)) * 4;
        const inIdx = Math.max(0, Math.min(inner - 1, i + radius + 1)) * 4;
        sr += line[inIdx]! - line[outIdx]!;
        sg += line[inIdx + 1]! - line[outIdx + 1]!;
        sb += line[inIdx + 2]! - line[outIdx + 2]!;
        sa += line[inIdx + 3]! - line[outIdx + 3]!;
      }
    }
  }

  /**
   * Soft drop shadow beneath a rectangle.
   *
   * Rendered on a scratch canvas and blurred there, then composited under the
   * subject. Blurring in place would smear whatever is already drawn.
   */
  dropShadow(
    x: number, y: number, w: number, h: number,
    opts: { blur?: number; offsetX?: number; offsetY?: number; color?: string; opacity?: number; radius?: number } = {},
  ): this {
    const blurRadius = opts.blur ?? 18;
    const pad = blurRadius * 3;
    const shadow = new Canvas(w + pad * 2, h + pad * 2, '#00000000');
    shadow.fillRoundRect(
      pad, pad, w, h, opts.radius ?? 0,
      opts.color ?? '#000000', opts.opacity ?? 0.28,
    );
    shadow.blur(blurRadius);
    this.drawImage(
      shadow.raster,
      x - pad + (opts.offsetX ?? 0),
      y - pad + (opts.offsetY ?? 0),
      shadow.width, shadow.height,
    );
    return this;
  }

  /** Multiplies a region's brightness. Used for scene lighting and vignettes. */
  shade(x: number, y: number, w: number, h: number, factor: number): this {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const i = (py * this.width + px) * 4;
        this.data[i] = this.data[i]! * factor;
        this.data[i + 1] = this.data[i + 1]! * factor;
        this.data[i + 2] = this.data[i + 2]! * factor;
      }
    }
    return this;
  }

  /** Adds fine luminance noise, which stops large flat fills looking synthetic. */
  addNoise(amount = 3, seed = 1): this {
    // Deterministic PRNG: the same SKU must always produce the same image, or
    // idempotent republishing would upload a different file every run.
    let state = seed | 0 || 1;
    const random = () => {
      state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
      return (state >>> 0) / 0xffffffff;
    };
    for (let i = 0; i < this.data.length; i += 4) {
      const n = (random() - 0.5) * 2 * amount;
      this.data[i] = this.data[i]! + n;
      this.data[i + 1] = this.data[i + 1]! + n;
      this.data[i + 2] = this.data[i + 2]! + n;
    }
    return this;
  }

  /** Flattens transparency onto an opaque background. Etsy images must be opaque. */
  flatten(background = '#ffffff'): this {
    const bg = parseColor(background);
    for (let i = 0; i < this.data.length; i += 4) {
      const a = this.data[i + 3]! / 255;
      if (a >= 1) continue;
      this.data[i] = this.data[i]! * a + bg.r * (1 - a);
      this.data[i + 1] = this.data[i + 1]! * a + bg.g * (1 - a);
      this.data[i + 2] = this.data[i + 2]! * a + bg.b * (1 - a);
      this.data[i + 3] = 255;
    }
    return this;
  }

  /** Returns a scaled copy. */
  resized(width: number, height: number): Canvas {
    const out = new Canvas(width, height, '#00000000');
    out.drawImage(this.raster, 0, 0, width, height);
    return out;
  }

  /** Returns a cropped copy. Used for the typography close-up slot. */
  cropped(x: number, y: number, w: number, h: number): Canvas {
    const out = new Canvas(w, h, '#00000000');
    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++) {
        const sx = Math.max(0, Math.min(this.width - 1, Math.round(x + px)));
        const sy = Math.max(0, Math.min(this.height - 1, Math.round(y + py)));
        const s = (sy * this.width + sx) * 4;
        const d = (py * w + px) * 4;
        out.data[d] = this.data[s]!;
        out.data[d + 1] = this.data[s + 1]!;
        out.data[d + 2] = this.data[s + 2]!;
        out.data[d + 3] = this.data[s + 3]!;
      }
    }
    return out;
  }
}

/** Bilinear sample with edge clamping. */
function sampleBilinear(src: RasterData, u: number, v: number): RGBA {
  const x = Math.max(0, Math.min(src.width - 1, u - 0.5));
  const y = Math.max(0, Math.min(src.height - 1, v - 0.5));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(src.width - 1, x0 + 1);
  const y1 = Math.min(src.height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;

  const idx = (px: number, py: number) => (py * src.width + px) * 4;
  const i00 = idx(x0, y0);
  const i10 = idx(x1, y0);
  const i01 = idx(x0, y1);
  const i11 = idx(x1, y1);

  const mix = (offset: number): number => {
    const top = src.data[i00 + offset]! * (1 - fx) + src.data[i10 + offset]! * fx;
    const bottom = src.data[i01 + offset]! * (1 - fx) + src.data[i11 + offset]! * fx;
    return top * (1 - fy) + bottom * fy;
  };

  return { r: mix(0), g: mix(1), b: mix(2), a: mix(3) / 255 };
}
