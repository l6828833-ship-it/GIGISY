#!/usr/bin/env node
/**
 * Tests for the settings store and the settings/OAuth HTTP surface.
 *
 *   npm run test:settings
 *
 * The HTTP half boots the real server as a child process and drives it over a
 * socket, rather than importing the handler and calling it with fabricated
 * request objects. That is deliberate: most of what could break here lives in the
 * seams — cookie attributes, redirect status codes, form encoding, the
 * `x-forwarded-proto` header that decides whether the OAuth redirect URI says
 * https — and none of those are exercised by calling a function directly.
 *
 * The OAuth round trip runs against a stub provider on localhost, reached by
 * pointing ETSY_AUTH_URL and ETSY_TOKEN_URL at it. Without that the callback
 * route could only ever be tested by hand against a live Etsy app, which means in
 * practice it would not be tested at all.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import {
  SettingsStore,
  maskSecret,
  validateSettings,
} from '../packages/connectors/src/index.ts';

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed += 1;
  } else {
    failed += 1;
    failures.push(detail ? `${label} — ${detail}` : label);
  }
}

function equal(label: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(label, a === e, `expected ${e}, got ${a}`);
}

function throws(label: string, fn: () => unknown, matching?: RegExp): void {
  try {
    fn();
    check(label, false, 'did not throw');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    check(label, matching ? matching.test(message) : true, `message was: ${message}`);
  }
}

function section(title: string): void {
  console.log(`\n  ${title}`);
}

const TMP = join(process.cwd(), '.test-settings');
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);

rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });

/** ─────────────────── Store ─────────────────────────────────────────────── */

section('Settings store');
{
  const path = join(TMP, 'settings.json');
  const store = new SettingsStore(path, KEY_A);

  equal('empty store loads as empty', store.load(), {});
  check('no file written until first save', !existsSync(path));

  store.save({
    ETSY_SHOP_ID: '12345678',
    ETSY_KEYSTRING: 'keystring-value-here',
    ETSY_SHARED_SECRET: 'shared-secret-value',
    LISTINGS_PER_RUN: '12',
  });

  equal('plain and secret values both round-trip', store.load(), {
    ETSY_SHOP_ID: '12345678',
    LISTINGS_PER_RUN: '12',
    ETSY_KEYSTRING: 'keystring-value-here',
    ETSY_SHARED_SECRET: 'shared-secret-value',
  });

  const raw = readFileSync(path, 'utf8');
  check('secret is not on disk in plaintext', !raw.includes('shared-secret-value'), raw.slice(0, 200));
  check('secret key name is not on disk either', !raw.includes('ETSY_SHARED_SECRET'));
  check('non-secret value is on disk in plaintext', raw.includes('12345678'));

  const parsed = JSON.parse(raw) as { plain: Record<string, string>; secrets?: { iv: string } };
  equal('only non-secrets are in the plain section', Object.keys(parsed.plain).sort(), [
    'ETSY_SHOP_ID',
    'LISTINGS_PER_RUN',
  ]);
  check('an envelope was written', typeof parsed.secrets?.iv === 'string');

  // Whitespace is trimmed on the way in: a key pasted with a trailing newline
  // otherwise fails authentication at the provider with no clue why.
  store.save({ ETSY_SHOP_ID: '  99  ' });
  equal('values are trimmed', store.load().ETSY_SHOP_ID, '99');

  // Only known fields are accepted. The form posts whatever the browser sends,
  // and a store that took arbitrary keys would let a crafted request set any
  // variable the publisher child reads — PATH included.
  store.save({ PATH: '/tmp/evil', NODE_OPTIONS: '--require /tmp/x', ETSY_SHOP_ID: '77' });
  const afterUnknown = store.load();
  check('unknown keys are ignored', !('PATH' in afterUnknown) && !('NODE_OPTIONS' in afterUnknown));
  equal('known key in the same patch still applied', afterUnknown.ETSY_SHOP_ID, '77');

  store.save({ ETSY_SHOP_ID: '' });
  check('empty string removes the key', !('ETSY_SHOP_ID' in store.load()));
  check('other values survive the removal', store.load().ETSY_KEYSTRING === 'keystring-value-here');
}

