/**
 * Settings held on the volume, editable from the browser.
 *
 * The deployment previously configured itself entirely through the host's
 * environment variables. That works, but it makes every change a redeploy, and
 * it puts the one genuinely interactive step — OAuth — out of reach: you cannot
 * click "allow" from a variables panel, which is why authorising used to require
 * shell access.
 *
 * So settings live in a file next to the token store, and the server edits them.
 *
 * Keys are environment variable names, deliberately. It means `loadConfig` needs
 * no knowledge of this file (it is handed a merged view), the CLI scripts keep
 * working unchanged, and anyone who already configured the service through host
 * variables loses nothing. There is exactly one vocabulary for configuration
 * rather than two that have to be kept in sync.
 *
 * Precedence is settings-over-environment. The file is written by someone
 * clicking Save in the present, while a host variable was typed at deploy time,
 * so the file is the more recent intent. `describe()` reports which source is in
 * effect for each field, because a value that silently overrides another is the
 * kind of thing that costs an afternoon.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { deriveKey, open, seal, type SealedBox } from './envelope.ts';
import type { EnvLike } from './volume.ts';

export type FieldKind = 'text' | 'secret' | 'number' | 'time' | 'boolean' | 'select';

export interface SettingField {
  /** Environment variable name. Also the form field name. */
  key: string;
  label: string;
  group: 'etsy' | 'ai' | 'canva' | 'publishing';
  kind: FieldKind;
  /** Allowed values, for `select`. */
  options?: readonly string[];
  placeholder?: string;
  help?: string;
  /** Stored inside the encrypted envelope rather than in plaintext. */
  secret: boolean;
}

/**
 * Every editable field.
 *
 * Single source of truth for the store, the form and the validator. Three
 * separate lists would drift, and the failure mode is a field that renders,
 * accepts input, and is then discarded on save without telling anyone.
 */
export const SETTING_FIELDS: readonly SettingField[] = [
  // ── Etsy ────────────────────────────────────────────────────────────────
  {
    key: 'ETSY_KEYSTRING',
    label: 'Keystring',
    group: 'etsy',
    kind: 'secret',
    secret: true,
    help: 'From "Your Apps" on the Etsy developer site. This is the app API key.',
  },
  {
    key: 'ETSY_SHARED_SECRET',
    label: 'Shared secret',
    group: 'etsy',
    kind: 'secret',
    secret: true,
    help: 'Etsy now requires this alongside the keystring on every request.',
  },
  {
    key: 'ETSY_SHOP_ID',
    label: 'Shop ID',
    group: 'etsy',
    kind: 'text',
    secret: false,
    placeholder: '12345678',
    help: 'Numeric, not the shop name.',
  },

  // ── AI ──────────────────────────────────────────────────────────────────
  {
    key: 'COPY_PROVIDER',
    label: 'Copywriting provider',
    group: 'ai',
    kind: 'select',
    options: ['anthropic', 'openai'] as const,
    secret: false,
    help: 'Which model writes titles, tags and descriptions.',
  },
  {
    key: 'ANTHROPIC_API_KEY',
    label: 'Anthropic API key',
    group: 'ai',
    kind: 'secret',
    secret: true,
    placeholder: 'sk-ant-…',
  },
  {
    key: 'ANTHROPIC_TEXT_MODEL',
    label: 'Anthropic model',
    group: 'ai',
    kind: 'text',
    secret: false,
    placeholder: 'claude-sonnet-4-5',
  },
  {
    key: 'OPENAI_API_KEY',
    label: 'OpenAI API key',
    group: 'ai',
    kind: 'secret',
    secret: true,
    placeholder: 'sk-…',
    help: 'Only needed for image generation and vision analysis.',
  },
  {
    key: 'OPENAI_TEXT_MODEL',
    label: 'OpenAI text model',
    group: 'ai',
    kind: 'text',
    secret: false,
    placeholder: 'gpt-4.1',
  },
  {
    key: 'OPENAI_IMAGE_MODEL',
    label: 'OpenAI image model',
    group: 'ai',
    kind: 'text',
    secret: false,
    placeholder: 'gpt-image-1.5',
    help: 'Only used for the three shared scene plates; the other seven slots are drawn locally.',
  },
  {
    key: 'OPENAI_VISION_MODEL',
    label: 'OpenAI vision model',
    group: 'ai',
    kind: 'text',
    secret: false,
    placeholder: 'gpt-4.1',
  },

  // ── Canva ───────────────────────────────────────────────────────────────
  {
    key: 'CANVA_CLIENT_ID',
    label: 'Canva client ID',
    group: 'canva',
    kind: 'secret',
    secret: true,
    help: 'Optional. The PDF renderer does not need Canva.',
  },
  {
    key: 'CANVA_CLIENT_SECRET',
    label: 'Canva client secret',
    group: 'canva',
    kind: 'secret',
    secret: true,
  },
  {
    key: 'CANVA_DEFAULT_BRAND_TEMPLATE_ID',
    label: 'Brand template ID',
    group: 'canva',
    kind: 'text',
    secret: false,
    help: 'Autofill needs a Canva Enterprise plan.',
  },

  // ── Publishing ──────────────────────────────────────────────────────────
  {
    key: 'LISTINGS_PER_RUN',
    label: 'Listings per run',
    group: 'publishing',
    kind: 'number',
    secret: false,
    placeholder: '15',
    help: 'Etsy tolerates far more, but bulk uploads draw spam review. 15 is deliberate.',
  },
  {
    key: 'PUBLISH_AT_UTC',
    label: 'Daily run time (UTC)',
    group: 'publishing',
    kind: 'time',
    secret: false,
    placeholder: '14:00',
  },
  {
    key: 'ETSY_PUBLISH_STATE',
    label: 'Create listings as',
    group: 'publishing',
    kind: 'select',
    options: ['draft', 'active'] as const,
    secret: false,
    help: 'Draft lets you check one before anything is visible to buyers.',
  },
  {
    key: 'DRY_RUN',
    label: 'Dry run',
    group: 'publishing',
    kind: 'boolean',
    secret: false,
    help: 'On: everything runs but nothing is sent to Etsy. Turn off to publish for real.',
  },
] as const;

