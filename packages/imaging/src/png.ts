/**
 * PNG encoding and decoding — zero dependencies, built on `node:zlib`.
 *
 * Why hand-roll this rather than use `sharp`:
 *
 * · `sharp` ships prebuilt native binaries per platform and pulls in libvips.
 *   That is a heavy install for what we actually need, and it fails in exactly
 *   the constrained environments where you most want a build to just work.
 *
 * · PNG's compression *is* zlib, which Node already has. Everything else is a
 *   handful of length-prefixed chunks and a per-scanline filter byte. The whole
 *   format that matters here is a few hundred lines.
 *
 * · The images we generate are flat vector graphics — grids, type, solid fills.
 *   PNG compresses those extremely well (a 2000x2000 calendar page lands around
 *   200-400KB), so there is no quality or size argument for JPEG either.
 *
 * Scope is deliberately narrow: 8-bit RGB and RGBA, no interlacing, no palette.
 * Those cover everything we produce and everything `gpt-image` returns.
 */

import { deflateSync, inflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const COLOR_TYPE = {
  GRAYSCALE: 0,
  RGB: 2,
  PALETTE: 3,
  GRAYSCALE_ALPHA: 4,
  RGBA: 6,
} as const;

/** A decoded image: tightly packed RGBA, 4 bytes per pixel, top-left origin. */
export interface RasterData {
  width: number;
  height: number;
  /** length === width * height * 4 */
  data: Uint8ClampedArray;
}

/** ─────────────────────────── CRC32 ─────────────────────────────────────── */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

export function crc32(buf: Uint8Array, start = 0, end = buf.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** ─────────────────────────── Chunk helpers ─────────────────────────────── */

function chunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'latin1');
  const body = Buffer.concat([typeBytes, Buffer.from(data)]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  // The CRC covers the chunk type and data, but not the length prefix.
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** ─────────────────────────── Scanline filters ──────────────────────────── */

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Applies each candidate filter to one scanline and keeps the cheapest.
 *
 * This is the standard "minimum sum of absolute differences" heuristic. It is
 * worth the extra passes: on a calendar page — long runs of identical
 * background broken by thin grid lines — filter selection routinely halves the
 * output size versus always writing filter 0.
 */
function filterScanline(
  raw: Uint8Array,
  prev: Uint8Array | null,
  bpp: number,
  out: Uint8Array,
): number {
  const len = raw.length;
  const candidates: Array<{ type: number; bytes: Uint8Array; score: number }> = [];

  const score = (bytes: Uint8Array): number => {
    let sum = 0;
    for (let i = 0; i < bytes.length; i++) {
      // Interpret as signed: a byte of 0xFF is -1, a tiny delta, not a huge one.
      const v = bytes[i]!;
      sum += v < 128 ? v : 256 - v;
    }
    return sum;
  };

  // 0 — None
  const none = raw;
  candidates.push({ type: 0, bytes: none, score: score(none) });

  // 1 — Sub (delta against the pixel to the left)
  const sub = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    sub[i] = (raw[i]! - (i >= bpp ? raw[i - bpp]! : 0)) & 0xff;
  }
  candidates.push({ type: 1, bytes: sub, score: score(sub) });

  if (prev) {
    // 2 — Up (delta against the pixel above)
    const up = new Uint8Array(len);
    for (let i = 0; i < len; i++) up[i] = (raw[i]! - prev[i]!) & 0xff;
    candidates.push({ type: 2, bytes: up, score: score(up) });

    // 3 — Average
    const avg = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      const left = i >= bpp ? raw[i - bpp]! : 0;
      avg[i] = (raw[i]! - ((left + prev[i]!) >> 1)) & 0xff;
    }
    candidates.push({ type: 3, bytes: avg, score: score(avg) });

    // 4 — Paeth
    const pae = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      const left = i >= bpp ? raw[i - bpp]! : 0;
      const upLeft = i >= bpp ? prev[i - bpp]! : 0;
      pae[i] = (raw[i]! - paeth(left, prev[i]!, upLeft)) & 0xff;
    }
    candidates.push({ type: 4, bytes: pae, score: score(pae) });
  }

  let best = candidates[0]!;
  for (const c of candidates) if (c.score < best.score) best = c;
  out.set(best.bytes);
  return best.type;
}

