import Link from 'next/link';
import { StageIcon } from '@/components/pipeline-monitor';
import { formatDuration } from '@/lib/utils';

interface Run {
  id: string;
  batchId: string;
  status: string;
  dryRun: boolean;
  startedAt: string;
  durationMs: number | null;
  warnings: string[];
  stages: Array<{ stage: string; status: string }>;
  product: { id: string; title: string; status: string; etsyUrl: string | null } | null;
}

const RUN_STATUS_STYLE: Record<string, string> = {
  SUCCEEDED: 'bg-success/15 text-success',
  PARTIAL: 'bg-warning/15 text-warning',
  FAILED: 'bg-danger/15 text-danger',
  RUNNING: 'bg-info/15 text-info',
  QUEUED: 'bg-muted text-muted-foreground',
  CANCELLED: 'bg-muted text-muted-foreground',
};

const STAGE_STATUS_MAP: Record<string, 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'blocked'> = {
  PENDING: 'pending', RUNNING: 'running', SUCCEEDED: 'succeeded',
  FAILED: 'failed', SKIPPED: 'skipped', BLOCKED: 'blocked',
};

async function loadRuns(): Promise<Run[] | null> {
  const base = process.env.API_PUBLIC_URL ?? 'http://localhost:4000';
  try {
    const res = await fetch(`${base}/api/runs?limit=50`, { cache: 'no-store' });
    if (!res.ok) return null;
    return (await res.json()) as Run[];
  } catch {
    return null;
  }
}

export default async function RunsPage() {
  const runs = await loadRuns();

  if (!runs) {
    return <div className="card text-sm text-muted-foreground">API unreachable.</div>;
  }
  if (runs.length === 0) {
    return (
      <div className="card text-sm text-muted-foreground">
        No pipeline runs yet. <Link href="/plan" className="text-primary hover:underline">Plan a batch</Link> to start one.
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Pipeline runs</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          <strong>Partial</strong> means a stage was blocked on a missing credential — everything
          else still ran.
        </p>
      </div>

      <div className="space-y-3">
        {runs.map((run) => (
          <Link
            key={run.id}
            href={`/runs/${run.id}`}
            className="card block transition-colors hover:border-primary/50"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`badge ${RUN_STATUS_STYLE[run.status] ?? ''}`}>{run.status}</span>
                  {run.dryRun ? <span className="badge bg-info/15 text-info">dry run</span> : null}
                  <span className="font-mono text-xs text-muted-foreground">{run.id.slice(0, 8)}</span>
                </div>
                <p className="mt-1.5 truncate text-sm">
                  {run.product?.title ?? <span className="text-muted-foreground">No product</span>}
                </p>
              </div>
              <div className="text-right text-xs text-muted-foreground">
                <p>{new Date(run.startedAt).toLocaleString()}</p>
                <p>{formatDuration(run.durationMs)}</p>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-3">
              {run.stages.map((s) => (
                <span key={s.stage} className="flex items-center gap-1 text-xs text-muted-foreground">
                  <StageIcon status={STAGE_STATUS_MAP[s.status] ?? 'pending'} />
                  {s.stage}
                </span>
              ))}
            </div>

            {run.warnings.length > 0 ? (
              <p className="mt-2 text-xs text-warning">
                {run.warnings.length} warning{run.warnings.length === 1 ? '' : 's'} — {run.warnings[0]}
              </p>
            ) : null}
          </Link>
        ))}
      </div>
    </div>
  );
}
