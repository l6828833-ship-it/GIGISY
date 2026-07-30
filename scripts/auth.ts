#!/usr/bin/env node
/**
 * One-shot OAuth authorisation for the lean workflow.
 *
 *   npm run auth etsy
 *   npm run auth canva
 *   npm run auth -- --status
 *
 * This is what lets you delete the `api` and `worker` services entirely.
 *
 * The provider redirect has to land somewhere, which is why authorising used to
 * mean running the Fastify API — and therefore a database, since that was the
 * only persistent token store. Both requirements are removed here: a one-shot
 * loopback listener on `node:http` catches the redirect, and the token is written
 * to an encrypted file.
 *
 * The listener closes as soon as it has the code. It is not a server you run; it
 * exists for the few seconds between clicking "allow" and the token landing on
 * disk.
 *
 * That loopback trick only works when the browser and this process share a
 * machine. Run this inside a deployed container and the provider sends the
 * operator's browser to 127.0.0.1 — their laptop, not the container — so the
 * callback never arrives. When a container is detected the flow switches to
 * pasting the redirect URL back by hand, which needs no inbound connectivity.
 * Force either behaviour with --manual or --listen.
 */

import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline/promises';
import {
  CanvaClient,
  EtsyClient,
  FileTokenPersistence,
  SettingsStore,
  loadConfig,
  verifyState,
  type EnvLike,
} from '../packages/connectors/src/index.ts';

const argv = process.argv.slice(2);
const provider = argv.find((a) => !a.startsWith('--'));
const showStatus = argv.includes('--status');
const showRefresh = argv.includes('--show-refresh-token');
const forceManual = argv.includes('--manual');
const forceListen = argv.includes('--listen');

/**
 * Credentials may have been entered on the settings page rather than set as host
 * variables, so this reads through the same overlay the server uses. Without it,
 * someone who configured the app in the browser and then dropped to a shell would
 * be told ETSY_KEYSTRING was missing while the status page showed it present.
 *
 * ETSY_REDIRECT_URI is deliberately not an editable setting, so the loopback
 * default that this flow depends on is unaffected.
 */
const dataDirForSettings =
  process.env.RAILWAY_VOLUME_MOUNT_PATH ?? process.env.DATA_DIR ?? 'data';
let envSource: EnvLike = process.env;
try {
  envSource = new SettingsStore(
    process.env.SETTINGS_FILE ?? `${dataDirForSettings}/settings.json`,
  ).overlay();
} catch {
  // No encryption key, or an unreadable file. The environment alone is a valid
  // configuration, so this is not worth interrupting the flow for.
}

const config = loadConfig(envSource);
const stateSecret =
  process.env.OAUTH_STATE_SECRET ?? process.env.ENCRYPTION_KEY ?? '';

