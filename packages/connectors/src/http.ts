/**
 * Shared HTTP layer: timeouts, bounded retries with jitter, and a token-bucket
 * rate limiter.
 *
 * Built on native `fetch` rather than a client library so the connectors have
 * zero runtime dependencies — the whole package can be imported into a worker,
 * a CLI, or a Next.js route handler without a bundler argument.
 *
 * The rate limiter matters specifically for Etsy: Open API v3 allows 10
 * requests/second and 10,000/day per app. Publishing one listing costs a dozen
 * calls (create, 10 image uploads, file upload), so a 10-listing batch can trip
 * the per-second limit within a single job unless requests are paced.
 */

import {
  ConnectorError,
  isRetryableStatus,
  parseRetryAfter,
  type ConnectorName,
} from './errors.ts';

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 500,
  maxDelayMs: 20_000,
};

export const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * Token bucket. Requests take a token; when the bucket is empty they wait for
 * the next refill rather than failing.
 */
export class RateLimiter {
  private tokens: number;
  private lastRefill = Date.now();
  private queue: Array<() => void> = [];

  private readonly capacity: number;
  private readonly refillPerSecond: number;

  constructor(capacity: number, refillPerSecond: number) {
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
    this.tokens = capacity;
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    if (elapsed <= 0) return;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSecond);
    this.lastRefill = now;
  }

  async acquire(): Promise<void> {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return;
    }
    const waitMs = ((1 - this.tokens) / this.refillPerSecond) * 1000;
    await sleep(waitMs);
    return this.acquire();
  }
}

/**
 * Node's `fetch` happily takes raw bytes as a request body, but TypeScript's
 * `BodyInit` requires an `ArrayBuffer`-backed view while a plain `Uint8Array`
 * is typed as `ArrayBufferLike`-backed (it might be `SharedArrayBuffer`). The
 * alternative — copying every upload into a fresh buffer — would double the
 * memory cost of a 20MB asset upload for no runtime benefit, so we widen the
 * type here and narrow once, at the single fetch call site.
 */
export type RequestBody = BodyInit | Uint8Array | null;

/** Wraps bytes in a Blob with an explicit content type, for multipart uploads. */
export function toBlob(data: Uint8Array, mimeType: string): Blob {
  return new Blob([data as unknown as BlobPart], { type: mimeType });
}

export interface RequestOptions extends Omit<RequestInit, 'signal' | 'body'> {
  body?: RequestBody;
  /** Abort the individual attempt after this long. */
  timeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  rateLimiter?: RateLimiter;
  /** Identifies the connector in errors and metrics. */
  connector: ConnectorName;
  /** Stable label for metrics, e.g. "createDraftListing". */
  operation: string;
  /** Called after every attempt — used to feed Prometheus counters. */
  onAttempt?: (info: AttemptInfo) => void;
}

export interface AttemptInfo {
  connector: ConnectorName;
  operation: string;
  attempt: number;
  status?: number;
  durationMs: number;
  ok: boolean;
  error?: string;
}

/**
 * Full-jitter exponential backoff. Full jitter (rather than fixed or
 * equal-jitter) matters here because a batch of 10 listings fails together on a
 * 429 and would otherwise retry in lockstep, reproducing the burst that caused
 * the throttle.
 */
function backoffDelay(attempt: number, policy: RetryPolicy, advisedMs?: number): number {
  if (advisedMs !== undefined) return Math.min(advisedMs, policy.maxDelayMs);
  const exponential = Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxDelayMs);
  return Math.random() * exponential;
}

/** Performs a request with retries, returning the raw Response. */
export async function requestRaw(
  url: string,
  options: RequestOptions,
): Promise<Response> {
  const policy: RetryPolicy = { ...DEFAULT_RETRY, ...options.retry };
  const { timeoutMs = 60_000, rateLimiter, connector, operation, onAttempt, ...init } = options;

  let lastError: ConnectorError | undefined;

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    if (rateLimiter) await rateLimiter.acquire();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();

    try {
      const response = await fetch(url, {
        ...init,
        body: init.body as BodyInit | null | undefined,
        signal: controller.signal,
      });
      const durationMs = Date.now() - started;
      onAttempt?.({ connector, operation, attempt, status: response.status, durationMs, ok: response.ok });

      if (response.ok) return response;

      const retryable = isRetryableStatus(response.status);
      const body = await safeReadBody(response);
      lastError = new ConnectorError({
        connector,
        code: `HTTP_${response.status}`,
        status: response.status,
        retryable,
        retryAfterMs: parseRetryAfter(response.headers),
        message: `${operation} failed with ${response.status} ${response.statusText}: ${truncate(body, 400)}`,
        details: body,
      });

      if (!retryable || attempt === policy.maxAttempts) throw lastError;
      await sleep(backoffDelay(attempt, policy, lastError.retryAfterMs));
    } catch (err) {
      const durationMs = Date.now() - started;

      if (err instanceof ConnectorError) {
        if (!err.retryable || attempt === policy.maxAttempts) throw err;
        continue;
      }

      const aborted = err instanceof Error && err.name === 'AbortError';
      onAttempt?.({
        connector, operation, attempt, durationMs, ok: false,
        error: err instanceof Error ? err.message : String(err),
      });

      lastError = new ConnectorError({
        connector,
        code: aborted ? 'TIMEOUT' : 'NETWORK',
        // Network faults and timeouts are transient by nature.
        retryable: true,
        message: aborted
          ? `${operation} timed out after ${timeoutMs}ms`
          : `${operation} network error: ${err instanceof Error ? err.message : String(err)}`,
        cause: err,
      });

      if (attempt === policy.maxAttempts) throw lastError;
      await sleep(backoffDelay(attempt, policy));
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new ConnectorError({
    connector, code: 'UNKNOWN', retryable: false,
    message: `${operation} failed without a recorded error.`,
  });
}

/** Performs a request and parses a JSON response. */
export async function requestJson<T>(url: string, options: RequestOptions): Promise<T> {
  const response = await requestRaw(url, options);
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new ConnectorError({
      connector: options.connector,
      code: 'BAD_JSON',
      retryable: false,
      message: `${options.operation} returned unparseable JSON: ${truncate(text, 300)}`,
      cause: err,
    });
  }
}

async function safeReadBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '<unreadable body>';
  }
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

/**
 * Polls an async job until it reaches a terminal state.
 *
 * Both Canva (autofill, export) and Etsy's bulk operations are asynchronous:
 * you receive a job id and must poll. Centralising the loop keeps a runaway
 * poll from silently blocking a worker forever.
 */
export async function pollUntil<T>(
  poll: () => Promise<T>,
  isDone: (value: T) => boolean,
  opts: {
    intervalMs?: number;
    timeoutMs?: number;
    connector: ConnectorName;
    operation: string;
  },
): Promise<T> {
  const intervalMs = opts.intervalMs ?? 2_000;
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const value = await poll();
    if (isDone(value)) return value;
    if (Date.now() > deadline) {
      throw new ConnectorError({
        connector: opts.connector,
        code: 'POLL_TIMEOUT',
        // The upstream job may still finish; a fresh attempt is reasonable.
        retryable: true,
        message: `${opts.operation} did not complete within ${timeoutMs}ms.`,
      });
    }
    await sleep(intervalMs);
  }
}
