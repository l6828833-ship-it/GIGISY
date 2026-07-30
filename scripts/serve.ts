/**
 * Status server, settings UI, and internal daily scheduler.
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
 *
 * ── Why this also serves a settings page ─────────────────────────────────────
 *
 * Configuration used to be host environment variables only, which made every
 * change a redeploy and left OAuth unreachable: you cannot click "allow" from a
 * variables panel. Authorising therefore needed shell access, a loopback listener
 * that could not receive the redirect from inside a container, and a token pasted
 * back by hand.
 *
 * Having a public URL removes all of that. The provider can redirect straight
 * back here, so connecting Etsy becomes a button. Credentials and model choices
 * are edited in the browser and stored encrypted on the volume beside the token.
 *
 * That surface holds live credentials, so it is gated by ADMIN_PASSWORD. The
 * password is read from the environment and never from the settings file, because
 * a credential that could be changed through the page it protects is not a
 * control. Absent a password the settings routes refuse to serve at all rather
 * than defaulting to open — a public URL with an unauthenticated key editor is
 * worse than no settings page.
 */

import { spawn } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import {
  CanvaClient,
  EtsyClient,
  FileTokenPersistence,
  SETTING_FIELDS,
  SettingsStore,
  describeSource,
  inspectStorage,
  loadConfig,
  validateSettings,
  verifyState,
  type DescribedField,
  type EnvLike,
  type SettingField,
} from '../packages/connectors/src/index.ts';

// Inspects and records a boot marker, so persistence is proven rather than
// inferred from environment variables. See packages/connectors/src/volume.ts.
const storage = inspectStorage();
const DATA_DIR = storage.dataDir;
const LEDGER = process.env.LEDGER_FILE ?? join(DATA_DIR, 'ledger.json');
const TOKEN_FILE = process.env.TOKEN_FILE ?? join(DATA_DIR, '.tokens.json');
const SETTINGS_FILE = process.env.SETTINGS_FILE ?? join(DATA_DIR, 'settings.json');

const PORT = Number(process.env.PORT ?? process.env.API_PORT ?? 3000);
/** When set, POST /run?token=… triggers a batch immediately. */
const TRIGGER_TOKEN = process.env.TRIGGER_TOKEN;

/**
 * Bootstrap credentials, environment-only by design.
 *
 * Neither can live in the settings file: the encryption key is what decrypts that
 * file, and the admin password guards the page that would edit it.
 */
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY?.trim() || undefined;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD?.trim() || undefined;

const SESSION_COOKIE = 'af_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** Providers that can be connected from the settings page. */
const PROVIDERS = ['etsy', 'canva'] as const;
type Provider = (typeof PROVIDERS)[number];
const isProvider = (v: string): v is Provider => (PROVIDERS as readonly string[]).includes(v);

/** ─────────────────── Settings ──────────────────────────────────────────── */

let settingsStore: SettingsStore | null = null;
let settingsFault: string | null = null;
try {
  settingsStore = new SettingsStore(SETTINGS_FILE, ENCRYPTION_KEY);
} catch (err) {
  settingsFault = err instanceof Error ? err.message : String(err);
}

/**
 * Host variables with the stored settings layered on top.
 *
 * Every consumer — the scheduler, the config loader, the publisher child — reads
 * through this rather than `process.env`, so a value typed into the browser takes
 * effect on the next run without a redeploy.
 *
 * A store that cannot be decrypted degrades to the environment rather than
 * throwing. The status page has to keep rendering in order to explain what went
 * wrong; a settings file that breaks the page that reports on it would be a trap.
 */
function envView(): EnvLike {
  if (!settingsStore) return process.env;
  try {
    const view = settingsStore.overlay();
    settingsFault = null;
    return view;
  } catch (err) {
    settingsFault = err instanceof Error ? err.message : String(err);
    return process.env;
  }
}

interface Runtime {
  listingsPerRun: number;
  dryRun: boolean;
  publishAt: string;
}

/**
 * Resolved at call time, never captured in a module constant.
 *
 * These used to be read once at import. That was invisible but wrong the moment
 * settings became editable: saving a new run time would update the file, report
 * success, and change nothing until the next deploy.
 */
function runtime(): Runtime {
  const env = envView();
  const perRun = Number(env.LISTINGS_PER_RUN ?? 15);
  return {
    listingsPerRun: Number.isInteger(perRun) && perRun > 0 ? perRun : 15,
    // Defaults to a dry run. Publishing to a live shop must be an explicit act,
    // never a consequence of an unset variable.
    dryRun: env.DRY_RUN !== 'false',
    publishAt: env.PUBLISH_AT_UTC ?? '14:00',
  };
}

