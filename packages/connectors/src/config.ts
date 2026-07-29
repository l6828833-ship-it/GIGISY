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

const env = (key: string): string | undefined => {
  const v = process.env[key];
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
    defaultBrandTemplateId?: string;
    baseUrl: string;
  };
  etsy: {
    keystring?: string;
    sharedSecret?: string;
    redirectUri: string;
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

export function loadConfig(): ForgeConfig {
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
      defaultBrandTemplateId: env('CANVA_DEFAULT_BRAND_TEMPLATE_ID'),
      baseUrl: env('CANVA_BASE_URL') ?? 'https://api.canva.com/rest/v1',
    },
    etsy: {
      keystring: env('ETSY_KEYSTRING'),
      sharedSecret: env('ETSY_SHARED_SECRET'),
      redirectUri: env('ETSY_REDIRECT_URI') ?? 'http://127.0.0.1:4000/oauth/etsy/callback',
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
