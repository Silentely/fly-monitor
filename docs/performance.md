# Performance, Memory & Validation Report

Measured Date: **2026-12-13**
Environment: Linux x86_64 · Node.js `v22.23.3` · `node:sqlite` (in-memory database) · Bounded LRU Cache (`500 entries / 16 MiB`)

## 1. Standalone Runtime Benchmark

From a checkout with dependencies installed, run `pnpm run build:packages` before `pnpm run test:perf`. The script sends 50 in-process dashboard requests per scenario and samples RSS before seeding and after the request batch.

| Scenario | Simulated Scale | Idle RSS | RSS After Requests | Heap Used | Batch Time ÷ 50 Requests | Cache Hits |
|---|---|---:|---:|---:|---:|---:|
| **Small** | 3 accounts / 10 apps / 10 machines | 66.0 MB | 69.6 MB | 13.2 MB | 0.23 ms | 24 |
| **Normal** | 10 accounts / 30 apps / 50 machines | 70.2 MB | 72.5 MB | 12.4 MB | 0.21 ms | 24 |
| **Stress** | 30 accounts / 100 apps / 200 machines | 72.4 MB | 75.1 MB | 13.9 MB | 0.28 ms | 24 |

- **Container Configuration**: The Docker image sets `NODE_OPTIONS="--max-old-space-size=160"` and Compose sets a 256 MB memory limit. This benchmark measures the local Node process. Container peak RSS and swap usage require separate measurements.

## 2. Frontend Bundle Footprint (`pnpm run build:web`)

These sizes are from the recorded build on the measurement date above.

| Asset | Raw Size | Gzipped Size |
|---|---:|---:|
| `index.html` | 0.61 kB | 0.36 kB |
| `index-*.css` | 8.21 kB | 2.34 kB |
| `react-*.js` | 4.21 kB | 1.58 kB |
| `icons-*.js` | 25.33 kB | 7.08 kB |
| `index-*.js` | 273.58 kB | 80.53 kB |

A subsequent build with Vite 6.4.6 produced a main JavaScript chunk of 359.96 kB raw and 101.88 kB gzipped.

Following the motion and interaction system integration (`motion`, `@number-flow/react`, `@dnd-kit/*`, `bezier-easing`), a Vite 6.4.6 build (`pnpm run build:web`, 2026-12-30) produced the following core assets (`dnd` and `number-flow` are loaded lazily with pages that use them rather than preloaded on the Auth screen):

| Asset | Raw Size | Gzipped Size |
|---|---:|---:|
| `index.html` | 0.87 kB | 0.43 kB |
| `index-*.css` | 27.37 kB | 5.84 kB |
| `index-*.js` | 49.01 kB | 15.69 kB |
| `number-flow-*.js` (lazy) | 17.88 kB | 5.97 kB |
| `icons-*.js` | 24.04 kB | 5.26 kB |
| `dnd-*.js` (lazy) | 49.57 kB | 16.39 kB |
| `i18n-*.js` | 66.03 kB | 22.18 kB |
| `motion-*.js` | 166.93 kB | 58.86 kB |
| `react-*.js` | 223.22 kB | 69.24 kB |

## 3. Cloudflare Native & Remaining Unverified Items

- **Verified**: TypeScript compilation (`apps/worker`), Web Standard Hono & Web Crypto compatibility, strict `PROXY_UNSUPPORTED` guard, D1 SQL schema compatibility, `wrangler.jsonc` Static Assets + D1 + Cron Triggers config.
- **Not Yet Directly Measured**:
  - Live Cloudflare Workers production CPU time / subrequest telemetry (requires deploying to an authorized Cloudflare account).
  - 24-hour continuous container soak test (benchmark above covers short-burst stress only).
  - Live Fly.io production account billing/deployment mutations (contract tests use mocked upstream responses to avoid mutating live infrastructure).
