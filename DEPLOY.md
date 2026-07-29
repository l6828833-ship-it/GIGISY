# Deployment

## Why you saw three services

Your host detected the three workspaces under `apps/` and created one service each.
Two failed, and the split is diagnostic rather than random:

| Service | Depends on | Result |
| --- | --- | --- |
| `web` | `@artisan-forge/core` only — zero dependencies | **built fine** |
| `api` | `@artisan-forge/db` → Prisma | build failed |
| `worker` | `@artisan-forge/db` → Prisma | build failed |

`packages/db/src/client.ts` imports from `../generated/client/`, which does not
exist in the repository. It is produced by `prisma generate` and is gitignored,
because generated clients are platform-specific and should never be committed.
There was no root `postinstall`, so on a clean checkout it never ran, and `tsc`
failed on a missing module. `web` built because it never touches `db` — it talks
to the API over HTTP.

That is now fixed by a root `postinstall`. But first decide whether you want these
services at all.

---

## Decide which architecture you are running

### Option A — lean (recommended for a one-operator shop)

**Deploy nothing. Delete the `api` and `worker` services.**

The publisher is a scheduled script. It needs no server, no queue and no database:

```bash
npm run auth etsy                    # once, ever
npm run csv                          # plan the catalogue
npm run publish -- --count 15 --live # daily
```

`npm run auth` runs a one-shot loopback listener to catch the OAuth redirect, then
writes an **encrypted** token file. The publisher refreshes from that file
indefinitely, which is what removes the API and database from the picture.

Run it as a scheduled job — GitHub Actions on a cron, a Railway cron service, or
`crontab` on any box. Requirements:

| Need | Why |
| --- | --- |
| A persistent volume or secret for `data/.tokens.json` | The refresh token must survive between runs |
| `ENCRYPTION_KEY` | Decrypts the token file. Same value every run, or you must re-authorise |
| `ETSY_KEYSTRING`, `ETSY_SHARED_SECRET`, `ETSY_SHOP_ID` | Etsy API access |
| ~2 minutes of CPU per 15 listings | Rendering PDFs and images |

Keep the `web` service only if you want the dashboard. It is read-only and calls
the API, so with the API deleted it will show "API unreachable" — which is
accurate. Delete it too unless you are running Option B.

**Cost: one scheduled job, a few minutes a day.**

### Option B — full platform

Deploy all three when several people share the shop, when you want live pipeline
monitoring, or when a batch can fail halfway and needs operator intervention.
Requires Postgres and Redis alongside.

---

## Fix this first, whichever option you pick

**There is no `package-lock.json` committed.** That is likely a bigger cause of
the failed builds than Prisma was:

- `npm ci` cannot run at all without a lockfile, and most hosts default to it.
- Even where `npm install` is used, builds are not reproducible — a transitive
  dependency can change under you between two deploys of the same commit.

I cannot generate it here (this environment has no npm registry access). On your
machine:

```bash
npm install
git add package-lock.json
git commit -m "chore: commit lockfile for reproducible installs"
```

Two other things were guaranteed to break and are now fixed in code:

| Problem | Fix |
| --- | --- |
| Nothing read `$PORT`, which is what hosts inject and route traffic to. The API bound 4000 while the proxy forwarded elsewhere — process starts, log looks healthy, every healthcheck fails | `PORT` now takes precedence over `API_PORT` / `WEB_PORT`; web binds `0.0.0.0` |
| No Node version pinned, so the host chose its own. Type stripping needs >= 22.6, and on Node 20 every source-run script dies with `ERR_UNKNOWN_FILE_EXTENSION` | `.nvmrc` and `engines: >=22.6.0` |

---

## Option B: making the builds pass

The root `package.json` now has:

```json
"postinstall": "prisma generate --schema packages/db/prisma/schema.prisma || echo \"prisma generate skipped\"",
"build": "npm run build -w @artisan-forge/core -w @artisan-forge/render -w @artisan-forge/imaging -w @artisan-forge/connectors -w @artisan-forge/db && npm run build -w @artisan-forge/worker -w @artisan-forge/api"
```

