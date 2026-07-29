#!/usr/bin/env node
/**
 * Status server with an internal daily scheduler.
 *
 * Solves a specific Railway problem. A pure cron container has no HTTP listener,
 * so attaching a public domain to it produces "Application failed to respond" —
 * the service is working exactly as designed and the URL is simply pointing at
 * nothing. That is confusing rather than wrong, and it leaves you with no way to
 * see whether last night's batch ran.
 *
 * This runs one always-on process that answers health checks, serves a status
 * page from the ledger, and triggers the publish batch on its own daily timer. One
 * service, a working URL, no external scheduler.
 *
 *   RUN_MODE=server node scripts/serve.ts
 *
 * The batch runs in a **child process**, which is the important detail. Rendering
 * fifteen listings is around two minutes of CPU-bound work, and doing that on the
 * event loop would stall every health check for the duration — Railway would
 * conclude the service was dead and restart it mid-batch.
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  FileTokenPersistence,
  describeSource,
  inspectStorage,
} from '../packages/connectors/src/index.ts';

// Inspects and records a boot marker, so persistence is proven rather than
// inferred from environment variables. See packages/connectors/src/volume.ts.
const storage = inspectStorage();
const DATA_DIR = storage.dataDir;
const LEDGER = process.env.LEDGER_FILE ?? join(DATA_DIR, 'ledger.json');
const TOKEN_FILE = process.env.TOKEN_FILE ?? join(DATA_DIR, '.tokens.json');

const PORT = Number(process.env.PORT ?? process.env.API_PORT ?? 3000);
const LISTINGS_PER_RUN = Number(process.env.LISTINGS_PER_RUN ?? 15);
const DRY_RUN = process.env.DRY_RUN !== 'false';
/** Daily run time, UTC, as HH:MM. */
const PUBLISH_AT = process.env.PUBLISH_AT_UTC ?? '14:00';
/** When set, POST /run?token=… triggers a batch immediately. */
const TRIGGER_TOKEN = process.env.TRIGGER_TOKEN;

interface RunState {
  running: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  lastOutput: string[];
  trigger: 'schedule' | 'manual' | null;
}

const state: RunState = {
  running: false,
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  lastOutput: [],
  trigger: null,
};

/** ─────────────────── Ledger ────────────────────────────────────────────── */

interface LedgerSummary {
  exists: boolean;
  total: number;
  live: number;
  dryRun: number;
  lastPublishedAt: string | null;
  lastTitle: string | null;
}

function readLedger(): LedgerSummary {
  if (!existsSync(LEDGER)) {
    return { exists: false, total: 0, live: 0, dryRun: 0, lastPublishedAt: null, lastTitle: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(LEDGER, 'utf8')) as {
      entries?: Record<string, { publishedAt: string; dryRun: boolean; title: string }>;
    };
    const entries = Object.values(parsed.entries ?? {});
    const sorted = [...entries].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
    return {
      exists: true,
      total: entries.length,
      live: entries.filter((e) => !e.dryRun).length,
      dryRun: entries.filter((e) => e.dryRun).length,
      lastPublishedAt: sorted[0]?.publishedAt ?? null,
      lastTitle: sorted[0]?.title ?? null,
    };
  } catch {
    return { exists: true, total: -1, live: 0, dryRun: 0, lastPublishedAt: null, lastTitle: null };
  }
}

/** ─────────────────── Scheduling ────────────────────────────────────────── */

function nextRunAt(): Date {
  const [hourRaw, minuteRaw] = PUBLISH_AT.split(':');
  const hour = Math.min(23, Math.max(0, Number(hourRaw ?? 14)));
  const minute = Math.min(59, Math.max(0, Number(minuteRaw ?? 0)));

  const next = new Date();
  next.setUTCSeconds(0, 0);
  next.setUTCHours(hour, minute);
  // Already past today, so schedule tomorrow.
  if (next.getTime() <= Date.now()) next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

/**
 * Runs the publisher as a child process.
 *
 * Deliberately not awaited by the request handler: a manual trigger returns
 * immediately with 202 and the caller polls the status page, because holding an
 * HTTP connection open for two minutes invites a proxy timeout that looks like a
 * failure while the batch is in fact still running.
 */
function startRun(trigger: 'schedule' | 'manual'): boolean {
  if (state.running) return false;

  state.running = true;
  state.startedAt = new Date().toISOString();
  state.finishedAt = null;
  state.exitCode = null;
  state.lastOutput = [];
  state.trigger = trigger;

  const args = [
    '--experimental-strip-types',
    '--conditions', 'development',
    'scripts/publish.ts',
    '--count', String(LISTINGS_PER_RUN),
    DRY_RUN ? '--dry-run' : '--live',
  ];

  console.log(`[run] starting (${trigger}), ${LISTINGS_PER_RUN} listings, dryRun=${DRY_RUN}`);
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });

  const capture = (chunk: Buffer) => {
    const text = chunk.toString();
    process.stdout.write(text);
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      state.lastOutput.push(line);
      // Bounded so a long run cannot grow this without limit.
      if (state.lastOutput.length > 400) state.lastOutput.shift();
    }
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);

  child.on('close', (code) => {
    state.running = false;
    state.finishedAt = new Date().toISOString();
    state.exitCode = code;
    console.log(`[run] finished with exit code ${code}`);
  });
  child.on('error', (err) => {
    state.running = false;
    state.finishedAt = new Date().toISOString();
    state.exitCode = -1;
    state.lastOutput.push(`spawn failed: ${err.message}`);
    console.error(`[run] spawn failed: ${err.message}`);
  });

  return true;
}

