/**
 * BullMQ queue topology.
 *
 * There is one queue for product runs rather than one queue per stage. A
 * per-stage fan-out would mean passing image bytes between jobs through Redis
 * (megabytes per payload, and Redis is not a blob store) and would scatter a
 * single product's state across eight jobs, making "what happened to product 3"
 * unanswerable. One job per product, with resumable stages inside it, keeps the
 * unit of work aligned with the unit the user cares about.
 *
 * The `batch` queue is separate because batch-level work — corpus analysis,
 * vision analysis — happens once and is shared by every product in the batch.
 */

import { Queue, QueueEvents, type ConnectionOptions, type JobsOptions } from 'bullmq';
import IORedis from 'ioredis';
import type { CompetitorListing, ProductBrief } from '@artisan-forge/core';

export const QUEUE_BATCH = 'forge.batch';
export const QUEUE_PRODUCT = 'forge.product';

export interface BatchJobData {
  batchId: string;
  count: number;
  brief?: Partial<ProductBrief> & { prompt?: string };
  /** Inline competitor data, or omit to use everything already ingested. */
  listings?: CompetitorListing[];
  brandTemplateId?: string;
  taxonomyId?: number;
  dryRun?: boolean;
  /** Skip the vision stage to save cost when a report already exists. */
  skipVision?: boolean;
}

export interface ProductJobData {
  batchId: string;
  runId: string;
  productId: string;
  /** Serialised ProductBlueprint. */
  blueprint: unknown;
  /** Serialised CorpusReport, trimmed of the raw scored listings' `raw` field. */
  corpus: unknown;
  visual?: unknown;
}

export function createRedis(url = process.env.REDIS_URL ?? 'redis://localhost:6379'): IORedis {
  return new IORedis(url, {
    // BullMQ requires this: it uses blocking commands that must not be retried
    // by ioredis, or the worker deadlocks waiting on a command that never lands.
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
}

export function connectionFrom(redis: IORedis): ConnectionOptions {
  return redis as unknown as ConnectionOptions;
}

/**
 * Default job options.
 *
 * `attempts` is the *job* retry count, and it is the only retry layer for
 * pipeline work — see the note in orchestrator.ts. Exponential backoff starts
 * generous because the common failure is a provider rate limit, where retrying
 * in 500ms simply consumes another token.
 */
export function defaultJobOptions(maxAttempts: number, backoffMs: number): JobsOptions {
  return {
    attempts: maxAttempts,
    backoff: { type: 'exponential', delay: backoffMs },
    // Keep recent history for the dashboard; drop the rest so Redis stays small.
    removeOnComplete: { age: 7 * 24 * 3600, count: 500 },
    removeOnFail: { age: 30 * 24 * 3600, count: 500 },
  };
}

export interface Queues {
  batch: Queue<BatchJobData>;
  product: Queue<ProductJobData>;
  batchEvents: QueueEvents;
  productEvents: QueueEvents;
  redis: IORedis;
  close: () => Promise<void>;
}

export function createQueues(redis = createRedis()): Queues {
  const connection = connectionFrom(redis);
  const batch = new Queue<BatchJobData>(QUEUE_BATCH, { connection });
  const product = new Queue<ProductJobData>(QUEUE_PRODUCT, { connection });
  const batchEvents = new QueueEvents(QUEUE_BATCH, { connection });
  const productEvents = new QueueEvents(QUEUE_PRODUCT, { connection });

  return {
    batch,
    product,
    batchEvents,
    productEvents,
    redis,
    async close() {
      await Promise.allSettled([
        batch.close(),
        product.close(),
        batchEvents.close(),
        productEvents.close(),
      ]);
      await redis.quit();
    },
  };
}

/** Redis pub/sub channel carrying pipeline events to the API's SSE endpoint. */
export const EVENT_CHANNEL = 'forge.events';