section('Store precedence and description');
{
  const path = join(TMP, 'precedence.json');
  const store = new SettingsStore(path, KEY_A);
  store.save({ ETSY_SHOP_ID: 'from-settings', OPENAI_TEXT_MODEL: 'gpt-from-settings' });

  const env = { ETSY_SHOP_ID: 'from-env', ANTHROPIC_TEXT_MODEL: 'claude-from-env' };

  const overlay = store.overlay(env);
  equal('settings win over environment', overlay.ETSY_SHOP_ID, 'from-settings');
  equal('environment-only values survive', overlay.ANTHROPIC_TEXT_MODEL, 'claude-from-env');
  equal('settings-only values are present', overlay.OPENAI_TEXT_MODEL, 'gpt-from-settings');

  const described = store.describe(env);
  const find = (key: string) => described.find((d) => d.field.key === key)!;
  equal('overridden field reports settings as source', find('ETSY_SHOP_ID').source, 'settings');
  equal('env-only field reports environment', find('ANTHROPIC_TEXT_MODEL').source, 'environment');
  equal('unset field reports default', find('CANVA_CLIENT_ID').source, 'default');
  equal('unset field is not present', find('CANVA_CLIENT_ID').present, false);

  // Clearing a settings value has to expose the host variable again, otherwise
  // there is no way back from an override except editing the file by hand.
  store.save({ ETSY_SHOP_ID: '' });
  equal('cleared setting falls back to environment', store.overlay(env).ETSY_SHOP_ID, 'from-env');
  equal('and reports environment as the source', store.describe(env).find((d) => d.field.key === 'ETSY_SHOP_ID')!.source, 'environment');
}

section('Secret masking');
{
  const path = join(TMP, 'masking.json');
  const store = new SettingsStore(path, KEY_A);
  store.save({ ETSY_KEYSTRING: 'abcdefghijklmnop' });

  const described = store.describe({}).find((d) => d.field.key === 'ETSY_KEYSTRING')!;
  check('masked display does not contain the secret', !described.display.includes('abcdefghijklmnop'));
  check('masked display keeps a recognisable tail', described.display.includes('mnop'));
  equal('short secrets are fully hidden', maskSecret('abc'), '••••');
  check('mask reveals nothing from the middle', !maskSecret('abcdefghijklmnop').includes('defghijkl'));
}

section('Tampering and key rotation');
{
  const path = join(TMP, 'tamper.json');
  new SettingsStore(path, KEY_A).save({ ETSY_KEYSTRING: 'original-secret' });

  // The auth tag is the point of using GCM: a flipped byte must fail closed
  // rather than decrypt to something plausible we would then send to a provider.
  const file = JSON.parse(readFileSync(path, 'utf8')) as { secrets?: { payload: string } };

  // Guarded rather than assumed. If secrets were ever written outside the
  // envelope this section would otherwise throw on undefined and abort the whole
  // suite, hiding every later result behind a stack trace.
  if (!file.secrets?.payload) {
    check('a secret was sealed into an envelope', false, 'no envelope in the settings file');
  } else {
    const bytes = Buffer.from(file.secrets.payload, 'base64');
    bytes[0] = bytes[0]! ^ 0xff;
    file.secrets.payload = bytes.toString('base64');
    writeFileSync(path, JSON.stringify(file));

    throws(
      'tampered payload refuses to decrypt',
      () => new SettingsStore(path, KEY_A).load(),
      /Could not decrypt/,
    );
  }

  const wrongKeyPath = join(TMP, 'rotated.json');
  new SettingsStore(wrongKeyPath, KEY_A).save({ ETSY_KEYSTRING: 'secret' });
  throws(
    'a changed encryption key is reported, not silently ignored',
    () => new SettingsStore(wrongKeyPath, KEY_B).load(),
    /ENCRYPTION_KEY changed/,
  );

  const corruptPath = join(TMP, 'corrupt.json');
  writeFileSync(corruptPath, '{ not json');
  throws(
    'unparseable file refuses rather than starting fresh',
    () => new SettingsStore(corruptPath, KEY_A).load(),
    /could not be parsed/,
  );

  throws(
    'a missing encryption key is refused at construction',
    () => new SettingsStore(join(TMP, 'nokey.json'), undefined),
    /ENCRYPTION_KEY must be set/,
  );
  throws(
    'a too-short encryption key is refused',
    () => new SettingsStore(join(TMP, 'shortkey.json'), 'short'),
    /at least 16 characters/,
  );
}

