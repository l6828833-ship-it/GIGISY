/**
 * AES-256-GCM envelope, shared by the token store and the settings store.
 *
 * Extracted rather than duplicated because the two stores must agree exactly.
 * Both hold credentials, both are keyed from `ENCRYPTION_KEY`, and a divergence
 * between two copies of this — a different IV length, a forgotten auth tag —
 * would not fail loudly. It would produce a file that decrypts to plausible
 * garbage, or one that silently accepts tampering.
 *
 * GCM specifically, not CBC: the auth tag means a modified file fails to open
 * instead of yielding altered values we would then send to a provider. For
 * settings that matters as much as it does for tokens, because these values
 * include the API base URLs. An attacker who could flip `OPENAI_BASE_URL`
 * without detection would receive every prompt and every key we send.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';

/**
 * GCM's standard 96-bit nonce. Other lengths are legal but get re-hashed
 * internally by GHASH, which buys nothing and loses interoperability.
 */
const IV_BYTES = 12;

/** A sealed value. Base64 throughout, so it survives JSON round-tripping. */
export interface SealedBox {
  iv: string;
  authTag: string;
  payload: string;
}

/**
 * Derives a 32-byte key from a secret.
 *
 * A 64-char hex secret is used directly, so `openssl rand -hex 32` gives the
 * full 256 bits. Anything else is hashed: that yields a valid key length rather
 * than throwing with secrets already in flight, though it cannot add entropy
 * that was never there.
 */
export function deriveKey(secret: string): Buffer {
  if (/^[0-9a-f]{64}$/i.test(secret)) return Buffer.from(secret, 'hex');
  return createHash('sha256').update(secret).digest();
}

/**
 * Seals plaintext under a fresh IV.
 *
 * A new IV every time is not a precaution, it is a requirement: reusing an IV
 * across two GCM ciphertexts under one key leaks the authentication subkey and
 * allows forgery, which is a break rather than a weakness.
 */
export function seal(key: Buffer, plaintext: string): SealedBox {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const payload = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    payload: payload.toString('base64'),
  };
}

/** Opens a sealed box. Throws if the key is wrong or the bytes were altered. */
export function open(key: Buffer, box: SealedBox): string {
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.authTag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(box.payload, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}
