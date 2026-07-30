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

The intelligence engine is dependency-free and runs directly on Node 22.6+ type
stripping — no build, no database, no API keys, no registry access. One setup
command creates the workspace symlinks (`npm install` does this too):

```bash
npm run link:workspaces
```

The packages declare a `development` export condition pointing at TypeScript
source, so the scripts resolve `@artisan-forge/*` straight to `src` rather than to
a `dist` that has not been built. Verified by deleting both `node_modules` and
every `dist` and re-running all 240 assertions.


```bash
# Score competitors, mine tag economics, detect niches
npm run analyze -- data/samples/competitors.sample.json

# Turn that into N complete, Etsy-validated listing plans
npm run plan -- --count 3 --prompt "2026 minimalist calendar, watercolour floral cover"

# Plan a 200-listing catalogue with real cost and rate-limit numbers,
# and render the first 3 SKUs to prove the files cost nothing
npm run catalog -- --render 3

# Generate a full set of Etsy listing images with no API calls at all
npm run images -- --theme boho --size 1200

# Generate print-ready PDFs and verify them (123 checks)
npm run render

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

## Reaching hundreds of products

Two things block this, and both are solved in code rather than worked around.

### You do not need Canva Enterprise

Brand Template Autofill — the API that fills text and image fields in a template
— is gated behind **Canva Enterprise**. Most sellers have Pro. Building the
pipeline on Autofill would mean most people cannot use it at all.

So Canva is no longer on the critical path. `packages/render` generates the
sellable PDF directly as vectors:

```
npm run render
  ok    1 Jan 2026 is a Thursday
  ok    all 24 month grids are structurally correct
  ok    Feb 2028 has 29 days
  ok    weekly-planner declares 53 page(s)
  ok    monthly-calendar: all 28 xref offsets resolve to their objects
  123/123 checks passed
```

For a calendar this is genuinely *better* than a design-tool export: exact date
arithmetic, correct leap years, any paper size, any year, print-ready at any
scale, and no font embedding because the standard PDF Type1 fonts are guaranteed
present in every reader.

Canva is now an **optional enhancement**. `detectAutofillSupport()` probes the
account once at startup and picks a strategy:

| Plan | Strategy | What the buyer gets |
| --- | --- | --- |
| Enterprise | `autofill` | Brand Template with individually editable text fields |
| **Pro** | `design-from-asset` | A real, openable, shareable Canva design wrapping the render |
| None | stage reports `BLOCKED` | The print-ready PDFs, which are the actual product |

The Pro tradeoff, stated honestly: the asset is placed as an image, so text on it
is not individually editable the way a Brand Template's fields are. For products
whose value is the *layout* — calendars, planners — that is usually fine, because
buyers edit around the grid rather than retyping dates. For products whose value
is personalising specific text fields, Autofill is genuinely better and
Enterprise is the price of it.

### Listing images are the other half, and they are nearly free

Ten AI images per listing at ~19c each is **$1.90 per listing** — $380 for 200
listings before a single sale. That was the real blocker.

But look at what those ten slots actually contain. **Seven of them are pure
geometry:**

| Slot | Content | Cost |
| --- | --- | --- |
| 1 | Hero product on a clean background | **free** |
| 3 | Colourway grid, four themes | **free** |
| 5 | "What you'll receive" page fan + file list | **free** |
| 6 | US Letter vs A4, drawn to true relative scale | **free** |
| 7 | Three numbered how-it-works panels | **free** |
| 8 | Magnified typography close-up | **free** |
| 9 | Colour vs printer-friendly monochrome | **free** |
| 2 | Desk flat-lay | shared plate |
| 4 | Framed on a wall | shared plate |
| 10 | Held in hands | shared plate |

Those seven are just the product drawn at different scales with labels. Paying an
image model for them is paying 19c for arithmetic.

The three that genuinely need a photograph share a **plate library**: a light oak
desk is the same desk whether the calendar on it is boho or monochrome, 2026 or
undated. So three plates cover the entire catalogue, forever. The plate prompts
deliberately describe an *empty stage* — no calendar, no text, no style — because
baking product specifics into a plate makes it single-use and puts you straight
back to paying per listing.

```
npm run images

  10 slots: 7 free vector, 3 needing a shared plate
   1. Hero product                  412 KB   free-vector
   3. Colourway grid                734 KB   free-vector
   5. What you'll receive           891 KB   free-vector
   ...
  21/21 checks passed
