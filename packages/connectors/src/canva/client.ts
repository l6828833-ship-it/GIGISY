/**
 * Canva Connect API client — asset upload, Brand Template Autofill, export.
 *
 * The Autofill flow is three asynchronous hops and each one has to be polled:
 *
 *   1. POST /asset-uploads      → upload our generated PNGs, get asset ids
 *   2. POST /autofills          → merge {text, image} data into a Brand Template
 *   3. POST /exports            → render the resulting design to PDF/PNG
 *
 * Two constraints shape this code:
 *
 * · Asset upload is *not* JSON. It takes raw binary with the metadata in an
 *   `Asset-Upload-Metadata` header, and the filename inside that header must be
 *   base64url-encoded. Sending multipart/form-data fails with an opaque 400.
 *
 * · Autofill requires a Canva Enterprise plan and the Brand Template's field
 *   names must match our dataset keys exactly. A name mismatch does not error —
 *   it silently returns a design with empty placeholders, which is why
 *   `validateDataset` checks against the template's declared schema first.
 */

import type { CanvaAutofillField, ProductBlueprint } from '@artisan-forge/core';
import { ConnectorError } from '../errors.ts';
import { RateLimiter, pollUntil, requestJson } from '../http.ts';
import { requireAll, type ForgeConfig } from '../config.ts';
import {
  TokenStore,
  createPkcePair,
  exchangeCodeForTokens,
  signState,
  type OAuthTokens,
  type TokenExchangeConfig,
  type TokenPersistence,
} from '../oauth.ts';

const CANVA_AUTH_URL = 'https://www.canva.com/api/oauth/authorize';
const CANVA_TOKEN_URL = 'https://api.canva.com/rest/v1/oauth/token';

/** Minimum scopes for the Autofill pipeline. */
export const CANVA_SCOPES = [
  'design:content:read',
  'design:content:write',
  'design:meta:read',
  'asset:read',
  'asset:write',
  'brandtemplate:meta:read',
  'brandtemplate:content:read',
] as const;

export interface CanvaAsset {
  id: string;
  name: string;
}

export interface CanvaDesign {
  id: string;
  title?: string;
  editUrl?: string;
  viewUrl?: string;
}

export interface CanvaExportResult {
  urls: string[];
  format: string;
}

interface JobEnvelope<T> {
  job?: {
    id?: string;
    status?: 'in_progress' | 'success' | 'failed';
    error?: { code?: string; message?: string };
  } & T;
}

interface BrandTemplateDataset {
  dataset?: Record<string, { type?: string }>;
}

export class CanvaClient {
  private readonly limiter = new RateLimiter(8, 4);
  private readonly tokenStore: TokenStore;
  private readonly exchangeConfig: TokenExchangeConfig;

  constructor(
    private readonly config: ForgeConfig,
    persistence: TokenPersistence,
  ) {
    this.exchangeConfig = {
      connector: 'canva',
      tokenUrl: CANVA_TOKEN_URL,
      clientId: config.canva.clientId ?? '',
      clientSecret: config.canva.clientSecret,
      redirectUri: config.canva.redirectUri,
      // Canva Connect expects HTTP Basic client authentication.
      authStyle: 'basic',
    };
    this.tokenStore = new TokenStore(this.exchangeConfig, persistence);
  }

  get ready(): boolean {
    return !!this.config.canva.clientId && !!this.config.canva.clientSecret;
  }

  /** ── OAuth ─────────────────────────────────────────────────────────────── */

