/**
 * OAuth 2.0 with PKCE — shared by Canva Connect and Etsy Open API v3.
 *
 * Both providers mandate PKCE (S256) for the authorization-code flow and both
 * issue refresh tokens, so the mechanics are identical enough to share. What
 * differs is only the endpoints and how the client authenticates at the token
 * endpoint, which is why `TokenExchangeConfig` carries an `authStyle`.
 *
 * Access tokens are short-lived (Etsy: 1 hour; Canva: 4 hours) while refresh
 * tokens last months. A long batch run *will* cross an expiry boundary, so
 * `TokenStore.getValidAccessToken` refreshes pre-emptively rather than waiting
 * for a 401 and losing the in-flight request.
 */

import { createHash, randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { ConnectorError, type ConnectorName } from './errors.ts';
import { requestJson } from './http.ts';

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  method: 'S256';
}

const base64url = (buf: Buffer): string =>
  buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function createPkcePair(): PkcePair {
  // 32 random bytes -> 43-char verifier, the RFC 7636 minimum.
  const codeVerifier = base64url(randomBytes(32));
  const codeChallenge = base64url(createHash('sha256').update(codeVerifier).digest());
  return { codeVerifier, codeChallenge, method: 'S256' };
}

/**
 * Signs the `state` parameter so the callback can be trusted without a session
 * store. The payload carries the PKCE verifier and an expiry, HMAC'd with a
 * server secret — this is what prevents an attacker from replaying a callback
 * with their own authorization code.
 */
export function signState(payload: Record<string, unknown>, secret: string): string {
  const body = base64url(Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 600_000 })));
  const sig = base64url(createHmac('sha256', secret).update(body).digest());
  return `${body}.${sig}`;
}

export function verifyState<T = Record<string, unknown>>(
  state: string,
  secret: string,
): T {
  const [body, sig] = state.split('.');
  if (!body || !sig) {
    throw new ConnectorError({
      connector: 'http', code: 'BAD_STATE', retryable: false,
      message: 'OAuth state parameter is malformed.',
    });
  }
  const expected = base64url(createHmac('sha256', secret).update(body).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new ConnectorError({
      connector: 'http', code: 'STATE_SIGNATURE_MISMATCH', retryable: false,
      message: 'OAuth state signature did not verify — possible CSRF attempt.',
    });
  }
  const parsed = JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()) as
    { exp?: number } & Record<string, unknown>;
  if (typeof parsed.exp === 'number' && parsed.exp < Date.now()) {
    throw new ConnectorError({
      connector: 'http', code: 'STATE_EXPIRED', retryable: false,
      message: 'OAuth state expired. Restart the authorization flow.',
    });
  }
  return parsed as T;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  scope?: string;
  tokenType: string;
}

export interface TokenExchangeConfig {
  connector: ConnectorName;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  /**
   * `basic` sends credentials in an Authorization header (Canva Connect).
   * `body`  sends client_id in the form body (Etsy's public-client flow).
   */
  authStyle: 'basic' | 'body';
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

function toTokens(res: TokenResponse, connector: ConnectorName): OAuthTokens {
  if (res.error || !res.access_token) {
    throw new ConnectorError({
      connector,
      code: res.error ?? 'TOKEN_EXCHANGE_FAILED',
      // invalid_grant means the code or refresh token is spent — never retry.
      retryable: false,
      message: `Token exchange failed: ${res.error_description ?? res.error ?? 'no access_token returned'}`,
      details: res,
    });
  }
  return {
    accessToken: res.access_token,
    refreshToken: res.refresh_token,
    // Shave 60s off the stated lifetime to cover clock skew and flight time.
    expiresAt: Date.now() + Math.max(0, (res.expires_in ?? 3_600) - 60) * 1000,
    scope: res.scope,
    tokenType: res.token_type ?? 'Bearer',
  };
}

function tokenHeaders(cfg: TokenExchangeConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
  if (cfg.authStyle === 'basic' && cfg.clientSecret) {
    headers.Authorization = `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`;
  }
  return headers;
}

export async function exchangeCodeForTokens(
  cfg: TokenExchangeConfig,
  code: string,
  codeVerifier: string,
): Promise<OAuthTokens> {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: cfg.redirectUri,
    code_verifier: codeVerifier,
  });
  if (cfg.authStyle === 'body') {
    form.set('client_id', cfg.clientId);
    if (cfg.clientSecret) form.set('client_secret', cfg.clientSecret);
  }

  const res = await requestJson<TokenResponse>(cfg.tokenUrl, {
    method: 'POST',
    headers: tokenHeaders(cfg),
    body: form.toString(),
    connector: cfg.connector,
    operation: 'oauth.exchangeCode',
    timeoutMs: 30_000,
    // An authorization code is single-use; a blind retry burns it.
    retry: { maxAttempts: 1 },
  });
  return toTokens(res, cfg.connector);
}

