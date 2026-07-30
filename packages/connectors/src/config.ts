/**
 * Environment configuration.
 *
 * Nothing throws at import time. Each connector declares what it needs and the
 * pipeline asks "can this stage run?" before starting it — which is what lets a
 * run with no Etsy credentials still generate images, fill Canva templates and
 * write copy, then stop cleanly at publish with a BLOCKED status instead of an
 * exception three layers deep.
 */

import { MissingCredentialError, type ConnectorName } from './errors.ts';
import type { EnvLike } from './volume.ts';

export interface ForgeConfig {
  nodeEnv: string;
  dryRun: boolean;
  metricsEnabled: boolean;

  openai: {
    apiKey?: string;
    imageModel: string;
    visionModel: string;
    textModel: string;
    baseUrl: string;
  };
  anthropic: {
    apiKey?: string;
    textModel: string;
    baseUrl: string;
  };
  copyProvider: 'openai' | 'anthropic';
  canva: {
    clientId?: string;
    clientSecret?: string;
    redirectUri: string;
    authUrl: string;
    tokenUrl: string;
    defaultBrandTemplateId?: string;
    baseUrl: string;
  };
  etsy: {
    keystring?: string;
    sharedSecret?: string;
    redirectUri: string;
    authUrl: string;
    tokenUrl: string;
    shopId?: string;
    defaultTaxonomyId: number;
    publishState: 'draft' | 'active';
    maxListingsPerRun: number;
    baseUrl: string;
  };
  pipeline: {
    concurrency: number;
    maxAttempts: number;
    backoffMs: number;
  };
}

/**
 * Reads configuration from a source of environment-shaped values.
 *
 * The source is a parameter rather than a direct `process.env` read so the
 * browser-editable settings on the volume can be layered over the host's
 * variables and handed in as one merged view. Callers that pass nothing keep the
 * previous behaviour exactly, which is what lets the CLI scripts stay untouched.
 */
export function loadConfig(source: EnvLike = process.env): ForgeConfig {
  const env = (key: string): string | undefined => {
    const v = source[key];
    return v && v.trim() ? v.trim() : undefined;
  };

  const bool = (key: string, fallback: boolean): boolean => {
    const v = env(key)?.toLowerCase();
    if (v === undefined) return fallback;
    return v === 'true' || v === '1' || v === 'yes';
  };

  const int = (key: string, fallback: number): number => {
    const v = Number(env(key));
    return Number.isFinite(v) ? v : fallback;
  };

  const publishState = env('ETSY_PUBLISH_STATE') === 'active' ? 'active' : 'draft';
  const copyProvider = env('COPY_PROVIDER') === 'openai' ? 'openai' : 'anthropic';

  return {
    nodeEnv: env('NODE_ENV') ?? 'development',
    // Defaults to true. Publishing to a live Etsy shop must be an explicit,
    // deliberate act, never something that happens because a var was unset.
    dryRun: bool('DRY_RUN', true),
    metricsEnabled: bool('METRICS_ENABLED', true),

    openai: {
      apiKey: env('OPENAI_API_KEY'),
      imageModel: env('OPENAI_IMAGE_MODEL') ?? 'gpt-image-1.5',
      visionModel: env('OPENAI_VISION_MODEL') ?? 'gpt-4.1',
      textModel: env('OPENAI_TEXT_MODEL') ?? 'gpt-4.1',
      baseUrl: env('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1',
    },
    anthropic: {
      apiKey: env('ANTHROPIC_API_KEY'),
      textModel: env('ANTHROPIC_TEXT_MODEL') ?? 'claude-sonnet-4-5',
      baseUrl: env('ANTHROPIC_BASE_URL') ?? 'https://api.anthropic.com/v1',
    },
    copyProvider,
    canva: {
      clientId: env('CANVA_CLIENT_ID'),
      clientSecret: env('CANVA_CLIENT_SECRET'),
      redirectUri: env('CANVA_REDIRECT_URI') ?? 'http://127.0.0.1:4000/oauth/canva/callback',
      authUrl: env('CANVA_AUTH_URL') ?? 'https://www.canva.com/api/oauth/authorize',
      tokenUrl: env('CANVA_TOKEN_URL') ?? 'https://api.canva.com/rest/v1/oauth/token',
      defaultBrandTemplateId: env('CANVA_DEFAULT_BRAND_TEMPLATE_ID'),
      baseUrl: env('CANVA_BASE_URL') ?? 'https://api.canva.com/rest/v1',
    },
    etsy: {
      keystring: env('ETSY_KEYSTRING'),
      sharedSecret: env('ETSY_SHARED_SECRET'),
      redirectUri: env('ETSY_REDIRECT_URI') ?? 'http://127.0.0.1:4000/oauth/etsy/callback',
      // Overridable so the authorisation round trip can be exercised against a
      // stub. Environment-only and deliberately absent from SETTING_FIELDS: a
      // token endpoint that could be repointed from the settings page would let
      // anyone who reached that page harvest the app credentials.
      authUrl: env('ETSY_AUTH_URL') ?? 'https://www.etsy.com/oauth/connect',
      tokenUrl: env('ETSY_TOKEN_URL') ?? 'https://api.etsy.com/v3/public/oauth/token',
      shopId: env('ETSY_SHOP_ID'),
      defaultTaxonomyId: int('ETSY_DEFAULT_TAXONOMY_ID', 1249),
      publishState,
      maxListingsPerRun: int('ETSY_MAX_LISTINGS_PER_RUN', 10),
      baseUrl: env('ETSY_BASE_URL') ?? 'https://openapi.etsy.com/v3/application',
    },
    pipeline: {
      concurrency: int('PIPELINE_CONCURRENCY', 3),
      maxAttempts: int('PIPELINE_MAX_ATTEMPTS', 4),
      backoffMs: int('PIPELINE_BACKOFF_MS', 5_000),
    },
  };
}

export interface ReadinessReport {
  ready: boolean;
  missing: string[];
}

/** Which credentials each capability needs. Used for the UI readiness panel. */
export function checkReadiness(config: ForgeConfig): Record<string, ReadinessReport> {
  const report = (missing: Array<string | undefined>, keys: string[]): ReadinessReport => {
    const absent = keys.filter((_, i) => !missing[i]);
    return { ready: absent.length === 0, missing: absent };
  };

  return {
    imageGeneration: report([config.openai.apiKey], ['OPENAI_API_KEY']),
    visionAnalysis: report([config.openai.apiKey], ['OPENAI_API_KEY']),
    copywriting:
      config.copyProvider === 'anthropic'
        ? report([config.anthropic.apiKey], ['ANTHROPIC_API_KEY'])
        : report([config.openai.apiKey], ['OPENAI_API_KEY']),
    canvaAutofill: report(
      [config.canva.clientId, config.canva.clientSecret, config.canva.defaultBrandTemplateId],
      ['CANVA_CLIENT_ID', 'CANVA_CLIENT_SECRET', 'CANVA_DEFAULT_BRAND_TEMPLATE_ID'],
    ),
    etsyPublishing: report(
      [config.etsy.keystring, config.etsy.sharedSecret, config.etsy.shopId],
      ['ETSY_KEYSTRING', 'ETSY_SHARED_SECRET', 'ETSY_SHOP_ID'],
    ),
  };
}

/** Throws `MissingCredentialError` unless every listed value is present. */
export function requireAll(
  connector: ConnectorName,
  values: Record<string, string | undefined>,
): void {
  const missing = Object.entries(values)
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length > 0) throw new MissingCredentialError(connector, missing);
}
