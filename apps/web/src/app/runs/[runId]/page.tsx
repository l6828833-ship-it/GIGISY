import { notFound } from 'next/navigation';
import { ExternalLink } from 'lucide-react';
import { StageIcon, STAGE_LABEL } from '@/components/pipeline-monitor';
import { formatCurrency, formatDuration } from '@/lib/utils';

interface RunDetail {
  id: string;
  batchId: string;
  status: string;
  dryRun: boolean;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  costCents: number | null;
  error: string | null;
  warnings: string[];
  stages: Array<{
    stage: string;
    status: string;
    attempt: number;
    maxAttempts: number;
    durationMs: number | null;
    output: unknown;
    errorMessage: string | null;
    errorCode: string | null;
    errorRetryable: boolean | null;
    blockedReason: string | null;
    costCents: number | null;
  }>;
  product: {
    id: string; title: string; status: string; price: string | number;
    tags: string[]; etsyUrl: string | null; etsyState: string | null;
    canvaEditUrl: string | null;
  } | null;
}

const STAGE_STATUS_MAP: Record<string, 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'blocked'> = {
  PENDING: 'pending', RUNNING: 'running', SUCCEEDED: 'succeeded',
  FAILED: 'failed', SKIPPED: 'skipped', BLOCKED: 'blocked',
};

async function loadRun(runId: string): Promise<RunDetail | null> {
  const base = process.env.API_PUBLIC_URL ?? 'http://localhost:4000';
  try {
    const res = await fetch(`${base}/api/runs/${runId}`, { cache: 'no-store' });
    if (!res.ok) return null;
    return (await res.json()) as RunDetail;
  } catch {
    return null;
  }
}

export default async function RunDetailPage({
  params,
}: {
  params: Promise<{ runId: string }>;
}) {
  // Next.js 15 makes `params` a promise.
  const { runId } = await params;
  const run = await loadRun(runId);
  if (!run) notFound();

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold">{run.product?.title ?? 'Pipeline run'}</h1>
        <p className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
          <span className="font-mono text-xs">{run.id}</span>
          <span>{run.status}</span>
          {run.dryRun ? <span className="badge bg-info/15 text-info">dry run</span> : null}
          <span>{formatDuration(run.durationMs)}</span>
          {run.costCents ? <span>~{formatCurrency(run.costCents / 100)} spend</span> : null}
        </p>
      </div>

      {run.error ? (
        <div className="card border-danger/40 bg-danger/5 text-sm text-danger">{run.error}</div>
      ) : null}

      {run.product ? (
        <div className="card space-y-3">
          <p className="label">Product</p>
          <p className="text-sm">{run.product.title}</p>
          <div className="flex flex-wrap gap-1.5">
            {run.product.tags.map((t) => (
              <code key={t} className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{t}</code>
            ))}
          </div>
          <div className="flex flex-wrap gap-4 text-sm">
            <span>{formatCurrency(run.product.price)}</span>
            <span className="text-muted-foreground">status {run.product.status}</span>
            {run.product.etsyUrl ? (
              <a href={run.product.etsyUrl} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-info hover:underline">
                Etsy listing ({run.product.etsyState}) <ExternalLink className="h-3 w-3" />
              </a>
            ) : null}
            {run.product.canvaEditUrl ? (
              <a href={run.product.canvaEditUrl} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-info hover:underline">
                Canva design <ExternalLink className="h-3 w-3" />
              </a>
            ) : null}
          </div>
        </div>
      ) : null}

      <section className="space-y-3">
        <h2 className="text-lg font-medium">Stages</h2>
        <ol className="space-y-3">
          {run.stages.map((stage) => (
            <li key={stage.stage} className="card">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-3">
                  <StageIcon status={STAGE_STATUS_MAP[stage.status] ?? 'pending'} />
                  <div>
                    <p className="text-sm font-medium">{STAGE_LABEL[stage.stage] ?? stage.stage}</p>
                    <p className="font-mono text-xs text-muted-foreground">{stage.stage}</p>
                  </div>
                </div>
                <div className="text-right text-xs text-muted-foreground">
                  <p>{formatDuration(stage.durationMs)}</p>
                  {stage.attempt > 1 ? (
                    <p>attempt {stage.attempt}/{stage.maxAttempts}</p>
                  ) : null}
                </div>
              </div>

              {stage.blockedReason ? (
                <p className="mt-2 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-warning">
                  {stage.blockedReason}
                </p>
              ) : null}

              {stage.errorMessage ? (
                <div className="mt-2 rounded-md border border-danger/40 bg-danger/10 p-2 text-xs text-danger">
                  <p className="font-mono">{stage.errorCode}</p>
                  <p className="mt-0.5">{stage.errorMessage}</p>
                  <p className="mt-0.5 opacity-80">
                    {stage.errorRetryable ? 'Retryable — the job will be retried.' : 'Not retryable.'}
                  </p>
                </div>
              ) : null}

              {stage.output ? (
                <details className="mt-2">
                  <summary className="label cursor-pointer select-none hover:text-foreground">
                    Output
                  </summary>
                  <pre className="mt-1.5 max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs">
                    {JSON.stringify(stage.output, null, 2)}
                  </pre>
                </details>
              ) : null}
            </li>
          ))}
        </ol>
      </section>

      {run.warnings.length > 0 ? (
        <section className="space-y-2">
          <h2 className="text-lg font-medium">Warnings</h2>
          <ul className="card space-y-1.5 text-sm text-muted-foreground">
            {run.warnings.map((w, i) => (
              <li key={i}>· {w}</li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
