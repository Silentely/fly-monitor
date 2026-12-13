# Backup, Restore & Cross-Runtime Migration

## Exporting an Encrypted Backup

1. Open **Diagnostics & Settings -> Export Encrypted Backup** (or `POST /api/v1/system/backup/export` as `admin`).
2. The exported JSON envelope (`fly-monitor-backup-v1`) encrypts all accounts, organizations, proxies, budgets, automation rules, notification channels, and billing snapshots using `MASTER_ENCRYPTION_KEY`.

## Cross-Runtime Migration (Cloudflare <-> Docker)

1. Ensure the target environment (Cloudflare Worker Secrets or Docker `.env`) is configured with the **exact same `MASTER_ENCRYPTION_KEY`**.
2. Initialize the target deployment and run `POST /api/v1/system/backup/restore` with the exported JSON envelope.
3. Verify account connectivity (`POST /api/v1/accounts/:id/verify`) to confirm encrypted Fly.io tokens decrypted cleanly.
4. Decommission the old runtime so only one backend runs at a time.