/** ─────────────────────────── Encode ────────────────────────────────────── */

export interface EncodeOptions {
  /**
   * Drop the alpha channel and write RGB. Etsy listing images are always opaque,
   * and this removes a quarter of the bytes before compression.
   */
  stripAlpha?: boolean;
  /** zlib level 0-9. 6 is a good balance; 9 costs ~3x time for a few percent. */
  level?: number;
}

export function encodePng(raster: RasterData, options: EncodeOptions = {}): Uint8Array {
  const { width, height, data } = raster;
  if (width <= 0 || height <= 0) {
    throw new Error(`Cannot encode a ${width}x${height} PNG.`);
  }
  if (data.length !== width * height * 4) {
    throw new Error(
      `Raster data length ${data.length} does not match ${width}x${height}x4 = ${width * height * 4}.`,
    );
  }

  const rgb = options.stripAlpha === true;
  const channels = rgb ? 3 : 4;
  const colorType = rgb ? COLOR_TYPE.RGB : COLOR_TYPE.RGBA;
  const stride = width * channels;

  // Each scanline is prefixed with its filter type byte.
  const filtered = Buffer.alloc(height * (stride + 1));
  const filteredLine = new Uint8Array(stride);

  // Two row buffers, swapped each iteration. Filters reference the previous
  // row's *unfiltered* bytes, so both must stay live — and swapping avoids
  // allocating a fresh array per scanline, which at 2000 rows is measurable.
  let current = new Uint8Array(stride);
  let previous = new Uint8Array(stride);
  let hasPrevious = false;

  for (let y = 0; y < height; y++) {
    // Pack this row into the target channel layout.
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4;
      const dst = x * channels;
      current[dst] = data[src]!;
      current[dst + 1] = data[src + 1]!;
      current[dst + 2] = data[src + 2]!;
      if (!rgb) current[dst + 3] = data[src + 3]!;
    }

    const type = filterScanline(current, hasPrevious ? previous : null, channels, filteredLine);
    const rowStart = y * (stride + 1);
    filtered[rowStart] = type;
    filtered.set(filteredLine, rowStart + 1);

    const swap = previous;
    previous = current;
    current = swap;
    hasPrevious = true;
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter: adaptive
  ihdr[12] = 0; // interlace: none

  const idat = deflateSync(filtered, { level: options.level ?? 6 });

  return new Uint8Array(
    Buffer.concat([
      PNG_SIGNATURE,
      chunk('IHDR', ihdr),
      chunk('IDAT', idat),
      chunk('IEND', new Uint8Array(0)),
    ]),
  );
}

/** ─────────────────────────── Decode ────────────────────────────────────── */

/**
 * Decodes a PNG to RGBA.
 *
 * Needed so AI-generated scene plates can be composited: `gpt-image` returns
 * PNG, and without a decoder those bytes can only be passed through untouched.
 */
