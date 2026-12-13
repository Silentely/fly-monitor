<div align="center">

<img src="./web/public/fly-monitor.png" width="88" height="88" alt="" />

# Fly Monitor

**Lightweight, Self-Hosted Multi-Account Fly.io Monitoring & Operations Platform**

*One codebase. Strictly two native deployment modes — Cloudflare Free Plan or a 256MB Docker container.*

<p>
  <a href="./README.md"><strong>English</strong></a> ·
  <a href="./README_zh.md">简体中文</a> ·
  <a href="./docs/deployment-cloudflare.md">Cloudflare Deploy</a> ·
  <a href="./docs/deployment-docker.md">Docker Deploy</a> ·
  <a href="./docs/api-coverage.md">API Coverage</a>
</p>

<p>
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22+" />
  <img src="https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers + D1" />
  <img src="https://img.shields.io/badge/Docker-256MB%20Ready-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker 256MB Ready" />
  <img src="https://img.shields.io/badge/Fly.io-Live%20Verified-7B3FE4?style=flat-square" alt="Fly.io Live Verified" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="License: MIT" /></a>
</p>

</div>

---

## Why Fly Monitor?

Managing multiple Fly.io personal or team accounts across regions quickly becomes fragmented: tokens live in different terminals, billing allowances are hard to track before credits run out, and heavy monitoring stacks cost more than the apps they watch.

**Fly Monitor** unifies multi-account Fly.io operations into a fast, security-first control plane built on Web Standard APIs:

- **Zero external infrastructure bloat** — No Postgres, no Redis, no separate frontend server, no Hybrid/Companion runtime.
- **Canonical organization deduplication** — Automatically resolves Fly.io `rawSlug` vs `personal` aliases so multiple tokens never double-count apps or billing.
- **Honest data confidence** — Every billing metric is tagged with `Official`, `Forecast`, `Cached`, or `Unavailable` in exact integer cents. Never fabricates `$0` when upstream billing is unreachable.
- **Low resource footprint** — See the [Worker bundle size](./docs/deployment-cloudflare.md#deployment-footprint) and [Standalone benchmark](./docs/performance.md#1-standalone-runtime-benchmark). The supplied Compose service sets a **256 MB** memory limit.

---

## Console Screenshots

Captured from a running local instance with sample data.

**Overview · Light theme**

![Console overview showing account, machine, billing, and alert summaries](./docs/screenshots/overview.png)

**Applications & Machines · Dark theme**

![Applications and Machines page showing application status and deployment regions](./docs/screenshots/apps-and-machines.png)

---

## Deployment Modes (Strictly Two)

| Dimension | Cloudflare Native | Docker Standalone |
|---|---|---|
| **Runtime** | Cloudflare Workers + Workers Static Assets | Single Node.js 22 container (built-in UI + API) |
| **Database** | Cloudflare D1 (SQLite) | Built-in `node:sqlite` (WAL mode on `/data`) |
| **Caching** | Optional KV (runs without KV) | Bounded LRU + TTL memory cache |
| **Background Jobs** | Cron Triggers (`*/5 * * * *`) + D1 queue | Persistent interval scheduler + SQLite queue |
| **Per-Account Proxy** | Direct HTTPS only (`PROXY_UNSUPPORTED` guard) | Direct + HTTP / HTTPS / SOCKS5 proxy transport |
| **Resource Footprint** | Cloudflare Free Plan | 256 MB RAM minimum (`512 MB` recommended) |
| **Cross-Runtime Migration** | Encrypted JSON backup / restore (compatible both ways) | Encrypted JSON backup / restore (compatible both ways) |

> See [Runtime Compatibility Matrix](./docs/runtime-compatibility.md) for the complete capability breakdown.

---

## Architecture

```mermaid
flowchart LR
  subgraph Client["Web Console"]
    UI["React 19 + Vite SPA"]
  end

  subgraph Runtimes["Dual Native Runtimes"]
    CF["Cloudflare Worker<br/>(Static Assets + D1 + Cron)"]
    DK["Docker Standalone<br/>(Node 22 + node:sqlite + Proxy)"]
  end

  subgraph Core["Shared Web-Standard Core"]
    API["Hono REST API & Services<br/>(Sync · Billing · Monitoring · Jobs)"]
    SEC["Web Crypto Security<br/>(AES-256-GCM · PBKDF2 · SSRF Guard)"]
    FLY["Unified Fly.io Client<br/>(Machines · Deployments · Billing · PromQL · Logs)"]
  end

  subgraph Upstream["Fly.io Upstream APIs"]
    UP["api.machines.dev · api.fly.io · fly.io"]
  end

  UI --> CF
  UI --> DK
  CF --> API
  DK --> API
  API --> SEC
  API --> FLY
  FLY --> UP
```

---

## Core Features

### Multi-Account & Organization Control
- **Encrypted Credential Vault**: Fly.io API tokens and proxy passwords are encrypted at rest with **AES-256-GCM + HKDF** key derivation (`MASTER_ENCRYPTION_KEY`), supporting key versioning.
- **Smart Org Discovery**: Combines `/v1/tokens/current` and GraphQL `rawSlug` to normalize personal & team organizations without duplication.
- **Strict Transport Isolation**: Per-account proxy routing on Docker; Cloudflare explicitly rejects non-direct proxies instead of silently falling back.

### Applications, Machines & Storage
- **Incremental Hash Sync**: SHA-256 snapshot hashing skips unchanged D1/SQLite writes to protect Cloudflare Free D1 write budgets.
- **Full Machine Lifecycle**: `start`, `stop`, `restart`, `suspend`, `cordon`, `uncordon`, and lease-protected config updates (`fly-machine-lease-nonce`).
- **Infrastructure Visibility**: Volumes & snapshots, IP assignments, TLS certificates, Managed Postgres clusters, and secrets metadata (never plaintext).
- **Redacted Log Polling**: Cursor-paginated HTTP application logs with automatic token/secret redaction.

### Deployments, Billing & Observability
- **Official Deployments API**: Trigger GitHub ref or OCI image deployments with single-app deployment mutex and previous image snapshot tracking.
- **Official Billing & Forecast Engine**: Live-verified `fly.io/api/v1/organizations/{raw_slug}/billing` integration, versioned plan policies (`2026-12`), month-end spend projection, soft budget alerts, and graceful `202 pending` usage breakdown handling.
- **On-Demand Prometheus Metrics**: Adaptive-step PromQL queries for CPU, memory, network RX/TX, and edge HTTP responses via `api.fly.io/prometheus/{org}`.
- **Persistent Jobs & Multi-Channel Alerts**: Lease-backed job queue with crash recovery, idempotency keys, and SSRF-guarded notifications (Telegram, Discord, WeCom, Webhook, In-App).
- **Allowlisted API Explorer & Self-Monitoring**: Read-only-by-default verified Fly.io endpoint explorer, live runtime diagnostics, and encrypted backup/restore.

---

## Quick Start

### Option A: Docker Standalone (Recommended for Proxy / Self-Hosted VPS)

```bash
# 1. Clone and configure secrets
git clone https://github.com/silentely/fly-monitor.git
cd fly-monitor
cp .env.example .env

# 2. Generate strong secrets (>= 32 chars) and put them into .env
openssl rand -hex 32   # -> MASTER_ENCRYPTION_KEY
openssl rand -hex 32   # -> SESSION_SECRET
openssl rand -hex 32   # -> BOOTSTRAP_TOKEN, for first-time setup

# 3. Build and start
docker compose up -d --build
```

Verify health and open the console:

```bash
curl http://localhost:8080/healthz
curl http://localhost:8080/readyz
```

Open **`http://localhost:8080`** and enter the bootstrap token to create the initial administrator account. Remove the token after setup.

---

### Option B: Cloudflare Native (Workers + Static Assets + D1)

> **Prerequisites**: Node.js `>= 22.13`, `pnpm 10+`, and an authenticated [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/) (`npx wrangler login`).

```bash
# 1. Install dependencies and build packages + web UI
pnpm install --frozen-lockfile
pnpm run build

# 2. Create a Cloudflare D1 database
npx wrangler d1 create fly-monitor
# Set DB to the new database ID in wrangler.jsonc. Replace CACHE with your own KV namespace ID or remove that binding.

# 3. Apply SQL schema migrations to remote D1
npx wrangler d1 migrations apply fly-monitor --remote

# 4. Deploy Worker + Static Assets + Cron Trigger
npx wrangler deploy

# 5. Configure encrypted runtime secrets (never commit these to Git)
npx wrangler secret put MASTER_ENCRYPTION_KEY
npx wrangler secret put SESSION_SECRET
npx wrangler secret put BOOTSTRAP_TOKEN
```

Replace the example hostname below with your Worker URL.

```bash
curl https://your-worker.your-subdomain.workers.dev/healthz
curl https://your-worker.your-subdomain.workers.dev/readyz
```

Open your Worker URL and enter the bootstrap token to initialize the admin account. Remove the bootstrap secret after setup.

---

## Configuration Reference

| Variable | Required | Applies To | Description |
|---|---|---|---|
| `MASTER_ENCRYPTION_KEY` | **Yes** | Both | Master key (`>= 16` chars, recommend 32-byte hex) for AES-256-GCM token & backup encryption. **Keep the original key to restore backups made with it.** |
| `SESSION_SECRET` | **Yes** | Both | HMAC-SHA256 signing secret (`>= 16` chars, recommend 32-byte hex) for session cookies. |
| `BOOTSTRAP_TOKEN` | Initial setup only | Both | Separate one-time administrator setup token, at least 32 characters. |
| `PORT` | No | Docker | HTTP listen port (default: `8080`). |
| `DATA_DIR` | No | Docker | Persistent SQLite directory (default: `/data`). |
| `NODE_OPTIONS` | No | Docker | Memory cap for low-RAM containers (default in the Docker image: `--max-old-space-size=160`). |
| `DB` / `ASSETS` | **Yes** | Cloudflare | D1 database binding and Workers Static Assets binding in `wrangler.jsonc`. |
| `CACHE` / `BACKUPS` | No | Cloudflare | Optional KV cache and R2 bindings in `wrangler.jsonc`. Encrypted backup export downloads JSON. |

> **Notification credentials (Telegram `botToken`/`chatId`, Discord, WeCom, Webhooks)** are configured in the Web UI (**Jobs & Automation → Notification Channels**) and stored encrypted in the database — they are **not** environment variables. See [Notification Channels & Telegram Setup](./docs/notifications.md).

---

## Documentation

| Category | Guides |
|---|---|
| **Deployment** | [Cloudflare Native Guide](./docs/deployment-cloudflare.md) · [Docker Standalone Guide](./docs/deployment-docker.md) · [Backup & Cross-Runtime Restore](./docs/backup-and-restore.md) |
| **Architecture** | [Architecture Overview](./docs/architecture.md) · [ADR-0001 Dual Runtime](./docs/adr/0001-dual-runtime-architecture.md) · [Runtime Compatibility Matrix](./docs/runtime-compatibility.md) |
| **Fly.io Integration** | [API Coverage & Live Verification Matrix](./docs/api-coverage.md) · [Billing Policy & Accuracy](./docs/billing.md) |
| **Security & Operations** | [Notification Channels & Telegram Setup](./docs/notifications.md) · [Security Model](./docs/security.md) · [Performance & Memory Report](./docs/performance.md) · [Troubleshooting](./docs/troubleshooting.md) · [Design System](./DESIGN.md) |

---

## Development & Verification

```bash
pnpm install --frozen-lockfile
pnpm run build          # Build packages, web SPA, and worker/standalone apps
pnpm test               # Run Vitest unit & integration suites
pnpm run typecheck      # Strict TypeScript check across the workspace
pnpm run test:perf      # Local SQLite + cache performance benchmark
```

---

## License

Released under the [MIT License](./LICENSE). Attribution (retaining the original copyright and license notice) is required for redistribution or derivative works.