function scheduleNext(): void {
  const target = nextRunAt();
  const delay = target.getTime() - Date.now();
  console.log(`[schedule] next run at ${target.toISOString()} (in ${(delay / 3600000).toFixed(1)}h)`);
  setTimeout(() => {
    startRun('schedule');
    // Re-arm regardless of outcome; a failed batch must not stop tomorrow's.
    scheduleNext();
  }, delay);
}

/** ─────────────────── Presentation ──────────────────────────────────────── */

const escape = (s: string): string =>
  s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

function statusPayload() {
  const ledger = readLedger();
  // Storage warnings come from the real inspection, not from guessing at env vars.
  const warnings: string[] = [...storage.warnings];

  if (!existsSync(TOKEN_FILE)) {
    warnings.push(
      `Etsy is not authorised. Set ETSY_REFRESH_TOKEN in this service's variables ` +
      `(get it with "npm run auth etsy" then "npm run auth -- --show-refresh-token"), ` +
      `or place a token file at ${TOKEN_FILE}.`,
    );
  }
  if (!DRY_RUN && !existsSync(TOKEN_FILE)) {
    warnings.push('DRY_RUN is false but there is no token, so scheduled runs will fail.');
  }

  return {
    ok: true,
    mode: DRY_RUN ? 'dry-run' : 'live',
    listingsPerRun: LISTINGS_PER_RUN,
    dataDir: DATA_DIR,
    dataDirSource: describeSource(storage.source),
    storage: {
      platformMounted: storage.platformMounted,
      onRailway: storage.onRailway,
      writable: storage.writable,
      persistence: storage.persistence,
      boots: storage.boot?.boots ?? 0,
      firstBootAt: storage.boot?.firstBootAt ?? null,
    },
    ledgerPath: LEDGER,
    published: ledger,
    nextRunAt: nextRunAt().toISOString(),
    publishAtUtc: PUBLISH_AT,
    currentRun: state,
    manualTriggerEnabled: !!TRIGGER_TOKEN,
    warnings,
  };
}

