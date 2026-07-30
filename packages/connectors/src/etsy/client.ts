/**
 * Etsy Open API v3 client.
 *
 * Publishing one digital listing is a sequence of separate calls, and Etsy
 * enforces an order that is easy to get wrong:
 *
 *   1. POST /shops/{shop_id}/listings                 → create as DRAFT
 *   2. POST /shops/{shop_id}/listings/{id}/images     → up to 10, ranked
 *   3. POST /shops/{shop_id}/listings/{id}/files      → the digital deliverable
 *   4. PATCH /shops/{shop_id}/listings/{id}           → flip to ACTIVE
 *
 * Rules encoded here that are not obvious from the docs:
 *
 * · A digital listing cannot be activated until it has at least one file. Trying
 *   to create it directly as `active` fails, so we always create a draft and
 *   activate last. That ordering is also the safety property we want: an
 *   interrupted run leaves an unpublished draft, never a broken live listing.
 *
 * · `who_made`, `when_made` and `taxonomy_id` are required at creation and
 *   cannot be inferred. A wrong taxonomy_id is accepted but buries the listing.
 *
 * · Rate limits are 10 requests/second and 10,000/day per app. A 10-listing
 *   batch issues ~130 calls, so the limiter is set below the ceiling
 *   deliberately — being throttled mid-publish leaves half-built listings.
 *
 * · Every request needs BOTH `x-api-key` (the app keystring) and a Bearer token.
 *   Sending only the Bearer token yields a confusing 401.
 */

import {
  ETSY_LIMITS,
  validateListingDraft,
  type EtsyListingDraft,
  type ValidationResult,
} from '@artisan-forge/core';
import { ConnectorError } from '../errors.ts';
import { RateLimiter, requestJson, toBlob } from '../http.ts';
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

const ETSY_AUTH_URL = 'https://www.etsy.com/oauth/connect';
const ETSY_TOKEN_URL = 'https://api.etsy.com/v3/public/oauth/token';

/** Minimum scopes to create, illustrate and publish listings. */
export const ETSY_SCOPES = [
  'listings_r',
  'listings_w',
  'listings_d',
  'shops_r',
  'shops_w',
  'profile_r',
] as const;

export interface EtsyListing {
  listing_id: number;
  state: string;
  url?: string;
  title?: string;
}

export interface EtsyListingImage {
  listing_image_id: number;
  rank?: number;
  url_fullxfull?: string;
}

export interface EtsyListingFile {
  listing_file_id: number;
  filename?: string;
  filesize?: string;
}

export interface PublishResult {
  listingId: number;
  state: string;
  url: string;
  imagesUploaded: number;
  imageFailures: Array<{ slot: number; reason: string }>;
  filesUploaded: number;
  /** True when DRY_RUN prevented any write. */
  dryRun: boolean;
  warnings: string[];
}

export class EtsyClient {
  /** 6 rps sustained against a 10 rps ceiling leaves headroom for bursts. */
  private readonly limiter = new RateLimiter(6, 6);
  private readonly tokenStore: TokenStore;
  private readonly exchangeConfig: TokenExchangeConfig;

  private readonly config: ForgeConfig;

  constructor(config: ForgeConfig, persistence: TokenPersistence) {
    this.config = config;
    this.exchangeConfig = {
      connector: 'etsy',
      tokenUrl: ETSY_TOKEN_URL,
      clientId: config.etsy.keystring ?? '',
      redirectUri: config.etsy.redirectUri,
      // Etsy's token endpoint takes client_id in the form body, not Basic auth.
      authStyle: 'body',
    };
    this.tokenStore = new TokenStore(this.exchangeConfig, persistence);
  }

  get ready(): boolean {
    return (
      !!this.config.etsy.keystring &&
      // Required since Feb 2026: it is half of the x-api-key value, not just an
      // OAuth secret, so a missing one fails every request rather than only the
      // token exchange.
      !!this.config.etsy.sharedSecret &&
      !!this.config.etsy.shopId
    );
  }

  /** ── OAuth (PKCE) ──────────────────────────────────────────────────────── */

