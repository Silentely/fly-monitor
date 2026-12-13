# Cloudflare Native Deployment Guide

Deploy Fly Monitor directly on **Cloudflare Workers** with **D1** and **Workers Static Assets**. No VPS or external database is required, and the default configuration fits within the Cloudflare Free Plan.

## Prerequisites

- A Cloudflare account (Free Plan works out of the box)
- **Node.js 22+** and **pnpm 10+**
- **Wrangler CLI** authenticated with your Cloudflare account (`npx wrangler login`)

## Required & Optional Cloudflare Services

| Service | Required | Purpose | Free Plan Notes |
|---|:---:|---|---|
| **Workers** | Yes | Serves `/api/*`, `/healthz`, `/readyz` | 100k req/day, 10ms CPU/req, 50 subrequests/req |
| **Workers Static Assets** | Yes | Serves the built React SPA (`web/dist`) directly | Static requests bypass Worker CPU |
| **D1** | Yes | Primary relational storage (`migrations/`) | 5M rows read/day, 100k rows written/day, 500MB/DB |
| **Cron Triggers** | Yes | Background sync (`*/5 * * * *`, 2 jobs/tick) | Bounded batching protects CPU & D1 write quotas |
| **KV (`CACHE`)** | Optional | Absorbs repeated dashboard reads | Omit if not needed; core app runs without KV |
| **R2 (`BACKUPS`)** | Optional | Object storage for encrypted backup archives | Omit if using manual JSON backup downloads |

## Step-by-Step Deployment

### 1. Install Dependencies & Build the Frontend

```bash
pnpm install
pnpm run build:web
```

### 2. Create the D1 Database

```bash
npx wrangler d1 create fly-monitor
```

Copy the `database_id` returned by Wrangler into [`wrangler.jsonc`](../wrangler.jsonc):

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "fly-monitor",
    "database_id": "<your-d1-database-id>",
    "migrations_dir": "migrations"
  }
]
```

### 3. Set Encrypted Worker Secrets

Generate two independent 32-byte random strings (for example, via `openssl rand -hex 32`) and upload them as Cloudflare Secrets. Never commit these values to Git.

```bash
npx wrangler secret put MASTER_ENCRYPTION_KEY
npx wrangler secret put SESSION_SECRET
```

> [!IMPORTANT]
> Store `MASTER_ENCRYPTION_KEY` in a password manager. It encrypts all stored Fly.io tokens, notification secrets, and cross-runtime backup envelopes. Changing it later makes previously encrypted credentials unreadable.

### 4. Apply D1 Migrations & Deploy

```bash
pnpm run cf:migrate:remote
pnpm run cf:deploy
```

### 5. Verify & Initialize

1. Check `/healthz` and `/readyz` on your deployed Worker URL (`https://<your-worker>.workers.dev/healthz`).
2. Open the Worker URL in your browser and create the initial administrator account.
3. Add your first Fly.io account token under **Accounts** and trigger a manual sync.

## Optional Bindings (KV & R2)

To reduce D1 read load or store backup archives in R2, uncomment the bindings in [`wrangler.jsonc`](../wrangler.jsonc) after creating the resources:

```bash
npx wrangler kv namespace create CACHE
npx wrangler r2 bucket create fly-monitor-backups
```

## Automated Deployment Options

You can automate deployments with **either** Cloudflare Workers Builds **or** GitHub Actions.

> [!WARNING]
> Enable only **one** automated deployment pipeline at a time so migrations and deploys do not race each other.

### Option A: Cloudflare Workers Builds (GitHub Integration)

Configure these commands in the Cloudflare Dashboard:

- **Build command**: `pnpm install --frozen-lockfile && pnpm run build`
- **Deploy command**: `npx wrangler d1 migrations apply fly-monitor --remote && npx wrangler deploy`

### Option B: GitHub Actions (`.github/workflows/cloudflare-deploy.yml`)

1. Add repository secrets: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
2. Set repository variable `ENABLE_CF_ACTIONS_DEPLOY` to `true`.
3. Pushes to `main` (excluding `docs/**` and `*.md`) or manual `workflow_dispatch` runs will apply D1 migrations and deploy automatically.

## Safe Upgrades

- Code deployments apply incremental migrations only and never drop existing D1 tables.
- Worker Secrets (`MASTER_ENCRYPTION_KEY`, `SESSION_SECRET`) persist across deploys and do not need to be re-entered.
- Before major upgrades, export an encrypted backup from **Diagnostics & Settings -> Export Encrypted Backup**.

## Related Guides

- [Runtime Compatibility Matrix](./runtime-compatibility.md)
- [Backup, Restore & Cross-Runtime Migration](./backup-and-restore.md)
- [Troubleshooting](./troubleshooting.md)