/** ─────────────────── Validation ────────────────────────────────────────── */

section('Validation');
{
  const ok = (patch: Record<string, string>) => Object.keys(validateSettings(patch)).length === 0;
  const err = (patch: Record<string, string>, key: string) => key in validateSettings(patch);

  check('15 listings is accepted', ok({ LISTINGS_PER_RUN: '15' }));
  check('zero listings is rejected', err({ LISTINGS_PER_RUN: '0' }, 'LISTINGS_PER_RUN'));
  check('a fractional count is rejected', err({ LISTINGS_PER_RUN: '2.5' }, 'LISTINGS_PER_RUN'));
  check('non-numeric count is rejected', err({ LISTINGS_PER_RUN: 'lots' }, 'LISTINGS_PER_RUN'));
  // The API would permit hundreds. Etsy's spam review is the real ceiling, so
  // the limit here is a shop-safety judgement, not a technical one.
  check('an implausibly large batch is rejected', err({ LISTINGS_PER_RUN: '500' }, 'LISTINGS_PER_RUN'));
  check('an empty count is left alone', ok({ LISTINGS_PER_RUN: '' }));

  check('14:00 is accepted', ok({ PUBLISH_AT_UTC: '14:00' }));
  check('00:00 is accepted', ok({ PUBLISH_AT_UTC: '00:00' }));
  check('23:59 is accepted', ok({ PUBLISH_AT_UTC: '23:59' }));
  check('24:00 is rejected', err({ PUBLISH_AT_UTC: '24:00' }, 'PUBLISH_AT_UTC'));
  check('"2pm" is rejected', err({ PUBLISH_AT_UTC: '2pm' }, 'PUBLISH_AT_UTC'));
  check('"9:30" without a leading zero is rejected', err({ PUBLISH_AT_UTC: '9:30' }, 'PUBLISH_AT_UTC'));

  check('a numeric shop id is accepted', ok({ ETSY_SHOP_ID: '12345678' }));
  check('a shop name is rejected', err({ ETSY_SHOP_ID: 'MyLovelyShop' }, 'ETSY_SHOP_ID'));

  check('a known provider is accepted', ok({ COPY_PROVIDER: 'openai' }));
  check('an unknown provider is rejected', err({ COPY_PROVIDER: 'gemini' }, 'COPY_PROVIDER'));
  check('an unknown publish state is rejected', err({ ETSY_PUBLISH_STATE: 'live' }, 'ETSY_PUBLISH_STATE'));
  check('"active" publish state is accepted', ok({ ETSY_PUBLISH_STATE: 'active' }));
}

/** ─────────────────── HTTP surface ──────────────────────────────────────── */

interface Stub {
  server: Server;
  port: number;
  tokenRequests: URLSearchParams[];
}

/** Stands in for Etsy's authorise and token endpoints. */
async function startStubProvider(): Promise<Stub> {
  const tokenRequests: URLSearchParams[] = [];
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/token')) {
      let body = '';
      req.on('data', (c: Buffer) => {
        body += c.toString();
      });
      req.on('end', () => {
        tokenRequests.push(new URLSearchParams(body));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'stub-access-token',
            refresh_token: 'stub-refresh-token',
            expires_in: 3600,
            token_type: 'Bearer',
            scope: 'listings_w shops_r',
          }),
        );
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('stub consent screen');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { server, port, tokenRequests };
}