```

`packages/imaging` does this with **zero dependencies**: PNG compression is
`node:zlib`, and text is drawn with a built-in geometric stroke font rather than
a font library. No `sharp`, no native binaries, no platform-specific install.

The full catalogue economics:

```
npm run catalog

  Listings produced     200
  PDF files to render   800

  AI images            $0.40   (3 shared scene plates, once for the whole catalogue)
  Vision analysis      $0.10   (5 calls, batch-level)
  Listing copy         $6.00   (1 per listing)
  Etsy listing fee    $40.00   ($0.20 x 200)
  PDF rendering        $0.00   (vector-generated, not AI)
  Listing images       $0.00   (7/10 slots pure geometry, 3/10 use the plates)
  ------------------------------------------------------------
  TOTAL               $46.50   = $0.23 per listing

  Naive approach     $426.10   (10 AI images per listing)
  You save           $379.43
```

**Etsy's own $0.20 listing fee is now 86% of your entire spend.** Everything else
rounds to nothing, which is the correct shape for this problem.

Free stock photography under a commercial licence works equally well for the
plates, as does a one-off purchased mockup pack. The three prompts are in
`packages/imaging/src/slots.ts` if you want to generate them.

### How 200 distinct listings is not 200 duplicates

Etsy's duplicate-listing policy exists to stop exactly the thing a naive
generator does. `expandCatalog()` builds the catalogue as a matrix of genuinely
different products:

**SKU = product type x year x theme x orientation**

```
 40 x Monthly Calendar                    12pp/file
 40 x Monthly Planner With Writing Space  12pp/file
 40 x Weekly Planner                      53pp/file
 40 x Academic Year Calendar              12pp/file
 20 x Year At A Glance Calendar            1pp/file   (portrait rejected: unreadable)
 20 x Undated Monthly Planner              1pp/file
```

Each axis changes what the buyer receives or how it looks on their wall, and each
maps to different searches. The critical companion decision:

> **Paper size and week start are files *inside* one listing, never separate
> listings.**

Your sample data states the winning pattern outright — one listing shipping "4
PDF files: Letter/A4 x Sunday/Monday start". Splitting those into four listings
would quadruple listing fees, quarter the reviews accumulating per listing, and
read as duplicate spam. So 200 listings ship 800 files.

### Publishing rate is limited by spam review, not the API

```
npm run catalog -- --per-day 15

  One listing costs ~16 Etsy API requests (1 create + 10 images + 4 files + 1 activate).
  Etsy's 10,000 request/day quota therefore caps you at ~625 listings/day.
  That is not the real limit. 15/day is recommended.
  200 listings at 15/day takes 14 days.
```

`scheduleCatalog()` spreads the catalogue across days **and interleaves product
types**, so no single day publishes fifteen recolours of the same calendar — that
pattern is the signature enforcement looks for. It warns when a day lacks spread.

A suspension costs more than a two-week ramp.

---

## The lean path: no database, no queue, no web app

You were right that the full platform is heavier than a one-operator shop needs.
For 15 listings a day the whole job is: pick the next N SKUs, render their files
and images, push them to Etsy, remember what you did. That is a cron job and a
JSON file.

```bash
npm run doctor                       # what is missing, and what each gap blocks
npm run auth etsy                    # once, ever — no server needed
npm run csv                          # plan 200 SKUs -> data/out/catalogue.csv
npm run publish -- --count 3         # dry run: renders everything, touches nothing
npm run publish -- --count 15 --live # today's batch
```

`npm run auth` catches the OAuth redirect with a one-shot loopback listener on
`node:http` and writes an **AES-256-GCM encrypted** token file. The publisher
refreshes from it indefinitely. That is what removes the API service and the
database from this path — previously the only persistent token store was Postgres,
so publishing live meant deploying three services to hold one refresh token.

**Deploying it: one service, not three.** It runs a status page on `/` and
schedules the batch itself, so a public URL works and you can see what published.
Set `RUN_MODE=cron` for a pure scheduled container instead. A `Dockerfile` is
included that builds offline with no install step — ~670KB of source on the base
image. Attach a volume at `/app/data` and give it a daily schedule. See
[DEPLOY.md](./DEPLOY.md).

State lives in `data/out/ledger.json` — the only thing you need to back up. It
makes the command idempotent: a SKU already published is never published twice,
so re-running after a crash is safe.

The queue, database and dashboard earn their place when several people share a
shop, when you want live monitoring, or when a batch fails halfway and needs
operator intervention. Until then, the four scripts above are the entire system.

Every package except `packages/db` runs directly on Node's type stripping, so
there is no build step in this path at all.

### The CSV

200 rows, RFC-4180 quoted, verified to round-trip through a standard parser:

| column | note |
| --- | --- |
| `sku_id` | deterministic hash; the ledger key |
| `publish_date` | from the ramp schedule, ≤15/day, ≥3 product types per day |
| `title` / `title_length` | guaranteed unique and ≤140 chars |
| `tags` | pipe-separated so the field survives CSV parsing |
| `seo_source` | `corpus` or `seed-keywords`, so weak SEO is visible not silent |
| `validation_ok` | Etsy pre-flight result per row |

---

## The cover sheet: the page buyers open first

`npm run cover`

This is the highest-leverage single page in the product, and the corpus says so
outright: *"Instant Download PDF with clickable Canva template links +
step-by-step instructions (page 1)"*.

Getting it right required real PDF link annotations — `/Annots` with a `/URI`
action — because a page of URLs the buyer must retype is the top support burden
in this niche. Verified by parsing the emitted PDF back through the xref table and
confirming each annotation resolves to a Link object with a positive-area rect:

```
  ok    PDF declares link annotations
  ok    each annotation carries a URI action
  ok    every rect has positive area
  ok    rects do not overlap (each row is its own target)
  20/20 checks passed