let persistence: FileTokenPersistence;
try {
  // Same resolution order as the publisher, so a token written here is found
  // there. See the note in scripts/publish.ts.
  const dataDir =
    process.env.RAILWAY_VOLUME_MOUNT_PATH ?? process.env.DATA_DIR ?? 'data';
  persistence = new FileTokenPersistence(
    process.env.TOKEN_FILE ?? `${dataDir}/.tokens.json`,
  );
} catch (err) {
  console.error(`\n  ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}

/** ─────────────────── Status ────────────────────────────────────────────── */

/**
 * Prints the stored refresh token for pasting into a host's variables.
 *
 * Deliberately explicit rather than part of --status: this writes a live
 * credential to the terminal, which lands in scrollback and shell history, so it
 * should only ever happen because someone asked for it by name.
 */
if (showRefresh) {
  const which = (provider ?? 'etsy') as 'etsy' | 'canva';
  const tokens = await persistence.load(which);
  if (!tokens?.refreshToken) {
    console.error(`\n  No stored ${which} refresh token. Run "npm run auth ${which}" first.\n`);
    process.exit(1);
  }
  console.log(`\n  ${which.toUpperCase()}_REFRESH_TOKEN=${tokens.refreshToken}\n`);
  console.log(`  Paste that into your host's variables. It is a bootstrap only —`);
  console.log(`  once seeded, refreshed tokens are written to the volume instead.\n`);
  process.exit(0);
}

if (showStatus || !provider) {
  const status = persistence.status();
  console.log(`\n  Token file: ${persistence.filePath}`);
  if (status.length === 0) {
    console.log('  No providers authorised yet.\n');
  } else {
    for (const s of status) {
      console.log(
        `  ${s.connector.padEnd(8)} ${s.expired ? 'access token expired' : 'valid'} ` +
        `until ${s.expiresAt}` +
        (s.expired ? ' (will refresh automatically on next use)' : ''),
      );
      if (s.scope) console.log(`           scope: ${s.scope}`);
    }
    console.log('');
  }
  if (!provider) {
    console.log('  Usage:');
    console.log('    npm run auth etsy                        authorise');
    console.log('    npm run auth -- --status                 show what is stored');
    console.log('    npm run auth etsy -- --show-refresh-token  print the value for your host');
    console.log('    npm run auth etsy -- --manual            paste the code back by hand\n');
  }
  process.exit(0);
}

if (provider !== 'etsy' && provider !== 'canva') {
  console.error(`\n  Unknown provider "${provider}". Use "etsy" or "canva".\n`);
  process.exit(1);
}

if (!stateSecret) {
  console.error(
    '\n  Set OAUTH_STATE_SECRET (or ENCRYPTION_KEY) in .env first.' +
    '\n  Generate one with: openssl rand -hex 32\n',
  );
  process.exit(1);
}

/** ─────────────────── Which flow ───────────────────────────────────────── */

/**
 * A loopback listener is only useful when the browser and this process are on
 * the same machine. In a deployed container they are not: the provider redirects
 * the operator's browser to 127.0.0.1, which is their own laptop, and this
 * process waits five minutes for a callback that was never going to arrive.
 *
 * Detecting that is better than documenting it. `/.dockerenv` catches plain
 * Docker; the platform variables catch hosts that run containers without it.
 */
const inContainer =
  Boolean(process.env.RAILWAY_ENVIRONMENT) ||
  Boolean(process.env.KUBERNETES_SERVICE_HOST) ||
  Boolean(process.env.FLY_APP_NAME) ||
  existsSync('/.dockerenv');

const manual = forceManual || (inContainer && !forceListen);

/** ─────────────────── Redirect URI ──────────────────────────────────────── */

const redirectUri =
  provider === 'etsy' ? config.etsy.redirectUri : config.canva.redirectUri;

let parsed: URL;
try {
  parsed = new URL(redirectUri);
} catch {
  console.error(`\n  ${provider.toUpperCase()}_REDIRECT_URI is not a valid URL: ${redirectUri}\n`);
  process.exit(1);
}

// Loopback is required in both flows, for different reasons. With a listener it
// is what receives the code. With manual pasting it is what makes the code
// *visible*: the browser fails to connect and leaves the full URL in the address
// bar, whereas a real https redirect would navigate away and consume it.
const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname);
if (!isLoopback) {
  console.error(
    `\n  ${provider.toUpperCase()}_REDIRECT_URI points at ${parsed.hostname}, not loopback.` +
    `\n  Register a loopback redirect in the provider console and set it here,` +
    `\n  e.g. http://127.0.0.1:4000/oauth/${provider}/callback\n`,
  );
  process.exit(1);
}
const port = Number(parsed.port || '80');

/** ─────────────────── Build the authorisation URL ───────────────────────── */

const client =
  provider === 'etsy'
    ? new EtsyClient(config, persistence)
    : new CanvaClient(config, persistence);