async function startServer(
  dataDir: string,
  stubPort: number,
  extraEnv: Record<string, string> = {},
): Promise<{ child: ChildProcess; port: number; origin: string; log: string[] }> {
  const port = 8300 + Math.floor(Math.random() * 400);
  const log: string[] = [];
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    DATA_DIR: dataDir,
    PORT: String(port),
    ENCRYPTION_KEY: KEY_A,
    ADMIN_PASSWORD: 'correct-horse-battery',
    ETSY_AUTH_URL: `http://127.0.0.1:${stubPort}/authorize`,
    ETSY_TOKEN_URL: `http://127.0.0.1:${stubPort}/token`,
    ...extraEnv,
  };

  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--conditions', 'development', 'scripts/serve.ts'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const collect = (c: Buffer) => log.push(...c.toString().split('\n').filter(Boolean));
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);

  const origin = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const res = await fetch(`${origin}/health`);
      if (res.ok) break;
    } catch {
      // Not listening yet.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { child, port, origin, log };
}

const form = (fields: Record<string, string | string[]>): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    for (const v of Array.isArray(value) ? value : [value]) params.append(key, v);
  }
  return params.toString();
};

const post = (url: string, body: string, cookie?: string) =>
  fetch(url, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body,
  });

const get = (url: string, cookie?: string, headers: Record<string, string> = {}) =>
  fetch(url, {
    redirect: 'manual',
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers },
  });

section('HTTP: unauthenticated surface');
const stub = await startStubProvider();
const dataDir = join(TMP, 'server');
mkdirSync(dataDir, { recursive: true });
const srv = await startServer(dataDir, stub.port);

