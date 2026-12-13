# Runtime Compatibility Matrix

Fly Monitor ships with **two independent deployment modes**: **Cloudflare Native** and **Docker Standalone**. Both run the exact same core services, database migrations, and React UI, while transparently gating runtime-specific capabilities via `GET /api/v1/system/capabilities`.

## Feature Comparison

| Feature | Cloudflare Native | Docker Standalone | Notes & Alternatives |
|---|---|---|---|
| Web UI + REST API | **Supported** (Workers Static Assets + Hono) | **Supported** (Node.js 22 + Hono) | Identical codebase and SPA bundle |
| Primary Database | **Supported** (Cloudflare D1) | **Supported** (`node:sqlite` WAL) | Identical SQL migrations (`migrations/`) |
| Caching Layer | **Optional** (KV `CACHE` binding) | **Supported** (Bounded LRU memory cache) | Works without KV on Cloudflare |
| Background Scheduling | **Supported** (Cron Triggers + D1 Jobs) | **Supported** (60s Interval Scheduler + SQLite Jobs) | Bounded batch sizes (2 jobs/tick on CF, 3 on Docker) |
| Fly.io Machines / Apps / Deployments API | **Supported** | **Supported** | Standard HTTPS fetch |
| Fly.io Billing REST API | **Supported** | **Supported** | Verified `https://fly.io/api/v1/organizations/{org}/billing` |
| Direct Account Transport | **Supported** | **Supported** | Standard HTTPS egress |
| HTTP / HTTPS / SOCKS5 Proxy Transport | **Docker Only** | **Supported** | Explicitly rejected on Cloudflare (`PROXY_UNSUPPORTED`); never falls back to Direct |
| `flyctl` CLI JSON Fallback | **Docker Only** | **Optional** (`ENABLE_FLYCTL=true`) | Workers cannot spawn OS subprocesses |
| Application Logs (HTTP Polling) | **Supported** | **Supported** | Cursor pagination + automatic secret redaction |
| Application Logs (NATS WireGuard Stream) | **Docker Only** | **Requires Configuration** | Requires private organization WireGuard peering |
| Prometheus Metrics & Traffic | **Supported** | **Supported** | On-demand MetricsQL with adaptive step sizing |
| Process RSS / Cgroup Memory Metrics | **Unavailable** | **Supported** | Workers JS isolate does not expose RSS; honestly reported as `Unavailable` |
| Encrypted Backup & Cross-Runtime Migration | **Supported** (JSON Download / Optional R2) | **Supported** (JSON Download / `/data`) | Bidirectional migration with the same `MASTER_ENCRYPTION_KEY` |
| Large OCI Layer Mirroring | **Docker Only** | **Requires Configuration** | On Cloudflare, publish images via GitHub Actions to `registry.fly.io` or GHCR |

## Choosing the Right Mode

- Choose **Cloudflare Native** if you want zero-server hosting on the Cloudflare Free Plan and all your Fly.io accounts can connect directly.
- Choose **Docker Standalone** if you need per-account HTTP/HTTPS/SOCKS5 proxies, optional `flyctl` CLI integration, or host-level memory/SQLite diagnostics on your own VPS.
