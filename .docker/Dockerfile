# syntax=docker/dockerfile:1
ARG BUN_VERSION=1.4.4

FROM oven/bun:${BUN_VERSION} AS build
WORKDIR /app
ENV CI=true POSTROOM_SKIP_HOOK_INSTALL=1

# The local Drawer adapter is a dependency and must be present during installation.
COPY package.json bun.lock ./
COPY packages ./packages
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --ignore-scripts

COPY . .
RUN bun run build

FROM oven/bun:${BUN_VERSION} AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    NITRO_HOST=0.0.0.0 \
    PORT=3010 \
    NITRO_PORT=3010

COPY --from=build --chown=bun:bun /app/.output ./.output
RUN mkdir -p /app/.data && chown bun:bun /app/.data

USER bun
EXPOSE 3010
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD bun -e 'const r = await fetch(`http://127.0.0.1:${process.env.PORT || 3010}/api/auth/session`); if (!r.ok) process.exit(1)'
CMD ["bun", ".output/server/index.mjs"]