const FIELD_BY_KEY = new Map(SETTING_FIELDS.map((f) => [f.key, f]));

/** Keys that must never be written to the file in plaintext. */
const SECRET_KEYS = new Set(SETTING_FIELDS.filter((f) => f.secret).map((f) => f.key));

interface SettingsFile {
  version: 1;
  updatedAt: string;
  plain: Record<string, string>;
  secrets?: SealedBox;
}

/** Where a value in effect actually came from. */
export type ValueSource = 'settings' | 'environment' | 'default';

export interface DescribedField {
  field: SettingField;
  /** Non-secret value, or a masked preview for secrets. Never the raw secret. */
  display: string;
  /** Whether any value is in effect at all. */
  present: boolean;
  source: ValueSource;
}

/**
 * Masks a secret for display.
 *
 * Shows enough to tell two keys apart — which is the actual question being asked,
 * "is this the key I think it is" — without putting the credential into a page
 * that may be screenshotted, logged by a proxy, or left open on a shared screen.
 */
export function maskSecret(value: string): string {
  const v = value.trim();
  if (v.length <= 8) return '•'.repeat(Math.max(v.length, 4));
  return `${v.slice(0, 3)}…${v.slice(-4)} (${v.length} chars)`;
}

export class SettingsStore {
  private readonly path: string;
  private readonly key: Buffer;

  constructor(path = 'data/settings.json', secret = process.env.ENCRYPTION_KEY) {
    if (!secret || secret.trim().length < 16) {
      throw new Error(
        'ENCRYPTION_KEY must be set to at least 16 characters before settings can be stored. ' +
        'Generate one with: openssl rand -hex 32',
      );
    }
    this.path = path;
    this.key = deriveKey(secret.trim());
  }