function page(): string {
  const s = statusPayload();
  const row = (k: string, v: string) =>
    `<tr><th>${escape(k)}</th><td>${escape(v)}</td></tr>`;

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Artisan Forge — status</title>
<style>
:root{color-scheme:dark}
body{font-family:ui-sans-serif,system-ui,sans-serif;background:#0b0b0f;color:#e8e8ea;
margin:0;padding:2.5rem 1.25rem;line-height:1.55}
main{max-width:46rem;margin:0 auto}
h1{font-size:1.3rem;margin:0 0 .25rem;display:flex;align-items:center;gap:.55rem}
.dot{width:.6rem;height:.6rem;border-radius:50%;background:#34c759}
.dot.busy{background:#f5a524;animation:p 1.4s infinite}
@keyframes p{50%{opacity:.35}}
p.sub{color:#8b8b94;margin:0 0 1.75rem;font-size:.9rem}
table{width:100%;border-collapse:collapse;margin:0 0 1.5rem;font-size:.9rem}
th{text-align:left;color:#8b8b94;font-weight:500;padding:.45rem .75rem .45rem 0;
white-space:nowrap;vertical-align:top;width:12rem}
td{padding:.45rem 0;font-family:ui-monospace,monospace;word-break:break-all}
h2{font-size:.78rem;text-transform:uppercase;letter-spacing:.09em;color:#8b8b94;
margin:2rem 0 .6rem}
.warn{border:1px solid #f5a52455;background:#f5a5241a;color:#f5c877;
padding:.7rem .9rem;border-radius:.5rem;margin:0 0 .6rem;font-size:.86rem}
pre{background:#15151b;border:1px solid #26262e;border-radius:.5rem;padding:.85rem;
overflow:auto;max-height:20rem;font-size:.78rem;margin:0}
code{background:#15151b;padding:.1rem .35rem;border-radius:.25rem;font-size:.85em}
</style></head><body><main>
<h1><span class="dot${state.running ? ' busy' : ''}"></span>Artisan Forge</h1>
<p class="sub">${state.running ? 'Publishing now' : 'Idle'} &middot; ${escape(s.mode)} mode</p>

${s.warnings.map((w) => `<div class="warn">${escape(w)}</div>`).join('')}

<h2>Published</h2>
<table>
${row('Total in ledger', s.published.exists ? String(s.published.total) : 'no ledger yet')}
${row('Live listings', String(s.published.live))}
${row('Dry runs', String(s.published.dryRun))}
${row('Last published', s.published.lastPublishedAt ?? '—')}
${row('Most recent title', s.published.lastTitle ?? '—')}
</table>

<h2>Schedule</h2>
<table>
${row('Runs daily at', `${s.publishAtUtc} UTC`)}
${row('Next run', s.nextRunAt)}
${row('Listings per run', String(s.listingsPerRun))}
${row('Mode', s.mode === 'live' ? 'LIVE — creates real listings' : 'dry run — nothing sent to Etsy')}
</table>

<h2>Storage</h2>
<table>
${row('Data directory', s.dataDir)}
${row('Resolved from', s.dataDirSource)}
${row('Volume attached', s.storage.platformMounted ? 'yes' : 'NO')}
${row('Writable', s.storage.writable ? 'yes' : 'NO')}
${row('Persistence', {
  confirmed: `confirmed across ${s.storage.boots} boots since ${s.storage.firstBootAt ?? '?'}`,
  unverified: 'unproven — redeploy once and check this again',
  ephemeral: 'EPHEMERAL — data from an earlier boot is gone',
  unwritable: 'UNWRITABLE',
}[s.storage.persistence])}
${row('Ledger', s.ledgerPath)}
</table>

${state.lastOutput.length > 0 ? `<h2>Last run output</h2><pre>${escape(state.lastOutput.slice(-120).join('\n'))}</pre>` : ''}

<h2>Endpoints</h2>
<table>
${row('GET /health', 'liveness probe')}
${row('GET /status', 'this page as JSON')}
${row('POST /run', s.manualTriggerEnabled ? 'trigger a batch (needs ?token=)' : 'disabled — set TRIGGER_TOKEN to enable')}
</table>
</main></body></html>`;
}

/** ─────────────────── Server ────────────────────────────────────────────── */

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const json = (code: number, body: unknown) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body, null, 2));
  };

  // Health must stay trivial and must not read the ledger: a health check that
  // touches the filesystem fails when the volume is briefly unavailable, and the
  // host then restarts a service that was fine.
  if (url.pathname === '/health') {
    json(200, { ok: true, running: state.running });
    return;
  }

  if (url.pathname === '/status') {
    json(200, statusPayload());
    return;
  }

  if (url.pathname === '/run' && req.method === 'POST') {
    if (!TRIGGER_TOKEN) {
      json(403, { ok: false, error: 'Manual triggering is disabled. Set TRIGGER_TOKEN to enable it.' });
      return;
    }
    if (url.searchParams.get('token') !== TRIGGER_TOKEN) {
      json(401, { ok: false, error: 'Invalid token.' });
      return;
    }
    if (!startRun('manual')) {
      json(409, { ok: false, error: 'A run is already in progress.' });
      return;
    }
    // 202: accepted and running. The caller polls /status rather than holding a
    // connection open for the length of the batch.
    json(202, { ok: true, message: 'Run started. Poll /status for progress.' });
    return;
  }

  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page());
    return;
  }

  json(404, { ok: false, error: `No route for ${url.pathname}` });
});

// 0.0.0.0, not localhost: a container-internal bind is unreachable from the
// host's proxy, which presents as "Application failed to respond".
/**
 * Bootstraps the token store from ETSY_REFRESH_TOKEN if no token file exists.
 *
 * Runs before the scheduler is armed so a scheduled run never starts against an
 * unauthorised store.
 */
async function seedTokens(): Promise<void> {
  if (!process.env.ENCRYPTION_KEY) return;
  try {
    const store = new FileTokenPersistence(TOKEN_FILE);
    const result = await store.seedFromEnv('etsy', process.env.ETSY_REFRESH_TOKEN);
    if (result === 'seeded') {
      console.log('[auth] seeded the Etsy token from ETSY_REFRESH_TOKEN');
    }
  } catch (err) {
    console.error(`[auth] could not seed the token: ${err instanceof Error ? err.message : String(err)}`);
  }
}

server.listen(PORT, '0.0.0.0', async () => {
  await seedTokens();
  const s = statusPayload();
  console.log(`Artisan Forge status server on :${PORT}`);
  console.log(`  mode          ${s.mode}`);
  console.log(`  data dir      ${s.dataDir}`);
  console.log(`  resolved from ${s.dataDirSource}`);
  console.log(`  persistence   ${s.storage.persistence} (boot ${s.storage.boots})`);
  console.log(`  published     ${s.published.exists ? s.published.total : 0} in ledger`);
  console.log(`  next run      ${s.nextRunAt}`);
  for (const w of s.warnings) console.log(`  WARNING       ${w}`);
  scheduleNext();
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    console.log(`${signal} received, closing.`);
    server.close(() => process.exit(0));
  });
}
