# Cloudflare Native Deployment Guide

Fly Monitor runs natively on **Cloudflare Workers + Workers Static Assets + D1 + Cron Triggers** and is engineered to fit comfortably inside the **Cloudflare Free Plan**.

## Deployment Footprint

| Metric | Project Configuration or Measurement | Cloudflare Free Limit |
|---|---|---|
| Worker Bundle Size (historical measurement) | **206.96 KiB** raw / **48.00 KiB** gzip | 3 MiB compressed |
| Worker Bundle Size (Wrangler 4.173.1 dry run) | **320.70 KiB** raw / **72.49 KiB** gzip | 3 MiB compressed |
| Static Assets (`web/dist`) | Served directly at the edge | Unlimited static requests |
| D1 Schema | 23 tables (`migrations/0001_initial.sql`) | 500 MB / DB, 100k writes/day |
| Cron Trigger | `*/5 * * * *` (queues up to 10 due jobs and processes up to 1 per trigger) | Included |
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

Copy the returned `database_id` into [wrangler.jsonc](../wrangler.jsonc). Replace the checked-in `CACHE` namespace ID with one from your Cloudflare account, or remove the `kv_namespaces` entry if you are deploying without KV.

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

> **Tip**: For a public fork, you can keep placeholders in Git and use a local Wrangler config or the GitHub Actions variables below.

### 4. Apply Remote D1 Migrations

```bash
npx wrangler d1 migrations apply fly-monitor --remote
```

### 5. Deploy Worker & Static Assets

```bash
npx wrangler deploy
```

### 6. Set Runtime and Bootstrap Secrets

Generate three independent random values with `openssl rand -hex 32` and upload them as Worker secrets for an initial deployment. The API stays unavailable while either runtime key is missing or invalid. Initial setup also requires the configured bootstrap token.

```bash
npx wrangler secret put MASTER_ENCRYPTION_KEY
npx wrangler secret put SESSION_SECRET
npx wrangler secret put BOOTSTRAP_TOKEN
```

> **Critical**: Keep the original `MASTER_ENCRYPTION_KEY` to decrypt existing credentials and restore backups encrypted with it.

For authenticated Docker Hub tag checks, set `DOCKER_HUB_USERNAME` and a read-only Docker Hub access token as Worker secrets. Fly Monitor uses them for both manual and scheduled checks. Deployment still follows the configured tag, such as `latest` or `dev`.

```bash
npx wrangler secret put DOCKER_HUB_USERNAME
npx wrangler secret put DOCKER_HUB_TOKEN
```

If Docker Hub rate limits a check, the **System Logs** page records the upstream and fallback HTTP status codes and the tag checked.

### 7. Verify Live Deployment

Replace the example hostname with the URL reported by Wrangler.

```bash
curl https://your-worker.your-subdomain.workers.dev/healthz
# -> {"status":"ok","runtime":"cloudflare","version":"1.0.0"}

curl https://your-worker.your-subdomain.workers.dev/readyz
# -> {"status":"ready","db":true}

curl https://your-worker.your-subdomain.workers.dev/api/v1/auth/status
# -> {"initialized":false,"authenticated":false,"user":null,"runtime":"cloudflare"}
```

Open your Worker URL and enter the bootstrap token to create the initial admin user. After successful setup, remove the bootstrap secret with `npx wrangler secret delete BOOTSTRAP_TOKEN`. Existing deployments with an administrator can leave it unset.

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

Create the D1 database and KV namespace in the target account before running the workflow. The workflow generates a Wrangler config from `wrangler.jsonc` and applies both resource IDs to it. D1 migrations and Worker deployment use that generated config. On the first deployment, configure the runtime and bootstrap secrets as shown in step 6 before creating the administrator.

After saving the settings, open **Actions → Cloudflare Deploy → Run workflow** and select `main` to start a run.

## Continuous Deployment (Workers Builds)

If you connect your GitHub repository to **Cloudflare Workers Builds**, configure the D1 binding and optional KV binding for the target account, then use the following commands. Set both Worker secrets before creating the administrator.

- **Build command**: `pnpm install --frozen-lockfile && pnpm run build`
- **Deploy command**: `npx wrangler d1 migrations apply fly-monitor --remote && npx wrangler deploy`

> **Important**: Use **either** Cloudflare Workers Builds **or** `.github/workflows/cloudflare-deploy.yml` (gated by `vars.ENABLE_CF_ACTIONS_DEPLOY == 'true'`), never both simultaneously. Incremental migrations never drop existing tables or rotate secrets.

---

## Known Cloudflare Runtime Boundaries

- **Per-Account HTTP/SOCKS5 Proxies**: Explicitly rejected with `PROXY_UNSUPPORTED` (Docker Standalone only). Never silently falls back to direct egress.
- **Process RSS / Cgroup Memory**: Workers isolates do not expose OS RSS metrics; the Diagnostics page reports `Unavailable`.
- **`flyctl` CLI Subprocess**: Unavailable in Workers; all core workflows run natively over HTTPS APIs.
