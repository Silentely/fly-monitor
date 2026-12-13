# Backup, Restore & Cross-Runtime Migration

Fly Monitor uses an identical database schema and encrypted backup envelope (`fly-monitor-backup-v1`) on both **Cloudflare Native** and **Docker Standalone**, enabling straightforward disaster recovery and bidirectional migration between runtimes.

## What Is Included in a Backup

- Encrypted Fly.io accounts and tokens
- Discovered organizations and deduplication metadata
- Proxy configurations (with encrypted credentials)
- Budget rules and billing snapshots
- Automation rules and notification channels (with encrypted secrets)

Session cookies and transient in-memory cache entries are intentionally excluded.

## Exporting an Encrypted Backup

### Via Web Console (Recommended)

1. Sign in as an `admin` user.
2. Go to **Diagnostics & Settings -> Export Encrypted Backup**.
3. Save the downloaded JSON file (`fly-monitor-backup-v1`) in a secure location.

### Via API

```bash
curl -fsS -X POST https://your-host/api/v1/system/backup/export \
  -H "Authorization: Bearer fm_your_admin_token" \
  -o fly-monitor-backup.json
```

> [!NOTE]
> On Docker Standalone, you can also back up `/data/fly-monitor.sqlite` directly for file-level snapshots, though the JSON envelope is required when migrating to or from Cloudflare D1.

## Restoring a Backup

### Prerequisites

The target deployment **must** be configured with the **exact same `MASTER_ENCRYPTION_KEY`** that was active when the backup was exported.

### Steps

1. Start the target deployment (Cloudflare Native or Docker Standalone) and complete initial admin setup.
2. Restore the backup envelope via API (as `admin`):
   ```bash
   curl -fsS -X POST https://your-target-host/api/v1/system/backup/restore \
     -H "Authorization: Bearer fm_your_admin_token" \
     -H "Content-Type: application/json" \
     --data-binary @fly-monitor-backup.json
   ```
3. Verify account decryption and upstream connectivity:
   ```bash
   curl -fsS -X POST https://your-target-host/api/v1/accounts/<account-id>/verify \
     -H "Authorization: Bearer fm_your_admin_token"
   ```

## Migrating Between Cloudflare Native and Docker Standalone

1. Export an encrypted backup from the source runtime.
2. Provision the target runtime with the **same `MASTER_ENCRYPTION_KEY`**.
3. Restore the backup on the target runtime and verify each account under **Accounts**.
4. Review proxy bindings:
   - **Docker -> Cloudflare**: Reassign any account using an HTTP/HTTPS/SOCKS5 proxy to Direct egress (proxies are Docker Only and will otherwise return `PROXY_UNSUPPORTED`).
   - **Cloudflare -> Docker**: Optionally attach per-account proxies under **Proxies**.
5. Stop or remove the old runtime so only one instance runs scheduled syncs and notifications.
