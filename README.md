# Fly Monitor

Production-grade, lightweight, self-hosted **Fly.io Multi-Account & Multi-Organization Monitoring and Operations Platform**.

## Deployment Modes (Strictly Two)

1. **Cloudflare Native** — `Workers + Static Assets + D1 + Cron Triggers` (optional KV & R2). Designed for the Cloudflare Free Plan.
2. **Docker Standalone** — Single lightweight Node.js 22 container with built-in UI, `node:sqlite` (WAL), bounded LRU cache, persistent scheduler, HTTP/HTTPS/SOCKS5 proxy transport, and optional `flyctl` adapter. Runs comfortably inside a 256MB memory limit.

No Hybrid Mode, no Companion Runtime, no external Redis/Postgres required.

## Core Capabilities

- **Multi-Account & Multi-Org Management**: AES-256-GCM encrypted Fly.io tokens, automatic organization discovery & deduplication, per-account transport isolation.
- **Applications & Machines**: Full lifecycle controls (`start`, `stop`, `restart`, `suspend`, `cordon`, `uncordon`), lease-protected machine updates, volumes, networking IPs & TLS certificates, secrets metadata (never plaintext), HTTP log polling with redaction.
- **Deployments**: Official Fly.io Deployments API (`api.fly.io/api/v1`) for GitHub ref & OCI container image deployments, single-app deployment lock, previous image snapshot.
- **Official Billing & Budgets**: Verified `fly.io/api/v1/organizations/{slug}/billing` REST API, versioned Billing Policy Engine (`2026-12`), exact integer-cents accounting, month-end forecast, configurable soft budget alerts, explicit data confidence badges (`Official`, `Forecast`, `Cached`, `Unavailable`).
- **Monitoring & Traffic**: On-demand Prometheus MetricsQL (`api.fly.io/prometheus/{org}`) with adaptive step sizing and traffic telemetry.
- **Persistent Jobs, Automation & Notifications**: Lease-backed job queue with crash recovery, single-resource mutex, idempotency keys, Telegram/Discord/WeCom/Webhook (SSRF-guarded)/In-App alerts.
- **API Explorer & Self-Monitoring**: Allowlisted verified Fly.io endpoint catalog (read-only by default), live RSS/Heap/Cgroup/Event Loop Lag & D1/Budget diagnostics, encrypted cross-runtime backup & restore.

## Quick Start

### Docker Standalone

```bash
cp .env.example .env
# Edit MASTER_ENCRYPTION_KEY and SESSION_SECRET
docker compose up -d --build
```

Open `http://localhost:8080` to initialize the administrator account.

### Cloudflare Native

```bash
pnpm install
pnpm run build:web
npx wrangler d1 create fly-monitor
# Put the database_id into wrangler.jsonc
npx wrangler secret put MASTER_ENCRYPTION_KEY
npx wrangler secret put SESSION_SECRET
pnpm run cf:migrate:remote
pnpm run cf:deploy
```

## Documentation

- [中文说明 (README_zh.md)](./README_zh.md)
- [Architecture](./docs/architecture.md) · [ADR-0001](./docs/adr/0001-dual-runtime-architecture.md)
- [API Coverage Matrix](./docs/api-coverage.md)
- [Runtime Compatibility Matrix](./docs/runtime-compatibility.md)
- [Cloudflare Deployment](./docs/deployment-cloudflare.md) · [Docker Deployment](./docs/deployment-docker.md)
- [Billing Policy & Accuracy](./docs/billing.md) · [Security Model](./docs/security.md)
- [Performance & Memory Report](./docs/performance.md) · [Backup & Restore](./docs/backup-and-restore.md)
- [Design System](./DESIGN.md) · [Troubleshooting](./docs/troubleshooting.md)
