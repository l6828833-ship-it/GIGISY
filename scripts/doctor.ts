#!/usr/bin/env node
/**
 * Credential check and shop-id lookup.
 *
 *   npm run doctor
 *   npm run doctor -- --shop-name YourShopName
 *
 * Exists because "where do I get these values" has four different answers, and
 * three of the four are only verifiable by making a real API call. Guessing at
 * whether a keystring works and finding out during a live publish is the expensive
 * way to learn it.
 *
 * It reports what is present, what each missing value blocks, and — given a shop
 * name — looks up the numeric shop id, which is the one value that cannot be read
 * off a settings page.
 */

import { existsSync } from 'node:fs';
import {
  FileTokenPersistence,
  describeSource,
  inspectStorage,
  loadConfig,
} from '../packages/connectors/src/index.ts';

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const shopName = flag('shop-name');

const config = loadConfig();
let problems = 0;
let warnings = 0;

const ok = (label: string, detail = '') =>
  console.log(`  \u2713 ${label.padEnd(24)} ${detail}`);
const bad = (label: string, detail: string) => {
  problems++;
  console.log(`  \u2717 ${label.padEnd(24)} ${detail}`);
};
const warn = (label: string, detail: string) => {
  warnings++;
  console.log(`  ! ${label.padEnd(24)} ${detail}`);
};
const section = (t: string) => console.log(`\n${t}\n${'\u2500'.repeat(72)}`);

console.log('\nArtisan Forge \u00b7 credential check');

/** ─────────────────── Secrets you generate yourself ─────────────────────── */

section('Generated locally');

const key = process.env.ENCRYPTION_KEY?.trim();
if (!key) {
  bad('ENCRYPTION_KEY', 'missing \u2014 run: openssl rand -hex 32');
} else if (key.length < 16) {
  bad('ENCRYPTION_KEY', `only ${key.length} chars; needs 16+, ideally 64 hex`);
} else if (!/^[0-9a-f]{64}$/i.test(key)) {
  // Shorter or non-hex keys are hashed to 32 bytes, so they work — they are just
  // weaker than a full-entropy key, and worth flagging rather than silently
  // accepting.
  warn('ENCRYPTION_KEY', `${key.length} chars, not 64 hex \u2014 works, but weaker than ideal`);
} else {
  ok('ENCRYPTION_KEY', '64 hex chars');
}

const stateSecret = process.env.OAUTH_STATE_SECRET?.trim();
if (!stateSecret && !key) {
  bad('OAUTH_STATE_SECRET', 'missing, and no ENCRYPTION_KEY to fall back on');
} else if (!stateSecret) {
  ok('OAUTH_STATE_SECRET', 'falling back to ENCRYPTION_KEY (fine)');
} else {
  ok('OAUTH_STATE_SECRET', 'set');
}

/** ─────────────────── Etsy app credentials ──────────────────────────────── */

section('Etsy app \u2014 https://www.etsy.com/developers/your-apps');

if (!config.etsy.keystring) {
  bad('ETSY_KEYSTRING', 'missing \u2014 register an app, then copy the keystring');
} else {
  ok('ETSY_KEYSTRING', `${config.etsy.keystring.slice(0, 6)}\u2026 (${config.etsy.keystring.length} chars)`);
}

if (!config.etsy.sharedSecret) {
  bad(
    'ETSY_SHARED_SECRET',
    'missing \u2014 required since Feb 2026: it is half of the x-api-key value',
  );
} else {
  ok('ETSY_SHARED_SECRET', `${config.etsy.sharedSecret.slice(0, 4)}\u2026 (${config.etsy.sharedSecret.length} chars)`);
}

if (!config.etsy.shopId) {
  warn('ETSY_SHOP_ID', 'missing \u2014 pass --shop-name to look it up below');
} else {
  ok('ETSY_SHOP_ID', config.etsy.shopId);
}

const redirect = config.etsy.redirectUri;
let redirectOk = false;
try {
  const parsed = new URL(redirect);
  redirectOk = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname);
} catch {
  /* handled below */
}
if (redirectOk) {
  ok('ETSY_REDIRECT_URI', redirect);
} else {
  warn(
    'ETSY_REDIRECT_URI',
    `${redirect} \u2014 must be loopback for "npm run auth", and must match the app settings exactly`,
  );
}

/** ─────────────────── Live API check ────────────────────────────────────── */

section('Live API check');

