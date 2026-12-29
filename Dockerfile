# syntax=docker/dockerfile:1.7
ARG BUILT_ASSETS=builder
FROM node:22-alpine AS builder
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.34.7 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
COPY web ./web
COPY migrations ./migrations

ARG APP_VERSION=1.0.0
ARG GIT_COMMIT=local
ARG BUILD_TIME=""
ENV APP_VERSION=${APP_VERSION} \
    GIT_COMMIT=${GIT_COMMIT} \
    BUILD_TIME=${BUILD_TIME}

RUN pnpm install --frozen-lockfile && pnpm run build

FROM ${BUILT_ASSETS} AS assets

# Collect only runtime package manifests and built dist outputs (exclude src/, tsconfig, cloudflare runtime)
FROM node:22-alpine AS prod-assets
WORKDIR /stage
COPY --from=assets /app/package.json /app/pnpm-workspace.yaml /app/pnpm-lock.yaml ./
COPY --from=assets /app/apps/standalone/package.json ./apps/standalone/package.json
COPY --from=assets /app/apps/standalone/dist ./apps/standalone/dist
COPY --from=assets /app/web/dist ./web/dist
COPY --from=assets /app/migrations ./migrations
COPY --from=assets /app/packages ./tmp-packages
RUN for pkg in core database security shared providers/fly runtime/node; do \
      mkdir -p "/stage/packages/$pkg" && \
      cp "/stage/tmp-packages/$pkg/package.json" "/stage/packages/$pkg/package.json" && \
      cp -a "/stage/tmp-packages/$pkg/dist" "/stage/packages/$pkg/dist"; \
    done && rm -rf /stage/tmp-packages

# Production runtime image (lean, non-root, zero devDependencies/build tools/source files)
FROM node:22-alpine AS runner
WORKDIR /app

ARG APP_VERSION=1.0.0
ARG GIT_COMMIT=local
ARG BUILD_TIME=""

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    STATIC_DIR=/app/web/dist \
    NODE_OPTIONS="--max-old-space-size=160" \
    APP_VERSION=${APP_VERSION} \
    GIT_COMMIT=${GIT_COMMIT} \
    BUILD_TIME=${BUILD_TIME}

RUN addgroup -S flymon && adduser -S flymon -G flymon && mkdir -p /data && chown -R flymon:flymon /data

COPY --from=prod-assets /stage/ ./

RUN corepack enable && corepack prepare pnpm@10.34.7 --activate \
    && pnpm install --prod --frozen-lockfile --filter @fly-monitor/standalone... \
    && rm -rf /root/.local/share/pnpm /root/.cache /tmp/*

USER flymon
EXPOSE 8080
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1

CMD ["node", "apps/standalone/dist/index.js"]
