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

/**
 * A remaining setup action, as opposed to a fault.
 *
 * The distinction matters for how the page reads. On a first deploy, "no volume
 * attached" and "Etsy not authorised" are simply steps not yet done — rendering
 * them as three red warnings makes a correctly-functioning deployment look broken,
 * which is both discouraging and misleading about which items are urgent.
 *
 * Faults are separate: unwritable storage or storage proven ephemeral are things
 * that are actually wrong.
 */
interface SetupStep {
  id: string;
  label: string;
  done: boolean;
  /** Concrete action, not a restatement of the problem. */
  action?: string;
  /** Copy-pasteable command, where one exists. */
  command?: string;
  /** Blocks live publishing entirely. */
  blocking: boolean;
}

/** Etsy app credentials that must be present before authorisation can start. */
const missingEtsyCredentials = (
  ['ETSY_KEYSTRING', 'ETSY_SHARED_SECRET', 'ETSY_SHOP_ID'] as const
).filter((k) => !process.env[k]);

/**
 * The callback URL that has to be registered on the Etsy app, byte for byte.
 * Mirrors the default in packages/connectors/src/config.ts.
 */
const REDIRECT_URI =
  process.env.ETSY_REDIRECT_URI ?? 'http://127.0.0.1:4000/oauth/etsy/callback';

function buildSetup(): { steps: SetupStep[]; faults: string[] } {
  const faults: string[] = [];

  // Genuine faults, not pending steps.
  if (!storage.writable) {
    faults.push(
      `Cannot write to ${DATA_DIR}. On Railway this usually means the volume is ` +
      `mounted with an owner the container cannot write as. Nothing is being saved.`,
    );
  }
  if (storage.persistence === 'ephemeral') {
    faults.push(
      `Storage is ephemeral: data written by an earlier boot is gone. Do not publish ` +
      `live until this is resolved, or listings will be created twice.`,
    );
  }

  const steps: SetupStep[] = [
    {
      id: 'volume',
      label: 'Attach a persistent volume',
      done: storage.platformMounted,
      action: storage.onRailway
        ? `Right-click the service on the Railway canvas -> Attach Volume -> mount path ${DATA_DIR} -> Save -> Redeploy. ` +
          `Use ${DATA_DIR}, not /app: mounting over /app would replace the application itself.`
        : `Mount a persistent directory at ${DATA_DIR}, or set DATA_DIR to one.`,
      // Not blocking for dry runs, but publishing live without it means the ledger
      // vanishes on redeploy and every SKU republishes.
      blocking: false,
    },
    {
      id: 'persistence',
      label: 'Confirm the volume actually persists',
      done: storage.persistence === 'confirmed',
      action:
        storage.persistence === 'confirmed'
          ? undefined
          : 'Redeploy once, then reload this page. It should report "confirmed across 2 boots". ' +
            'If it still says first boot, the directory is not persisting.',
      blocking: false,
    },
    {
      // Authorising cannot even begin without these, so it is its own step. The
      // previous checklist jumped straight to "authorise Etsy", which fails with
      // a bare "missing ETSY_KEYSTRING" for anyone who has not registered an app.
      id: 'credentials',
      label: 'Add your Etsy app credentials',
      done: missingEtsyCredentials.length === 0,
      action:
        `Register an app at https://www.etsy.com/developers/register (self-serve, instant), ` +
        `then copy its Keystring and Shared secret from "Your Apps" into this service's ` +
        `variables. Still missing: ${missingEtsyCredentials.join(', ')}. ` +
        `ETSY_SHOP_ID is the numeric id of your shop.`,
      blocking: true,
    },
    {
      id: 'auth',
      label: 'Authorise Etsy',
      done: existsSync(TOKEN_FILE),
      action:
        `Open this service's shell on your host and run the command below. It prints a URL: ` +
        `approve it in your browser, then paste the address you land on back into the shell. ` +
        `The browser will show "site can't be reached" first — that is expected. ` +
        `The token is written straight to ${TOKEN_FILE}, so there is no ETSY_REFRESH_TOKEN ` +
        `to copy. Register ${REDIRECT_URI} as a callback URL on the Etsy app first.`,
      command: 'npm run auth etsy -- --manual',
      blocking: true,
    },
    {
      id: 'live',
      label: 'Switch off dry-run mode',
      done: !DRY_RUN,
      action:
        'Leave this until a dry run looks right. Then set DRY_RUN=false in the service ' +
        'variables to start creating real listings.',
      blocking: false,
    },
  ];

  return { steps, faults };
}

function statusPayload() {
  const ledger = readLedger();
  const { steps, faults } = buildSetup();
  const pending = steps.filter((s) => !s.done);

  return {
    ok: faults.length === 0,
    mode: DRY_RUN ? 'dry-run' : 'live',
    setupComplete: pending.length === 0,
    setupDone: steps.length - pending.length,
    setupTotal: steps.length,
    /** True when a scheduled live run would fail. */
    liveBlocked: !DRY_RUN && steps.some((s) => s.blocking && !s.done),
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
    setup: steps,
    faults,
  };
}

