# Architecture Overview

Fly Monitor is a **modular monolith** written in strict TypeScript (ESM) and built around Web Standard APIs (`fetch`, `Request`/`Response`, `crypto.subtle`). This allows the exact same business logic, security layer, Fly.io API client, database migrations, and React UI to run unchanged on both **Cloudflare Workers** and **Docker Standalone (Node.js 22)**.

```mermaid
flowchart TD
  UI["web/ (React + Vite SPA)"] --> API["packages/core (Hono REST API + Services)"]
  API --> FLY["packages/providers/fly (Unified Fly Client)"]
  API --> SEC["packages/security (Web Crypto AES-256-GCM / PBKDF2 / SSRF)"]
  API --> DB["packages/database (Migrations / Retention / Encrypted Backup)"]
  CF["apps/worker (Cloudflare Native)"] --> API
  CF --> RCF["packages/runtime/cloudflare (D1 / KV / R2 / Fetch)"]
  DK["apps/standalone (Docker Standalone)"] --> API
  DK --> RND["packages/runtime/node (node:sqlite / LRU / HTTP+SOCKS5 Proxy / flyctl)"]
```

## Repository Layout

| Path | Responsibility |
|---|---|
| `apps/worker` | Cloudflare Workers entrypoint (`fetch` + `scheduled` Cron handler + Static Assets fallback). |
| `apps/standalone` | Docker Standalone Node.js 22 server, static SPA serving, and 60s background job scheduler. |
| `packages/core` | Hono REST API (`/api/v1/*`, `/healthz`, `/readyz`, `/api/v1/openapi.json`) and domain services. |
| `packages/providers/fly` | Typed Fly.io client covering Machines, Apps, Deployments, Billing, Logs, Prometheus, Volumes, IPs, Certs, Secrets, Postgres, and Sprites. |
| `packages/database` | Runtime-agnostic SQL driver abstraction, incremental migrations, retention pruning, and encrypted backup/restore. |
| `packages/security` | Web Crypto AES-256-GCM/HKDF encryption, PBKDF2-SHA256 hashing, HMAC-SHA256 sessions, SSRF guards, and log redaction. |
| `packages/runtime/cloudflare` | D1, optional KV/R2 bindings, and direct-only transport with explicit `PROXY_UNSUPPORTED` enforcement. |
| `packages/runtime/node` | Built-in `node:sqlite` (WAL), bounded LRU cache, HTTP/HTTPS/SOCKS5 proxy transport, optional `flyctl` adapter, and RSS/event-loop diagnostics. |
| `web/` | Lightweight React + Vite operational console with Dark/Light themes and English/Chinese i18n. |

## Key Architectural Invariants

1. **Zero Platform Leakage in Core**: `packages/core` and `packages/providers/fly` never import Node-only modules (`node:fs`, `node:sqlite`, `node:net`) or Cloudflare-only globals.
2. **Bounded Memory & Quota Safety**:
   - Bounded LRU + TTL cache (`maxEntries` + `maxBytes`).
   - Streaming response size guards (transport defaults of `2 MiB` on Cloudflare and `8 MiB` on Docker).
   - Incremental snapshot SHA-256 hashing skips unchanged D1/SQLite writes.
   - `ResourceBudgetManager` enters degraded mode when its tracked writes reach 90% of the configured daily budget.
3. **Strict Account Isolation**:
   - Every Fly.io token and proxy password is encrypted with AES-256-GCM + HKDF key derivation.
   - Organizations shared across multiple tokens are deduplicated by `fly_org_slug` to prevent double-counting apps or spend.
   - Configured proxies never silently fall back to direct egress.

For the rationale behind key runtime and storage decisions, see [ADR-0001: Dual-Runtime Modular Monolith](./adr/0001-dual-runtime-architecture.md).