function tokenStore(): FileTokenPersistence | null {
  if (!ENCRYPTION_KEY) return null;
  try {
    return new FileTokenPersistence(TOKEN_FILE, ENCRYPTION_KEY);
  } catch {
    return null;
  }
}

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
  const [hourRaw, minuteRaw] = runtime().publishAt.split(':');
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

  const { listingsPerRun, dryRun } = runtime();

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
    '--count', String(listingsPerRun),
    dryRun ? '--dry-run' : '--live',
  ];

  // The child reads credentials from its environment, so it is handed the merged
  // view. Without this, settings entered in the browser would be visible on the
  // status page and absent from the process that actually publishes.
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(envView())) {
    if (value !== undefined) childEnv[key] = value;
  }

  console.log(`[run] starting (${trigger}), ${listingsPerRun} listings, dryRun=${dryRun}`);
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv,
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

/**
 * Arms the daily timer, replacing any existing one.
 *
 * Re-armable because the run time is now editable: saving a new time has to move
 * the pending timer, or the change would not take effect until the next restart
 * and the status page would be showing a "next run" that no timer agrees with.
 */
let scheduleTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleNext(): void {
  if (scheduleTimer) clearTimeout(scheduleTimer);
  const target = nextRunAt();
  const delay = target.getTime() - Date.now();
  console.log(`[schedule] next run at ${target.toISOString()} (in ${(delay / 3600000).toFixed(1)}h)`);
  scheduleTimer = setTimeout(() => {
    startRun('schedule');
    // Re-arm regardless of outcome; a failed batch must not stop tomorrow's.
    scheduleNext();
  }, delay);
}

/** ─────────────────── Sessions ──────────────────────────────────────────── */

/**
 * Signed session cookie.
 *
 * HMAC over an expiry, keyed by ENCRYPTION_KEY. No server-side session table:
 * there is one user and one process, and a restart invalidating every session
 * would be a downgrade, not a safety feature.
 *
 * The cookie carries no identity because there is nothing to distinguish — the
 * only claim being made is "presented the admin password before this timestamp".
 */
function issueSession(): string {
  const body = Buffer.from(JSON.stringify({ exp: Date.now() + SESSION_TTL_MS })).toString(
    'base64url',
  );
  const sig = createHmac('sha256', ENCRYPTION_KEY ?? '').update(body).digest('base64url');
  return `${body}.${sig}`;
}

function sessionValid(raw: string | undefined): boolean {
  if (!raw || !ENCRYPTION_KEY) return false;
  const [body, sig] = raw.split('.');
  if (!body || !sig) return false;

  const expected = createHmac('sha256', ENCRYPTION_KEY).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;

  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString()) as { exp?: number };
    return typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
}

const authed = (req: IncomingMessage): boolean =>
  sessionValid(readCookie(req, SESSION_COOKIE));