function page(): string {
  const s = statusPayload();
  const row = (k: string, v: string) =>
    `<tr><th>${escape(k)}</th><td>${escape(v)}</td></tr>`;

  // Severity drives the header light. Unfinished setup is amber and deliberately
  // not red: a fresh deploy legitimately starts with every step outstanding, and
  // colouring that as failure both alarms the operator and hides real faults.
  const severity = s.faults.length > 0 ? 'bad' : s.setupComplete ? 'ok' : 'todo';
  const headline = state.running
    ? 'Publishing now'
    : s.faults.length > 0
      ? 'Needs attention'
      : s.setupComplete
        ? 'Ready'
        : `Setup — ${s.setupDone} of ${s.setupTotal} done`;

  // Completed steps stay on the page rather than disappearing. Progress is the
  // point: a list that only shows what is broken never looks like it is working.
  const stepHtml = (st: (typeof s.setup)[number], i: number) => `
<li class="step${st.done ? ' done' : ''}">
<span class="mark">${st.done ? '&check;' : String(i + 1)}</span>
<div class="txt"><span class="lbl">${escape(st.label)}${
    !st.done && st.blocking ? ' <em>needed for live</em>' : ''
  }</span>${st.done || !st.action ? '' : `<p class="act">${escape(st.action)}</p>`}${
    st.done || !st.command ? '' : `<pre class="cmd">${escape(st.command)}</pre>`
  }</div></li>`;

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Artisan Forge — status</title>
<style>
:root{color-scheme:dark}
body{font-family:ui-sans-serif,system-ui,sans-serif;background:#0b0b0f;color:#e8e8ea;
margin:0;padding:2.5rem 1.25rem;line-height:1.55}
main{max-width:46rem;margin:0 auto}
h1{font-size:1.3rem;margin:0 0 .25rem;display:flex;align-items:center;gap:.55rem}
.dot{width:.6rem;height:.6rem;border-radius:50%;flex:0 0 auto}
.dot.ok{background:#34c759}.dot.todo{background:#f5a524}.dot.bad{background:#ff453a}
.dot.busy{animation:p 1.4s infinite}
@keyframes p{50%{opacity:.35}}
p.sub{color:#8b8b94;margin:0 0 1.75rem;font-size:.9rem}
table{width:100%;border-collapse:collapse;margin:0 0 1.5rem;font-size:.9rem}
th{text-align:left;color:#8b8b94;font-weight:500;padding:.45rem .75rem .45rem 0;
white-space:nowrap;vertical-align:top;width:12rem}
td{padding:.45rem 0;font-family:ui-monospace,monospace;word-break:break-all}
h2{font-size:.78rem;text-transform:uppercase;letter-spacing:.09em;color:#8b8b94;
margin:2rem 0 .6rem}
.fault{border:1px solid #ff453a55;background:#ff453a14;color:#ff9f97;
padding:.7rem .9rem;border-radius:.5rem;margin:0 0 .6rem;font-size:.86rem}
ol.steps{list-style:none;margin:0 0 1.5rem;padding:0}
li.step{display:flex;gap:.75rem;padding:.75rem .9rem;border:1px solid #26262e;
border-radius:.5rem;margin:0 0 .5rem;background:#111116}
li.step.done{padding:.5rem .9rem;opacity:.6}
.mark{flex:0 0 1.35rem;height:1.35rem;border-radius:50%;display:grid;
place-items:center;font-size:.72rem;background:#26262e;color:#8b8b94;margin-top:.15rem}
li.step.done .mark{background:#34c75926;color:#34c759}
.txt{min-width:0}
.lbl{font-size:.9rem;font-weight:500}
.lbl em{font-style:normal;font-size:.7rem;color:#f5a524;border:1px solid #f5a52455;
border-radius:.25rem;padding:.05rem .3rem;margin-left:.45rem;white-space:nowrap}
p.act{margin:.35rem 0 0;font-size:.84rem;color:#a9a9b3}
pre{background:#15151b;border:1px solid #26262e;border-radius:.5rem;padding:.85rem;
overflow:auto;max-height:20rem;font-size:.78rem;margin:0}
pre.cmd{margin:.55rem 0 0;background:#0b0b0f;padding:.55rem .65rem;font-size:.76rem;
color:#8fd3ff;white-space:pre-wrap;max-height:none}
</style></head><body><main>
<h1><span class="dot ${severity}${state.running ? ' busy' : ''}"></span>Artisan Forge</h1>
<p class="sub">${escape(headline)} &middot; ${s.mode === 'live' ? 'live' : 'dry-run'} mode</p>

${s.faults.map((f) => `<div class="fault">${escape(f)}</div>`).join('')}
${
  s.liveBlocked
    ? `<div class="fault">Live mode is on but Etsy is not authorised, so the next
scheduled run will fail. Finish step 3 below, or set DRY_RUN=true until you have.</div>`
    : ''
}
${
  s.setupComplete
    ? ''
    : `<h2>Setup — ${s.setupDone} of ${s.setupTotal} done</h2>
<ol class="steps">${s.setup.map(stepHtml).join('')}</ol>`
}

<h2>Published</h2>
<table>
${row('Total in ledger', s.published.exists ? String(s.published.total) : 'nothing yet')}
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
${row('Mode', s.mode === 'live' ? 'LIVE — creates real listings' : 'dry run — nothing is sent to Etsy')}
</table>

<h2>Storage</h2>
<table>
${row('Data directory', s.dataDir)}
${row('Resolved from', s.dataDirSource)}
${row('Volume attached', s.storage.platformMounted ? 'yes' : 'not yet')}
${row('Writable', s.storage.writable ? 'yes' : 'NO')}
${row('Persistence', {
  confirmed: `confirmed across ${s.storage.boots} boots since ${s.storage.firstBootAt ?? '?'}`,
  unverified: 'not yet proven — redeploy once, then reload this page',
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
  for (const f of s.faults) console.log(`  FAULT         ${f}`);
  for (const st of s.setup.filter((x) => !x.done)) {
    console.log(`  SETUP TODO    ${st.label}`);
  }
  scheduleNext();
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    console.log(`${signal} received, closing.`);
    server.close(() => process.exit(0));
  });
}
