<div align="center">

# Fly Monitor

**Lightweight, self-hosted Fly.io multi-account monitoring and operations console.**

Run on **Cloudflare Native** (Workers + D1 + Static Assets) or **Docker Standalone** (single 256MB container with built-in SQLite) — no external database or Redis required.

[![CI](https://github.com/Silentely/fly-monitor/actions/workflows/ci.yml/badge.svg)](https://github.com/Silentely/fly-monitor/actions/workflows/ci.yml)
[![Docker Release](https://github.com/Silentely/fly-monitor/actions/workflows/docker-release.yml/badge.svg)](https://github.com/Silentely/fly-monitor/actions/workflows/docker-release.yml)
![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1-F38020?logo=cloudflare&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)

**English** · [简体中文](./README_zh.md)

</div>

---

## Table of Contents

- [Why Fly Monitor](#why-fly-monitor)
- [Core Capabilities](#core-capabilities)
- [Choose Your Deployment Mode](#choose-your-deployment-mode)
- [Console Preview](#console-preview)
- [Quick Start](#quick-start)
  - [Option A: Docker Standalone](#option-a-docker-standalone)
  - [Option B: Cloudflare Native](#option-b-cloudflare-native)
  - [Local Development](#local-development)
- [Configuration Overview](#configuration-overview)
- [Documentation](#documentation)
- [FAQ](#faq)
- [Known Limitations](#known-limitations)

---

## Why Fly Monitor

Managing multiple Fly.io personal and team accounts typically means juggling CLI contexts, switching browser sessions to check credits, and guessing whether a Free Plan organization is close to its monthly allowance.

Fly Monitor brings your Fly.io infrastructure into a single, calm, low-footprint operations console:

- **One codebase, two clean runtimes** — deploy free on Cloudflare Workers + D1, or run a single Docker container on any 256MB VPS.
- **Honest data, zero fabrication** — official billing figures carry explicit confidence badges (`Official`, `Forecast`, `Cached`, `Unavailable`), and organizations shared across tokens are automatically deduplicated.
- **Security by default** — Fly.io tokens and proxy credentials are encrypted at rest with AES-256-GCM; logs and exports automatically redact secrets; outbound webhooks are SSRF-guarded.

---

## Core Capabilities

| Area | What You Can Do |
|---|---|
| **Multi-Account & Organizations** | Add multiple Fly.io tokens (encrypted with AES-256-GCM), auto-discover organizations, deduplicate shared orgs by slug, and isolate per-account network transport. |
| **Apps & Machines** | Inspect apps across accounts, control machine lifecycle (`start`, `stop`, `restart`, `suspend`, `cordon`, `uncordon`), apply lease-protected updates, manage volumes, IPs, TLS certificates, and secrets metadata (never plaintext). |
| **Deployments** | Trigger GitHub ref or OCI container image deployments via the official Fly.io Deployments API (`api.fly.io/api/v1`) with single-app deployment locking and previous-image snapshots. |
| **Billing & Budget Alerts** | Track official organization billing, credits, and usage breakdowns in exact integer cents; review month-end forecasts; configure soft budget alerts (`60% / 70% / 80% / 90%`) without double-counting parent-billed orgs. |
| **Monitoring & Logs** | Query Fly.io Prometheus MetricsQL on demand with adaptive step sizing, inspect traffic telemetry, and poll application logs over HTTP with automatic token/secret redaction. |
| **Jobs, Automation & Alerts** | Run lease-backed background sync jobs with crash recovery and idempotency keys; dispatch alerts to Telegram, Discord, WeCom, SSRF-guarded Webhooks, or In-App logs. |
| **API Explorer & Self-Diagnostics** | Call allowlisted Fly.io endpoints (read-only by default), inspect runtime health (`/healthz`, `/readyz`, RSS/Heap/D1 budget), and export/restore encrypted cross-runtime backups. |

Built-in Web UI supports **Dark & Light themes**, **English & Simplified Chinese (`中文`)**, and responsive navigation for desktop and mobile viewports.

---

## Choose Your Deployment Mode

Fly Monitor intentionally supports **two independent deployment modes** — no hybrid split, no companion agent, and no external Redis/PostgreSQL.

| Dimension | Cloudflare Native | Docker Standalone |
|---|---|---|
| **Runtime Stack** | Workers + Static Assets + D1 + Cron Triggers | Single Node.js 22 container + built-in `node:sqlite` (WAL) |
| **Best For** | Zero-server hosting on Cloudflare Free Plan | Full network control, per-account proxies, VPS / homelab |
| **Footprint** | Fits Cloudflare Free tier (optional KV & R2) | ~70–75 MB RSS under load; runs comfortably in a 256MB container |
| **HTTP / HTTPS / SOCKS5 Proxies** | Not supported (explicitly blocked, never silently bypassed) | Supported per account |
| **`flyctl` CLI Adapter** | Not supported (Workers cannot spawn OS processes) | Optional (`ENABLE_FLYCTL=true`) |
| **Host RSS / Cgroup Telemetry** | Not exposed by Workers isolate (shown as `Unavailable`) | Live RSS, Heap, Event Loop Lag, and SQLite stats |
| **Cross-Runtime Backup Migration** | Fully compatible with Docker using the same `MASTER_ENCRYPTION_KEY` | Fully compatible with Cloudflare using the same `MASTER_ENCRYPTION_KEY` |

See the full [Runtime Compatibility Matrix](./docs/runtime-compatibility.md) for feature-by-feature details.

---

## Console Preview

> [!NOTE]
> Screenshots will be added here after live UI capture. The console ships with 9 operational views organized into **Infrastructure** (`Overview`, `Accounts`, `Applications`, `Billing`, `Monitoring`) and **Operations** (`Automation & Jobs`, `Proxies`, `API Explorer`, `Diagnostics & Settings`), plus runtime-aware capability badges.

<!--
Replace placeholders below once screenshots are captured in docs/assets/:
![Overview Dashboard](./docs/assets/overview-dark.png)
![Billing & Budgets](./docs/assets/billing-dark.png)
-->

---

## Quick Start

### Option A: Docker Standalone

Requires **Docker Engine 24+** and **Docker Compose v2** (256MB minimum RAM, 512MB recommended).

```bash
# 1. Clone the repository and prepare environment variables
git clone https://github.com/Silentely/fly-monitor.git
cd fly-monitor
cp .env.example .env

# 2. Generate two 32-byte random secrets and set them in .env
openssl rand -hex 32   # -> MASTER_ENCRYPTION_KEY
openssl rand -hex 32   # -> SESSION_SECRET

# 3. Build and start the container
docker compose up -d --build
```

Open `http://localhost:8080` to create your initial administrator account.

> [!TIP]
> Prebuilt multi-arch images (`linux/amd64`, `linux/arm64`) are published to `ghcr.io/silentely/fly-monitor` on tagged releases. See the [Docker Deployment Guide](./docs/deployment-docker.md) for reverse proxy (Caddy/Nginx) and upgrade instructions.

### Option B: Cloudflare Native

Requires **Node.js 22+**, **pnpm 10+**, and an authenticated **Wrangler CLI** (`npx wrangler login`).

```bash
# 1. Install dependencies and build the frontend bundle
git clone https://github.com/Silentely/fly-monitor.git
cd fly-monitor
pnpm install
pnpm run build:web

# 2. Create a D1 database and copy the returned database_id into wrangler.jsonc
npx wrangler d1 create fly-monitor

# 3. Configure required Worker secrets (use 32+ random characters for each)
npx wrangler secret put MASTER_ENCRYPTION_KEY
npx wrangler secret put SESSION_SECRET

# 4. Apply D1 migrations and deploy
pnpm run cf:migrate:remote
pnpm run cf:deploy
```

Visit your `*.workers.dev` URL (or custom domain) to complete the initial admin setup. For Workers Builds (GitHub integration) and optional KV/R2 bindings, see the [Cloudflare Deployment Guide](./docs/deployment-cloudflare.md).

### Local Development

```bash
pnpm install
pnpm run build:packages
pnpm run dev:standalone   # API + built-in SQLite on :8080
pnpm run dev:web          # Vite dev server with hot reload
```

Run checks and tests:

```bash
pnpm run typecheck
pnpm test
pnpm run test:perf
```

---

## Configuration Overview

| Variable / Secret | Required | Default | Description |
|---|:---:|---|---|
| `MASTER_ENCRYPTION_KEY` | Yes | — | 32+ char secret used for AES-256-GCM encryption of Fly.io tokens, proxy passwords, and backups. **Keep this safe and unchanged across upgrades.** |
| `SESSION_SECRET` | Yes | — | 32+ char secret used to sign `HttpOnly` session cookies (HMAC-SHA256). |
| `PORT` | No (Docker) | `8080` | HTTP listen port for Docker Standalone. |
| `HOST` | No (Docker) | `0.0.0.0` | HTTP bind address for Docker Standalone. |
| `DATA_DIR` | No (Docker) | `/data` (container) / `./data` (local) | Persistent directory storing `fly-monitor.sqlite` and WAL files. |
| `MAX_CACHE_ENTRIES` | No (Docker) | `500` | Upper bound for the in-memory LRU cache. |
| `ENABLE_FLYCTL` | No (Docker) | `false` | Enable optional `flyctl` CLI JSON fallback when installed in the runtime environment. |

---

## Documentation

| Category | Guide |
|---|---|
| **Deployment** | [Cloudflare Native Guide](./docs/deployment-cloudflare.md) · [Docker Standalone Guide](./docs/deployment-docker.md) |
| **Operations** | [Billing & Policy Engine](./docs/billing.md) · [Backup & Cross-Runtime Migration](./docs/backup-and-restore.md) · [Troubleshooting](./docs/troubleshooting.md) |
| **Security & Compatibility** | [Security & Data Isolation](./docs/security.md) · [Runtime Compatibility Matrix](./docs/runtime-compatibility.md) · [Fly.io API Coverage](./docs/api-coverage.md) |
| **Architecture & Quality** | [Architecture Overview](./docs/architecture.md) · [ADR-0001: Dual-Runtime Design](./docs/adr/0001-dual-runtime-architecture.md) · [Performance & Memory Report](./docs/performance.md) · [Design System](./DESIGN.md) |

---

## FAQ

<details>
<summary><strong>Can I migrate from Cloudflare Native to Docker Standalone (or vice versa) later?</strong></summary>

Yes. Export an encrypted backup from **Diagnostics & Settings -> Export Encrypted Backup**, configure the target deployment with the **exact same `MASTER_ENCRYPTION_KEY`**, and restore the backup JSON envelope. See [Backup & Restore](./docs/backup-and-restore.md).
</details>

<details>
<summary><strong>Why does an organization show <code>Billing Unavailable</code> instead of <code>$0.00</code>?</strong></summary>

Fly Monitor never fabricates `$0.00` when the billing endpoint fails or returns `403`. App-scoped deploy tokens cannot read organization billing (`fly.io/api/v1/organizations/{slug}/billing`). Use an organization-scoped or personal Fly.io token for billing visibility.
</details>

<details>
<summary><strong>Do soft budget alerts automatically stop my Fly.io machines?</strong></summary>

No. Budget alerts default to `notify_only` at `60%`, `70%`, `80%`, and `90%` and are strictly soft warnings — never a replacement for Fly.io's own billing controls.
</details>

<details>
<summary><strong>Does Cloudflare Native require paid KV or R2?</strong></summary>

No. Workers + Static Assets + D1 + Cron Triggers on the Cloudflare Free Plan are sufficient. KV (`CACHE`) and R2 (`BACKUPS`) are optional enhancements.
</details>

---

## Known Limitations

- **Proxies on Cloudflare Native**: HTTP/HTTPS/SOCKS5 proxies are **Docker Only**. If an account has a proxy assigned on Cloudflare, Fly Monitor returns `PROXY_UNSUPPORTED` rather than silently leaking traffic over direct egress.
- **NATS Real-Time Log Streaming**: Live WireGuard NATS log streaming requires private org peering and is not available in Cloudflare Workers; both runtimes support cursor-paginated HTTP log polling with redaction.
- **Large OCI Layer Mirroring**: Not supported inside Cloudflare Workers due to memory and CPU limits; publish images via GitHub Actions or use Docker Standalone.
- **Upstream Live Telemetry Scope**: Automated CI tests validate against local SQLite and mocked Fly.io HTTP contracts; live Cloudflare Workers production CPU telemetry and 24-hour soak benchmarks depend on your own deployment environment. See [Performance & Memory Report](./docs/performance.md).
