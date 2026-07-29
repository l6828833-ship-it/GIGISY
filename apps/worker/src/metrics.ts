/**
 * Prometheus instrumentation.
 *
 * The metric set is chosen around the questions you actually ask at 2am when a
 * batch of listings did not appear in the shop:
 *
 *   · Which stage is failing, and is it failing or *blocked* on a credential?
 *   · Are we being rate-limited by a specific provider?
 *   · What is this costing per listing?
 *   · How long does a full run take, and where is the time going?
 *
 * Cardinality is kept deliberately low: labels are stage names, connector names
 * and status enums — never listing ids, prompts or run ids. A per-run label
 * would produce unbounded series and take down Prometheus long before it
 * answered anything useful.
 */

import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'forge_' });

export const runsStarted = new Counter({
  name: 'forge_runs_started_total',
  help: 'Pipeline runs started.',
  labelNames: ['dry_run'] as const,
  registers: [registry],
});

export const runsFinished = new Counter({
  name: 'forge_runs_finished_total',
  help: 'Pipeline runs that reached a terminal state.',
  labelNames: ['status'] as const,
  registers: [registry],
});

export const runDuration = new Histogram({
  name: 'forge_run_duration_seconds',
  help: 'End-to-end duration of a pipeline run.',
  labelNames: ['status'] as const,
  // A full run is minutes, not milliseconds: ten high-quality images alone is
  // 2-6 minutes, so the buckets are stretched accordingly.
  buckets: [5, 15, 30, 60, 120, 300, 600, 1200, 1800],
  registers: [registry],
});

export const stageDuration = new Histogram({
  name: 'forge_stage_duration_seconds',
  help: 'Duration of an individual pipeline stage.',
  labelNames: ['stage', 'status'] as const,
  buckets: [0.1, 0.5, 1, 5, 15, 30, 60, 120, 300, 600],
  registers: [registry],
});

export const stageResults = new Counter({
  name: 'forge_stage_results_total',
  help: 'Stage outcomes by status. `blocked` means a credential is missing, not a failure.',
  labelNames: ['stage', 'status'] as const,
  registers: [registry],
});

export const externalRequests = new Counter({
  name: 'forge_external_requests_total',
  help: 'Outbound provider requests.',
  labelNames: ['connector', 'operation', 'outcome'] as const,
  registers: [registry],
});

export const externalLatency = new Histogram({
  name: 'forge_external_request_duration_seconds',
  help: 'Latency of outbound provider requests.',
  labelNames: ['connector', 'operation'] as const,
  buckets: [0.05, 0.25, 1, 3, 10, 30, 60, 120, 240],
  registers: [registry],
});

export const rateLimitHits = new Counter({
  name: 'forge_rate_limit_hits_total',
  help: 'Requests rejected with HTTP 429 by a provider.',
  labelNames: ['connector'] as const,
  registers: [registry],
});

export const imagesGenerated = new Counter({
  name: 'forge_images_generated_total',
  help: 'Images produced, by role and quality tier.',
  labelNames: ['role', 'quality'] as const,
  registers: [registry],
});

export const listingsPublished = new Counter({
  name: 'forge_listings_published_total',
  help: 'Etsy listings created, by resulting state.',
  labelNames: ['state'] as const,
  registers: [registry],
});

export const validationRejections = new Counter({
  name: 'forge_validation_rejections_total',
  help: 'Listings rejected by local Etsy pre-flight validation, by error code.',
  labelNames: ['code'] as const,
  registers: [registry],
});

export const copyRejections = new Counter({
  name: 'forge_copy_rejections_total',
  help: 'LLM copy outputs rejected for failing an integrity check.',
  labelNames: ['reason'] as const,
  registers: [registry],
});

export const estimatedCost = new Counter({
  name: 'forge_estimated_cost_cents_total',
  help: 'Estimated provider spend in cents, by stage.',
  labelNames: ['stage'] as const,
  registers: [registry],
});

export const queueDepth = new Gauge({
  name: 'forge_queue_depth',
  help: 'Jobs in a queue by state.',
  labelNames: ['queue', 'state'] as const,
  registers: [registry],
});

export const providerReady = new Gauge({
  name: 'forge_provider_ready',
  help: '1 when a capability has all required credentials, else 0.',
  labelNames: ['capability'] as const,
  registers: [registry],
});

/** Feeds `AttemptInfo` from the connectors' HTTP layer into Prometheus. */
export function recordAttempt(info: {
  connector: string;
  operation: string;
  status?: number;
  durationMs: number;
  ok: boolean;
}): void {
  const outcome = info.ok ? 'success' : info.status ? `http_${info.status}` : 'network_error';
  externalRequests.inc({ connector: info.connector, operation: info.operation, outcome });
  externalLatency.observe(
    { connector: info.connector, operation: info.operation },
    info.durationMs / 1000,
  );
  if (info.status === 429) rateLimitHits.inc({ connector: info.connector });
}

/**
 * Cost model, in cents.
 *
 * Image figures are gpt-image-1.5 output pricing for 1024x1024 (low / medium /
 * high), verified against OpenAI's published per-image token costs. Earlier
 * versions of this table used a conservative flat 19c for every image, which
 * overstated high-quality generation by ~40% and medium by ~5x — and since the
 * whole argument for the shared-plate architecture rests on these numbers, they
 * are worth keeping honest.
 *
 * gpt-image-1-mini is roughly 4x cheaper again ($0.005 / $0.011 / $0.036) and is
 * usually sufficient for a mockup scene plate, where the product is composited
 * in afterwards and the plate only has to look like a plausible desk.
 *
 * Centralised on purpose: provider prices move, and one number to update beats
 * hunting through call sites.
 */
export const COST_ESTIMATES = {
  /** gpt-image-1.5, 1024x1024, high quality. */
  imageHigh: 13,
  /** gpt-image-1.5, 1024x1024, medium quality. */
  imageMedium: 3,
  /** gpt-image-1.5, 1024x1024, low quality. */
  imageLow: 1,
  /** gpt-image-1-mini, 1024x1024, high quality — fine for scene plates. */
  imageMiniHigh: 4,
  visionAnalysis: 2,
  copyRefine: 3,
  canvaAutofill: 0,
  etsyPublish: 0,
} as const;
