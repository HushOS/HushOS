FROM oven/bun:1.4.5 AS manifests
WORKDIR /app
COPY package.json bun.lock ./
# Dependency patches bun install applies (package.json's patchedDependencies).
COPY patches ./patches
# Tarballs the lockfile installs from the repository rather than a CDN (CONTRIBUTING.md, Vendored packages).
COPY vendor ./vendor
COPY apps/web/package.json ./apps/web/package.json
COPY packages/crypto/package.json ./packages/crypto/package.json
COPY packages/env/package.json ./packages/env/package.json
COPY packages/auth/package.json ./packages/auth/package.json
COPY packages/billing/package.json ./packages/billing/package.json
COPY packages/emails/package.json ./packages/emails/package.json
COPY packages/config/package.json ./packages/config/package.json
COPY packages/db/package.json ./packages/db/package.json
COPY packages/drive/package.json ./packages/drive/package.json
COPY packages/groups/package.json ./packages/groups/package.json
COPY packages/jobs/package.json ./packages/jobs/package.json
COPY packages/logging/package.json ./packages/logging/package.json
COPY packages/shared/package.json ./packages/shared/package.json
COPY packages/tokens/package.json ./packages/tokens/package.json
COPY packages/utils/package.json ./packages/utils/package.json

FROM manifests AS migration-deps
RUN bun install --frozen-lockfile --filter @hushos/db

FROM oven/bun:1.4.5 AS build
WORKDIR /app
COPY --from=manifests /app ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build --filter=@hushos/web

FROM oven/bun:1.4.5-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=5173
# What does not wait for the build comes first, so it runs beside it (BuildKit builds
# independent stages at once, but a stage's steps in order): the base image and Drizzle Kit
# copy while the app builds, not after.
COPY --from=migration-deps /app/node_modules ./node_modules
COPY --from=migration-deps /app/packages/db/node_modules ./packages/db/node_modules
COPY --from=migration-deps /app/packages/env/node_modules ./packages/env/node_modules
COPY packages/env/package.json ./packages/env/package.json
COPY packages/env/src ./packages/env/src
COPY packages/db/package.json packages/db/drizzle.config.ts ./packages/db/
COPY packages/db/src/schema ./packages/db/src/schema
COPY packages/db/drizzle ./packages/db/drizzle
COPY --chmod=755 apps/web/docker-entrypoint.sh /usr/local/bin/hushos-entrypoint
COPY --from=build /app/apps/web/.output ./.output
# Last: it differs on every commit, and a layer after it could not come from a cache.
ARG RELEASE_SHA
ENV HUSHOS_RELEASE_SHA=$RELEASE_SHA
USER root
EXPOSE 5173
ENTRYPOINT ["hushos-entrypoint"]
CMD ["bun", ".output/server/index.mjs"]