let authUrl: string;
let codeVerifier: string;
try {
  const built = client.buildAuthorizationUrl(stateSecret);
  authUrl = built.url;
  codeVerifier = built.codeVerifier;
} catch (err) {
  console.error(`\n  ${err instanceof Error ? err.message : String(err)}\n`);
  // A bare "missing ETSY_KEYSTRING" is only useful to someone who already knows
  // what a keystring is and which page issues one.
  if (err instanceof Error && err.name === 'MissingCredentialError') {
    if (provider === 'etsy') {
      console.error('  Register an app to get these — it is self-serve and instant:');
      console.error('    https://www.etsy.com/developers/register\n');
      console.error('  Then, on https://www.etsy.com/developers/your-apps :');
      console.error('    ETSY_KEYSTRING      the app\'s "Keystring"');
      console.error('    ETSY_SHARED_SECRET  the app\'s "Shared secret"');
      console.error('    ETSY_SHOP_ID        your numeric shop id\n');
      console.error(`  Add ${redirectUri} to that app's callback URLs,`);
      console.error('  character for character, or the token exchange is refused.\n');
    } else {
      console.error('  Create a Canva integration at:');
      console.error('    https://www.canva.com/developers/integrations\n');
      console.error(`  and add ${redirectUri} as a redirect URL.\n`);
    }
  }
  process.exit(1);
}

/** ─────────────────── Shared completion ─────────────────────────────────── */

/**
 * Exchanges the code and reports where the token landed.
 *
 * `state` is optional because someone pasting a bare code by hand has no state
 * to give. Its job is to prove a callback belongs to a request this process
 * made; a human who just copied the code from their own address bar already
 * establishes that, so its absence is noted rather than fatal.
 */
async function complete(code: string, state: string | null): Promise<void> {
  let verifier = codeVerifier;
  if (state) {
    const payload = verifyState<{ connector: string; codeVerifier: string }>(
      state,
      stateSecret,
    );
    if (payload.connector !== provider) {
      throw new Error(`State is for "${payload.connector}", not "${provider}".`);
    }
    verifier = payload.codeVerifier ?? codeVerifier;
  }

  const tokens = await client.completeAuthorization(code, verifier);
  const hours = ((tokens.expiresAt - Date.now()) / 3_600_000).toFixed(1);

  console.log(`\n  Connected ${provider}.`);
  console.log(`  Access token valid for ${hours}h; refresh token stored.`);
  console.log(`  Saved (encrypted) to ${persistence.filePath}\n`);

  // Authorising from inside the container is the shortest path when a volume is
  // mounted: the token file is already on persistent storage, so the whole
  // ETSY_REFRESH_TOKEN round trip is unnecessary. Say so, rather than sending
  // someone to copy a credential they do not need.
  const volume = process.env.RAILWAY_VOLUME_MOUNT_PATH;
  if (volume && persistence.filePath.startsWith(volume)) {
    console.log(`  That path is on your mounted volume, so it survives redeploys.`);
    console.log(`  You do not need to set ${provider.toUpperCase()}_REFRESH_TOKEN.\n`);
  } else if (inContainer) {
    console.log(`  WARNING: ${persistence.filePath} is not on a mounted volume, so this`);
    console.log(`  token is lost on the next deploy. Either attach a volume, or run:`);
    console.log(`    npm run auth ${provider} -- --show-refresh-token`);
    console.log(`  and set the printed value as a service variable.\n`);
  } else {
    console.log(`  To use this on a host, run:`);
    console.log(`    npm run auth ${provider} -- --show-refresh-token\n`);
  }
}

/** ─────────────────── Manual paste flow ─────────────────────────────────── */