/** Constant-time password comparison, length included. */
function passwordMatches(supplied: string): boolean {
  if (!ADMIN_PASSWORD) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(ADMIN_PASSWORD);
  if (a.length !== b.length) {
    // Still burn a comparison so the reject path does not time differently for a
    // wrong-length guess than for a wrong-content one.
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

/** ─────────────────── Public origin ─────────────────────────────────────── */

/**
 * The externally reachable origin, used to build OAuth redirect URIs.
 *
 * Derived from the request by default, because that is the address the operator
 * actually reached this page on, and therefore the one their browser will be
 * redirected back to. Behind Railway's proxy the socket is plain HTTP, so the
 * forwarded-proto header is what distinguishes https from http; getting that
 * wrong produces a redirect URI that does not match the one registered with the
 * provider, and the token exchange is refused with no useful explanation.
 */
function publicOrigin(req: IncomingMessage): string {
  const override = process.env.PUBLIC_URL?.trim();
  if (override) return override.replace(/\/+$/, '');

  const first = (value: string | string[] | undefined): string | undefined =>
    (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim() || undefined;

  const proto = first(req.headers['x-forwarded-proto']) ?? 'http';
  const host =
    first(req.headers['x-forwarded-host']) ??
    process.env.RAILWAY_PUBLIC_DOMAIN?.trim() ??
    req.headers.host ??
    `localhost:${PORT}`;
  return `${proto}://${host}`;
}

const callbackUrl = (req: IncomingMessage, provider: Provider): string =>
  `${publicOrigin(req)}/oauth/${provider}/callback`;

/** ─────────────────── Request bodies ────────────────────────────────────── */

/**
 * Reads a form-encoded body, capped.
 *
 * The cap is not about this form's size but about an unauthenticated POST being
 * able to grow the heap: without it, a request that never ends is a memory leak
 * with a trivial trigger.
 */
async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const MAX_BYTES = 64 * 1024;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BYTES) throw new Error('Request body too large.');
    chunks.push(buf);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

/** ─────────────────── Presentation ──────────────────────────────────────── */

const escape = (s: string): string =>
  s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

const STYLE = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{font-family:ui-sans-serif,system-ui,sans-serif;background:#0b0b0f;color:#e8e8ea;
margin:0;padding:2.5rem 1.25rem;line-height:1.55}
main{max-width:46rem;margin:0 auto}
h1{font-size:1.3rem;margin:0 0 .25rem;display:flex;align-items:center;gap:.55rem}
.dot{width:.6rem;height:.6rem;border-radius:50%;flex:0 0 auto}
.dot.ok{background:#34c759}.dot.todo{background:#f5a524}.dot.bad{background:#ff453a}
.dot.busy{animation:p 1.4s infinite}
@keyframes p{50%{opacity:.35}}
p.sub{color:#8b8b94;margin:0 0 1.25rem;font-size:.9rem}
nav{display:flex;gap:.5rem;margin:0 0 1.75rem;flex-wrap:wrap}
nav a,nav button{font:inherit;font-size:.82rem;color:#c8c8ce;text-decoration:none;
background:#15151b;border:1px solid #26262e;border-radius:.4rem;padding:.3rem .7rem;cursor:pointer}
nav a.on{background:#26262e;color:#fff}
nav a:hover,nav button:hover{border-color:#3a3a45}
table{width:100%;border-collapse:collapse;margin:0 0 1.5rem;font-size:.9rem}
th{text-align:left;color:#8b8b94;font-weight:500;padding:.45rem .75rem .45rem 0;
white-space:nowrap;vertical-align:top;width:12rem}
td{padding:.45rem 0;font-family:ui-monospace,monospace;word-break:break-all}
h2{font-size:.78rem;text-transform:uppercase;letter-spacing:.09em;color:#8b8b94;
margin:2rem 0 .6rem}
.fault{border:1px solid #ff453a55;background:#ff453a14;color:#ff9f97;
padding:.7rem .9rem;border-radius:.5rem;margin:0 0 .6rem;font-size:.86rem}
.good{border:1px solid #34c75955;background:#34c75914;color:#8fe3a6;
padding:.7rem .9rem;border-radius:.5rem;margin:0 0 .6rem;font-size:.86rem}
.note{border:1px solid #26262e;background:#15151b;color:#a9a9b3;
padding:.7rem .9rem;border-radius:.5rem;margin:0 0 1rem;font-size:.84rem}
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
fieldset{border:1px solid #26262e;border-radius:.6rem;margin:0 0 1.25rem;padding:1rem 1.1rem}
legend{font-size:.78rem;text-transform:uppercase;letter-spacing:.09em;color:#8b8b94;padding:0 .4rem}
.field{margin:0 0 1rem}
.field:last-child{margin-bottom:0}
.field label{display:block;font-size:.85rem;font-weight:500;margin:0 0 .3rem}
.field input[type=text],.field input[type=password],.field input[type=number],
.field input[type=time],.field select{width:100%;font:inherit;font-size:.85rem;
background:#0b0b0f;color:#e8e8ea;border:1px solid #26262e;border-radius:.4rem;padding:.45rem .6rem}
.field input:focus,.field select:focus{outline:none;border-color:#4a7dff}
.field .help{font-size:.78rem;color:#8b8b94;margin:.3rem 0 0}
.field .err{font-size:.78rem;color:#ff9f97;margin:.3rem 0 0}
.field .cur{font-size:.76rem;color:#8b8b94;margin:.3rem 0 0;font-family:ui-monospace,monospace}
.src{font-size:.68rem;text-transform:uppercase;letter-spacing:.06em;color:#6e6e78;
border:1px solid #26262e;border-radius:.25rem;padding:.05rem .3rem;margin-left:.4rem}
.row{display:flex;align-items:center;gap:.5rem}
.row input[type=checkbox]{width:1rem;height:1rem;accent-color:#4a7dff}
button.primary{font:inherit;font-size:.88rem;font-weight:500;background:#4a7dff;color:#fff;
border:0;border-radius:.45rem;padding:.55rem 1.1rem;cursor:pointer}
button.primary:hover{background:#3d6ae8}
button.danger{font:inherit;font-size:.8rem;background:#15151b;color:#ff9f97;
border:1px solid #ff453a44;border-radius:.4rem;padding:.35rem .8rem;cursor:pointer}
a.connect{display:inline-block;font-size:.88rem;font-weight:500;background:#f56400;color:#fff;
text-decoration:none;border-radius:.45rem;padding:.55rem 1.1rem}
a.connect:hover{background:#dd5a00}
a.connect.muted{background:#26262e;color:#8b8b94;pointer-events:none}
.conn{display:flex;align-items:center;justify-content:space-between;gap:1rem;
padding:.85rem .9rem;border:1px solid #26262e;border-radius:.5rem;margin:0 0 .6rem;
background:#111116;flex-wrap:wrap}
.conn .who{font-size:.9rem;font-weight:500}
.conn .st{font-size:.8rem;color:#8b8b94;margin:.15rem 0 0}
.conn .st.yes{color:#8fe3a6}
`;

const shell = (title: string, nav: string, body: string): string =>
  `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title><style>${STYLE}</style></head><body><main>
${nav}${body}
</main></body></html>`;

const navBar = (current: 'status' | 'settings'): string => `<nav>
<a href="/" class="${current === 'status' ? 'on' : ''}">Status</a>
<a href="/settings" class="${current === 'settings' ? 'on' : ''}">Settings</a>
</nav>`;

/**
 * A remaining setup action, as opposed to a fault.
 *
 * The distinction matters for how the page reads. On a first deploy, "no volume
 * attached" and "Etsy not authorised" are simply steps not yet done — rendering
 * them as red warnings makes a correctly-functioning deployment look broken,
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

function buildSetup(): { steps: SetupStep[]; faults: string[] } {
  const faults: string[] = [];
  const env = envView();
  const { dryRun } = runtime();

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
  if (settingsFault) faults.push(settingsFault);

  const missingEtsy = (['ETSY_KEYSTRING', 'ETSY_SHARED_SECRET', 'ETSY_SHOP_ID'] as const).filter(
    (k) => !env[k]?.trim(),
  );

  const steps: SetupStep[] = [
    {
      // First because everything else depends on it: without a key there is no
      // token store and no settings store, so the page cannot even hold a value.
      id: 'encryption',
      label: 'Set an encryption key',
      done: Boolean(ENCRYPTION_KEY && ENCRYPTION_KEY.length >= 16),
      action:
        'Add ENCRYPTION_KEY to this service\'s variables. It encrypts the stored Etsy token ' +
        'and API keys. Generate one and keep it — changing it later makes everything already ' +
        'stored unreadable.',
      command: 'openssl rand -hex 32',
      blocking: true,
    },
    {
      id: 'admin',
      label: 'Set an admin password',
      done: Boolean(ADMIN_PASSWORD),
      action:
        'Add ADMIN_PASSWORD to this service\'s variables, then reload. The settings page ' +
        'holds live API keys, so it will not open without one. It is read from the ' +
        'environment only, never from the settings file it protects.',
      blocking: false,
    },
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
      // Authorising cannot even begin without these, so it is its own step. A
      // checklist that jumped straight to "connect Etsy" fails with a bare
      // "missing ETSY_KEYSTRING" for anyone who has not registered an app.
      id: 'credentials',
      label: 'Add your Etsy app credentials',
      done: missingEtsy.length === 0,
      action:
        `Register an app at https://www.etsy.com/developers/register (self-serve, instant), ` +
        `then enter its Keystring and Shared secret on the Settings page. ` +
        `Still missing: ${missingEtsy.join(', ')}.`,
      blocking: true,
    },
    {
      id: 'auth',
      label: 'Connect your Etsy shop',
      done: existsSync(TOKEN_FILE),
      action:
        'Open Settings and press "Connect with Etsy". You will approve access on Etsy and be ' +
        'returned here. The callback URL shown on that page has to be registered on your Etsy ' +
        'app first, character for character.',
      blocking: true,
    },
    {
      id: 'live',
      label: 'Switch off dry-run mode',
      done: !dryRun,
      action:
        'Leave this until a dry run looks right. Then turn off Dry run on the Settings page ' +
        'to start creating real listings.',
      blocking: false,
    },
  ];

  return { steps, faults };
}

function statusPayload(origin?: string) {
  const ledger = readLedger();
  const { steps, faults } = buildSetup();
  const pending = steps.filter((s) => !s.done);
  const { listingsPerRun, dryRun, publishAt } = runtime();

  return {
    ok: faults.length === 0,
    mode: dryRun ? 'dry-run' : 'live',
    setupComplete: pending.length === 0,
    setupDone: steps.length - pending.length,
    setupTotal: steps.length,
    /** True when a scheduled live run would fail. */
    liveBlocked: !dryRun && steps.some((s) => s.blocking && !s.done),
    listingsPerRun,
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
    settingsPath: SETTINGS_FILE,
    adminEnabled: Boolean(ADMIN_PASSWORD),
    connections: (tokenStore()?.status() ?? []).map((s) => ({
      connector: s.connector,
      expiresAt: s.expiresAt,
      expired: s.expired,
      scope: s.scope,
    })),
    etsyCallbackUrl: origin ? `${origin}/oauth/etsy/callback` : null,
    published: ledger,
    nextRunAt: nextRunAt().toISOString(),
    publishAtUtc: publishAt,
    currentRun: state,
    manualTriggerEnabled: !!TRIGGER_TOKEN,
    setup: steps,
    faults,
  };
}

/** ─────────────────── Status page ───────────────────────────────────────── */

function statusPage(req: IncomingMessage): string {
  const s = statusPayload(publicOrigin(req));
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
  const stepHtml = (st: SetupStep, i: number) => `
<li class="step${st.done ? ' done' : ''}">
<span class="mark">${st.done ? '&check;' : String(i + 1)}</span>
<div class="txt"><span class="lbl">${escape(st.label)}${
    !st.done && st.blocking ? ' <em>needed for live</em>' : ''
  }</span>${st.done || !st.action ? '' : `<p class="act">${escape(st.action)}</p>`}${
    st.done || !st.command ? '' : `<pre class="cmd">${escape(st.command)}</pre>`
  }</div></li>`;

  const body = `
<h1><span class="dot ${severity}${state.running ? ' busy' : ''}"></span>Artisan Forge</h1>
<p class="sub">${escape(headline)} &middot; ${s.mode === 'live' ? 'live' : 'dry-run'} mode</p>
${navBar('status')}
${s.faults.map((f) => `<div class="fault">${escape(f)}</div>`).join('')}
${
  s.liveBlocked
    ? `<div class="fault">Live mode is on but setup is incomplete, so the next scheduled
run will fail. Finish the blocking steps below, or turn Dry run back on.</div>`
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
${row('Settings', s.settingsPath)}
</table>

${state.lastOutput.length > 0 ? `<h2>Last run output</h2><pre>${escape(state.lastOutput.slice(-120).join('\n'))}</pre>` : ''}

<h2>Endpoints</h2>
<table>
${row('GET /health', 'liveness probe')}
${row('GET /status', 'this page as JSON')}
${row('GET /settings', s.adminEnabled ? 'credentials and schedule' : 'locked — set ADMIN_PASSWORD')}
${row('POST /run', s.manualTriggerEnabled ? 'trigger a batch (needs ?token=)' : 'disabled — set TRIGGER_TOKEN to enable')}
</table>`;

  return shell('Artisan Forge — status', '', body);
}

/** ─────────────────── Login page ────────────────────────────────────────── */

function loginPage(error?: string): string {
  const body = `
<h1><span class="dot todo"></span>Artisan Forge</h1>
<p class="sub">Settings are protected</p>
${navBar('settings')}
${error ? `<div class="fault">${escape(error)}</div>` : ''}
<form method="POST" action="/login">
<fieldset><legend>Sign in</legend>
<div class="field">
<label for="password">Admin password</label>
<input type="password" id="password" name="password" autocomplete="current-password" autofocus>
<p class="help">The value of ADMIN_PASSWORD in this service's variables.</p>
</div>
</fieldset>
<button class="primary" type="submit">Sign in</button>
</form>`;
  return shell('Artisan Forge — sign in', '', body);
}

/** Shown when ADMIN_PASSWORD is absent: the page refuses rather than opening. */
function lockedPage(): string {
  const body = `
<h1><span class="dot bad"></span>Artisan Forge</h1>
<p class="sub">Settings are unavailable</p>
${navBar('settings')}
<div class="fault">No ADMIN_PASSWORD is set, so this page will not open.</div>
<div class="note">This page edits live API keys and can connect your Etsy shop. On a public
URL that has to be behind a password, and defaulting to open would be worse than
having no settings page at all.
<br><br>
Add <strong>ADMIN_PASSWORD</strong> to this service's variables and redeploy. Also set
<strong>ENCRYPTION_KEY</strong> if you have not already — it is what encrypts anything you
save here.</div>
<pre class="cmd">openssl rand -hex 32   # a fine source for either value</pre>`;
  return shell('Artisan Forge — locked', '', body);
}

/** ─────────────────── Settings page ─────────────────────────────────────── */

interface SettingsView {
  errors?: Record<string, string>;
  saved?: boolean;
  connected?: string;
  disconnected?: string;
  oauthError?: string;
}

function fieldHtml(described: DescribedField, error?: string): string {
  const { field, display, present, source } = described;
  const id = `f_${field.key}`;
  const tag = source === 'environment' ? '<span class="src">from variable</span>' : '';
  const help = field.help ? `<p class="help">${escape(field.help)}</p>` : '';
  const err = error ? `<p class="err">${escape(error)}</p>` : '';
  const label = `<label for="${id}">${escape(field.label)}${tag}</label>`;

  if (field.secret) {
    // Never re-rendered into the form. An empty submission means "leave it
    // alone", so the only way to remove a stored secret is the explicit clear
    // box — which also stops a browser autofilling a blank over a working key.
    return `<div class="field">${label}
<input type="password" id="${id}" name="${field.key}" autocomplete="new-password"
placeholder="${present ? 'unchanged' : escape(field.placeholder ?? '')}">
${present ? `<p class="cur">stored: ${escape(display)}</p>
<label class="row" style="font-weight:400;margin-top:.4rem">
<input type="checkbox" name="clear_${field.key}" value="1"> <span>remove this value</span></label>` : ''}
${help}${err}</div>`;
  }

  if (field.kind === 'select') {
    const options = (field.options ?? [])
      .map((o) => `<option value="${escape(o)}"${o === display ? ' selected' : ''}>${escape(o)}</option>`)
      .join('');
    return `<div class="field">${label}<select id="${id}" name="${field.key}">${options}</select>${help}${err}</div>`;
  }

  if (field.kind === 'boolean') {
    const on = display !== 'false';
    // The hidden input carries the "off" value, because an unchecked box is not
    // submitted at all. The parser takes the last occurrence, so a checked box
    // overrides it and an unchecked one leaves "false" standing.
    return `<div class="field">${label}
<input type="hidden" name="${field.key}" value="false">
<label class="row" style="font-weight:400">
<input type="checkbox" name="${field.key}" value="true"${on ? ' checked' : ''}>
<span>${on ? 'On — nothing is sent to Etsy' : 'Off — listings are created for real'}</span></label>
${help}${err}</div>`;
  }

  const type = field.kind === 'number' ? 'number' : field.kind === 'time' ? 'time' : 'text';
  const extra = field.kind === 'number' ? ' min="1" step="1"' : '';
  return `<div class="field">${label}
<input type="${type}" id="${id}" name="${field.key}" value="${escape(display)}"${extra}
placeholder="${escape(field.placeholder ?? '')}">${help}${err}</div>`;
}

function settingsPage(req: IncomingMessage, view: SettingsView = {}): string {
  const origin = publicOrigin(req);
  const env = envView();
  const described = settingsStore?.describe() ?? [];
  const byGroup = (group: SettingField['group']) =>
    described.filter((d) => d.field.group === group);

  const tokens = tokenStore()?.status() ?? [];
  const connection = (provider: Provider) => tokens.find((t) => t.connector === provider);

  const etsyReady = (['ETSY_KEYSTRING', 'ETSY_SHARED_SECRET'] as const).every((k) =>
    env[k]?.trim(),
  );
  const canvaReady = (['CANVA_CLIENT_ID', 'CANVA_CLIENT_SECRET'] as const).every((k) =>
    env[k]?.trim(),
  );

  const connectionRow = (provider: Provider, ready: boolean, blocker: string) => {
    const t = connection(provider);
    const status = t
      ? `<p class="st yes">Connected. Token ${t.expired ? 'expired — refreshes on next use' : `valid until ${t.expiresAt}`}</p>`
      : `<p class="st">${ready ? 'Not connected.' : escape(blocker)}</p>`;
    return `<div class="conn">
<div><div class="who">${provider === 'etsy' ? 'Etsy' : 'Canva'}</div>${status}</div>
<div class="row">
<a class="connect${ready ? '' : ' muted'}" href="/connect/${provider}">${t ? 'Reconnect' : `Connect with ${provider === 'etsy' ? 'Etsy' : 'Canva'}`}</a>
${t ? `<form method="POST" action="/disconnect/${provider}" style="margin:0"><button class="danger" type="submit">Disconnect</button></form>` : ''}
</div></div>`;
  };

  const section = (title: string, group: SettingField['group']) => `
<fieldset><legend>${escape(title)}</legend>
${byGroup(group).map((d) => fieldHtml(d, view.errors?.[d.field.key])).join('')}
</fieldset>`;

  const body = `
<h1><span class="dot ${settingsFault ? 'bad' : 'ok'}"></span>Settings</h1>
<p class="sub">Stored encrypted at ${escape(SETTINGS_FILE)}</p>
${navBar('settings')}

${settingsFault ? `<div class="fault">${escape(settingsFault)}</div>` : ''}
${view.saved ? '<div class="good">Settings saved. They take effect on the next run.</div>' : ''}
${view.connected ? `<div class="good">${escape(view.connected)} connected.</div>` : ''}
${view.disconnected ? `<div class="good">${escape(view.disconnected)} disconnected. The stored token was deleted.</div>` : ''}
${view.oauthError ? `<div class="fault">${escape(view.oauthError)}</div>` : ''}
${
  view.errors && Object.keys(view.errors).length > 0
    ? '<div class="fault">Nothing was saved — some values need correcting below.</div>'
    : ''
}

<h2>Connections</h2>
${connectionRow('etsy', etsyReady, 'Enter the Keystring and Shared secret below first, and save.')}
${connectionRow('canva', canvaReady, 'Optional. Enter a Canva client ID and secret below to enable.')}
<div class="note">Register this exact callback URL on your Etsy app, under
<em>Your Apps</em>, before pressing Connect:
<pre class="cmd">${escape(origin)}/oauth/etsy/callback</pre>
Etsy compares it character for character. If it does not match, the exchange is
refused after you approve, which looks like the button is broken.</div>

<form method="POST" action="/settings">
${section('Etsy', 'etsy')}
${section('AI models', 'ai')}
${section('Publishing', 'publishing')}
${section('Canva (optional)', 'canva')}
<button class="primary" type="submit">Save settings</button>
</form>

<h2>Session</h2>
<form method="POST" action="/logout"><button class="danger" type="submit">Sign out</button></form>`;

  return shell('Artisan Forge — settings', '', body);
}

/** ─────────────────── Server ────────────────────────────────────────────── */

const server = createServer((req, res) => {
  void handle(req, res).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[http] ${req.method} ${req.url} failed: ${message}`);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      res.end();
    }
  });
});

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  const json = (code: number, body: unknown) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body, null, 2));
  };
  const html = (code: number, body: string) => {
    res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  };
  const redirect = (to: string, cookie?: string) => {
    const headers: Record<string, string> = { Location: to };
    if (cookie) headers['Set-Cookie'] = cookie;
    // 303 rather than 302: after a POST this forces the browser to follow with
    // GET, so a refresh on the settings page does not re-submit the form.
    res.writeHead(303, headers);
    res.end();
  };

  // Health must stay trivial and must not read the ledger: a health check that
  // touches the filesystem fails when the volume is briefly unavailable, and the
  // host then restarts a service that was fine.
  if (path === '/health') {
    json(200, { ok: true, running: state.running });
    return;
  }

  if (path === '/status') {
    json(200, statusPayload(publicOrigin(req)));
    return;
  }

  if (path === '/') {
    html(200, statusPage(req));
    return;
  }

  /** ── Session ── */

  if (path === '/login') {
    if (!ADMIN_PASSWORD) {
      html(200, lockedPage());
      return;
    }
    if (req.method === 'POST') {
      const form = await readForm(req);
      if (!passwordMatches(form.get('password') ?? '')) {
        // Deliberately not distinguishing "no password supplied" from "wrong
        // password": both are the same fact to anyone guessing.
        html(401, loginPage('That password was not correct.'));
        return;
      }
      const secure = publicOrigin(req).startsWith('https:') ? '; Secure' : '';
      redirect(
        '/settings',
        `${SESSION_COOKIE}=${issueSession()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
      );
      return;
    }
    html(200, authed(req) ? settingsPage(req) : loginPage());
    return;
  }

  if (path === '/logout') {
    redirect('/', `${SESSION_COOKIE}=; Path=/; HttpOnly; Max-Age=0`);
    return;
  }

  /** ── OAuth callbacks: no session required, the signed state is the proof ── */

  const callbackMatch = /^\/oauth\/([a-z]+)\/callback$/.exec(path);
  if (callbackMatch) {
    const provider = callbackMatch[1]!;
    if (!isProvider(provider)) {
      json(404, { ok: false, error: `Unknown provider "${provider}".` });
      return;
    }
    await handleCallback(req, res, provider, url, redirect);
    return;
  }

  /** ── Everything past here edits credentials, so it needs a session ── */

  const guard = (): boolean => {
    if (!ADMIN_PASSWORD) {
      html(200, lockedPage());
      return false;
    }
    if (!authed(req)) {
      html(401, loginPage());
      return false;
    }
    return true;
  };

  if (path === '/settings') {
    if (!guard()) return;
    if (req.method === 'POST') {
      await saveSettings(req, res, redirect, html);
      return;
    }
    const flash: SettingsView = {
      saved: url.searchParams.get('saved') === '1',
      connected: url.searchParams.get('connected') ?? undefined,
      disconnected: url.searchParams.get('disconnected') ?? undefined,
      oauthError: url.searchParams.get('error') ?? undefined,
    };
    html(200, settingsPage(req, flash));
    return;
  }

  const connectMatch = /^\/connect\/([a-z]+)$/.exec(path);
  if (connectMatch) {
    if (!guard()) return;
    const provider = connectMatch[1]!;
    if (!isProvider(provider)) {
      json(404, { ok: false, error: `Unknown provider "${provider}".` });
      return;
    }
    startConnect(req, provider, redirect);
    return;
  }

  const disconnectMatch = /^\/disconnect\/([a-z]+)$/.exec(path);
  if (disconnectMatch && req.method === 'POST') {
    if (!guard()) return;
    const provider = disconnectMatch[1]!;
    if (!isProvider(provider)) {
      json(404, { ok: false, error: `Unknown provider "${provider}".` });
      return;
    }
    const store = tokenStore();
    if (store) await store.clear(provider);
    redirect(`/settings?disconnected=${provider}`);
    return;
  }

  if (path === '/run' && req.method === 'POST') {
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

  json(404, { ok: false, error: `No route for ${path}` });
}

/** ─────────────────── Settings save ─────────────────────────────────────── */

async function saveSettings(
  req: IncomingMessage,
  res: ServerResponse,
  redirect: (to: string) => void,
  html: (code: number, body: string) => void,
): Promise<void> {
  if (!settingsStore) {
    html(200, lockedPage());
    return;
  }

  const form = await readForm(req);
  const patch: Record<string, string | undefined> = {};

  for (const field of SETTING_FIELDS) {
    if (field.secret) {
      // An explicit clear box is the only way to remove a secret. Treating an
      // empty field as "delete" would let a browser that autofilled nothing wipe
      // a working credential on any unrelated save.
      if (form.get(`clear_${field.key}`) === '1') {
        patch[field.key] = '';
        continue;
      }
      const supplied = form.get(field.key)?.trim();
      if (supplied) patch[field.key] = supplied;
      continue;
    }
    // Last occurrence wins, which is what makes the hidden-input pattern for
    // checkboxes work: an unchecked box submits only the hidden "false".
    const all = form.getAll(field.key);
    if (all.length > 0) patch[field.key] = all[all.length - 1];
  }

  const errors = validateSettings(patch);
  if (Object.keys(errors).length > 0) {
    // Nothing is written on a validation failure. A partial save would leave the
    // service in a state that matches neither what was there before nor what was
    // asked for.
    html(400, settingsPage(req, { errors }));
    return;
  }

  settingsStore.save(patch);
  // The run time may have moved, so the pending timer is replaced rather than
  // left pointing at the old one.
  scheduleNext();
  redirect('/settings?saved=1');
}

/** ─────────────────── OAuth ─────────────────────────────────────────────── */

/**
 * Builds the provider's consent URL and redirects to it.
 *
 * The redirect URI is derived from the request rather than from configuration, so
 * it is by construction the origin the operator is already on. The PKCE verifier
 * travels inside the signed state, which is what makes this work across two
 * separate requests without any server-side session storage.
 */
function startConnect(
  req: IncomingMessage,
  provider: Provider,
  redirect: (to: string) => void,
): void {
  const store = tokenStore();
  if (!store || !ENCRYPTION_KEY) {
    redirect('/settings?error=' + encodeURIComponent('ENCRYPTION_KEY must be set before connecting.'));
    return;
  }

  try {
    const config = loadConfig({
      ...envView(),
      [provider === 'etsy' ? 'ETSY_REDIRECT_URI' : 'CANVA_REDIRECT_URI']: callbackUrl(req, provider),
    });
    const client =
      provider === 'etsy' ? new EtsyClient(config, store) : new CanvaClient(config, store);
    const { url } = client.buildAuthorizationUrl(ENCRYPTION_KEY);
    redirect(url);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    redirect(`/settings?error=${encodeURIComponent(message)}`);
  }
}

async function handleCallback(
  req: IncomingMessage,
  res: ServerResponse,
  provider: Provider,
  url: URL,
  redirect: (to: string) => void,
): Promise<void> {
  const fail = (message: string) => redirect(`/settings?error=${encodeURIComponent(message)}`);

  const providerError = url.searchParams.get('error');
  if (providerError) {
    const description = url.searchParams.get('error_description') ?? '';
    fail(`${provider}: ${providerError}. ${description}`.trim());
    return;
  }

  const code = url.searchParams.get('code');
  const rawState = url.searchParams.get('state');
  if (!code || !rawState) {
    fail('The provider returned no code. Nothing was changed.');
    return;
  }

  const store = tokenStore();
  if (!store || !ENCRYPTION_KEY) {
    fail('ENCRYPTION_KEY is not set, so the token cannot be stored.');
    return;
  }

  try {
    // Verifying the state is what makes this route safe to leave unauthenticated:
    // it proves the callback belongs to a request this process signed, so an
    // attacker cannot get their own code exchanged into our token store.
    const payload = verifyState<{ connector: string; codeVerifier: string }>(
      rawState,
      ENCRYPTION_KEY,
    );
    if (payload.connector !== provider) {
      fail(`State was issued for "${payload.connector}", not "${provider}".`);
      return;
    }

    // The exchange must present the same redirect_uri as the authorisation
    // request, so it is rebuilt the same way rather than read from settings.
    const config = loadConfig({
      ...envView(),
      [provider === 'etsy' ? 'ETSY_REDIRECT_URI' : 'CANVA_REDIRECT_URI']: callbackUrl(req, provider),
    });
    const client =
      provider === 'etsy' ? new EtsyClient(config, store) : new CanvaClient(config, store);

    await client.completeAuthorization(code, payload.codeVerifier);
    console.log(`[auth] ${provider} connected, token written to ${TOKEN_FILE}`);
    redirect(`/settings?connected=${provider}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[auth] ${provider} callback failed: ${message}`);
    fail(`${provider}: ${message}`);
  }
}

/** ─────────────────── Boot ──────────────────────────────────────────────── */

/**
 * Bootstraps the token store from ETSY_REFRESH_TOKEN if no token file exists.
 *
 * Runs before the scheduler is armed so a scheduled run never starts against an
 * unauthorised store. Now a fallback rather than the main path: connecting from
 * the settings page writes the token here directly.
 */
async function seedTokens(): Promise<void> {
  const store = tokenStore();
  if (!store) return;
  try {
    const result = await store.seedFromEnv('etsy', process.env.ETSY_REFRESH_TOKEN);
    if (result === 'seeded') {
      console.log('[auth] seeded the Etsy token from ETSY_REFRESH_TOKEN');
    }
  } catch (err) {
    console.error(`[auth] could not seed the token: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// 0.0.0.0, not localhost: a container-internal bind is unreachable from the
// host's proxy, which presents as "Application failed to respond".
server.listen(PORT, '0.0.0.0', async () => {
  await seedTokens();
  const s = statusPayload();
  console.log(`Artisan Forge on :${PORT}`);
  console.log(`  mode          ${s.mode}`);
  console.log(`  data dir      ${s.dataDir}`);
  console.log(`  resolved from ${s.dataDirSource}`);
  console.log(`  persistence   ${s.storage.persistence} (boot ${s.storage.boots})`);
  console.log(`  settings      ${SETTINGS_FILE}`);
  console.log(`  admin page    ${ADMIN_PASSWORD ? 'enabled' : 'LOCKED (set ADMIN_PASSWORD)'}`);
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
