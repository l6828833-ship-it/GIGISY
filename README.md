# Artisan Forge

AI-powered digital product automation for Etsy sellers. Feed it competitor scrape
data, tell it how many products you want, and it works backwards from the market:
scores the competition, mines their tags and copy, generates imagery, fills a
Canva Brand Template, writes the listing, and publishes to Etsy.

The core idea is that **"make me 10 products" is a portfolio problem, not ten
independent problems.** Ten near-identical calendar listings cannibalise each
other's ranking. So the planner clusters your competitor data into real niches,
allocates slots by opportunity, and differentiates by visual style — then refuses
to ship two listings whose titles are more than 82% similar.

---

## Try it in 30 seconds, with no setup

The intelligence engine is dependency-free and runs directly on Node 20+ type
stripping. No install, no database, no API keys:

```bash
# Score competitors, mine tag economics, detect niches
npm run analyze -- data/samples/competitors.sample.json

# Turn that into N complete, Etsy-validated listing plans
npm run plan -- --count 3 --prompt "2026 minimalist calendar, watercolour floral cover"

# 73 assertions covering Etsy's rules and every regression found against real data
npm run test:core
```

`data/samples/competitors.sample.json` contains two real scraped listings, so the
output is genuine analysis rather than a mock.

---

## What the analysis actually produces

Running `npm run analyze` on the two sample listings:

```
1632602645  2026 Calendar 2026 Monthly Planner Landscape Elegant Monthly …
  opportunity  █████████████░░░░░░░░░░░  55.7   (upstream feed said: 48)
  demand       ████████████████████████  98.6
  competition  ███████████████████████░  97.6  (higher = harder)
  exec. gap    ███░░░░░░░░░░░░░░░░░░░░░  12.0
  why:
    · Strong demand (99/100): ~1882 est. monthly sales, 748 favourites.
    · Hard competitive field (98/100) — incumbent shop has 39988 lifetime sales.
    · Reported age 2d contradicts 205 reviews — likely a renewed listing.
      Using a 205d floor and ignoring lifetime-per-day rates.
```

That last line is a data-quality guard worth calling out. The sample feed reports
`daysSinceListed: 2` for a listing with 205 reviews and a 4-year-old shop, which
also yields a nonsense `favoritesPerDayLifetime: 374`. Etsy resets a listing's
creation date on renewal. Trusting it would rank every renewed listing as an
explosive new entrant, so `assessAge()` detects the contradiction, derives a
review-based age floor, and drops the confidence score.

### Tag economics

Raw search volume is a trap, and the engine treats it as an inverted-U signal:

| Tag | Volume | Class | Efficiency |
| --- | --- | --- | --- |
| `pta pto flyer` | 662.5k | long-tail-gold | **75.2** |
| `calendar landscape` | 931.1k | long-tail-gold | **69.1** |
| `editable calendar` | 2.8M | mid-tail | 61.2 |
| `school year calendar` | 11.3M | head-term | 55.0 |
| `monthly planner 2026` | 28M | head-term | 50.8 |

A 28M-volume query is *worse* than a 900k one for a shop with no authority,
because page one belongs permanently to established sellers. Scoring reach
linearly on volume ranks unwinnable terms first — which is exactly backwards, and
was one of the bugs caught by running against this data.

---

## Architecture

```
                    ┌──────────────── Next.js 15 dashboard ────────────────┐
                    │  opportunity explorer · batch planner · live monitor │
                    └───────────────────────┬──────────────────────────────┘
                                            │ REST + SSE
                    ┌───────────────────────▼──────────────────────────────┐
                    │  Fastify API   /api/plan/preview  (free, no network) │
                    │                /api/plan/execute  (enqueues a batch) │
                    │                /api/events        (SSE progress)     │
                    │                /metrics           (Prometheus)       │
                    └───────────┬───────────────────────────┬──────────────┘
                                │ BullMQ (Redis)            │ Prisma
              ┌─────────────────▼─────────────────┐  ┌──────▼───────┐
              │  batch worker (concurrency 1)     │  │  PostgreSQL  │
              │   corpus analysis → vision → plan │  └──────────────┘
              │   → fan out one job per product   │
              └─────────────────┬─────────────────┘
                                │
              ┌─────────────────▼──────────────────────────────────────────┐
              │  product worker — resumable stage pipeline                 │
              │                                                            │
              │  research → vision → blueprint → imagegen → canva          │
              │                                    → copy → assemble       │
              │                                           → publish        │
              └──┬──────────┬──────────────┬──────────────┬────────────────┘
                 │          │              │              │
          OpenAI gpt-image  OpenAI vision  Canva Connect  Etsy Open API v3
                            GPT-4.1/Claude  Autofill       (draft → active)
```