export async function refreshTokens(
  cfg: TokenExchangeConfig,
  refreshToken: string,
): Promise<OAuthTokens> {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  if (cfg.authStyle === 'body') {
    form.set('client_id', cfg.clientId);
    if (cfg.clientSecret) form.set('client_secret', cfg.clientSecret);
  }

  const res = await requestJson<TokenResponse>(cfg.tokenUrl, {
    method: 'POST',
    headers: tokenHeaders(cfg),
    body: form.toString(),
    connector: cfg.connector,
    operation: 'oauth.refresh',
    timeoutMs: 30_000,
    retry: { maxAttempts: 2, baseDelayMs: 1_000, maxDelayMs: 4_000 },
  });

  const tokens = toTokens(res, cfg.connector);
  // Canva rotates the refresh token on every use; Etsy does not always. Keep
  // the old one when no replacement is issued, or the next refresh fails.
  return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken };
}

/** Persistence boundary — implemented against Postgres in `@artisan-forge/db`. */
export interface TokenPersistence {
  load(connector: ConnectorName): Promise<OAuthTokens | null>;
  save(connector: ConnectorName, tokens: OAuthTokens): Promise<void>;
}

/** In-memory store, for tests and single-process CLI usage. */
export class MemoryTokenPersistence implements TokenPersistence {
  private readonly map = new Map<ConnectorName, OAuthTokens>();
  async load(connector: ConnectorName) { return this.map.get(connector) ?? null; }
  async save(connector: ConnectorName, tokens: OAuthTokens) { this.map.set(connector, tokens); }
}

/**
 * Wraps persistence with pre-emptive refresh and single-flight de-duplication.
 *
 * Single-flight matters: ten image-upload jobs running concurrently all notice
 * the expiry in the same millisecond. Without the shared promise they issue ten
 * refreshes, and with a provider that rotates refresh tokens (Canva) nine of
 * those invalidate each other and the run dies.
 */
export class TokenStore {
  private inflight: Promise<OAuthTokens> | null = null;

  private readonly cfg: TokenExchangeConfig;
  private readonly persistence: TokenPersistence;

  constructor(cfg: TokenExchangeConfig, persistence: TokenPersistence) {
    this.cfg = cfg;
    this.persistence = persistence;
  }

  async getValidAccessToken(): Promise<string> {
    const current = await this.persistence.load(this.cfg.connector);
    if (!current) {
      throw new ConnectorError({
        connector: this.cfg.connector,
        code: 'NOT_AUTHORIZED',
        retryable: false,
        message: `${this.cfg.connector} is not connected. Complete the OAuth flow first.`,
      });
    }
    // Refresh with 5 minutes of headroom so a long request cannot expire mid-flight.
    if (current.expiresAt - Date.now() > 300_000) return current.accessToken;

    if (!current.refreshToken) {
      throw new ConnectorError({
        connector: this.cfg.connector,
        code: 'TOKEN_EXPIRED',
        retryable: false,
        message: `${this.cfg.connector} access token expired and no refresh token is stored. Re-authorize.`,
      });
    }

    this.inflight ??= (async () => {
      try {
        const refreshed = await refreshTokens(this.cfg, current.refreshToken!);
        await this.persistence.save(this.cfg.connector, refreshed);
        return refreshed;
      } finally {
        this.inflight = null;
      }
    })();

    return (await this.inflight).accessToken;
  }

  async store(tokens: OAuthTokens): Promise<void> {
    await this.persistence.save(this.cfg.connector, tokens);
  }
}