`postinstall` is the actual fix — every host runs it after `npm install`, so the
Prisma client exists before `tsc` looks for it. It is tolerant of a missing
`DATABASE_URL` so that generation does not block an install.

### Per-service settings

Set these in your host's dashboard. All three share the repository root as their
build context, because npm workspaces need the root lockfile.

**`api`**

| Setting | Value |
| --- | --- |
| Install | `npm ci` |
| Build | `npm run build -w @artisan-forge/core -w @artisan-forge/render -w @artisan-forge/imaging -w @artisan-forge/connectors -w @artisan-forge/db -w @artisan-forge/worker -w @artisan-forge/api` |
| Start | `node apps/api/dist/index.js` |
| Port | `4000` (or `$PORT`) |
| Health check | `/health` |

**`worker`**

| Setting | Value |
| --- | --- |
| Build | same as `api`, minus the `-w @artisan-forge/api` |
| Start | `node apps/worker/dist/index.js` |
| Port | none — it is not an HTTP service |

**`web`**

| Setting | Value |
| --- | --- |
| Build | `npm run build:web` |
| Start | `npm run start -w @artisan-forge/web` |
| Port | `3000` (or `$PORT`) |

### Required environment variables

`api` and `worker` both need:

```
DATABASE_URL=postgresql://…
REDIS_URL=redis://…
ENCRYPTION_KEY=          # openssl rand -hex 32
OAUTH_STATE_SECRET=      # openssl rand -hex 32
DRY_RUN=true             # leave true until you trust the output
```

Plus whichever provider keys you have — every one is optional, and a missing key
makes its stage report `BLOCKED` rather than failing the run.

`web` needs only `API_PUBLIC_URL` pointing at the deployed `api`.

Run migrations once before first boot:

```bash
npm run db:push        # or: npm run db:migrate
```

---

## Gotchas worth knowing before you retry

**`$PORT` is not read.** The API binds `API_PORT` and web binds `WEB_PORT`. Most
hosts inject `$PORT`. Either set `API_PORT=$PORT` in the service config, or change
the start command.

**The worker holds jobs for minutes.** Image composition and PDF rendering are
CPU-bound and a single product takes 1-2 minutes. `lockDuration` is already 300s
for this reason, but a host that kills idle-looking processes will interrupt runs.

**Artifacts need a persistent volume.** Generated PDFs and images are written to
`ARTIFACTS_DIR` (default `artifacts/`), and `artifacts/_plates` holds the shared
scene plates. On ephemeral storage the plates are regenerated every deploy, which
turns a $0.40 one-time cost into $0.40 per deploy. Mount a volume, or point
`ARTIFACTS_DIR` at object storage.

**`packages/db` cannot be typechecked without generating first.** Run
`npm run db:generate` before any typecheck step. The other four packages are
dependency-free.

**The `development` export condition is source-run only.** Packages resolve to
`src/index.ts` under `--conditions development` and to `dist/index.js` otherwise,
so nothing in a deployed build depends on it. Do not add that flag to a production
start command.

**CI now catches all of this before deploy.** `.github/workflows/ci.yml` has two
jobs. `verify` needs no registry at all — it links the workspaces directly and runs
all 240 assertions plus the catalogue CSV gate in seconds. `build` does the real
install, generates Prisma, builds in dependency order, and asserts the deployable
entry points exist. That second job is the one that would have caught this.

---

## Verifying locally before you redeploy

```bash
npm ci                 # runs postinstall -> prisma generate
npm run typecheck      # core, connectors, render, imaging
npm run build          # everything, in dependency order
npm run test:core      # 73 assertions
npm run render         # 123 checks
npm run images         # 24 checks
npm run cover          # 20 checks
```

If `npm run build` passes locally on a clean `node_modules`, the host will build.
If it fails, the host's log will say the same thing with less context.
