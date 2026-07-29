'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, Ban, CheckCircle2, CircleDashed, Loader2, SkipForward,
} from 'lucide-react';
import { formatDuration } from '@/lib/utils';

const STAGE_ORDER = [
  'research', 'vision', 'blueprint', 'imagegen', 'canva', 'copy', 'assemble', 'publish',
] as const;

const STAGE_LABEL: Record<string, string> = {
  research: 'Analyse competitors',
  vision: 'Analyse imagery',
  blueprint: 'Commit work order',
  imagegen: 'Generate images',
  canva: 'Build Canva design',
  copy: 'Refine copy',
  assemble: 'Pre-flight check',
  publish: 'Publish to Etsy',
};

type StageStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'blocked';

interface ForgeEvent {
  runId: string;
  batchId: string;
  productId?: string;
  stage?: string;
  status?: StageStatus;
  message?: string;
  progress?: number;
  at: string;
}

interface RunState {
  runId: string;
  productId?: string;
  stages: Record<string, { status: StageStatus; message?: string; progress?: number }>;
  lastMessage?: string;
}

/**
 * Live pipeline monitor over Server-Sent Events.
 *
 * State is keyed by runId so one batch of ten products renders as ten
 * independent stage timelines. The EventSource is closed on unmount — without
 * that, navigating between pages leaks a Redis subscriber per visit on the API
 * side, which is exactly the kind of thing that only shows up in production.
 */
export function PipelineMonitor({ batchId }: { batchId: string }) {
  const [runs, setRuns] = useState<Record<string, RunState>>({});
  const [connected, setConnected] = useState(false);
  const [log, setLog] = useState<ForgeEvent[]>([]);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const source = new EventSource(`/api/forge/events?batchId=${encodeURIComponent(batchId)}`);

    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    source.onmessage = (raw) => {
      let event: ForgeEvent;
      try {
        event = JSON.parse(raw.data) as ForgeEvent;
      } catch {
        return;
      }

      setLog((prev) => [...prev.slice(-200), event]);

      if (!event.stage || event.runId === 'batch') return;
      setRuns((prev) => {
        const existing = prev[event.runId] ?? { runId: event.runId, stages: {} };
        return {
          ...prev,
          [event.runId]: {
            ...existing,
            productId: event.productId ?? existing.productId,
            lastMessage: event.message ?? existing.lastMessage,
            stages: {
              ...existing.stages,
              [event.stage!]: {
                status: event.status ?? 'running',
                message: event.message,
                progress: event.progress,
              },
            },
          },
        };
      });
    };

    return () => source.close();
  }, [batchId]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [log.length]);

  const runList = useMemo(() => Object.values(runs), [runs]);

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2 text-sm">
        <span
          className={`h-2 w-2 rounded-full ${connected ? 'animate-pulse-ring bg-success' : 'bg-muted-foreground'}`}
        />
        <span className="text-muted-foreground">
          {connected ? 'Live — streaming pipeline events' : 'Reconnecting…'}
        </span>
        <span className="ml-auto font-mono text-xs text-muted-foreground">batch {batchId.slice(0, 8)}</span>
      </div>

      {runList.length === 0 ? (
        <div className="card text-sm text-muted-foreground">
          Waiting for the batch worker to analyse the corpus and fan out product jobs. This takes a
          few seconds; competitor image analysis adds about a minute.
        </div>
      ) : (
        <div className="space-y-4">
          {runList.map((run, index) => (
            <div key={run.runId} className="card">
              <div className="mb-4 flex items-center justify-between gap-4">
                <h3 className="font-medium">Product {index + 1}</h3>
                <a
                  href={`/runs/${run.runId}`}
                  className="font-mono text-xs text-muted-foreground hover:text-foreground"
                >
                  {run.runId.slice(0, 8)}
                </a>
              </div>

              <ol className="space-y-2">
                {STAGE_ORDER.map((stage) => {
                  const state = run.stages[stage];
                  return (
                    <li key={stage} className="flex items-start gap-3 text-sm">
                      <StageIcon status={state?.status ?? 'pending'} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline justify-between gap-3">
                          <span className={state ? '' : 'text-muted-foreground'}>
                            {STAGE_LABEL[stage]}
                          </span>
                          {state?.progress !== undefined ? (
                            <span className="font-mono text-xs tabular-nums text-muted-foreground">
                              {Math.round(state.progress * 100)}%
                            </span>
                          ) : null}
                        </div>
                        {state?.message ? (
                          <p className="mt-0.5 text-xs text-muted-foreground">{state.message}</p>
                        ) : null}
                        {state?.progress !== undefined && state.status === 'running' ? (
                          <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-muted">
                            <div
                              className="h-full rounded-full bg-primary transition-all"
                              style={{ width: `${state.progress * 100}%` }}
                            />
                          </div>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
          ))}
        </div>
      )}

      <div className="card">
        <p className="label mb-2">Event log</p>
        <div ref={logRef} className="max-h-72 space-y-1 overflow-y-auto font-mono text-xs">
          {log.length === 0 ? (
            <p className="text-muted-foreground">No events yet.</p>
          ) : (
            log.map((event, i) => (
              <div key={i} className="flex gap-2">
                <span className="shrink-0 text-muted-foreground">
                  {new Date(event.at).toLocaleTimeString()}
                </span>
                {event.stage ? (
                  <span className="shrink-0 text-primary">[{event.stage}]</span>
                ) : null}
                <span className="text-muted-foreground">{event.message}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

export function StageIcon({ status }: { status: StageStatus }) {
  const common = 'mt-0.5 h-4 w-4 shrink-0';
  switch (status) {
    case 'running':
      return <Loader2 className={`${common} animate-spin text-info`} />;
    case 'succeeded':
      return <CheckCircle2 className={`${common} text-success`} />;
    case 'failed':
      return <AlertCircle className={`${common} text-danger`} />;
    case 'blocked':
      return <Ban className={`${common} text-warning`} />;
    case 'skipped':
      return <SkipForward className={`${common} text-muted-foreground`} />;
    default:
      return <CircleDashed className={`${common} text-muted-foreground`} />;
  }
}

export { STAGE_LABEL, STAGE_ORDER, formatDuration };
