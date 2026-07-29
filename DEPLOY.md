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

## The answer: delete `worker` and `api`. Deploy one scheduled job.

Not one always-on service — one **cron job**. It runs for a couple of minutes,
publishes the day's batch, and exits.

```
  BEFORE                          AFTER
  ┌──────────┐ ┌──────────┐       ┌─────────────────────┐
  │ api      │ │ worker   │       │ publisher (cron)    │
  │ always-on│ │ always-on│  -->  │ ~2 min/day, exits   │
  └──────────┘ └──────────┘       └─────────────────────┘
  ┌──────────┐ + Postgres         + one persistent volume
  │ web      │ + Redis
  └──────────┘
```

### Why this is not a compromise

The publisher needs **no `npm install` and no build**. The four packages it uses
have zero runtime dependencies and Node runs their TypeScript directly, so the
whole deployable surface is ~670KB of source. There is nothing for a server to
serve and nothing to keep warm.

`api` and `worker` existed for two reasons, and both are gone:

| Reason | Status |
| --- | --- |
| Somewhere for the OAuth redirect to land | `npm run auth etsy` runs a one-shot loopback listener |
| Somewhere to persist the refresh token | Encrypted token file on the volume |
| A queue to run stages with retries | The publisher is one pass per SKU and the ledger makes reruns safe |

Keep `web` only if you want the dashboard. It is read-only and calls the API, so
with the API deleted it will report "API unreachable" — accurate, but useless.
Delete it too.

### Deploy it on Railway

A `Dockerfile` and `railway.json` are included. The Dockerfile builds offline — no
registry access, no install step.

**1. Create one service** from this repo. Railway reads `railway.json`, so the
builder and cron schedule are already set:

```json
{
  "build": { "builder": "DOCKERFILE", "dockerfilePath": "Dockerfile" },
  "deploy": { "cronSchedule": "0 14 * * *", "restartPolicyType": "NEVER", "numReplicas": 1 }
}
```

`restartPolicyType: NEVER` matters more than it looks. Railway runs the start
command on schedule and expects the process to exit. With `ALWAYS`, it relaunches
immediately after each run and publishes the next batch, and the next — burning
through the whole catalogue in an afternoon and triggering exactly the spam review
the ramp schedule exists to avoid.

**2. Attach a volume.** Service → Settings → Volumes → mount at `/app/data`.

Railway sets `RAILWAY_VOLUME_MOUNT_PATH` automatically and the publisher reads it,
so any mount path works. Every run logs the resolved paths:

```
  Data dir         /app/data  (from RAILWAY_VOLUME_MOUNT_PATH)
  Ledger           /app/data/ledger.json
```

If `Data dir` shows `data` rather than your mount path, the volume is not attached
and **state is being written to the container filesystem**. The run will look
successful and republish everything tomorrow, so check this line on the first run.

**3. Set variables** (Service → Variables):

```
ENCRYPTION_KEY=          # openssl rand -hex 32 — same value every run
ETSY_KEYSTRING=
ETSY_SHARED_SECRET=
ETSY_SHOP_ID=
OPENAI_API_KEY=          # only for the 3 shared scene plates
LISTINGS_PER_RUN=15
DRY_RUN=true             # flip to false once a dry run looks right
```

**4. Authorise once**, from your machine, then copy the token onto the volume:

```bash
npm run auth etsy                     # writes data/.tokens.json
railway volume mount --path /app/data # or use the dashboard
```

The token file is encrypted with `ENCRYPTION_KEY`, so that value must be identical
locally and on Railway or the job cannot decrypt it. There is no way to run the
loopback OAuth flow inside a cron container, which is why this step is manual.

### Two Railway specifics worth knowing

**`VOLUME` in a Dockerfile is rejected.** Railway errors with *"docker VOLUME at
Line N is not supported, use Railway Volumes"*, because it provisions mounts from
service settings. The instruction has been removed; it was redundant anyway, since
`docker run -v` and every other host mount a path regardless.

**The image runs as root, on purpose.** Railway mounts volumes root-owned, so a
non-root process gets `EACCES` on its first write — surfacing as a failed cron run
with a permissions error and nothing pointing at the volume. The container is
single-tenant running one scheduled task, so the isolation a non-root user would
add is marginal against that. The Dockerfile has the commented-out lines if your
host mounts volumes differently.

### First run, in order

```bash
npm run auth etsy                     # once. Writes the encrypted token.
npm run csv                           # plan 200 SKUs, inspect the CSV
npm run publish -- --count 3          # dry run: renders everything, sends nothing
npm run publish -- --count 15 --live  # then schedule this
```

`DRY_RUN` defaults to `true` and live publishing needs both `DRY_RUN=false` and
`--live`. With no token the job refuses up front and tells you to run `auth`,
rather than failing halfway through a batch.

---

## If you want the full platform instead

Deploy all three services when more than one person shares the shop, when you want
live pipeline monitoring, or when a half-failed batch needs operator intervention.
It needs Postgres and Redis alongside. The per-service settings are below.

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
