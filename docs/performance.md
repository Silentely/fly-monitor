# Performance, Memory & Validation Report

Measured Date: **2026-12-13**
Environment: Linux x86_64 · Node.js `v22.23.3` · `node:sqlite` (WAL) · Bounded LRU Cache (`500 entries / 16 MiB`)

## 1. Docker Standalone Benchmark (`pnpm run test:perf`)

| Scenario | Simulated Scale | Idle RSS | Peak RSS | Heap Used | Avg API Latency (50 concurrent reqs) | Cache Hits |
|---|---|---:|---:|---:|---:|---:|
| **Small** | 3 accounts / 10 apps / 10 machines | 66.0 MB | 69.6 MB | 13.2 MB | 0.23 ms | 24 |
| **Normal** | 10 accounts / 30 apps / 50 machines | 70.2 MB | 72.5 MB | 12.4 MB | 0.21 ms | 24 |
| **Stress** | 30 accounts / 100 apps / 200 machines | 72.4 MB | 75.1 MB | 13.9 MB | 0.28 ms | 24 |

- **Target Check (256MB Container)**: Peak RSS under Stress (`75.1 MB`) stays well under the 128 MB normal and 192 MB stress targets, with zero swap dependency. `Dockerfile` configures `NODE_OPTIONS="--max-old-space-size=160"` to keep V8 heap bounded within a 256MB cgroup limit.

## 2. Frontend Bundle Footprint (`pnpm run build:web`)

| Asset | Raw Size | Gzipped Size |
|---|---:|---:|
| `index.html` | 0.61 kB | 0.36 kB |
| `index-*.css` | 8.21 kB | 2.34 kB |
| `react-*.js` | 4.21 kB | 1.58 kB |
| `icons-*.js` | 25.33 kB | 7.08 kB |
| `index-*.js` | 273.58 kB | 80.53 kB |

## 3. Cloudflare Native & Remaining Unverified Items

- **Verified**: TypeScript compilation (`apps/worker`), Web Standard Hono & Web Crypto compatibility, strict `PROXY_UNSUPPORTED` guard, D1 SQL schema compatibility, `wrangler.jsonc` Static Assets + D1 + Cron Triggers config.
- **Not Yet Directly Measured (Honest Disclosure)**:
  - Live Cloudflare Workers production CPU time / subrequest telemetry (requires deploying to an authorized Cloudflare account).
  - 24-hour continuous container soak test (benchmark above covers short-burst stress only).
  - Live Fly.io production account billing/deployment mutations (contract tests use mocked upstream responses to avoid mutating live infrastructure).
