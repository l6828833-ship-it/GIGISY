/**
 * OpenAI image generation — `gpt-image-1.5` / `gpt-image-2` via `/v1/images`.
 *
 * Differences from the deprecated DALL-E path that matter in code:
 *   · gpt-image returns base64 in `data[].b64_json`; there is no URL to fetch.
 *   · `quality` accepts low|medium|high (not "standard"/"hd").
 *   · `background: "transparent"` requires a png/webp output format.
 *   · `moderation: "low"` is available and appropriate for commercial product
 *     imagery, which otherwise trips false positives on stock-photo phrasing.
 *
 * Requests are paced and generation is genuinely slow (10-60s at high quality),
 * so the timeout is deliberately generous — a premature abort still bills you
 * for the image.
 */

import type { ImageSpec } from '@artisan-forge/core';
import { ConnectorError } from '../errors.ts';
import { RateLimiter, requestJson } from '../http.ts';
import { requireAll, type ForgeConfig } from '../config.ts';

export interface GeneratedImage {
  slot: number;
  role: ImageSpec['role'];
  /** Raw PNG bytes. */
  data: Uint8Array;
  mimeType: string;
  bytes: number;
  model: string;
  /** The prompt actually sent, after overlay-text assembly. */
  prompt: string;
  revisedPrompt?: string;
}

interface ImagesResponse {
  data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
  usage?: { total_tokens?: number };
  error?: { message?: string; type?: string; code?: string };
}

export class OpenAIImageClient {
  private readonly limiter = new RateLimiter(5, 2);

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
   * Generates one image from an `ImageSpec`.
   *
   * Overlay text is appended as an explicit instruction rather than left inside
   * the scene description, because gpt-image renders requested text far more
   * reliably when it is called out as the literal string to draw.
   */
  async generate(spec: ImageSpec): Promise<GeneratedImage> {
    requireAll('openai', { OPENAI_API_KEY: this.config.openai.apiKey });

    const prompt = spec.overlayText
      ? `${spec.prompt}\n\nRender exactly this text in the image, spelled precisely and nothing else: "${spec.overlayText}".`
      : spec.prompt;

    const body: Record<string, unknown> = {
      model: this.config.openai.imageModel,
      prompt,
      n: 1,
      size: spec.size,
      quality: spec.quality,
      background: spec.background,
      output_format: 'png',
      // Product mockups routinely trip the default moderation tier.
      moderation: 'low',
    };

    const response = await requestJson<ImagesResponse>(
      `${this.config.openai.baseUrl}/images`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.openai.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        connector: 'openai',
        operation: `images.generate(slot=${spec.slot},${spec.quality})`,
        // High-quality generation regularly exceeds 60s.
        timeoutMs: 240_000,
        rateLimiter: this.limiter,
        retry: { maxAttempts: 3, baseDelayMs: 2_000, maxDelayMs: 30_000 },
      },
    );

    if (response.error) {
      throw new ConnectorError({
        connector: 'openai',
        code: response.error.code ?? 'IMAGE_ERROR',
        // Content-policy rejections will fail identically forever.
        retryable: false,
        message: `Image generation rejected: ${response.error.message ?? 'unknown error'}`,
        details: response.error,
      });
    }

    const first = response.data?.[0];
    if (!first?.b64_json) {
      throw new ConnectorError({
        connector: 'openai',
        code: 'NO_IMAGE_RETURNED',
        retryable: true,
        message: 'Image generation returned no b64_json payload.',
        details: response,
      });
    }

    const data = Buffer.from(first.b64_json, 'base64');
    return {
      slot: spec.slot,
      role: spec.role,
      data: new Uint8Array(data),
      mimeType: 'image/png',
      bytes: data.byteLength,
      model: this.config.openai.imageModel,
      prompt,
      revisedPrompt: first.revised_prompt,
    };
  }

  /**
   * Generates a batch with bounded concurrency.
   *
   * `failFast: false` is the default on purpose: nine good images plus one
   * content-policy rejection is a publishable listing, whereas aborting the
   * batch throws away the nine you already paid for.
   */
  async generateMany(
    specs: ImageSpec[],
    opts: {
      concurrency?: number;
      failFast?: boolean;
      onProgress?: (done: number, total: number, spec: ImageSpec) => void;
    } = {},
  ): Promise<{ images: GeneratedImage[]; failures: Array<{ spec: ImageSpec; error: string }> }> {
    const concurrency = Math.max(1, opts.concurrency ?? 3);
    const images: GeneratedImage[] = [];
    const failures: Array<{ spec: ImageSpec; error: string }> = [];
    let cursor = 0;
    let done = 0;

    const workers = Array.from({ length: Math.min(concurrency, specs.length) }, async () => {
      for (;;) {
        const index = cursor++;
        const spec = specs[index];
        if (!spec) return;
        try {
          images.push(await this.generate(spec));
        } catch (err) {
          if (opts.failFast) throw err;
          failures.push({
            spec,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          opts.onProgress?.(++done, specs.length, spec);
        }
      }
    });

    await Promise.all(workers);
    images.sort((a, b) => a.slot - b.slot);
    return { images, failures };
  }
}
