/**
 * Run orchestration.
 *
 * Retry strategy, stated once because it is the crux of the design:
 *
 *   BullMQ retries the *whole job*. The orchestrator makes that cheap by
 *   skipping any stage already recorded as SUCCEEDED and by never regenerating
 *   an asset that is already on disk. So attempt #2 of a run that died in
 *   `canva` costs one Canva call, not ten image generations.
 *
 * That is why stages do not implement their own retry loops. Two nested retry
 * layers would multiply into 16 attempts against a rate-limited provider, and
 * the inner loop would hold a worker slot while doing it.
 *
 * The three terminal outcomes are distinguished deliberately:
 *   · SUCCEEDED — every stage ran
 *   · PARTIAL   — a stage was BLOCKED on a missing credential, nothing broke
 *   · FAILED    — something genuinely went wrong
 *
 * Collapsing BLOCKED into FAILED would be the single most annoying possible
 * behaviour: "your run failed" when the truth is "you have not connected Etsy
 * yet, and here are the ten images and the Canva design it produced anyway".
 */

import { ConnectorError, MissingCredentialError } from '@artisan-forge/connectors';
import type { PipelineStage as StageName, StageStatus } from '@artisan-forge/core';
import type { PipelineContext } from './context.ts';
import { STAGE_ORDER } from './context.ts';
import { STAGE_MAP } from './stages.ts';
import {
  estimatedCost,
  runDuration,
  runsFinished,
  runsStarted,
  stageDuration,
  stageResults,
} from '../metrics.ts';

export interface RunOutcome {
  runId: string;
  status: 'SUCCEEDED' | 'PARTIAL' | 'FAILED';
  stages: Array<{ stage: StageName; status: StageStatus; durationMs?: number; note?: string }>;
  warnings: string[];
  /** Set when the failure is worth another attempt; the caller rethrows so
   *  BullMQ schedules one. */
  retryableError?: Error;
}

