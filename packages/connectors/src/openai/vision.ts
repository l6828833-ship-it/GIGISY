/**
 * Competitor image analysis.
 *
 * Downloads the top competitors' primary listing images and asks a vision model
 * what makes them work, then distils the answers into art direction for our own
 * generation stage.
 *
 * Why bother: on Etsy the thumbnail decides the click. Two listings with
 * identical SEO convert very differently based on whether the mockup reads at
 * 300x300px in a crowded grid. That property is visual and cannot be inferred
 * from the JSON feed, so it needs a model that can actually see the image.
 *
 * The model is pinned to JSON output and every field is treated as untrusted —
 * a malformed or hallucinated response degrades one listing's art direction, it
 * never breaks the pipeline.
 */

import type {
  CompetitorListing,
  ImageAnalysis,
  ScoredListing,
  VisualPattern,
  VisualReport,
} from '@artisan-forge/core';
import { ConnectorError } from '../errors.ts';
import { RateLimiter, requestJson, requestRaw } from '../http.ts';
import { requireAll, type ForgeConfig } from '../config.ts';

const ANALYSIS_SCHEMA_HINT = `Respond with ONLY a JSON object, no prose, no markdown fence:
{
  "composition": "one sentence on layout, framing and focal hierarchy",
  "typography": "one sentence on fonts, weight, hierarchy and legibility at thumbnail size",
  "palette": ["#rrggbb", "#rrggbb", "#rrggbb"],
  "mockupStyle": "short label, e.g. flat-lay on wood desk | framed on wall | plain product render",
  "textOverlay": "text visible in the image, or empty string",
  "scrollStopScore": 0-100 integer for how well this stops a scroll at 300x300px,
  "takeaways": ["2-5 concrete, actionable instructions for designing a competing image"]
}`;

interface ChatResponse {
  choices?: Array<{ message?: { content?: string } }>;
  error?: { message?: string; code?: string };
}

/** Bytes of a downloaded image plus what we could infer without a decoder. */
export interface DownloadedImage {
  listingId: string;
  imageUrl: string;
  data: Uint8Array;
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
}

export class VisionClient {
  private readonly limiter = new RateLimiter(4, 2);

  // Fields declared longhand rather than as constructor parameter properties.
  // Node's --experimental-strip-types runs in strip-only mode and rejects that
  // syntax, and keeping every package executable without a build step is what
  // makes the lean CLI workflow possible.
  private readonly config: ForgeConfig;

  constructor(config: ForgeConfig) {
    this.config = config;
  }

  get ready(): boolean {
    return !!this.config.openai.apiKey;
  }

  /**
   * Downloads a competitor image.
   *
   * Etsy's CDN serves predictable size variants; `il_794xN` is the largest
   * reliably present without an authenticated request. We upgrade the URL when
   * a smaller variant was scraped, because a 170px thumbnail is too small for
   * the model to judge typography.
   */
  async download(listing: CompetitorListing): Promise<DownloadedImage> {
    const url = upgradeEtsyImageUrl(listing.mainImage ?? '');
    if (!url) {
      throw new ConnectorError({
        connector: 'http',
        code: 'NO_IMAGE_URL',
        retryable: false,
        message: `Listing ${listing.listingId} has no mainImage to download.`,
      });
    }

    const response = await requestRaw(url, {
      method: 'GET',
      connector: 'http',
      operation: `download(${listing.listingId})`,
      timeoutMs: 30_000,
      retry: { maxAttempts: 3, baseDelayMs: 800, maxDelayMs: 8_000 },
      headers: {
        // Etsy's CDN 403s requests without a browser-like UA.
        'User-Agent': 'Mozilla/5.0 (compatible; ArtisanForge/0.1; +research)',
        Accept: 'image/avif,image/webp,image/jpeg,image/png,*/*',
      },
    });

    const buffer = new Uint8Array(await response.arrayBuffer());
    const mimeType = response.headers.get('content-type') ?? 'image/jpeg';
    const dims = readImageDimensions(buffer);

    return {
      listingId: listing.listingId,
      imageUrl: url,
      data: buffer,
      mimeType: mimeType.split(';')[0]!.trim(),
      bytes: buffer.byteLength,
      width: dims?.width,
      height: dims?.height,
    };
  }

