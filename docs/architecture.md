# Architecture Overview

Fly Monitor is a **modular monolith** written in strict TypeScript (ESM), engineered around Web Standard APIs so the exact same business logic, security layer, Fly.io client, and React UI run on both **Cloudflare Workers** and **Docker Standalone (Node.js 22)**.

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

## Key Architectural Invariants

1. **Zero Platform Leakage in Core**: `packages/core` and `packages/providers/fly` never import Node-only modules (`node:fs`, `node:sqlite`, `node:net`) or Cloudflare-only globals.
2. **Bounded Memory Everywhere**:
   - Bounded LRU + TTL cache (`maxEntries` + `maxBytes`).
   - Streaming response size guards (`2 MiB` CF / `8 MiB` Docker).
   - Incremental snapshot SHA-256 hashing skips unchanged D1/SQLite writes.
   - `ResourceBudgetManager` enters degraded mode before exhausting Cloudflare D1 daily write quota.
3. **Strict Account Isolation**:
   - Every Fly token and proxy password is encrypted with AES-256-GCM + HKDF key derivation.
   - Organizations are deduplicated by `fly_org_slug` across multiple tokens to prevent double-counting apps or billing.
   - Configured proxies never silently fall back to direct egress.
