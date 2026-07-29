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

# No VOLUME instruction on purpose.
#
# Railway rejects it at build time ("docker VOLUME is not supported, use Railway
# Volumes") because it provisions and mounts volumes itself from service settings.
# Declaring it here is also redundant everywhere else: `docker run -v` and every
# other host mount a path regardless of whether the image declares it.
#
# Mount your volume at /app/data. The publisher auto-detects Railway's
# RAILWAY_VOLUME_MOUNT_PATH, so any mount path works without extra configuration.

# DATA_DIR drives every stateful path. The publisher prefers
# RAILWAY_VOLUME_MOUNT_PATH when present, so this is the fallback for other hosts.
# RUN_MODE=server is the default because it is what makes a Railway public domain
# work. A pure cron container has no HTTP listener, so attaching a domain to it
# yields "Application failed to respond" — the service is behaving correctly and
# the URL simply points at nothing. Server mode answers health checks, serves a
# status page, and schedules the batch internally.
#
# Set RUN_MODE=cron for Railway's cron schedule or any external scheduler; the
# process then publishes once and exits.
ENV NODE_ENV=production \
    RUN_MODE=server \
    PUBLISH_AT_UTC=14:00 \
    DATA_DIR=/app/data \
    LISTINGS_PER_RUN=15 \
    # ETSY_REFRESH_TOKEN seeds the token store on first boot, so no file needs to
    # be copied onto the volume. Get the value with:
    #   npm run auth etsy && npm run auth etsy --show-refresh-token
    # It is a bootstrap only: refreshed tokens are written to the volume after.
    ETSY_REFRESH_TOKEN= \
    # Safe by default. Publishing to a live shop must be a deliberate act, never
    # something that happens because a variable went unset.
    DRY_RUN=true

# Fails fast if the runtime is too old to strip types, rather than surfacing as a
# confusing module-resolution error at run time.
RUN node --experimental-strip-types --conditions development \
      -e "if (!process.version.match(/^v(2[2-9]|[3-9]\d)/)) { throw new Error('Node 22.6+ required, got ' + process.version); } console.log('runtime ok:', process.version)"

RUN mkdir -p /app/data

# Deliberately running as root.
#
# Railway (and several other hosts) mount volumes owned by root, so a non-root
# process gets EACCES on its first write — which surfaces as a failed cron run
# with a permissions error rather than anything pointing at the volume. The
# container is single-tenant and runs one scheduled task, so the isolation a
# non-root user would add is marginal against that failure mode.
#
# If your host mounts volumes with a writable non-root owner, add:
#   RUN addgroup -S forge && adduser -S forge -G forge && chown -R forge:forge /app
#   USER forge

EXPOSE 3000

# server: long-running, answers health checks, schedules the batch itself.
# cron:   publishes one batch and exits, for an external scheduler.
CMD ["sh", "-c", "if [ \"$RUN_MODE\" = \"cron\" ]; then \
  node --experimental-strip-types --conditions development scripts/publish.ts \
    --count ${LISTINGS_PER_RUN} $([ \"$DRY_RUN\" = \"false\" ] && echo --live || echo --dry-run); \
else \
  node --experimental-strip-types --conditions development scripts/serve.ts; \
fi"]
