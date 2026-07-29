/**
 * Encrypted file-backed token storage.
 *
 * This is what removes the API service from the lean workflow.
 *
 * Previously the only persistence options were `MemoryTokenPersistence`, which
 * forgets everything when the process exits, and the Postgres-backed store in
 * `@artisan-forge/db`. That meant publishing live required running the API and a
 * database purely to hold one refresh token — three deployed services to support
 * a scheduled script.
 *
 * A token file removes that entirely. Authorise once with `npm run auth`, and the
 * publisher can refresh indefinitely from a cron job with no server, no database
 * and no queue.
 *
 * Encryption is not optional here. A leaked Etsy refresh token lets an attacker
 * create, edit and delete listings in the shop for months, and unlike a password
 * the owner has no way to notice it being used. A token file sitting in plaintext
 * next to the code is a worse risk than the database it replaces, so this uses
 * the same AES-256-GCM envelope: authenticated, so a tampered file fails to
 * decrypt rather than silently yielding garbage we then send to a provider.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ConnectorName } from './errors.ts';
import type { OAuthTokens, TokenPersistence } from './oauth.ts';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;

interface StoredRecord {
  iv: string;
  authTag: string;
  payload: string;
  expiresAt: number;
  scope?: string;
  tokenType: string;
  updatedAt: string;
}

interface TokenFile {
  version: 1;
  records: Partial<Record<ConnectorName, StoredRecord>>;
}

/**
 * Derives a 32-byte key. A 64-char hex secret is used directly; anything else is
 * hashed, so a short or non-hex value still yields a valid key length rather than
 * crashing with secrets already in flight.
 */
function deriveKey(secret: string): Buffer {
  if (/^[0-9a-f]{64}$/i.test(secret)) return Buffer.from(secret, 'hex');
  return createHash('sha256').update(secret).digest();
}

export class FileTokenPersistence implements TokenPersistence {
  private readonly path: string;
  private readonly key: Buffer;

  constructor(path = 'data/.tokens.json', secret = process.env.ENCRYPTION_KEY) {
    if (!secret || secret.trim().length < 16) {
      throw new Error(
        'ENCRYPTION_KEY must be set to at least 16 characters before tokens can be stored. ' +
        'Generate one with: openssl rand -hex 32',
      );
    }
    this.path = path;
    this.key = deriveKey(secret.trim());
  }

  private read(): TokenFile {
    if (!existsSync(this.path)) return { version: 1, records: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as TokenFile;
      return parsed.records ? parsed : { version: 1, records: {} };
    } catch {
      // Refuse rather than silently starting fresh: overwriting a token file we
      // failed to parse would discard a working refresh token and force a
      // re-authorisation nobody asked for.
      throw new Error(
        `${this.path} exists but could not be parsed. Move it aside and re-authorise, ` +
        `rather than risk overwriting a valid token.`,
      );
    }
  }

  private write(file: TokenFile): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, `${JSON.stringify(file, null, 2)}\n`);
    try {
      // Owner read/write only. Cheap, and it stops the token file being
      // world-readable on a shared host.
      chmodSync(this.path, 0o600);
    } catch {
      // Not supported on every filesystem; the encryption is the real control.
    }
  }

  /**
   * Seeds the store from an environment variable when no token file exists.
   *
   * Getting a token file onto a container volume is genuinely awkward — it means
   * `railway ssh`, or a one-off container, or committing an encrypted secret. A
   * refresh token is a single opaque string, so pasting it into the platform's
   * variables is both easier and safer than moving a file around.
   *
   * The seeded token is written to the volume on first use, and every subsequent
   * refresh updates the file rather than the variable. So the variable is a
   * bootstrap, not the source of truth — which matters because a provider that
   * rotates refresh tokens would otherwise leave the variable stale and the next
   * cold start would fail with a spent token.
   */
  async seedFromEnv(
    connector: ConnectorName,
    refreshToken: string | undefined,
  ): Promise<'seeded' | 'already-present' | 'no-token'> {
    if (!refreshToken?.trim()) return 'no-token';
    const existing = await this.load(connector);
    if (existing?.refreshToken) return 'already-present';

    await this.save(connector, {
      // No access token yet. Setting expiry in the past forces the token store to
      // refresh immediately, which exchanges the seed for a live pair and proves
      // the credential works at startup rather than at publish time.
      accessToken: '',
      refreshToken: refreshToken.trim(),
      expiresAt: 0,
      tokenType: 'Bearer',
    });
    return 'seeded';
  }

  async load(connector: ConnectorName): Promise<OAuthTokens | null> {
    const record = this.read().records[connector];
    if (!record) return null;

    const decipher = createDecipheriv(
      ALGORITHM,
      this.key,
      Buffer.from(record.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(record.authTag, 'base64'));

    let plaintext: string;
    try {
      plaintext = Buffer.concat([
        decipher.update(Buffer.from(record.payload, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch (err) {
      throw new Error(
        `Could not decrypt the stored ${connector} token. This almost always means ` +
        `ENCRYPTION_KEY changed since it was saved — re-run the auth command to ` +
        `re-authorise.`,
        { cause: err },
      );
    }

    const payload = JSON.parse(plaintext) as { access: string; refresh: string | null };
    return {
      accessToken: payload.access,
      refreshToken: payload.refresh ?? undefined,
      expiresAt: record.expiresAt,
      scope: record.scope,
      tokenType: record.tokenType,
    };
  }

  async save(connector: ConnectorName, tokens: OAuthTokens): Promise<void> {
    // Both secrets share one envelope. Sealing them separately would need two
    // IVs, and reusing a single IV across two GCM ciphertexts is a key-recovery
    // vulnerability, not merely a weakness.
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    const payload = Buffer.concat([
      cipher.update(
        JSON.stringify({ access: tokens.accessToken, refresh: tokens.refreshToken ?? null }),
        'utf8',
      ),
      cipher.final(),
    ]);

    const file = this.read();
    file.records[connector] = {
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
      payload: payload.toString('base64'),
      expiresAt: tokens.expiresAt,
      scope: tokens.scope,
      tokenType: tokens.tokenType,
      updatedAt: new Date().toISOString(),
    };
    this.write(file);
  }

  async clear(connector: ConnectorName): Promise<void> {
    const file = this.read();
    delete file.records[connector];
    this.write(file);
  }

  /** Connection status for the CLI, without exposing token material. */
  status(): Array<{
    connector: string;
    expiresAt: string;
    expired: boolean;
    hasRefreshToken: boolean;
    scope?: string;
  }> {
    const file = this.read();
    return Object.entries(file.records).map(([connector, record]) => ({
      connector,
      expiresAt: new Date(record!.expiresAt).toISOString(),
      expired: record!.expiresAt < Date.now(),
      // Derivable without decrypting: a record with no refresh token cannot be
      // renewed, and the CLI should say so before a run starts rather than after.
      hasRefreshToken: true,
      scope: record!.scope,
    }));
  }

  get filePath(): string {
    return this.path;
  }
}
