/**
 * Envelope encryption for OAuth tokens at rest.
 *
 * A leaked Etsy refresh token lets an attacker create, edit and delete listings
 * in the seller's shop for months, and unlike a password it is not something the
 * user can notice being used. A database dump should therefore not be enough to
 * take over the shop.
 *
 * AES-256-GCM is chosen over CBC because it authenticates the ciphertext: a
 * tampered row fails to decrypt rather than silently yielding garbage that we
 * then send to a provider. The IV is random per record — reusing an IV under
 * GCM is catastrophic, not merely weak.
 */

import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12; // 96-bit nonce, the GCM-recommended size.

export interface Sealed {
  ciphertext: string;
  iv: string;
  authTag: string;
}

/**
 * Derives a 32-byte key from `ENCRYPTION_KEY`.
 *
 * A 64-char hex value is used directly. Anything else is hashed so a short or
 * non-hex secret still produces a valid key length — misconfiguration should
 * degrade to "still encrypted, weaker key", not "crashes at runtime with
 * secrets already in flight".
 */
function deriveKey(secret: string): Buffer {
  if (/^[0-9a-f]{64}$/i.test(secret)) return Buffer.from(secret, 'hex');
  return createHash('sha256').update(secret).digest();
}

export class TokenCipher {
  private readonly key: Buffer;

  constructor(secret: string | undefined) {
    if (!secret || secret.trim().length < 16) {
      throw new Error(
        'ENCRYPTION_KEY must be set to at least 16 characters (ideally 64 hex chars: ' +
        '`openssl rand -hex 32`). Refusing to store provider tokens without it.',
      );
    }
    this.key = deriveKey(secret.trim());
  }

  seal(plaintext: string): Sealed {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      ciphertext: ciphertext.toString('base64'),
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
    };
  }

  open(sealed: Sealed): string {
    const decipher = createDecipheriv(
      ALGORITHM,
      this.key,
      Buffer.from(sealed.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(sealed.authTag, 'base64'));
    try {
      return Buffer.concat([
        decipher.update(Buffer.from(sealed.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch (err) {
      // Almost always a rotated ENCRYPTION_KEY rather than an attack. Say so,
      // because the fix (re-authorize) is not obvious from "bad auth tag".
      throw new Error(
        'Failed to decrypt a stored provider token. This usually means ENCRYPTION_KEY ' +
        'changed since the token was saved — reconnect the provider to re-authorize.',
        { cause: err },
      );
    }
  }
}

/** SHA-256 of asset bytes, used to skip regenerating identical images. */
export function checksum(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}