```

The whole row is the click target, not just the label — buyers routinely miss
plain blue text in a PDF. It also answers the four refund questions (Canva Pro?
why do my colours differ? can I reuse it? can I resell it?) and states the licence
plainly. Every question answered here is a message you do not receive.

The cover sheet takes the fifth of Etsy's five digital file slots and is named to
sort first.

---

## Etsy crops your images three different ways

`npm run images` now verifies this.

Etsy displays listing images at **4:3, 3:4 and 1:1** depending on whether the
buyer is in mobile browse, desktop search, or your shop page. There is no correct
ratio to design for — there is only the region that survives every crop, which for
a square image is the central **75%**.

```
  hero             comp.  96%   4:3 96%  3:4 100%  1:1 100%
  colourways       comp.  81%   4:3 81%  3:4 100%  1:1 100%
  typography       bleed  62%   4:3 69%  3:4  89%  1:1 100%
  ok    every slot survives all three Etsy crops with content intact
  ok    the 1:1 crop retains 100% (metric sanity check)
```

Slots declare their composition. `composed` images have discrete elements that
must all survive, so their content concentrates centrally. `full-bleed` images are
one continuous surface and crop gracefully by definition — a magnified calendar
that loses a third of its frame is still a magnified calendar. Holding those to the
same bar flags correct output as broken.

Sources: [Etsy image requirements](https://help.etsy.com/hc/en-us/articles/115015663347-What-Are-the-Requirements-for-Listing-Photos-),
[multi-ratio cropping behaviour](https://www.designkit.com/blog/etsy-listing-photo-size-guide).
Content was rephrased for compliance with licensing restrictions.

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
              │  research → vision → blueprint → render → imagegen        │
              │                        → canva (optional) → copy           │
              │                                → assemble → publish       │
              └──┬──────────┬──────────────┬──────────────┬────────────────┘
                 │          │              │              │
          local PDF render  local image      Canva Connect  Etsy Open API v3
          ($0, no API)      compositing       (optional)     (draft → active)
                            ($0, 7/10 slots)
                            + 3 shared plates, once
```

### Package layout

| Path | Role | Runtime dependencies |
| --- | --- | --- |
| `packages/core` | Etsy constraints, scoring, tag economics, SEO synthesis, batch + catalogue planning, cost model | **none** |
| `packages/render` | Print-ready vector PDF generation for calendars and planners | **none** |
| `packages/imaging` | PNG codec on `node:zlib`, raster canvas, stroke font, 10 Etsy image slots | **none** |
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
- **Canva share links must be supplied per file.** The cover sheet renders real
  clickable links, but it cannot invent the URLs — pass `templateUrls` mapping
  filename to share link. Without them the sheet renders as print-only rather
  than advertising links that go nowhere.
- **The token file needs persistent storage.** `data/.tokens.json` holds the
  refresh token, so a scheduled job on ephemeral storage must mount a volume or it
  will need re-authorising every run. `ENCRYPTION_KEY` must also be identical
  between runs.
- **SEO quality scales with corpus size.** With the bundled 2-listing sample,
  generated titles contain visible keyword soup (`"2026 boho, boho neutral, pages
  minimalist"`). That is the synthesiser working correctly on almost no data. The
  CSV's `seo_source` column marks these rows, and 25+ competitors fixes it.
- **Scene plates must be supplied once before slots 2, 4 and 10 appear.** Until
  then a listing ships seven images instead of ten, which is a deliberate
  degradation: a synthesised "desk" drawn from rectangles looks worse than having
  seven good images, and a visibly fake mockup costs more in trust than the slot
  gains in completeness.
- **The stroke font is display-only.** It covers digits, uppercase and common
  punctuation, with no kerning pairs or lowercase. That is fine for headings and
  labels on a mockup, and the buyer-facing PDF uses real Helvetica regardless —
  but do not expect it to set body copy.
- **Cost figures are estimates** from a hand-maintained table in
  `apps/worker/src/metrics.ts`, not billing data.
- **Momentum scores are provisional on first ingest.** Velocity needs two
  snapshots; the schema is built for it (`ListingSnapshot` is append-only) but a
  single scrape can only estimate.