export async function runPipeline(ctx: PipelineContext): Promise<RunOutcome> {
  const startedAt = Date.now();
  runsStarted.inc({ dry_run: String(ctx.config.dryRun) });

  const results = new Map<StageName, StageStatus>();
  const stages: RunOutcome['stages'] = [];
  const warnings: string[] = [];
  let retryableError: Error | undefined;

  for (const stageName of STAGE_ORDER) {
    const stage = STAGE_MAP.get(stageName);
    if (!stage) continue;

    // ── Resume: already done on a previous attempt ────────────────────────
    const previous = await ctx.repos.runs.completedStageOutput<unknown>(ctx.runId, stageName);
    if (previous !== null) {
      results.set(stageName, 'succeeded');
      stages.push({ stage: stageName, status: 'succeeded', note: 'Reused from a previous attempt.' });
      ctx.emit({ stage: stageName, status: 'succeeded', message: `${stage.label} — already complete, skipping.` });
      applyResumedOutput(ctx, stageName, previous);
      continue;
    }

    // ── Dependency gate ───────────────────────────────────────────────────
    const unmet = (stage.dependsOn ?? []).filter((d) => {
      const s = results.get(d);
      return s !== 'succeeded';
    });
    if (unmet.length > 0) {
      const note = `Skipped — depends on ${unmet.join(', ')}, which did not complete.`;
      results.set(stageName, 'skipped');
      stages.push({ stage: stageName, status: 'skipped', note });
      await ctx.repos.runs.startStage(ctx.runId, stageName, ctx.config.pipeline.maxAttempts);
      await ctx.repos.runs.finishStage(ctx.runId, stageName, { status: 'skipped', blockedReason: note });
      stageResults.inc({ stage: stageName, status: 'skipped' });
      ctx.emit({ stage: stageName, status: 'skipped', message: note });
      warnings.push(`${stage.label}: ${note}`);
      continue;
    }

    // ── Readiness gate: missing credentials are BLOCKED, not FAILED ───────
    if (stage.requires) {
      const readiness = ctx.readiness[stage.requires];
      if (!readiness?.ready) {
        const note = `Not configured — set ${readiness?.missing.join(', ') ?? 'the required credentials'} in .env.`;
        results.set(stageName, 'blocked');
        stages.push({ stage: stageName, status: 'blocked', note });
        await ctx.repos.runs.startStage(ctx.runId, stageName, ctx.config.pipeline.maxAttempts);
        await ctx.repos.runs.finishStage(ctx.runId, stageName, { status: 'blocked', blockedReason: note });
        stageResults.inc({ stage: stageName, status: 'blocked' });
        ctx.emit({ stage: stageName, status: 'blocked', message: `${stage.label} — ${note}` });
        warnings.push(`${stage.label}: ${note}`);
        continue;
      }
    }

    // ── Execute ───────────────────────────────────────────────────────────
    const stageStart = Date.now();
    await ctx.repos.runs.startStage(ctx.runId, stageName, ctx.config.pipeline.maxAttempts);
    ctx.emit({ stage: stageName, status: 'running', message: `${stage.label}…` });

    try {
      const output = await stage.run(ctx);
      const durationMs = Date.now() - stageStart;
      const cost = stage.estimateCostCents?.(ctx);

      await ctx.repos.runs.finishStage(ctx.runId, stageName, {
        status: 'succeeded',
        output,
        durationMs,
        costCents: cost,
      });
      results.set(stageName, 'succeeded');
      stages.push({ stage: stageName, status: 'succeeded', durationMs });
      stageResults.inc({ stage: stageName, status: 'succeeded' });
      stageDuration.observe({ stage: stageName, status: 'succeeded' }, durationMs / 1000);
      ctx.emit({ stage: stageName, status: 'succeeded', message: `${stage.label} — done.`, data: output });

      // Stages may surface their own soft problems.
      const softWarnings = collectWarnings(output);
      for (const w of softWarnings) warnings.push(`${stage.label}: ${w}`);
    } catch (err) {
      const durationMs = Date.now() - stageStart;

      // A credential that vanished mid-run is still a configuration state.
      if (err instanceof MissingCredentialError) {
        const note = `Not configured — ${err.envVars.join(', ')} missing.`;
        results.set(stageName, 'blocked');
        stages.push({ stage: stageName, status: 'blocked', durationMs, note });
        await ctx.repos.runs.finishStage(ctx.runId, stageName, { status: 'blocked', blockedReason: note, durationMs });
        stageResults.inc({ stage: stageName, status: 'blocked' });
        ctx.emit({ stage: stageName, status: 'blocked', message: `${stage.label} — ${note}` });
        warnings.push(`${stage.label}: ${note}`);
        continue;
      }

      const retryable = err instanceof ConnectorError ? err.retryable : true;
      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof ConnectorError ? err.code : 'UNKNOWN';

      await ctx.repos.runs.finishStage(ctx.runId, stageName, {
        status: 'failed',
        errorMessage: message,
        errorCode: code,
        errorRetryable: retryable,
        durationMs,
      });
      results.set(stageName, 'failed');
      stages.push({ stage: stageName, status: 'failed', durationMs, note: message });
      stageResults.inc({ stage: stageName, status: 'failed' });
      stageDuration.observe({ stage: stageName, status: 'failed' }, durationMs / 1000);
      ctx.emit({ stage: stageName, status: 'failed', message: `${stage.label} failed: ${message}` });
      ctx.log('error', `Stage ${stageName} failed`, { code, retryable, message });

      if (retryable) {
        // Stop here and let BullMQ retry the job. Everything succeeded so far is
        // persisted, so the next attempt resumes from this exact stage.
        retryableError = err instanceof Error ? err : new Error(message);
        break;
      }
      // Non-retryable: no later stage can succeed without this one, so stop
      // cleanly rather than burning attempts that cannot help.
      break;
    }
  }

  const durationMs = Date.now() - startedAt;
  const anyFailed = [...results.values()].includes('failed');
  const anyBlockedOrSkipped = [...results.values()].some((s) => s === 'blocked' || s === 'skipped');

  const status: RunOutcome['status'] = anyFailed
    ? 'FAILED'
    : anyBlockedOrSkipped
      ? 'PARTIAL'
      : 'SUCCEEDED';

  await ctx.repos.runs.finishRun(ctx.runId, status, {
    error: anyFailed ? stages.find((s) => s.status === 'failed')?.note : undefined,
    warnings,
  });
  if (status === 'FAILED') await ctx.repos.products.setStatus(ctx.productId, 'FAILED');

  runsFinished.inc({ status });
  runDuration.observe({ status }, durationMs / 1000);
  ctx.emit({ status: status === 'FAILED' ? 'failed' : 'succeeded', message: `Run ${status} in ${(durationMs / 1000).toFixed(1)}s.` });

  return { runId: ctx.runId, status, stages, warnings, retryableError };
}

/**
 * Rehydrates in-memory context from a resumed stage's persisted output.
 *
 * Without this, a run that resumes past `copy` would publish the original
 * deterministic title instead of the refined one — the DB has it, but the
 * in-memory blueprint the publish stage reads would not.
 */
function applyResumedOutput(ctx: PipelineContext, stage: StageName, output: unknown): void {
  if (!output || typeof output !== 'object') return;

  if (stage === 'copy') {
    const o = output as { title?: string; description?: string };
    if (o.title) {
      ctx.blueprint.seo.title = o.title;
      ctx.blueprint.etsy.title = o.title;
    }
    if (o.description) {
      ctx.blueprint.seo.description = o.description;
      ctx.blueprint.etsy.description = o.description;
    }
  }

  if (stage === 'vision') {
    const o = output as { artDirection?: string; palette?: string[] };
    if (o.artDirection) {
      ctx.visual = {
        analyzed: [],
        patterns: [],
        artDirection: o.artDirection,
        recommendedPalette: o.palette ?? [],
        failures: [],
      };
    }
  }
}

/** Pulls `warnings` / `datasetWarnings` arrays out of an arbitrary stage output. */
function collectWarnings(output: unknown): string[] {
  if (!output || typeof output !== 'object') return [];
  const out: string[] = [];
  for (const key of ['warnings', 'datasetWarnings', 'rejections'] as const) {
    const v = (output as Record<string, unknown>)[key];
    if (Array.isArray(v)) out.push(...v.filter((x): x is string => typeof x === 'string'));
  }
  return out;
}

/** Records aggregate spend for a finished run. */
export function recordRunCost(stage: StageName, cents: number): void {
  if (cents > 0) estimatedCost.inc({ stage }, cents);
}