if (manual) {
  console.log('');
  if (!forceManual) {
    console.log(`  This looks like a deployed container, so your browser cannot reach`);
    console.log(`  ${redirectUri} here. Using manual authorisation.\n`);
  }
  console.log(`  1. Open this URL and approve access:\n`);
  console.log(`     ${authUrl}\n`);
  console.log(`  2. The browser will then fail to load ${parsed.origin}`);
  console.log(`     with "site can't be reached". That is expected — nothing is`);
  console.log(`     listening there. The address bar still holds the code.\n`);
  console.log(`  3. Copy the whole address from the bar and paste it here.\n`);

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let pasted: string;
  try {
    pasted = await rl.question('  Redirect URL (or just the code): ');
  } finally {
    rl.close();
  }

  try {
    // Accept a full URL, a bare query string, or the code on its own. People
    // paste whatever their browser handed them, and guessing wrong costs another
    // trip through the consent screen.
    const text = pasted.trim();
    if (!text) throw new Error('Nothing was pasted.');

    let code: string;
    let state: string | null = null;
    const queryAt = text.indexOf('?');
    const query =
      queryAt >= 0 ? text.slice(queryAt + 1) : /^(code|state|error)=/.test(text) ? text : null;

    if (query) {
      const params = new URLSearchParams(query);
      const error = params.get('error');
      if (error) {
        throw new Error(`${error}. ${params.get('error_description') ?? ''}`.trim());
      }
      const found = params.get('code');
      if (!found) throw new Error('That address has no `code` parameter.');
      code = found;
      state = params.get('state');
      if (!state) {
        console.log('\n  Note: no `state` in what you pasted, so it could not be verified.');
      }
    } else if (/\s/.test(text)) {
      throw new Error('That is neither a redirect URL nor a bare code.');
    } else {
      code = text;
      console.log('\n  Note: a bare code was given, so `state` could not be verified.');
    }

    await complete(code, state);
    process.exit(0);
  } catch (err) {
    console.error(`\n  ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

/** ─────────────────── One-shot loopback listener ────────────────────────── */

console.log(`\n  Open this URL and approve access:\n`);
console.log(`  ${authUrl}\n`);
console.log(`  Waiting for the redirect on ${redirectUri} …`);
console.log(`  (press Ctrl+C to cancel, or re-run with --manual to paste the code)\n`);

const html = (title: string, body: string, ok: boolean): string => `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${title}</title></head>
<body style="font-family:system-ui,sans-serif;max-width:34rem;margin:6rem auto;padding:0 1.5rem;
line-height:1.6;color:#18181b">
<h1 style="font-size:1.35rem;margin:0 0 .5rem">${ok ? '&#10003;' : '&#10007;'} ${title}</h1>
<p style="color:#52525b;margin:0">${body}</p>
</body></html>`;

const finish = (code: number): never => {
  server.close();
  process.exit(code);
};

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${parsed.hostname}:${port}`);

  // Browsers request /favicon.ico unprompted; answering it stops a stray 404
  // from looking like a failed callback.
  if (url.pathname === '/favicon.ico') {
    res.writeHead(204).end();
    return;
  }
  if (url.pathname !== parsed.pathname) {
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end(html('Unexpected path', `Expected ${parsed.pathname}, got ${url.pathname}.`, false));
    return;
  }

  const error = url.searchParams.get('error');
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');

  if (error) {
    const description = url.searchParams.get('error_description') ?? '';
    res.writeHead(400, { 'Content-Type': 'text/html' });
    res.end(html('Authorisation declined', `${error}. ${description}`, false));
    console.error(`\n  Provider returned an error: ${error} ${description}\n`);
    finish(1);
    return;
  }

  if (!code || !state) {
    res.writeHead(400, { 'Content-Type': 'text/html' });
    res.end(html('Incomplete callback', 'The redirect carried no code or state.', false));
    console.error('\n  Callback was missing `code` or `state`.\n');
    finish(1);
    return;
  }

  void (async () => {
    try {
      await complete(code, state);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        html(
          `${provider} connected`,
          'You can close this tab and return to the terminal.',
          true,
        ),
      );
      finish(0);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.writeHead(400, { 'Content-Type': 'text/html' });
      res.end(html('Token exchange failed', message, false));
      console.error(`\n  ${message}\n`);
      finish(1);
    }
  })();
});

// `code` rather than NodeJS.ErrnoException, so this does not depend on the
// @types/node global namespace.
server.on('error', (err: Error & { code?: string }) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `\n  Port ${port} is already in use.` +
      `\n  Stop whatever holds it, or re-run with --manual.\n`,
    );
  } else if (err.code === 'EACCES') {
    console.error(
      `\n  Cannot bind port ${port} without elevated privileges.` +
      `\n  Use a port above 1024 in the redirect URI.\n`,
    );
  } else {
    console.error(`\n  ${err.message}\n`);
  }
  process.exit(1);
});

// Do not wait forever: an abandoned flow should not leave a listener bound.
const timeout = setTimeout(() => {
  console.error('\n  Timed out after 5 minutes with no callback.\n');
  finish(1);
}, 5 * 60 * 1000);
timeout.unref?.();

server.listen(port, parsed.hostname === 'localhost' ? '127.0.0.1' : parsed.hostname);