  /** Sends one downloaded image to the vision model for structured analysis. */
  async analyze(image: DownloadedImage, listingTitle: string): Promise<ImageAnalysis> {
    requireAll('openai', { OPENAI_API_KEY: this.config.openai.apiKey });

    const dataUrl = `data:${image.mimeType};base64,${Buffer.from(image.data).toString('base64')}`;

    const response = await requestJson<ChatResponse>(
      `${this.config.openai.baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.openai.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.config.openai.visionModel,
          // Analysis should be reproducible, not creative.
          temperature: 0.2,
          max_tokens: 900,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content:
                'You are an Etsy listing-photography analyst. You judge whether a ' +
                'product image earns a click in a crowded search grid. Be specific ' +
                'and concrete; never give generic design advice.',
            },
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: `This is the primary listing image for an Etsy digital product titled "${listingTitle}".\n\n${ANALYSIS_SCHEMA_HINT}`,
                },
                { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } },
              ],
            },
          ],
        }),
        connector: 'openai',
        operation: `vision.analyze(${image.listingId})`,
        timeoutMs: 90_000,
        rateLimiter: this.limiter,
        retry: { maxAttempts: 3, baseDelayMs: 1_500, maxDelayMs: 15_000 },
      },
    );

    if (response.error) {
      throw new ConnectorError({
        connector: 'openai',
        code: response.error.code ?? 'VISION_ERROR',
        retryable: false,
        message: `Vision analysis failed: ${response.error.message ?? 'unknown'}`,
      });
    }

    const parsed = parseModelJson(response.choices?.[0]?.message?.content);

    return {
      listingId: image.listingId,
      imageUrl: image.imageUrl,
      width: image.width,
      height: image.height,
      bytes: image.bytes,
      composition: str(parsed.composition),
      typography: str(parsed.typography),
      palette: strArray(parsed.palette).filter((c) => /^#?[0-9a-f]{3,8}$/i.test(c)).slice(0, 6),
      mockupStyle: str(parsed.mockupStyle),
      textOverlay: str(parsed.textOverlay),
      takeaways: strArray(parsed.takeaways).slice(0, 5),
      scrollStopScore: clampScore(parsed.scrollStopScore),
    };
  }

  /**
   * Analyses the strongest competitors and distils shared visual patterns.
   *
   * Only the top listings are analysed: vision calls are the most expensive step
   * per unit of insight, and copying the visual language of a listing that does
   * 29 sales/month is actively harmful.
   */
  async buildVisualReport(
    scored: ScoredListing[],
    opts: { limit?: number; concurrency?: number } = {},
  ): Promise<VisualReport> {
    const limit = Math.max(1, opts.limit ?? 5);
    const targets = [...scored]
      .sort((a, b) => b.scores.demand - a.scores.demand)
      .slice(0, limit);

    const analyzed: ImageAnalysis[] = [];
    const failures: Array<{ listingId: string; reason: string }> = [];

    const concurrency = Math.max(1, opts.concurrency ?? 2);
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
        for (;;) {
          const item = targets[cursor++];
          if (!item) return;
          try {
            const image = await this.download(item.listing);
            analyzed.push(await this.analyze(image, item.listing.title));
          } catch (err) {
            failures.push({
              listingId: item.listing.listingId,
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }),
    );

    const patterns = distilPatterns(analyzed, scored);
    return {
      analyzed,
      patterns,
      artDirection: composeArtDirection(analyzed, patterns),
      recommendedPalette: consensusPalette(analyzed),
      failures,
    };
  }
}

/** ─────────────────────────── Helpers ───────────────────────────────────── */

/** Rewrites an Etsy CDN URL to the largest reliably public size variant. */
export function upgradeEtsyImageUrl(url: string): string {
  if (!url) return '';
  if (!url.includes('etsystatic.com')) return url;
  return url.replace(/il_\d+x(?:N|\d+)\./, 'il_794xN.');
}

function parseModelJson(content: string | undefined): Record<string, unknown> {
  if (!content) return {};
  // Models still occasionally wrap JSON in a markdown fence despite
  // response_format; strip it rather than lose the whole analysis.
  const cleaned = content.replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim();
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const strArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()) : [];

const clampScore = (v: unknown): number | undefined => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : undefined;
};

/** Groups mockup styles and weights them by the performance of their users. */
function distilPatterns(
  analyzed: ImageAnalysis[],
  scored: ScoredListing[],
): VisualPattern[] {
  if (analyzed.length === 0) return [];
  const opportunityById = new Map(
    scored.map((s) => [s.listing.listingId, s.scores.opportunity]),
  );

  const groups = new Map<string, { count: number; opportunities: number[] }>();
  for (const a of analyzed) {
    const key = (a.mockupStyle ?? 'unclassified').toLowerCase();
    const g = groups.get(key) ?? { count: 0, opportunities: [] };
    g.count += 1;
    g.opportunities.push(opportunityById.get(a.listingId) ?? 0);
    groups.set(key, g);
  }

  return [...groups.entries()]
    .map(([pattern, g]) => ({
      pattern,
      prevalence: Number((g.count / analyzed.length).toFixed(3)),
      meanOpportunity: Number(
        (g.opportunities.reduce((x, y) => x + y, 0) / Math.max(1, g.opportunities.length)).toFixed(1),
      ),
    }))
    .sort((a, b) => b.prevalence - a.prevalence);
}

/** Turns per-image observations into a single prompt fragment. */
function composeArtDirection(
  analyzed: ImageAnalysis[],
  patterns: VisualPattern[],
): string {
  if (analyzed.length === 0) {
    return 'No competitor imagery was analysed; using default clean-studio art direction.';
  }
  const dominant = patterns[0]?.pattern;
  const takeaways = [...new Set(analyzed.flatMap((a) => a.takeaways ?? []))].slice(0, 6);
  const typography = analyzed.map((a) => a.typography).filter(Boolean).slice(0, 2);
  const best = [...analyzed].sort((a, b) => (b.scrollStopScore ?? 0) - (a.scrollStopScore ?? 0))[0];

  const parts: string[] = [];
  if (dominant) parts.push(`The dominant winning presentation is "${dominant}".`);
  if (typography.length) parts.push(`Typography norms: ${typography.join(' ')}`);
  if (best?.scrollStopScore !== undefined) {
    parts.push(`Best-performing competitor image scores ${best.scrollStopScore}/100 for thumbnail stopping power — aim to beat it.`);
  }
  if (takeaways.length) parts.push(`Apply: ${takeaways.join('; ')}.`);
  return parts.join(' ');
}

/** Most frequently recommended colours across analyses, normalised to #rrggbb. */
function consensusPalette(analyzed: ImageAnalysis[]): string[] {
  const counts = new Map<string, number>();
  for (const a of analyzed) {
    for (const raw of a.palette ?? []) {
      const hex = raw.startsWith('#') ? raw.toLowerCase() : `#${raw.toLowerCase()}`;
      counts.set(hex, (counts.get(hex) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([hex]) => hex);
}

/**
 * Reads pixel dimensions from PNG/JPEG/GIF/WebP headers.
 *
 * Hand-rolled rather than pulled from a library: the connectors package stays
 * dependency-free, and all we need is the first few bytes of the header.
 */
export function readImageDimensions(
  buf: Uint8Array,
): { width: number; height: number } | null {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // PNG — IHDR always begins at byte 16.
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  // GIF — little-endian dimensions at byte 6.
  if (buf.length > 10 && buf[0] === 0x47 && buf[1] === 0x49) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  // WebP (VP8X) — 24-bit dimensions minus one, at byte 24.
  if (
    buf.length > 30 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57 && buf[9] === 0x45
  ) {
    if (buf[12] === 0x56 && buf[13] === 0x50 && buf[15] === 0x58) {
      const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return { width: w, height: h };
    }
  }
  // JPEG — walk the segment chain to the first SOF marker.
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) { offset++; continue; }
      const marker = buf[offset + 1]!;
      // SOF0-SOF15, excluding DHT (c4), JPGA (c8) and DAC (cc).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return {
          height: view.getUint16(offset + 5),
          width: view.getUint16(offset + 7),
        };
      }
      offset += 2 + view.getUint16(offset + 2);
    }
  }
  return null;
}
