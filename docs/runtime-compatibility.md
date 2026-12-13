# Runtime Compatibility Matrix

Fly Monitor supports **exactly two** independent deployment modes: **Cloudflare Native** and **Docker Standalone**. No Hybrid or Companion Runtime exists.

| Feature | Cloudflare Native | Docker Standalone | Notes & Alternatives |
|---|---|---|---|
| Web UI + REST API | **Supported** (Workers Static Assets + Hono) | **Supported** (Node.js 22 + Hono) | Same codebase & SPA bundle |
| Primary Database | **Supported** (Cloudflare D1) | **Supported** (`node:sqlite` WAL) | Identical SQL migrations (`migrations/`) |
| Caching Layer | **Requires Configuration** (Optional KV) | **Supported** (Bounded LRU memory cache) | Works without KV on Cloudflare |
| Background Scheduling | **Supported** (Cron Triggers + D1 Jobs) | **Supported** (Interval Scheduler + SQLite Jobs) | Bounded batch size respects CF limits |
| Fly.io Machines / Apps / Deployments API | **Supported** | **Supported** | Standard HTTPS fetch |
| Fly.io Billing REST API | **Supported** | **Supported** | Uses verified `https://fly.io/api/v1/organizations/{org}/billing` |
| `flyctl` CLI JSON Fallback | **Docker Only** | **Requires Configuration** | Workers cannot spawn OS subprocesses |
| Direct Account Transport | **Supported** | **Supported** | Standard HTTPS egress |
| HTTP / HTTPS / SOCKS5 Proxy Transport | **Docker Only** | **Supported** | Explicitly rejected on Cloudflare (`PROXY_UNSUPPORTED`); never falls back to Direct |
| Application Logs (HTTP Polling) | **Supported** | **Supported** | Cursor pagination + auto-redaction |
| Application Logs (NATS WireGuard Stream) | **Docker Only** | **Requires Configuration** | Requires private WireGuard peering |
| Prometheus Metrics & Traffic | **Supported** | **Supported** | On-demand PromQL with adaptive step |
| Process RSS / Cgroup Memory Metrics | **Unsupported** | **Supported** | Workers JS runtime does not expose isolate RSS; honestly reported as `Unavailable` |
| Encrypted Backup & Cross-Runtime Migration | **Supported** (JSON Download / Optional R2) | **Supported** (JSON Download / `/data`) | Compatible both ways with same `MASTER_ENCRYPTION_KEY` |
| Large OCI Layer Mirroring | **Docker Only** | **Requires Configuration** | On Cloudflare, use GitHub Actions to publish to `registry.fly.io` / GHCR |
