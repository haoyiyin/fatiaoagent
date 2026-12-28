# syntax=docker/dockerfile:1.7
# Fatiao Agent — multi-arch Linux WebUI image (linux/amd64 + linux/arm64).
# Build from the repository root:
#   docker buildx build --platform linux/amd64,linux/arm64 \
#     -f deploy/linux/Dockerfile -t fatiao-agent-linux .

# ---------------------------------------------------------------------------
# Stage 1: builder — install dependencies, build renderer/worker/web server,
# stage the arch-independent Linux office wasm engine, prune dev dependencies.
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim AS builder
ARG TARGETARCH

ENV PNPM_HOME=/root/.local/share/pnpm \
    PATH=/root/.local/share/pnpm:$PATH \
    CI=1

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      python3 \
      build-essential \
      ca-certificates \
      git \
      curl \
 && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

WORKDIR /src

# Workspace manifests first so dependency installation is cached.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/desktop/package.json ./apps/desktop/package.json
COPY packages/shared/package.json ./packages/shared/package.json
RUN pnpm install --frozen-lockfile

# Source and build.
COPY packages/shared ./packages/shared
COPY apps/desktop ./apps/desktop

RUN NODE_OPTIONS=--max-old-space-size=4096 pnpm --filter fatiao-desktop run build \
 && pnpm --filter fatiao-desktop run build:web-server \
 && node apps/desktop/scripts/stage-office-engine.mjs --platform linux-x64

# Prune dev-only packages while keeping the production runtime dependency tree
# (better-sqlite3, @ff-labs/fff-node + matching platform binary package,
# @silvia-odwyer/photon-node, ws, @earendil-works/pi-*, pdfjs-dist, ...).
# `pnpm prune` preserves already-built native modules; fall back to a fresh
# production install if the hoisted workspace layout rejects pruning.
RUN set -eux; \
    pnpm prune --prod --ignore-scripts || pnpm install --prod --frozen-lockfile --ignore-scripts; \
    rm -rf node_modules/.cache \
           node_modules/.tmp \
           apps/desktop/dist-electron \
           apps/desktop/e2e \
           apps/desktop/scripts

# ---------------------------------------------------------------------------
# Stage 2: runtime — Debian Chromium (native amd64 + arm64 debs), CJK/Latin
# fonts, tini PID 1, non-root fatiao user, and the built WebUI runtime.
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim AS runtime

LABEL org.opencontainers.image.source="https://github.com/haoyiyin/fatiaoagent"
LABEL org.opencontainers.image.licenses="AGPL-3.0-only"

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium \
      fonts-noto-cjk \
      fonts-liberation \
      fonts-dejavu-core \
      ca-certificates \
      git \
      curl \
      python3 \
      tini \
 && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 10001 fatiao \
 && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin fatiao \
 && mkdir -p /data /app \
 && chown -R fatiao:fatiao /data /app

WORKDIR /app

COPY --from=builder --chown=fatiao:fatiao /src/package.json /app/package.json
COPY --from=builder --chown=fatiao:fatiao /src/node_modules /app/node_modules
COPY --from=builder --chown=fatiao:fatiao /src/packages/shared /app/packages/shared
COPY --from=builder --chown=fatiao:fatiao /src/apps/desktop/package.json /app/apps/desktop/package.json
COPY --from=builder --chown=fatiao:fatiao /src/apps/desktop/out/web /app/apps/desktop/out/web
COPY --from=builder --chown=fatiao:fatiao /src/apps/desktop/out/renderer /app/apps/desktop/out/renderer
COPY --from=builder --chown=fatiao:fatiao /src/apps/desktop/out/main/agentWorker.js /app/apps/desktop/out/main/agentWorker.js
COPY --from=builder --chown=fatiao:fatiao /src/apps/desktop/out/main/modelRuntime.mjs /app/apps/desktop/out/main/modelRuntime.mjs
COPY --from=builder --chown=fatiao:fatiao /src/apps/desktop/resources /app/apps/desktop/resources

COPY --chmod=0755 deploy/linux/entrypoint.sh /usr/local/bin/fatiao-entrypoint.sh

ENV FATIAO_DATA_ROOT=/data \
    FATIAO_WEB_HOST=0.0.0.0 \
    FATIAO_WEB_PORT=18790 \
    FATIAO_CHROMIUM_PATH=/usr/bin/chromium \
    FATIAO_CHROMIUM_IDLE_MS=300000 \
    FATIAO_CHROMIUM_NO_SANDBOX=1 \
    FATIAO_WEB_PACKAGED=1 \
    NODE_ENV=production

USER fatiao
WORKDIR /app
VOLUME ["/data"]
EXPOSE 18790

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl --noproxy '*' -fsS http://127.0.0.1:${FATIAO_WEB_PORT:-18790}/api/health || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/fatiao-entrypoint.sh"]
