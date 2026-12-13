# Cloudflare Native Deployment Guide

Fly Monitor runs natively on **Cloudflare Workers + Workers Static Assets + D1 + Cron Triggers** and is engineered to fit comfortably inside the **Cloudflare Free Plan**.

## Verified Deployment Footprint

| Metric | Live Measured Value | Cloudflare Free Limit |
|---|---|---|
| Worker Bundle Size | **206.96 KiB** raw / **48.00 KiB** gzip | 3 MiB compressed |
| Static Assets (`web/dist`) | 6 files served directly from edge | Unlimited static requests |
| D1 Schema | 20 tables (`migrations/0001_initial.sql`) | 500 MB / DB, 100k writes/day |
| Cron Trigger | `*/5 * * * *` (bounded batch of 2 jobs) | Included |
| Optional Services | KV (`CACHE`), R2 (`BACKUPS`) | Not required |

---

## Step-by-Step Deployment

### 1. Prerequisites

- Node.js `>= 22.13.0` and `pnpm 10+`
- Cloudflare account authenticated with Wrangler (`npx wrangler login` or `CLOUDFLARE_API_TOKEN`)

### 2. Install & Build

```bash
pnpm install --frozen-lockfile
pnpm run build
```

### 3. Provision D1 Database

```bash
npx wrangler d1 create fly-monitor
```

Copy the returned `database_id` into [wrangler.jsonc](../wrangler.jsonc):

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "fly-monitor",
    "database_id": "<YOUR_D1_DATABASE_UUID>",
    "migrations_dir": "migrations"
  }
]
```

> **Tip**: If you fork this repository publicly, keep `REPLACE_WITH_YOUR_D1_DATABASE_ID` in Git and pass a local config or Cloudflare Workers Builds override so you do not commit personal account IDs.

### 4. Apply Remote D1 Migrations

```bash
pnpm run cf:migrate:remote
```

### 5. Deploy Worker & Static Assets

```bash
pnpm run cf:deploy
```

### 6. Set Encrypted Runtime Secrets

Generate two strong random secrets (`openssl rand -hex 32`) and upload them as Cloudflare Worker secrets (**minimum 16 characters each**):

```bash
npx wrangler secret put MASTER_ENCRYPTION_KEY
npx wrangler secret put SESSION_SECRET
```

> **Critical**: Never rotate `MASTER_ENCRYPTION_KEY` without first exporting an encrypted backup or re-encrypting stored Fly.io tokens.

### 7. Verify Live Deployment

```bash
curl https://<your-worker>.workers.dev/healthz
# -> {"status":"ok","runtime":"cloudflare","version":"1.0.0"}

curl https://<your-worker>.workers.dev/readyz
# -> {"status":"ready","db":true}

curl https://<your-worker>.workers.dev/api/v1/auth/status
# -> {"initialized":false,"authenticated":false,"user":null,"runtime":"cloudflare"}
```

Open `https://<your-worker>.workers.dev` in your browser to create the initial admin user.

---

## Continuous Deployment (GitHub Actions)

In the repository, go to **Settings → Secrets and variables → Actions** and configure:

| Location | Name | Value |
| --- | --- | --- |
| Repository variable | `ENABLE_CF_ACTIONS_DEPLOY` | `true` |
| Repository variable | `CLOUDFLARE_D1_DATABASE_ID` | UUID of the D1 database to migrate and bind as `DB` |
| Repository variable | `CLOUDFLARE_KV_NAMESPACE_ID` | ID of the Workers KV namespace to bind as `CACHE` |
| Repository secret | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account that owns both resources |
| Repository secret | `CLOUDFLARE_API_TOKEN` | API token with Workers Scripts Edit, D1 Edit, Workers KV Storage Edit, and Account Settings Read for that account |

Create the D1 database and KV namespace in the target account before running the workflow. The workflow generates a Wrangler config from `wrangler.jsonc` and applies both resource IDs to it. D1 migrations and Worker deployment use that generated config.

After saving the settings, open **Actions → Cloudflare Deploy → Run workflow** and select `main` to start a run.

## Continuous Deployment (Workers Builds)

If you connect your GitHub repository to **Cloudflare Workers Builds**:

- **Build command**: `pnpm install --frozen-lockfile && pnpm run build`
- **Deploy command**: `npx wrangler d1 migrations apply fly-monitor --remote && npx wrangler deploy`

> **Important**: Use **either** Cloudflare Workers Builds **or** `.github/workflows/cloudflare-deploy.yml` (gated by `vars.ENABLE_CF_ACTIONS_DEPLOY == 'true'`), never both simultaneously. Incremental migrations never drop existing tables or rotate secrets.

---

## Known Cloudflare Runtime Boundaries

- **Per-Account HTTP/SOCKS5 Proxies**: Explicitly rejected with `PROXY_UNSUPPORTED` (Docker Standalone only). Never silently falls back to direct egress.
- **Process RSS / Cgroup Memory**: Workers isolates do not expose OS RSS metrics; the Diagnostics page honestly reports `Unavailable`.
- **`flyctl` CLI Subprocess**: Unavailable in Workers; all core workflows run natively over HTTPS APIs.
