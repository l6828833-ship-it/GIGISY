/**
 * Error taxonomy shared by every connector.
 *
 * The single most important property is `retryable`. The pipeline retries with
 * exponential backoff, and getting this wrong is expensive in both directions:
 * retrying a 400 burns rate-limit budget forever, while giving up on a 429
 * throws away a job that would have succeeded two seconds later.
 */

export type ConnectorName = 'openai' | 'anthropic' | 'canva' | 'etsy' | 'http';

export class ConnectorError extends Error {
  readonly connector: ConnectorName;
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;
  /** Server-advised wait, from Retry-After or an equivalent header. */
  readonly retryAfterMs?: number;
  readonly details?: unknown;

  constructor(opts: {
    connector: ConnectorName;
    code: string;
    message: string;
    status?: number;
    retryable?: boolean;
    retryAfterMs?: number;
    details?: unknown;
    cause?: unknown;
  }) {
    super(opts.message, { cause: opts.cause });
    this.name = 'ConnectorError';
    this.connector = opts.connector;
    this.code = opts.code;
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
    this.retryAfterMs = opts.retryAfterMs;
    this.details = opts.details;
  }

  override toString(): string {
    return `${this.name}[${this.connector}/${this.code}${this.status ? ` ${this.status}` : ''}]: ${this.message}`;
  }
}

/**
 * Raised when a stage cannot run because a credential is absent.
 *
 * Distinct from a failure: a missing OPENAI_API_KEY is a configuration state,
 * not an outage. The pipeline marks the stage BLOCKED and keeps the rest of the
 * run intact, so you can plan and review listings before wiring up billing.
 */
export class MissingCredentialError extends Error {
  readonly connector: ConnectorName;
  readonly envVars: string[];

  constructor(connector: ConnectorName, envVars: string[]) {
    // Where to set it depends on where this runs. Telling someone inside a
    // deployed container to edit .env sends them to a file that is not there.
    const deployed = Boolean(
      process.env.RAILWAY_ENVIRONMENT ??
        process.env.KUBERNETES_SERVICE_HOST ??
        process.env.FLY_APP_NAME,
    );
    super(
      `${connector}: missing required configuration (${envVars.join(', ')}). ` +
      (deployed
        ? `Set it in this service's variables on your host.`
        : `Set it in .env — see .env.example.`),
    );
    this.name = 'MissingCredentialError';
    this.connector = connector;
    this.envVars = envVars;
  }
}

/** HTTP statuses that are worth trying again. */
export function isRetryableStatus(status: number): boolean {
  if (status === 408 || status === 409 || status === 425 || status === 429) return true;
  // 501 is a permanent "not implemented"; every other 5xx may be transient.
  return status >= 500 && status !== 501;
}

/** Parses `Retry-After` (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}
