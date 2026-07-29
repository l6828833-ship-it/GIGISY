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
 */

import { createServer } from 'node:http';
import {
  CanvaClient,
  EtsyClient,
  FileTokenPersistence,
  loadConfig,
  verifyState,
} from '../packages/connectors/src/index.ts';

const argv = process.argv.slice(2);
const provider = argv.find((a) => !a.startsWith('--'));
const showStatus = argv.includes('--status');
const showRefresh = argv.includes('--show-refresh-token');

const config = loadConfig();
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
    console.log('    npm run auth etsy --show-refresh-token   print the value for your host\n');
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

// The registered redirect must point at loopback for this to work. Both Etsy and
// Canva accept a 127.0.0.1 redirect for exactly this kind of flow, but the URI
// registered in their developer console has to match byte for byte.
const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname);
if (!isLoopback) {
  console.error(
    `\n  ${provider.toUpperCase()}_REDIRECT_URI points at ${parsed.hostname}, not loopback.` +
    `\n  For CLI authorisation, register a loopback redirect in the provider console` +
    `\n  and set it here, e.g. http://127.0.0.1:4000/oauth/${provider}/callback\n`,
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
  process.exit(1);
}

console.log(`\n  Open this URL and approve access:\n`);
console.log(`  ${authUrl}\n`);
console.log(`  Waiting for the redirect on ${redirectUri} …`);
console.log(`  (press Ctrl+C to cancel)\n`);

/** ─────────────────── One-shot loopback listener ────────────────────────── */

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
      // The signed state proves this callback came from our own request, which
      // is what stops an attacker replaying a callback with their own code.
      const payload = verifyState<{ connector: string; codeVerifier: string }>(
        state,
        stateSecret,
      );
      if (payload.connector !== provider) {
        throw new Error(`State is for "${payload.connector}", not "${provider}".`);
      }

      const tokens = await client.completeAuthorization(
        code,
        payload.codeVerifier ?? codeVerifier,
      );

      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        html(
          `${provider} connected`,
          'You can close this tab and return to the terminal.',
          true,
        ),
      );

      const hours = ((tokens.expiresAt - Date.now()) / 3_600_000).toFixed(1);
      console.log(`  Connected ${provider}.`);
      console.log(`  Access token valid for ${hours}h; refresh token stored.`);
      console.log(`  Saved (encrypted) to ${persistence.filePath}\n`);
      console.log(`  You can now run:  npm run publish -- --count 15 --live\n`);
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
      `\n  Port ${port} is already in use — most likely the API service is running.` +
      `\n  Stop it, or point the redirect URI at a free port.\n`,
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
