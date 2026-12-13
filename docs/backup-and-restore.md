# Backup, Restore & Cross-Runtime Migration

Fly Monitor uses an identical database schema and encrypted backup envelope (`fly-monitor-backup-v1`) on both **Cloudflare Native** and **Docker Standalone**, enabling straightforward disaster recovery and bidirectional migration between runtimes.

## What Is Included in a Backup

- Fly Monitor users and password hashes
- Managed Fly.io accounts and their encrypted tokens
- Discovered organizations and deduplication metadata
- Proxy configurations (with encrypted credentials)
- Budget rules and billing snapshots
- Automation rules and notification channels (with encrypted secrets)

The export excludes sessions, Fly Monitor API tokens, app and machine snapshots, metrics, and in-memory cache entries.

## Exporting an Encrypted Backup

### Via Web Console (Recommended)

1. Sign in as an `admin` user.
2. Go to **Diagnostics & Settings -> Export Encrypted Backup**.
3. Save the downloaded JSON file (`fly-monitor-backup-v1`) in a secure location.

### Via API

Set `FM_API_TOKEN` to a Fly Monitor token issued by an administrator with the `write` scope. In **Diagnostics & Settings**, the **Issue** button creates a token with `read` and `write` scopes.

```bash
curl -fsS -X POST https://your-host/api/v1/system/backup/export \
  -H "Authorization: Bearer ${FM_API_TOKEN}" \
  -o fly-monitor-backup.json
```

### SQLite File Backup

For a Docker file-level backup, stop the service and copy the SQLite database with any accompanying WAL file, or use SQLite’s online backup mechanism while it runs. Use the JSON export for cross-runtime migration.

## Restoring a Backup

### Prerequisites

The target deployment **must** be configured with the **exact same `MASTER_ENCRYPTION_KEY`** that was active when the backup was exported.

### Steps

1. Start the target deployment (Cloudflare Native or Docker Standalone) and complete initial admin setup.
2. Set `FM_API_TOKEN` to a token issued by an administrator on the target with the `write` scope. Restore into a fresh target or back up the target first. The restore inserts or replaces rows and can partially apply if it encounters an error.
   ```bash
   curl -fsS -X POST https://your-target-host/api/v1/system/backup/restore \
     -H "Authorization: Bearer ${FM_API_TOKEN}" \
     -H "Content-Type: application/json" \
     --data-binary @fly-monitor-backup.json
   ```
3. Sign in with a restored administrator account if the restore replaced your target user. Issue a fresh token if needed, then set `ACCOUNT_ID` to the ID of a restored Fly.io account and verify connectivity.
   ```bash
   curl -fsS -X POST "https://your-target-host/api/v1/accounts/${ACCOUNT_ID}/verify" \
     -H "Authorization: Bearer ${FM_API_TOKEN}"
   ```

## Migrating Between Cloudflare Native and Docker Standalone

1. Export an encrypted backup from the source runtime.
2. Provision the target runtime with the **same `MASTER_ENCRYPTION_KEY`**.
3. Restore the backup on the target runtime and verify each account under **Accounts & Orgs**.
4. Review proxy bindings:
   - **Docker -> Cloudflare**: Reassign any account using an HTTP/HTTPS/SOCKS5 proxy to Direct egress (proxies are Docker Only and will otherwise return `PROXY_UNSUPPORTED`).
   - **Cloudflare -> Docker**: Optionally attach per-account proxies under **Network & Proxies**.
5. Stop the old runtime after verifying the target so only one instance continues to run scheduled syncs and notifications.