### Package layout

| Path | Role | Runtime dependencies |
| --- | --- | --- |
| `packages/core` | Etsy constraints, scoring, tag economics, SEO synthesis, batch planning | **none** |
| `packages/connectors` | OpenAI, Canva, Etsy, Anthropic clients; OAuth PKCE; rate limiting | **none** (native `fetch` + `node:crypto`) |
| `packages/db` | Prisma schema, encrypted token store, repositories | `@prisma/client` |
| `apps/worker` | BullMQ workers, stage pipeline, Prometheus metrics | `bullmq`, `pino`, `prom-client` |
| `apps/api` | Fastify REST + SSE + OAuth callbacks | `fastify`, `zod` |
| `apps/web` | Next.js 15 + React 19 + Tailwind dashboard | `next`, `react` |

`core` and `connectors` being dependency-free is deliberate: the entire
intelligence layer is testable and runnable without a database, a queue, or a
bundler, which is why `npm run analyze` works on a clean checkout.

---

## Design decisions worth knowing

**Preview is free and separate from execute.** `/api/plan/preview` runs the whole
intelligence and SEO pipeline with zero external calls. You see the exact titles,
all 13 tags with per-tag reasoning, the full description, and every image prompt
before spending anything.

**Deterministic SEO, LLM polish.** The description skeleton — section order,
front-loaded keyphrase, licence and delivery language — is generated
deterministically and validated against Etsy's limits. The LLM only rewrites
sentences inside it. Every model output is then re-checked: if it drops a section,
collapses the bullet list, loses the keyphrase from the opening line, injects a
URL, or blows the 140-character title budget, it is **rejected and the
deterministic copy ships instead**. Bad model output degrades quality, never
correctness.

**BLOCKED is not FAILED.** A missing `OPENAI_API_KEY` is a configuration state,
not an outage. Stages that lack credentials report `BLOCKED`, the run finishes as
`PARTIAL`, and everything else still completes. "Your run failed" when the truth
is "you haven't connected Etsy yet, and here are the ten images and the Canva
design it produced anyway" would be the most annoying possible behaviour.

**One retry layer, not two.** BullMQ retries the whole job; the orchestrator makes
that cheap by skipping stages already recorded as `SUCCEEDED` and never
regenerating an asset already on disk. Attempt #2 of a run that died in `canva`
costs one Canva call, not ten image generations. Nested retry loops would multiply
into 16 attempts against a rate-limited provider.

**Etsy listings are always created as drafts first.** A digital listing cannot be
activated until it has a file attached, so the order is create-draft → images →
file → activate. That is also the safety property we want: an interrupted run
leaves an unpublished draft, never a broken live listing.

**Idempotency via deterministic blueprint hashes.** `blueprintId` is a hash of the
brief, niche and title. Re-running the same plan reuses the same `Product` row
instead of publishing a duplicate listing.

**Dry run is the default, and needs two opt-ins to disable.** The request must send
`dryRun: false` *and* the server must have `DRY_RUN=false`. Either one alone keeps
the run safe.

---

## Full setup

### 1. Install and start infrastructure

```bash
npm install
npm run infra:up          # postgres, redis, prometheus, grafana
```

### 2. Configure

```bash
cp .env.example .env
openssl rand -hex 32      # → ENCRYPTION_KEY
openssl rand -hex 32      # → OAUTH_STATE_SECRET
```