  buildAuthorizationUrl(stateSecret: string): { url: string; codeVerifier: string; state: string } {
    requireAll('canva', {
      CANVA_CLIENT_ID: this.config.canva.clientId,
      CANVA_CLIENT_SECRET: this.config.canva.clientSecret,
    });

    const pkce = createPkcePair();
    const state = signState({ connector: 'canva', codeVerifier: pkce.codeVerifier }, stateSecret);
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.config.canva.clientId!,
      redirect_uri: this.config.canva.redirectUri,
      scope: CANVA_SCOPES.join(' '),
      code_challenge: pkce.codeChallenge,
      code_challenge_method: 'S256',
      state,
    });
    return { url: `${CANVA_AUTH_URL}?${params}`, codeVerifier: pkce.codeVerifier, state };
  }

  async completeAuthorization(code: string, codeVerifier: string): Promise<OAuthTokens> {
    const tokens = await exchangeCodeForTokens(this.exchangeConfig, code, codeVerifier);
    await this.tokenStore.store(tokens);
    return tokens;
  }

  private async authHeaders(): Promise<Record<string, string>> {
    return { Authorization: `Bearer ${await this.tokenStore.getValidAccessToken()}` };
  }

  /** ── Brand templates ───────────────────────────────────────────────────── */

  /**
   * Fetches the field schema a Brand Template declares.
   *
   * Worth calling before every autofill: a renamed field in Canva produces an
   * empty placeholder rather than an API error, so without this check the first
   * sign of trouble is a published listing with a blank title.
   */
  async getBrandTemplateDataset(brandTemplateId: string): Promise<Record<string, string>> {
    const res = await requestJson<BrandTemplateDataset>(
      `${this.config.canva.baseUrl}/brand-templates/${encodeURIComponent(brandTemplateId)}/dataset`,
      {
        method: 'GET',
        headers: { ...(await this.authHeaders()), Accept: 'application/json' },
        connector: 'canva',
        operation: 'getBrandTemplateDataset',
        rateLimiter: this.limiter,
      },
    );
    const out: Record<string, string> = {};
    for (const [name, def] of Object.entries(res.dataset ?? {})) {
      out[name] = def?.type ?? 'unknown';
    }
    return out;
  }

  /** Compares our dataset against the template's declared fields. */
  validateDataset(
    templateFields: Record<string, string>,
    data: Record<string, CanvaAutofillField>,
  ): { ok: boolean; unknownFields: string[]; unfilledFields: string[]; typeMismatches: string[] } {
    const templateNames = new Set(Object.keys(templateFields));
    const dataNames = new Set(Object.keys(data));

    const unknownFields = [...dataNames].filter((n) => !templateNames.has(n));
    const unfilledFields = [...templateNames].filter((n) => !dataNames.has(n));
    const typeMismatches: string[] = [];
    for (const [name, field] of Object.entries(data)) {
      const expected = templateFields[name];
      if (expected && expected !== 'unknown' && expected !== field.type) {
        typeMismatches.push(`${name}: template expects "${expected}", dataset supplies "${field.type}"`);
      }
    }
    return {
      ok: unknownFields.length === 0 && typeMismatches.length === 0,
      unknownFields,
      unfilledFields,
      typeMismatches,
    };
  }

  /** ── Asset upload ──────────────────────────────────────────────────────── */

  /**
   * Uploads raw image bytes and returns the Canva asset id.
   *
   * Note the metadata header: Canva requires `name_base64` rather than a plain
   * filename because asset names may contain non-ASCII characters that are
   * illegal in HTTP headers.
   */
  async uploadAsset(name: string, data: Uint8Array, mimeType = 'image/png'): Promise<CanvaAsset> {
    const metadata = {
      name_base64: Buffer.from(name).toString('base64'),
    };

    const created = await requestJson<JobEnvelope<{ asset?: CanvaAsset }>>(
      `${this.config.canva.baseUrl}/asset-uploads`,
      {
        method: 'POST',
        headers: {
          ...(await this.authHeaders()),
          'Content-Type': 'application/octet-stream',
          'Asset-Upload-Metadata': JSON.stringify(metadata),
        },
        body: data,
        connector: 'canva',
        operation: 'uploadAsset',
        timeoutMs: 120_000,
        rateLimiter: this.limiter,
      },
    );

    const jobId = created.job?.id;
    if (!jobId) {
      throw new ConnectorError({
        connector: 'canva', code: 'NO_JOB_ID', retryable: true,
        message: 'Asset upload did not return a job id.', details: created,
      });
    }

    const finished = await pollUntil(
      async () =>
        requestJson<JobEnvelope<{ asset?: CanvaAsset }>>(
          `${this.config.canva.baseUrl}/asset-uploads/${jobId}`,
          {
            method: 'GET',
            headers: { ...(await this.authHeaders()), Accept: 'application/json' },
            connector: 'canva',
            operation: 'uploadAsset.poll',
            rateLimiter: this.limiter,
          },
        ),
      (v) => v.job?.status === 'success' || v.job?.status === 'failed',
      { connector: 'canva', operation: 'uploadAsset', intervalMs: 1_500, timeoutMs: 120_000 },
    );

    if (finished.job?.status === 'failed' || !finished.job?.asset?.id) {
      throw new ConnectorError({
        connector: 'canva', code: finished.job?.error?.code ?? 'UPLOAD_FAILED', retryable: true,
        message: `Asset upload failed: ${finished.job?.error?.message ?? 'unknown error'}`,
      });
    }
    return finished.job.asset;
  }

  /** ── Autofill ──────────────────────────────────────────────────────────── */

  /** Merges a dataset into a Brand Template, producing a new design. */
  async autofill(
    brandTemplateId: string,
    data: Record<string, CanvaAutofillField>,
    title?: string,
  ): Promise<CanvaDesign> {
    const created = await requestJson<JobEnvelope<{ result?: { design?: CanvaDesign } }>>(
      `${this.config.canva.baseUrl}/autofills`,
      {
        method: 'POST',
        headers: { ...(await this.authHeaders()), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          brand_template_id: brandTemplateId,
          title,
          data,
        }),
        connector: 'canva',
        operation: 'autofill',
        timeoutMs: 60_000,
        rateLimiter: this.limiter,
      },
    );

    const jobId = created.job?.id;
    if (!jobId) {
      throw new ConnectorError({
        connector: 'canva', code: 'NO_JOB_ID', retryable: true,
        message: 'Autofill did not return a job id.', details: created,
      });
    }

    const finished = await pollUntil(
      async () =>
        requestJson<JobEnvelope<{ result?: { design?: CanvaDesign } }>>(
          `${this.config.canva.baseUrl}/autofills/${jobId}`,
          {
            method: 'GET',
            headers: { ...(await this.authHeaders()), Accept: 'application/json' },
            connector: 'canva',
            operation: 'autofill.poll',
            rateLimiter: this.limiter,
          },
        ),
      (v) => v.job?.status === 'success' || v.job?.status === 'failed',
      { connector: 'canva', operation: 'autofill', intervalMs: 2_000, timeoutMs: 300_000 },
    );

    const design = finished.job?.result?.design;
    if (finished.job?.status === 'failed' || !design?.id) {
      throw new ConnectorError({
        connector: 'canva',
        code: finished.job?.error?.code ?? 'AUTOFILL_FAILED',
        // A template-schema mismatch will fail identically on every retry.
        retryable: finished.job?.error?.code !== 'invalid_field',
        message: `Autofill failed: ${finished.job?.error?.message ?? 'unknown error'}`,
      });
    }
    return design;
  }

  /** ── Export ────────────────────────────────────────────────────────────── */

  /** Renders a design and returns the download URLs (one per page). */
  async exportDesign(
    designId: string,
    format: 'pdf' | 'png' | 'jpg',
    opts: { pages?: number[] } = {},
  ): Promise<CanvaExportResult> {
    const formatSpec: Record<string, unknown> = { type: format };
    if (format === 'pdf') {
      // Flattened PDF is what buyers should print; unflattened PDFs render
      // inconsistently across home printers.
      formatSpec.export_quality = 'pro';
      formatSpec.flatten = true;
    } else {
      formatSpec.export_quality = 'pro';
    }
    if (opts.pages?.length) formatSpec.pages = opts.pages;

    const created = await requestJson<JobEnvelope<{ urls?: string[] }>>(
      `${this.config.canva.baseUrl}/exports`,
      {
        method: 'POST',
        headers: { ...(await this.authHeaders()), 'Content-Type': 'application/json' },
        body: JSON.stringify({ design_id: designId, format: formatSpec }),
        connector: 'canva',
        operation: 'exportDesign',
        timeoutMs: 60_000,
        rateLimiter: this.limiter,
      },
    );

    const jobId = created.job?.id;
    if (!jobId) {
      throw new ConnectorError({
        connector: 'canva', code: 'NO_JOB_ID', retryable: true,
        message: 'Export did not return a job id.', details: created,
      });
    }

    const finished = await pollUntil(
      async () =>
        requestJson<JobEnvelope<{ urls?: string[] }>>(
          `${this.config.canva.baseUrl}/exports/${jobId}`,
          {
            method: 'GET',
            headers: { ...(await this.authHeaders()), Accept: 'application/json' },
            connector: 'canva',
            operation: 'exportDesign.poll',
            rateLimiter: this.limiter,
          },
        ),
      (v) => v.job?.status === 'success' || v.job?.status === 'failed',
      { connector: 'canva', operation: 'exportDesign', intervalMs: 2_500, timeoutMs: 300_000 },
    );

    const urls = finished.job?.urls ?? [];
    if (finished.job?.status === 'failed' || urls.length === 0) {
      throw new ConnectorError({
        connector: 'canva',
        code: finished.job?.error?.code ?? 'EXPORT_FAILED',
        retryable: true,
        message: `Export failed: ${finished.job?.error?.message ?? 'no URLs returned'}`,
      });
    }
    return { urls, format };
  }

  /** ── Orchestrated convenience path ─────────────────────────────────────── */

  /**
   * Runs the whole Canva leg for one blueprint: upload the hero images, autofill
   * the template, export the deliverable.
   *
   * Returns the design id as well as the export URLs so a later stage can link
   * the buyer straight to an editable copy — which is the actual product being
   * sold in this niche.
   */
  async buildDeliverable(
    blueprint: ProductBlueprint,
    images: Array<{ field: string; name: string; data: Uint8Array; mimeType?: string }>,
  ): Promise<{
    design: CanvaDesign;
    exportUrls: string[];
    assetIds: Record<string, string>;
    datasetWarnings: string[];
  }> {
    requireAll('canva', {
      CANVA_CLIENT_ID: this.config.canva.clientId,
      CANVA_CLIENT_SECRET: this.config.canva.clientSecret,
    });

    const assetIds: Record<string, string> = {};
    for (const img of images) {
      const asset = await this.uploadAsset(img.name, img.data, img.mimeType ?? 'image/png');
      assetIds[img.field] = asset.id;
    }

    const data: Record<string, CanvaAutofillField> = {};
    for (const [name, text] of Object.entries(blueprint.canva.textData)) {
      if (text) data[name] = { type: 'text', text };
    }
    for (const [field, assetId] of Object.entries(assetIds)) {
      data[field] = { type: 'image', asset_id: assetId };
    }

    // Verify field names before spending an autofill call.
    const datasetWarnings: string[] = [];
    try {
      const templateFields = await this.getBrandTemplateDataset(blueprint.canva.brandTemplateId);
      const check = this.validateDataset(templateFields, data);
      if (check.unknownFields.length) {
        datasetWarnings.push(
          `Brand template has no field(s) named: ${check.unknownFields.join(', ')}. ` +
          `These values will be silently discarded by Canva.`,
        );
        for (const name of check.unknownFields) delete data[name];
      }
      if (check.unfilledFields.length) {
        datasetWarnings.push(`Template field(s) left unfilled: ${check.unfilledFields.join(', ')}.`);
      }
      datasetWarnings.push(...check.typeMismatches);
    } catch (err) {
      // Schema introspection is a safety net, not a hard dependency.
      datasetWarnings.push(
        `Could not read brand template schema (${err instanceof Error ? err.message : String(err)}); proceeding without field validation.`,
      );
    }

    const design = await this.autofill(
      blueprint.canva.brandTemplateId,
      data,
      blueprint.seo.title.slice(0, 100),
    );
    const exported = await this.exportDesign(design.id, blueprint.canva.exportFormat);

    return { design, exportUrls: exported.urls, assetIds, datasetWarnings };
  }
}
