/**
 * Postgres-backed OAuth token persistence.
 *
 * Implements the `TokenPersistence` interface that `@artisan-forge/connectors`
 * defines, which is what keeps the connectors package free of any database
 * dependency — it can be used from a CLI with an in-memory store or from the
 * worker with this one, and neither knows about the other.
 */

import type { ConnectorName, OAuthTokens, TokenPersistence } from '@artisan-forge/connectors';
import { TokenCipher } from './crypto.ts';
import type { PrismaClient } from './client.ts';

export class PrismaTokenPersistence implements TokenPersistence {
  private readonly cipher: TokenCipher;

  constructor(
    private readonly prisma: PrismaClient,
    encryptionKey: string | undefined,
  ) {
    this.cipher = new TokenCipher(encryptionKey);
  }

  async load(connector: ConnectorName): Promise<OAuthTokens | null> {
    const row = await this.prisma.providerToken.findUnique({ where: { connector } });
    if (!row) return null;

    const payload = JSON.parse(
      this.cipher.open({ ciphertext: row.payloadEnc, iv: row.iv, authTag: row.authTag }),
    ) as { access: string; refresh: string | null };

    return {
      accessToken: payload.access,
      refreshToken: payload.refresh ?? undefined,
      expiresAt: row.expiresAt.getTime(),
      scope: row.scope ?? undefined,
      tokenType: row.tokenType,
    };
  }

  async save(connector: ConnectorName, tokens: OAuthTokens): Promise<void> {
    // One envelope for both secrets — see the schema comment on ProviderToken
    // for why this is not split into two columns.
    const sealed = this.cipher.seal(
      JSON.stringify({
        access: tokens.accessToken,
        refresh: tokens.refreshToken ?? null,
      }),
    );

    const data = {
      payloadEnc: sealed.ciphertext,
      iv: sealed.iv,
      authTag: sealed.authTag,
      expiresAt: new Date(tokens.expiresAt),
      scope: tokens.scope ?? null,
      tokenType: tokens.tokenType,
    };

    await this.prisma.providerToken.upsert({
      where: { connector },
      create: { connector, ...data },
      update: data,
    });
  }

  async clear(connector: ConnectorName): Promise<void> {
    await this.prisma.providerToken.deleteMany({ where: { connector } });
  }

  /** Connection status for the dashboard, without exposing token material. */
  async status(): Promise<Array<{ connector: string; expiresAt: Date; expired: boolean; scope: string | null }>> {
    const rows = await this.prisma.providerToken.findMany({
      select: { connector: true, expiresAt: true, scope: true },
    });
    return rows.map((r) => ({
      connector: r.connector,
      expiresAt: r.expiresAt,
      expired: r.expiresAt.getTime() < Date.now(),
      scope: r.scope,
    }));
  }
}