| Variable | Where to get it |
| --- | --- |
| `OPENAI_API_KEY` | <https://platform.openai.com/api-keys> |
| `ANTHROPIC_API_KEY` | <https://console.anthropic.com/settings/keys> |
| `CANVA_CLIENT_ID` / `_SECRET` | <https://www.canva.com/developers/> — enable `design:content:write`, `asset:write`, `brandtemplate:content:read` |
| `CANVA_DEFAULT_BRAND_TEMPLATE_ID` | The Brand Template to autofill (**requires a Canva Enterprise plan**) |
| `ETSY_KEYSTRING` / `ETSY_SHARED_SECRET` | <https://www.etsy.com/developers/your-apps> |
| `ETSY_SHOP_ID` | `GET /v3/application/shops?shop_name=YourShop` |

Everything is optional at boot. Missing credentials produce `BLOCKED` stages, not
crashes.

### 3. Database

```bash
npm run db:generate
npm run db:push
```

### 4. Run

```bash
npm run dev:api      # :4000
npm run dev:worker
npm run dev:web      # :3000
```

Then open <http://localhost:3000>, connect Canva and Etsy on `/settings`, and
plan a batch on `/plan`.

### 5. Load competitor data

```bash
curl -X POST http://localhost:4000/api/competitors/ingest \
  -H 'Content-Type: application/json' \
  -d @data/samples/competitors.sample.json
```

The ingest endpoint is deliberately permissive: only `listingId` and `title` are
required, everything analytic is optional, and unknown fields are preserved in a
`raw` column so a future scoring change can use them without a re-scrape.

---

## Canva Brand Template contract

Autofill matches on **field names defined inside your Brand Template**. Rename a
field in Canva and the pipeline must change with it. Create these fields:

| Field | Type | Filled with |
| --- | --- | --- |
| `headline` | text | Primary keyphrase, title-cased |
| `subheadline` | text | Strongest secondary keyphrase |
| `year` | text | Year or year range parsed from the title |
| `detail` | text | `US Letter + A4 · Instant Download` |
| `footer` | text | `Editable in Canva · Personal Use` |
| `hero_image` | image | Generated slot 1 |
| `background_image` | image | Generated slot 2 |

A name mismatch does **not** raise an API error — Canva silently returns a design
with empty placeholders. That is why `buildDeliverable` reads the template's
declared schema first and warns about unknown or unfilled fields.

---

## Monitoring

- Prometheus <http://localhost:9090>
- Grafana <http://localhost:3001> (`admin` / `GRAFANA_ADMIN_PASSWORD`)

The dashboard is provisioned automatically. Metrics keep cardinality low
deliberately — labels are stage names, connector names and status enums, never
listing ids or run ids.

Two quality metrics are worth watching, because they catch problems that produce
*plausible but worse* listings rather than errors:

- `forge_validation_rejections_total` — our own generator produced a payload Etsy
  would reject. This is a bug in the SEO synthesiser, not an outage.
- `forge_copy_rejections_total` — the LLM keeps failing integrity checks, so
  deterministic copy is shipping instead. The prompt or model has drifted.

---

## Sandbox limitations in this checkout

This repository was built in an environment where the npm registry was
unreachable, which has two consequences:

- `packages/core` is fully verified: it compiles with `tsc` and passes 73
  assertions executed against the real sample data.
- `packages/connectors` compiles clean but its runtime paths were never executed
  against live provider APIs. Treat the first live run as an integration test.
- `packages/db`, `apps/*` cannot typecheck until `npm install` and
  `prisma generate` have run, since they depend on generated Prisma types and
  installed framework types.

Recommended first steps on a machine with network access:

```bash
npm install
npm run db:generate
npm run typecheck        # core + connectors
npm run test:core        # should report 73 passed, 0 failed
npm run analyze -- data/samples/competitors.sample.json
```

---

## What is not built

Being explicit so nothing here is mistaken for working:

- **No scraper.** The platform consumes scrape output; it does not collect it.
- **No authentication on the API.** It assumes a single trusted operator on
  localhost. Do not expose it without adding auth.
- **The digital deliverable is the Canva export.** A real shop usually sells a PDF
  containing clickable template links plus instructions; generating that
  instruction PDF is not implemented.
- **Cost figures are estimates** from a hand-maintained table in
  `apps/worker/src/metrics.ts`, not billing data.
- **Momentum scores are provisional on first ingest.** Velocity needs two
  snapshots; the schema is built for it (`ListingSnapshot` is append-only) but a
  single scrape can only estimate.