export function decodePng(bytes: Uint8Array): RasterData {
  const buf = Buffer.from(bytes);

  for (let i = 0; i < 8; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) {
      throw new Error('Not a PNG: signature mismatch.');
    }
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = COLOR_TYPE.RGBA as number;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const idatParts: Buffer[] = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('latin1', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;

    const declaredCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf, offset + 4, dataEnd);
    if (declaredCrc !== actualCrc) {
      throw new Error(`PNG chunk ${type} failed its CRC check (corrupt data).`);
    }

    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
      interlace = buf[dataStart + 12]!;
    } else if (type === 'PLTE') {
      palette = new Uint8Array(buf.subarray(dataStart, dataEnd));
    } else if (type === 'tRNS') {
      transparency = new Uint8Array(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0) throw new Error('PNG has no valid IHDR.');
  if (bitDepth !== 8) {
    throw new Error(
      `Unsupported PNG bit depth ${bitDepth}. Only 8-bit is handled — ` +
      `re-export the source, or convert it before compositing.`,
    );
  }
  if (interlace !== 0) {
    throw new Error('Interlaced (Adam7) PNGs are not supported.');
  }
  if (idatParts.length === 0) throw new Error('PNG has no image data.');

  const channelsBySource: Record<number, number> = {
    [COLOR_TYPE.GRAYSCALE]: 1,
    [COLOR_TYPE.RGB]: 3,
    [COLOR_TYPE.PALETTE]: 1,
    [COLOR_TYPE.GRAYSCALE_ALPHA]: 2,
    [COLOR_TYPE.RGBA]: 4,
  };
  const channels = channelsBySource[colorType];
  if (channels === undefined) {
    throw new Error(`Unsupported PNG colour type ${colorType}.`);
  }
  if (colorType === COLOR_TYPE.PALETTE && !palette) {
    throw new Error('Palette PNG is missing its PLTE chunk.');
  }

  const inflated = inflateSync(Buffer.concat(idatParts));
  const stride = width * channels;
  const expected = height * (stride + 1);
  if (inflated.length < expected) {
    throw new Error(
      `PNG data is truncated: expected ${expected} bytes after inflation, got ${inflated.length}.`,
    );
  }

  // ── Unfilter in place, row by row ───────────────────────────────────────
  const raw = new Uint8Array(height * stride);
  let prevRow = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const filterType = inflated[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;

    for (let i = 0; i < stride; i++) {
      const x = inflated[src + i]!;
      const a = i >= channels ? raw[dst + i - channels]! : 0;
      const b = prevRow[i]!;
      const c = i >= channels ? prevRow[i - channels]! : 0;

      let value: number;
      switch (filterType) {
        case 0: value = x; break;
        case 1: value = x + a; break;
        case 2: value = x + b; break;
        case 3: value = x + ((a + b) >> 1); break;
        case 4: value = x + paeth(a, b, c); break;
        default:
          throw new Error(`Unknown PNG filter type ${filterType} on row ${y}.`);
      }
      raw[dst + i] = value & 0xff;
    }
    prevRow = raw.subarray(dst, dst + stride);
  }

  // ── Expand to RGBA ──────────────────────────────────────────────────────
  const out = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    const s = p * channels;
    const d = p * 4;

    switch (colorType) {
      case COLOR_TYPE.GRAYSCALE: {
        const g = raw[s]!;
        out[d] = g; out[d + 1] = g; out[d + 2] = g; out[d + 3] = 255;
        break;
      }
      case COLOR_TYPE.GRAYSCALE_ALPHA: {
        const g = raw[s]!;
        out[d] = g; out[d + 1] = g; out[d + 2] = g; out[d + 3] = raw[s + 1]!;
        break;
      }
      case COLOR_TYPE.RGB: {
        out[d] = raw[s]!; out[d + 1] = raw[s + 1]!; out[d + 2] = raw[s + 2]!;
        out[d + 3] = 255;
        break;
      }
      case COLOR_TYPE.RGBA: {
        out[d] = raw[s]!; out[d + 1] = raw[s + 1]!; out[d + 2] = raw[s + 2]!;
        out[d + 3] = raw[s + 3]!;
        break;
      }
      case COLOR_TYPE.PALETTE: {
        const index = raw[s]!;
        const pi = index * 3;
        out[d] = palette![pi] ?? 0;
        out[d + 1] = palette![pi + 1] ?? 0;
        out[d + 2] = palette![pi + 2] ?? 0;
        out[d + 3] = transparency ? (transparency[index] ?? 255) : 255;
        break;
      }
    }
  }

  return { width, height, data: out };
}

/** Reads dimensions from a PNG header without decoding the pixels. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  const buf = Buffer.from(bytes);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
