# Cloudflare Native Deployment Guide

## Minimum Required Services (Cloudflare Free Plan)

- **Workers** (100k req/day, 10ms CPU, 50 subrequests/req, 128MB isolate)
- **Workers Static Assets** (serves `web/dist` directly without invoking Worker CPU)
- **D1** (5M rows read/day, 100k rows written/day, 500MB/DB)
- **Cron Triggers** (`*/5 * * * *`, processes bounded batches of 2 jobs per tick)
- **KV / R2**: Optional. Core platform operates without them.

## Setup Steps

1. Create the D1 database:
   ```bash
   npx wrangler d1 create fly-monitor
   ```
2. Update `database_id` in [wrangler.jsonc](../wrangler.jsonc).
3. Configure encrypted secrets (never commit these to Git):
   ```bash
   npx wrangler secret put MASTER_ENCRYPTION_KEY
   npx wrangler secret put SESSION_SECRET
   ```
4. Apply incremental D1 migrations:
   ```bash
   pnpm run cf:migrate:remote
   ```
5. Build frontend and deploy:
   ```bash
   pnpm run cf:deploy
   ```

## Workers Builds (GitHub Integration)

- **Build command**: `pnpm install --frozen-lockfile && pnpm run build`
- **Deploy command**: `npx wrangler d1 migrations apply fly-monitor --remote && npx wrangler deploy`

> **Important**: Use **either** Cloudflare Workers Builds **or** `.github/workflows/cloudflare-deploy.yml` (gated by `vars.ENABLE_CF_ACTIONS_DEPLOY == 'true'`), never both simultaneously. Code updates never drop D1 tables or rotate `MASTER_ENCRYPTION_KEY`.