try {
  {
    const health = await get(`${srv.origin}/health`);
    equal('/health returns 200', health.status, 200);
    equal('/health reports not running', (await health.json()).running, false);

    const status = await get(`${srv.origin}/status`);
    equal('/status returns 200', status.status, 200);
    const payload = (await status.json()) as {
      setupTotal: number;
      adminEnabled: boolean;
      etsyCallbackUrl: string;
      settingsPath: string;
      connections: unknown[];
    };
    check('status lists every setup step', payload.setupTotal === 7, `got ${payload.setupTotal}`);
    equal('status reports the admin page as enabled', payload.adminEnabled, true);
    equal('status has no connections yet', payload.connections.length, 0);
    check(
      'status exposes the callback URL to register',
      payload.etsyCallbackUrl.endsWith('/oauth/etsy/callback'),
      payload.etsyCallbackUrl,
    );

    const home = await get(`${srv.origin}/`);
    equal('/ returns 200', home.status, 200);
    const html = await home.text();
    check('/ links to settings', html.includes('href="/settings"'));
    check('/ renders the setup checklist', html.includes('ol class="steps"'));
    check('/ never leaks the admin password', !html.includes('correct-horse-battery'));

    const missing = await get(`${srv.origin}/nope`);
    equal('an unknown route is a 404', missing.status, 404);
  }

  section('HTTP: authentication gate');
  let cookie = '';
  {
    const anon = await get(`${srv.origin}/settings`);
    equal('settings unauthenticated is 401', anon.status, 401);
    const body = await anon.text();
    check('the 401 body is a sign-in form', body.includes('name="password"'));
    check('the 401 body has no settings form', !body.includes('name="ETSY_KEYSTRING"'));

    const connectAnon = await get(`${srv.origin}/connect/etsy`);
    equal('connect unauthenticated is 401', connectAnon.status, 401);

    const wrong = await post(`${srv.origin}/login`, form({ password: 'wrong' }));
    equal('a wrong password is 401', wrong.status, 401);
    check('a wrong password sets no cookie', !wrong.headers.has('set-cookie'));

    const blank = await post(`${srv.origin}/login`, form({ password: '' }));
    equal('a blank password is 401', blank.status, 401);

    const good = await post(`${srv.origin}/login`, form({ password: 'correct-horse-battery' }));
    equal('the right password redirects', good.status, 303);
    equal('and lands on settings', good.headers.get('location'), '/settings');
    const setCookie = good.headers.get('set-cookie') ?? '';
    check('the session cookie is HttpOnly', /HttpOnly/i.test(setCookie), setCookie);
    check('the session cookie is SameSite=Lax', /SameSite=Lax/i.test(setCookie), setCookie);
    check('the cookie is not Secure over plain http', !/Secure/i.test(setCookie), setCookie);
    cookie = setCookie.split(';')[0]!;

    const forged = await get(`${srv.origin}/settings`, 'af_session=eyJleHAiOjk5OTk5OTk5OTk5OTl9.forged');
    equal('a forged session is rejected', forged.status, 401);

    const authedPage = await get(`${srv.origin}/settings`, cookie);
    equal('a valid session opens settings', authedPage.status, 200);
    const html = await authedPage.text();
    check('the form has the Etsy fields', html.includes('name="ETSY_KEYSTRING"'));
    check('the form has the model fields', html.includes('name="OPENAI_IMAGE_MODEL"'));
    check('there is a Connect with Etsy button', html.includes('Connect with Etsy'));
    check('secret inputs are password type', /type="password" id="f_ETSY_KEYSTRING"/.test(html));
  }

  section('HTTP: the Secure cookie flag behind a TLS proxy');
  {
    // Railway terminates TLS, so the socket here is plain http and only the
    // forwarded header distinguishes the two. Marking the cookie Secure on the
    // strength of the socket alone would mean never marking it at all.
    const res = await fetch(`${srv.origin}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'forge.example.com',
      },
      body: form({ password: 'correct-horse-battery' }),
    });
    const setCookie = res.headers.get('set-cookie') ?? '';
    check('a forwarded https request gets a Secure cookie', /Secure/i.test(setCookie), setCookie);

    const page = await get(`${srv.origin}/settings`, cookie, {
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'forge.example.com',
    });
    const html = await page.text();
    check(
      'the callback URL follows the forwarded host',
      html.includes('https://forge.example.com/oauth/etsy/callback'),
      'callback URL not derived from forwarded headers',
    );
  }

  section('HTTP: saving settings');
  {
    const res = await post(
      `${srv.origin}/settings`,
      form({
        ETSY_KEYSTRING: 'stub-keystring',
        ETSY_SHARED_SECRET: 'stub-shared-secret',
        ETSY_SHOP_ID: '4242',
        LISTINGS_PER_RUN: '11',
        PUBLISH_AT_UTC: '06:15',
        COPY_PROVIDER: 'openai',
        ETSY_PUBLISH_STATE: 'draft',
        // The hidden "false" then the checkbox "true": last one wins.
        DRY_RUN: ['false', 'true'],
      }),
      cookie,
    );
    equal('a valid save redirects', res.status, 303);
    equal('and flags success', res.headers.get('location'), '/settings?saved=1');

    const status = (await (await get(`${srv.origin}/status`)).json()) as {
      listingsPerRun: number;
      publishAtUtc: string;
      nextRunAt: string;
      mode: string;
    };
    equal('the saved batch size is in effect', status.listingsPerRun, 11);
    equal('the saved run time is in effect', status.publishAtUtc, '06:15');
    check('the next run uses the new time', status.nextRunAt.includes('T06:15:00'), status.nextRunAt);
    equal('the dry-run checkbox resolved to on', status.mode, 'dry-run');

    const rearmed = srv.log.filter((l) => l.includes('[schedule]')).length;
    check('the scheduler was re-armed on save', rearmed >= 2, `${rearmed} schedule lines`);

    const onDisk = readFileSync(join(dataDir, 'settings.json'), 'utf8');
    check('the shared secret is not in the settings file', !onDisk.includes('stub-shared-secret'));
    check('the shop id is', onDisk.includes('4242'));

    // An empty secret field means "unchanged", not "delete". Otherwise any save
    // of an unrelated field would wipe a working credential.
    await post(`${srv.origin}/settings`, form({ ETSY_SHOP_ID: '4243' }), cookie);
    const page = await get(`${srv.origin}/settings`, cookie);
    const html = await page.text();
    check('an omitted secret is preserved', html.includes('stored:'), 'stored secret disappeared');
    check('the other field did change', html.includes('value="4243"'));

    const bad = await post(
      `${srv.origin}/settings`,
      form({ LISTINGS_PER_RUN: '9999', PUBLISH_AT_UTC: 'noon' }),
      cookie,
    );
    equal('an invalid save is a 400', bad.status, 400);
    const badHtml = await bad.text();
    check('the invalid save explains itself', badHtml.includes('Nothing was saved'));
    const after = (await (await get(`${srv.origin}/status`)).json()) as { listingsPerRun: number };
    equal('and changed nothing', after.listingsPerRun, 11);
  }

  section('HTTP: OAuth round trip');
  {
    const start = await get(`${srv.origin}/connect/etsy`, cookie);
    equal('connect redirects', start.status, 303);
    const target = new URL(start.headers.get('location')!);
    equal('to the configured authorise endpoint', target.pathname, '/authorize');
    equal('with a PKCE challenge method', target.searchParams.get('code_challenge_method'), 'S256');
    check('with a code challenge', (target.searchParams.get('code_challenge') ?? '').length > 20);
    equal(
      'and a redirect URI pointing back at this server',
      target.searchParams.get('redirect_uri'),
      `${srv.origin}/oauth/etsy/callback`,
    );
    const state = target.searchParams.get('state')!;
    check('carrying a signed state', state.includes('.'));

    const forged = await get(
      `${srv.origin}/oauth/etsy/callback?code=x&state=eyJjb25uZWN0b3IiOiJldHN5In0.bogus`,
    );
    equal('a forged state is refused', forged.status, 303);
    check(
      'and says why',
      /signature/i.test(decodeURIComponent(forged.headers.get('location') ?? '')),
      forged.headers.get('location') ?? '',
    );
    check('nothing was stored', !existsSync(join(dataDir, '.tokens.json')));

    const denied = await get(
      `${srv.origin}/oauth/etsy/callback?error=access_denied&error_description=user+said+no`,
    );
    equal('a declined consent redirects', denied.status, 303);
    check(
      'and surfaces the provider message',
      decodeURIComponent(denied.headers.get('location') ?? '').includes('access_denied'),
    );

    const noCode = await get(`${srv.origin}/oauth/etsy/callback?state=${encodeURIComponent(state)}`);
    check(
      'a callback with no code is refused',
      decodeURIComponent(noCode.headers.get('location') ?? '').includes('no code'),
    );

    // A state minted for Canva must not complete an Etsy connection.
    const canvaStart = await get(`${srv.origin}/connect/canva`, cookie);
    const canvaLocation = canvaStart.headers.get('location') ?? '';
    if (canvaLocation.startsWith('/settings')) {
      // Canva has no credentials configured, so connect bounces with an error.
      check('connecting Canva without credentials is refused', canvaLocation.includes('error='));
    } else {
      const canvaState = new URL(canvaLocation).searchParams.get('state')!;
      const crossed = await get(
        `${srv.origin}/oauth/etsy/callback?code=x&state=${encodeURIComponent(canvaState)}`,
      );
      check(
        'a state issued for another provider is refused',
        decodeURIComponent(crossed.headers.get('location') ?? '').includes('issued for'),
      );
    }

    const done = await get(
      `${srv.origin}/oauth/etsy/callback?code=stub-auth-code&state=${encodeURIComponent(state)}`,
    );
    equal('a valid callback redirects', done.status, 303);
    equal('and reports the connection', done.headers.get('location'), '/settings?connected=etsy');

    equal('the token endpoint was called once', stub.tokenRequests.length, 1);
    const exchange = stub.tokenRequests[0]!;
    equal('with an authorization_code grant', exchange.get('grant_type'), 'authorization_code');
    equal('the code we were given', exchange.get('code'), 'stub-auth-code');
    equal('the keystring from settings', exchange.get('client_id'), 'stub-keystring');
    // The exchange must present the same redirect_uri as the authorise request,
    // or the provider rejects it.
    equal(
      'and the same redirect URI as the authorise request',
      exchange.get('redirect_uri'),
      `${srv.origin}/oauth/etsy/callback`,
    );
    check('a PKCE verifier was sent', (exchange.get('code_verifier') ?? '').length > 20);

    check('a token file now exists', existsSync(join(dataDir, '.tokens.json')));
    const tokenRaw = readFileSync(join(dataDir, '.tokens.json'), 'utf8');
    check('the access token is encrypted at rest', !tokenRaw.includes('stub-access-token'));
    check('the refresh token is encrypted at rest', !tokenRaw.includes('stub-refresh-token'));

    const statusAfter = (await (await get(`${srv.origin}/status`)).json()) as {
      connections: Array<{ connector: string; expired: boolean }>;
      setup: Array<{ id: string; done: boolean }>;
    };
    equal('status now reports one connection', statusAfter.connections.length, 1);
    equal('for etsy', statusAfter.connections[0]!.connector, 'etsy');
    equal('not expired', statusAfter.connections[0]!.expired, false);
    equal(
      'and the auth step is ticked off',
      statusAfter.setup.find((s) => s.id === 'auth')!.done,
      true,
    );

    const page = await get(`${srv.origin}/settings`, cookie);
    const html = await page.text();
    check('settings shows the connection', html.includes('Connected.') || html.includes('Connected'));
    check('and offers a disconnect', html.includes('/disconnect/etsy'));
  }

  section('HTTP: disconnect and sign out');
  {
    const anon = await post(`${srv.origin}/disconnect/etsy`, '');
    equal('disconnect needs a session', anon.status, 401);

    const res = await post(`${srv.origin}/disconnect/etsy`, '', cookie);
    equal('disconnect redirects', res.status, 303);
    equal('and reports it', res.headers.get('location'), '/settings?disconnected=etsy');

    const status = (await (await get(`${srv.origin}/status`)).json()) as {
      connections: unknown[];
    };
    equal('the connection is gone', status.connections.length, 0);

    const out = await post(`${srv.origin}/logout`, '', cookie);
    equal('logout redirects', out.status, 303);
    check('and expires the cookie', /Max-Age=0/.test(out.headers.get('set-cookie') ?? ''));
  }
} finally {
  srv.child.kill();
  stub.server.close();
}

section('HTTP: locked when no admin password is set');
{
  const lockedDir = join(TMP, 'locked');
  mkdirSync(lockedDir, { recursive: true });
  const locked = await startServer(lockedDir, stub.port, { ADMIN_PASSWORD: '' });
  try {
    const res = await get(`${locked.origin}/settings`);
    const html = await res.text();
    check('settings refuses to open', html.includes('will not open'));
    check('and no form is rendered', !html.includes('name="ETSY_KEYSTRING"'));
    check('and it says which variable to set', html.includes('ADMIN_PASSWORD'));

    const status = (await (await get(`${locked.origin}/status`)).json()) as { adminEnabled: boolean };
    equal('status reports the page as disabled', status.adminEnabled, false);

    const connect = await get(`${locked.origin}/connect/etsy`);
    check('connect is unavailable too', (await connect.text()).includes('will not open'));
  } finally {
    locked.child.kill();
  }
}

/** ─────────────────── Report ────────────────────────────────────────────── */

rmSync(TMP, { recursive: true, force: true });

console.log('');
if (failed > 0) {
  console.log(`  ${failed} FAILED:`);
  for (const f of failures) console.log(`    · ${f}`);
  console.log('');
}
console.log(`  ${passed}/${passed + failed} checks passed\n`);
process.exit(failed > 0 ? 1 : 0);