  buildAuthorizationUrl(stateSecret: string): { url: string; codeVerifier: string; state: string } {
    requireAll('etsy', { ETSY_KEYSTRING: this.config.etsy.keystring });

    const pkce = createPkcePair();
    const state = signState({ connector: 'etsy', codeVerifier: pkce.codeVerifier }, stateSecret);
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.config.etsy.keystring!,
      redirect_uri: this.config.etsy.redirectUri,
      scope: ETSY_SCOPES.join(' '),
      state,
      code_challenge: pkce.codeChallenge,
      code_challenge_method: 'S256',
    });
    return { url: `${ETSY_AUTH_URL}?${params}`, codeVerifier: pkce.codeVerifier, state };
  }

  async completeAuthorization(code: string, codeVerifier: string): Promise<OAuthTokens> {
    const tokens = await exchangeCodeForTokens(this.exchangeConfig, code, codeVerifier);
    await this.tokenStore.store(tokens);
    return tokens;
  }

  /**
   * Builds the `x-api-key` value.
   *
   * Etsy changed this on 9 February 2026: the header now requires the keystring
   * and the shared secret joined by a colon, where previously the keystring alone
   * was enough. Sending only the keystring returns 401 on every endpoint, which is
   * an unusually confusing failure because the credential looks present and
   * correct.
   *
   * https://developer.etsy.com/documentation/essentials/requests
   */
  private apiKeyHeader(): string {
    requireAll('etsy', {
      ETSY_KEYSTRING: this.config.etsy.keystring,
      ETSY_SHARED_SECRET: this.config.etsy.sharedSecret,
    });
    return `${this.config.etsy.keystring}:${this.config.etsy.sharedSecret}`;
  }

  /** Etsy requires the app credentials *and* the user's bearer token. */
  private async headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    return {
      'x-api-key': this.apiKeyHeader(),
      Authorization: `Bearer ${await this.tokenStore.getValidAccessToken()}`,
      Accept: 'application/json',
      ...extra,
    };
  }

  private get shopId(): string {
    requireAll('etsy', { ETSY_SHOP_ID: this.config.etsy.shopId });
    return this.config.etsy.shopId!;
  }

  /** ── Taxonomy ──────────────────────────────────────────────────────────── */

  /**
   * Fetches the seller taxonomy tree.
   *
   * Worth surfacing in the UI because taxonomy ids are shop-invariant but
   * unintuitive, and picking the wrong one is a silent ranking failure — the
   * listing goes live and simply never appears in the category a buyer browses.
   */
  async getSellerTaxonomy(): Promise<Array<{ id: number; name: string; path: string[] }>> {
    const res = await requestJson<{ results?: Array<{ id: number; name: string; full_path_taxonomy_ids?: number[]; path?: string[] }> }>(
      `${this.config.etsy.baseUrl}/seller-taxonomy/nodes`,
      {
        method: 'GET',
        // Public endpoint: app credentials only, no user token needed. Still
        // requires the keystring:secret format.
        headers: { 'x-api-key': this.apiKeyHeader(), Accept: 'application/json' },
        connector: 'etsy',
        operation: 'getSellerTaxonomy',
        rateLimiter: this.limiter,
      },
    );
    return (res.results ?? []).map((n) => ({ id: n.id, name: n.name, path: n.path ?? [n.name] }));
  }

  /** ── Listing lifecycle ─────────────────────────────────────────────────── */

  /**
   * Creates a draft listing.
   *
   * Etsy's create endpoint is `application/x-www-form-urlencoded`, and repeated
   * fields (tags, materials) must be sent as repeated keys — a JSON array or a
   * comma-joined string is rejected.
   */
  async createDraftListing(draft: EtsyListingDraft): Promise<EtsyListing> {
    const validation = validateListingDraft(draft);
    if (!validation.ok) {
      throw new ConnectorError({
        connector: 'etsy',
        code: 'PREFLIGHT_INVALID',
        // Our own payload is wrong; retrying cannot help.
        retryable: false,
        message:
          `Refusing to send an invalid listing to Etsy: ` +
          validation.errors.map((e) => `${e.field} ${e.message}`).join('; '),
        details: validation,
      });
    }

    const form = new URLSearchParams();
    form.set('quantity', String(draft.quantity));
    form.set('title', draft.title);
    form.set('description', draft.description);
    form.set('price', draft.price.toFixed(2));
    form.set('who_made', draft.who_made);
    form.set('when_made', draft.when_made);
    form.set('taxonomy_id', String(draft.taxonomy_id));
    form.set('type', draft.listing_type);
    form.set('is_personalizable', String(draft.is_personalizable));
    form.set('personalization_is_required', String(draft.personalization_is_required));
    form.set('should_auto_renew', String(draft.should_auto_renew));
    // Always create as draft; activation happens only after files exist.
    form.set('state', 'draft');

    if (draft.personalization_instructions) {
      form.set('personalization_instructions', draft.personalization_instructions);
    }
    if (draft.personalization_char_count_max !== undefined) {
      form.set('personalization_char_count_max', String(draft.personalization_char_count_max));
    }
    if (draft.shop_section_id !== undefined) {
      form.set('shop_section_id', String(draft.shop_section_id));
    }
    for (const tag of draft.tags) form.append('tags', tag);
    for (const material of draft.materials) form.append('materials', material);

    return requestJson<EtsyListing>(
      `${this.config.etsy.baseUrl}/shops/${this.shopId}/listings`,
      {
        method: 'POST',
        headers: await this.headers({ 'Content-Type': 'application/x-www-form-urlencoded' }),
        body: form.toString(),
        connector: 'etsy',
        operation: 'createDraftListing',
        timeoutMs: 45_000,
        rateLimiter: this.limiter,
        retry: { maxAttempts: 3, baseDelayMs: 2_000, maxDelayMs: 15_000 },
      },
    );
  }

  /**
   * Uploads one listing image. `rank` is 1-based and rank 1 is the thumbnail
   * every shopper judges the listing on.
   */
  async uploadListingImage(
    listingId: number,
    image: { data: Uint8Array; filename: string; mimeType?: string; rank: number; altText?: string },
  ): Promise<EtsyListingImage> {
    if (image.data.byteLength > ETSY_LIMITS.IMAGE_BYTES_MAX) {
      throw new ConnectorError({
        connector: 'etsy',
        code: 'IMAGE_TOO_LARGE',
        retryable: false,
        message: `Image ${image.filename} is ${(image.data.byteLength / 1024 / 1024).toFixed(1)}MB; Etsy's limit is 20MB.`,
      });
    }

    const form = new FormData();
    form.set(
      'image',
      toBlob(image.data, image.mimeType ?? 'image/png'),
      image.filename,
    );
    form.set('rank', String(image.rank));
    if (image.altText) form.set('alt_text', image.altText.slice(0, 250));

    return requestJson<EtsyListingImage>(
      `${this.config.etsy.baseUrl}/shops/${this.shopId}/listings/${listingId}/images`,
      {
        method: 'POST',
        // Content-Type is intentionally omitted: fetch must set the multipart
        // boundary itself, and overriding it produces an unparseable request.
        headers: await this.headers(),
        body: form,
        connector: 'etsy',
        operation: 'uploadListingImage',
        timeoutMs: 120_000,
        rateLimiter: this.limiter,
        retry: { maxAttempts: 3, baseDelayMs: 2_000, maxDelayMs: 15_000 },
      },
    );
  }

  /** Uploads the digital deliverable buyers download. */
  async uploadListingFile(
    listingId: number,
    file: { data: Uint8Array; filename: string; rank?: number },
  ): Promise<EtsyListingFile> {
    if (file.data.byteLength > ETSY_LIMITS.DIGITAL_FILE_BYTES_MAX) {
      throw new ConnectorError({
        connector: 'etsy',
        code: 'FILE_TOO_LARGE',
        retryable: false,
        message: `File ${file.filename} is ${(file.data.byteLength / 1024 / 1024).toFixed(1)}MB; Etsy's per-file limit is 20MB.`,
      });
    }

    const form = new FormData();
    form.set(
      'file',
      toBlob(file.data, 'application/octet-stream'),
      file.filename,
    );
    form.set('name', file.filename);
    if (file.rank !== undefined) form.set('rank', String(file.rank));

    return requestJson<EtsyListingFile>(
      `${this.config.etsy.baseUrl}/shops/${this.shopId}/listings/${listingId}/files`,
      {
        method: 'POST',
        headers: await this.headers(),
        body: form,
        connector: 'etsy',
        operation: 'uploadListingFile',
        timeoutMs: 180_000,
        rateLimiter: this.limiter,
        retry: { maxAttempts: 3, baseDelayMs: 2_000, maxDelayMs: 15_000 },
      },
    );
  }

  /** Flips a draft to active. Fails if the listing has no digital file. */
  async activateListing(listingId: number): Promise<EtsyListing> {
    const form = new URLSearchParams({ state: 'active' });
    return requestJson<EtsyListing>(
      `${this.config.etsy.baseUrl}/shops/${this.shopId}/listings/${listingId}`,
      {
        method: 'PATCH',
        headers: await this.headers({ 'Content-Type': 'application/x-www-form-urlencoded' }),
        body: form.toString(),
        connector: 'etsy',
        operation: 'activateListing',
        timeoutMs: 45_000,
        rateLimiter: this.limiter,
      },
    );
  }

  async deleteListing(listingId: number): Promise<void> {
    await requestJson<void>(`${this.config.etsy.baseUrl}/listings/${listingId}`, {
      method: 'DELETE',
      headers: await this.headers(),
      connector: 'etsy',
      operation: 'deleteListing',
      rateLimiter: this.limiter,
      retry: { maxAttempts: 2 },
    });
  }

  /** ── Orchestrated publish ──────────────────────────────────────────────── */

  /**
   * Publishes a complete listing.
   *
   * Image failures are tolerated: nine of ten images plus a live listing beats
   * abandoning a listing that already cost several dollars of generation. A
   * missing *file*, by contrast, is fatal — a digital listing with no download
   * is a refund and a policy strike, so we leave it as a draft instead.
   */
  async publishListing(
    draft: EtsyListingDraft,
    images: Array<{ slot: number; data: Uint8Array; filename: string; mimeType?: string; altText?: string }>,
    files: Array<{ data: Uint8Array; filename: string }>,
    opts: { activate?: boolean } = {},
  ): Promise<PublishResult> {
    const warnings: string[] = [];

    if (this.config.dryRun) {
      // Report exactly what *would* happen so a dry run is genuinely useful.
      const validation = validateListingDraft(draft);
      return {
        listingId: 0,
        state: 'dry_run',
        url: '',
        imagesUploaded: images.length,
        imageFailures: [],
        filesUploaded: files.length,
        dryRun: true,
        warnings: [
          'DRY_RUN=true — nothing was sent to Etsy.',
          `Would create "${draft.title}" at ${draft.price.toFixed(2)} with ${draft.tags.length} tags, ${images.length} images and ${files.length} file(s).`,
          ...validation.warnings.map((w) => `${w.field}: ${w.message}`),
        ],
      };
    }

    requireAll('etsy', {
      ETSY_KEYSTRING: this.config.etsy.keystring,
      ETSY_SHARED_SECRET: this.config.etsy.sharedSecret,
      ETSY_SHOP_ID: this.config.etsy.shopId,
    });

    const listing = await this.createDraftListing(draft);
    const listingId = listing.listing_id;

    // ── Images, ranked. Rank 1 is the thumbnail. ────────────────────────────
    const imageFailures: Array<{ slot: number; reason: string }> = [];
    let imagesUploaded = 0;
    const ordered = [...images].sort((a, b) => a.slot - b.slot).slice(0, ETSY_LIMITS.IMAGES_MAX);
    if (images.length > ETSY_LIMITS.IMAGES_MAX) {
      warnings.push(`${images.length} images supplied; only the first ${ETSY_LIMITS.IMAGES_MAX} were uploaded.`);
    }

    for (const [index, image] of ordered.entries()) {
      try {
        await this.uploadListingImage(listingId, {
          data: image.data,
          filename: image.filename,
          mimeType: image.mimeType,
          rank: index + 1,
          altText: image.altText ?? draft.title.slice(0, 250),
        });
        imagesUploaded++;
      } catch (err) {
        imageFailures.push({
          slot: image.slot,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (imagesUploaded === 0) {
      warnings.push('No images uploaded — the listing will not be activated without a thumbnail.');
    }

    // ── Digital files. Required before activation. ──────────────────────────
    let filesUploaded = 0;
    for (const [index, file] of files.slice(0, ETSY_LIMITS.DIGITAL_FILES_MAX).entries()) {
      await this.uploadListingFile(listingId, {
        data: file.data,
        filename: file.filename,
        rank: index + 1,
      });
      filesUploaded++;
    }

    // ── Activation ─────────────────────────────────────────────────────────
    let state = listing.state;
    const wantsActive = (opts.activate ?? this.config.etsy.publishState === 'active');
    if (wantsActive && filesUploaded > 0 && imagesUploaded > 0) {
      const activated = await this.activateListing(listingId);
      state = activated.state;
    } else if (wantsActive) {
      warnings.push(
        `Left as draft: activation requires at least one image (${imagesUploaded}) and one digital file (${filesUploaded}).`,
      );
    }

    return {
      listingId,
      state,
      url: listing.url ?? `https://www.etsy.com/listing/${listingId}`,
      imagesUploaded,
      imageFailures,
      filesUploaded,
      dryRun: false,
      warnings,
    };
  }

  /** Local validation, exposed so the UI can pre-flight without a token. */
  preflight(draft: EtsyListingDraft): ValidationResult {
    return validateListingDraft(draft);
  }
}