  private read(): SettingsFile {
    const empty: SettingsFile = { version: 1, updatedAt: '', plain: {} };
    if (!existsSync(this.path)) return empty;
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as SettingsFile;
      return { ...empty, ...parsed, plain: parsed.plain ?? {} };
    } catch (err) {
      // Same reasoning as the token store: silently starting fresh would discard
      // working credentials and make the service look merely unconfigured.
      throw new Error(
        `${this.path} exists but could not be parsed. Move it aside and re-enter the ` +
        `settings, rather than risk overwriting valid credentials.`,
        { cause: err },
      );
    }
  }

  private write(file: SettingsFile): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, `${JSON.stringify(file, null, 2)}\n`);
    try {
      chmodSync(this.path, 0o600);
    } catch {
      // Not supported everywhere; the encryption is the real control.
    }
  }

  /** Every stored value, secrets decrypted. */
  load(): Record<string, string> {
    const file = this.read();
    const out: Record<string, string> = { ...file.plain };
    if (file.secrets) {
      let plaintext: string;
      try {
        plaintext = open(this.key, file.secrets);
      } catch (err) {
        throw new Error(
          `Could not decrypt the stored settings. This almost always means ENCRYPTION_KEY ` +
          `changed since they were saved. Re-enter the credentials, or restore the old key.`,
          { cause: err },
        );
      }
      Object.assign(out, JSON.parse(plaintext) as Record<string, string>);
    }
    return out;
  }

  /**
   * Applies a patch and returns the full stored set.
   *
   * An empty string removes the key rather than storing blankness. That is what
   * makes a host variable reachable again after it has been overridden here:
   * without it, clearing a field in the form would pin an empty value forever and
   * there would be no way back except editing the file by hand.
   *
   * Keys not in `SETTING_FIELDS` are ignored. The form posts whatever the browser
   * sends, including its own fields, and a store that accepted arbitrary keys
   * would let a crafted request set any environment variable the child publisher
   * reads — `PATH` among them.
   */
  save(patch: Record<string, string | undefined>): Record<string, string> {
    const current = this.load();

    for (const [rawKey, rawValue] of Object.entries(patch)) {
      if (!FIELD_BY_KEY.has(rawKey)) continue;
      const value = rawValue?.trim() ?? '';
      if (value === '') delete current[rawKey];
      else current[rawKey] = value;
    }

    const plain: Record<string, string> = {};
    const secrets: Record<string, string> = {};
    for (const [k, v] of Object.entries(current)) {
      if (SECRET_KEYS.has(k)) secrets[k] = v;
      else plain[k] = v;
    }

    this.write({
      version: 1,
      updatedAt: new Date().toISOString(),
      plain,
      // Omitted entirely when empty, so an unconfigured file has no envelope to
      // fail to decrypt if the key later changes.
      secrets: Object.keys(secrets).length > 0 ? seal(this.key, JSON.stringify(secrets)) : undefined,
    });

    return current;
  }

  /**
   * Environment view with settings layered on top.
   *
   * This is what gets handed to `loadConfig` and to the publisher child process,
   * so a value entered in the browser reaches the same place a host variable
   * would have.
   */
  overlay(base: EnvLike = process.env): EnvLike {
    return { ...base, ...this.load() };
  }

  /** Field-by-field view for rendering, with secrets masked. */
  describe(base: EnvLike = process.env): DescribedField[] {
    const stored = this.load();
    return SETTING_FIELDS.map((field) => {
      const fromSettings = stored[field.key];
      const fromEnv = base[field.key]?.trim() || undefined;
      const value = fromSettings ?? fromEnv;
      return {
        field,
        display: value === undefined ? '' : field.secret ? maskSecret(value) : value,
        present: value !== undefined && value !== '',
        source: fromSettings !== undefined ? 'settings' : fromEnv !== undefined ? 'environment' : 'default',
      };
    });
  }

  get filePath(): string {
    return this.path;
  }
}

/**
 * Checks a patch before it is written.
 *
 * Returns messages by field key so the form can show each error next to the input
 * that caused it. Validating on save rather than on use matters for the scheduled
 * fields especially: `PUBLISH_AT_UTC` of "2pm" would otherwise parse to NaN and
 * silently move the daily run to midnight, which nobody would notice for a day.
 */
export function validateSettings(
  patch: Record<string, string | undefined>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  const value = (key: string): string => patch[key]?.trim() ?? '';

  const listings = value('LISTINGS_PER_RUN');
  if (listings !== '') {
    const n = Number(listings);
    if (!Number.isInteger(n) || n < 1) {
      errors.LISTINGS_PER_RUN = 'Must be a whole number of at least 1.';
    } else if (n > 100) {
      errors.LISTINGS_PER_RUN =
        'Above 100 a batch reads as bulk upload and risks the shop being flagged. ' +
        'The API would allow it; Etsy review is the real limit.';
    }
  }

  const at = value('PUBLISH_AT_UTC');
  if (at !== '' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) {
    errors.PUBLISH_AT_UTC = 'Use 24-hour HH:MM, for example 14:00.';
  }

  for (const field of SETTING_FIELDS) {
    if (field.kind !== 'select') continue;
    const v = value(field.key);
    if (v !== '' && !field.options?.includes(v)) {
      errors[field.key] = `Must be one of: ${field.options?.join(', ')}.`;
    }
  }

  const shop = value('ETSY_SHOP_ID');
  if (shop !== '' && !/^\d+$/.test(shop)) {
    errors.ETSY_SHOP_ID = 'The shop ID is numeric. The shop name will not work here.';
  }

  return errors;
}
