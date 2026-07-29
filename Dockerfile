# The scheduled publisher — the only thing you need to deploy.
#
# There is no `npm install` and no build step in this image, which is not a
# shortcut but a consequence of the design: the four packages this needs have
# zero runtime dependencies, and Node runs their TypeScript directly via type
# stripping. The result is ~670KB of source on top of the base image.
#
# What it deliberately leaves out: apps/api, apps/worker, apps/web, packages/db,
# Postgres and Redis. Those exist for the queue-based platform. A one-operator
# shop publishing 15 listings a day needs a cron job, not four services.
#
#   docker build -t artisan-forge .
#   docker run --rm \
#     -v artisan-forge-data:/app/data \
#     -e ENCRYPTION_KEY=... -e ETSY_KEYSTRING=... -e ETSY_SHOP_ID=... \
#     artisan-forge
#
# The volume is not optional. /app/data holds the encrypted refresh token, the
# published-SKU ledger and the shared scene plates. Without it every run
# re-authorises, re-publishes and regenerates the plates.

# 22.6+ is required: --experimental-strip-types does not exist before it, and on
# an older runtime every script fails with ERR_UNKNOWN_FILE_EXTENSION.
FROM node:22-alpine

WORKDIR /app

# Copied individually rather than with `COPY . .` so an unrelated change to the
# web app or the Prisma schema does not invalidate this layer.
COPY package.json ./
COPY packages/core/package.json      packages/core/
COPY packages/render/package.json    packages/render/
COPY packages/imaging/package.json   packages/imaging/
COPY packages/connectors/package.json packages/connectors/

# Workspace symlinks. packages/imaging imports @artisan-forge/render as a bare
# specifier, so this is required — but it needs no registry access, which is why
# the image builds offline.
RUN mkdir -p node_modules/@artisan-forge \
 && for p in core render imaging connectors; do \
      ln -sfn ../../packages/$p node_modules/@artisan-forge/$p; \
    done

COPY packages/core/src       packages/core/src
COPY packages/render/src     packages/render/src
COPY packages/imaging/src    packages/imaging/src
COPY packages/connectors/src packages/connectors/src
COPY scripts                 scripts
# Competitor corpus. Without it SEO falls back to seed keywords, which the CSV
# marks in its seo_source column rather than failing silently.
COPY data/samples            data/samples

# Persistent state lives here. Declared so a host that auto-provisions volumes
# picks the right path.
VOLUME ["/app/data"]

ENV NODE_ENV=production \
    ARTIFACTS_DIR=/app/data/artifacts \
    TOKEN_FILE=/app/data/.tokens.json \
    LEDGER_FILE=/app/data/ledger.json \
    LISTINGS_PER_RUN=15 \
    # Safe by default. Publishing to a live shop must be a deliberate act, never
    # something that happens because a variable went unset.
    DRY_RUN=true

# Fails fast if the runtime is too old to strip types, rather than surfacing as a
# confusing module-resolution error at run time.
RUN node --experimental-strip-types --conditions development \
      -e "if (!process.version.match(/^v(2[2-9]|[3-9]\d)/)) { throw new Error('Node 22.6+ required, got ' + process.version); } console.log('runtime ok:', process.version)"

# Non-root. The volume must be writable by this user.
RUN addgroup -S forge && adduser -S forge -G forge \
 && mkdir -p /app/data && chown -R forge:forge /app
USER forge

# One run publishes today's batch and exits, which is what a scheduler wants.
# Override with `--dry-run` to inspect, or `--csv path` to export the plan.
CMD ["sh", "-c", "node --experimental-strip-types --conditions development scripts/publish.ts --count ${LISTINGS_PER_RUN} $([ \"$DRY_RUN\" = \"false\" ] && echo --live || echo --dry-run)"]