if (!config.etsy.keystring || !config.etsy.sharedSecret) {
  console.log('  skipped \u2014 needs both ETSY_KEYSTRING and ETSY_SHARED_SECRET');
} else {
  // The seller-taxonomy endpoint is public: it needs the app credentials but no
  // user token, which makes it the cheapest way to prove a keystring works before
  // any OAuth has happened.
  const apiKey = `${config.etsy.keystring}:${config.etsy.sharedSecret}`;
  try {
    const res = await fetch(`${config.etsy.baseUrl}/seller-taxonomy/nodes`, {
      headers: { 'x-api-key': apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
    });

    if (res.ok) {
      const body = (await res.json()) as { count?: number };
      ok('credentials valid', `taxonomy returned ${body.count ?? '?'} nodes`);
    } else if (res.status === 401 || res.status === 403) {
      bad(
        'credentials rejected',
        `HTTP ${res.status}. Check the keystring:secret pair, and that the app is approved ` +
        `(Your Apps \u2192 See API Key Details \u2192 Status).`,
      );
    } else if (res.status === 429) {
      warn('rate limited', 'HTTP 429 \u2014 credentials are probably fine, try again shortly');
    } else {
      bad('unexpected response', `HTTP ${res.status} ${res.statusText}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn('could not reach Etsy', `${message} \u2014 network issue, not necessarily a bad credential`);
  }

  /** Shop id lookup. */
  if (shopName) {
    try {
      const url = `${config.etsy.baseUrl}/shops?shop_name=${encodeURIComponent(shopName)}`;
      const res = await fetch(url, {
        headers: { 'x-api-key': apiKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) {
        const body = (await res.json()) as {
          results?: Array<{ shop_id: number; shop_name: string; url?: string }>;
        };
        const match =
          body.results?.find((s) => s.shop_name.toLowerCase() === shopName.toLowerCase()) ??
          body.results?.[0];
        if (match) {
          console.log('');
          ok('shop found', `${match.shop_name}`);
          console.log(`\n  ETSY_SHOP_ID=${match.shop_id}\n`);
          if (match.shop_name.toLowerCase() !== shopName.toLowerCase()) {
            warn('inexact match', `you asked for "${shopName}", closest was "${match.shop_name}"`);
          }
        } else {
          bad('shop not found', `no shop named "${shopName}"`);
        }
      } else {
        bad('shop lookup failed', `HTTP ${res.status} ${res.statusText}`);
      }
    } catch (err) {
      warn('shop lookup failed', err instanceof Error ? err.message : String(err));
    }
  } else if (!config.etsy.shopId) {
    console.log('  tip: re-run with --shop-name YourShopName to look up ETSY_SHOP_ID');
  }
}

/** ─────────────────── Optional providers ────────────────────────────────── */

section('Optional \u2014 each missing key blocks only its own stage');

if (config.openai.apiKey) {
  ok('OPENAI_API_KEY', `set \u2014 image model ${config.openai.imageModel}`);
} else {
  warn('OPENAI_API_KEY', 'missing \u2014 the 3 shared scene plates cannot be generated (7/10 image slots still work)');
}

if (config.copyProvider === 'anthropic') {
  if (config.anthropic.apiKey) ok('ANTHROPIC_API_KEY', `set \u2014 ${config.anthropic.textModel}`);
  else warn('ANTHROPIC_API_KEY', 'missing \u2014 listings ship deterministic copy instead of refined');
} else if (!config.openai.apiKey) {
  warn('copy provider', 'COPY_PROVIDER=openai but OPENAI_API_KEY is missing');
}

if (!config.canva.clientId) {
  warn('CANVA_CLIENT_ID', 'missing \u2014 optional; PDFs are generated locally regardless');
} else {
  ok('CANVA_CLIENT_ID', 'set');
}

/** ─────────────────── Storage and token ─────────────────────────────────── */

section('Storage');

const storage = inspectStorage({ expectPersistence: false });
ok('data directory', storage.dataDir);
ok('resolved from', describeSource(storage.source));
if (!storage.writable) bad('writable', 'cannot write \u2014 nothing will be saved');
for (const w of storage.warnings) warn('storage', w.slice(0, 96));

const tokenPath = process.env.TOKEN_FILE ?? `${storage.dataDir}/.tokens.json`;
if (!existsSync(tokenPath)) {
  warn('etsy authorisation', `no token at ${tokenPath} \u2014 run: npm run auth etsy`);
} else if (key) {
  try {
    const store = new FileTokenPersistence(tokenPath);
    const status = store.status();
    const etsy = status.find((s) => s.connector === 'etsy');
    if (etsy) {
      ok('etsy authorisation', etsy.expired ? 'stored (access token expired \u2014 refreshes automatically)' : 'stored and valid');
    } else {
      warn('etsy authorisation', 'token file exists but holds no Etsy record');
    }
  } catch (err) {
    bad('etsy authorisation', err instanceof Error ? err.message.slice(0, 80) : String(err));
  }
}

/** ─────────────────── Verdict ───────────────────────────────────────────── */

section('Verdict');

if (problems === 0 && warnings === 0) {
  console.log('  Everything checks out. Try: npm run publish -- --count 3 --dry-run\n');
} else if (problems === 0) {
  console.log(`  No blockers, ${warnings} warning(s).`);
  console.log('  Dry runs will work. Review the warnings before publishing live.\n');
} else {
  console.log(`  ${problems} blocker(s) and ${warnings} warning(s).`);
  console.log('  Fix the \u2717 lines above; live publishing will refuse until then.\n');
}

process.exit(problems > 0 ? 1 : 0);
