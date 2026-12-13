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

The single-request restore accepts up to 512 KiB on Cloudflare Workers and 2 MiB on Standalone. Use a segmented upload for larger encrypted backup files up to 8 MiB. Both methods validate the backup and apply the rows in one transaction.

The target deployment **must** be configured with the **exact same `MASTER_ENCRYPTION_KEY`** that was active when the backup was exported.

### Steps

1. Start the target deployment (Cloudflare Native or Docker Standalone) and complete initial admin setup. For a fresh target, choose a temporary administrator username and email that are distinct from the source users.
2. Set `FM_API_TOKEN` to a token issued by an administrator on the target with the `write` scope. Restore into a fresh target or back up the target first. The restore updates rows that share a primary key and preserves related rows. A conflict with a different primary key, such as a username already used by another account, rolls back the restore.
   ```bash
   curl -fsS -X POST https://your-target-host/api/v1/system/backup/restore \
     -H "Authorization: Bearer ${FM_API_TOKEN}" \
     -H "Content-Type: application/json" \
     --data-binary @fly-monitor-backup.json
   ```
3. Sign in with a restored administrator account if needed, then set `ACCOUNT_ID` to the ID of a restored Fly.io account and verify connectivity.
   ```bash
   curl -fsS -X POST "https://your-target-host/api/v1/accounts/${ACCOUNT_ID}/verify" \
     -H "Authorization: Bearer ${FM_API_TOKEN}"
   ```

### Segmented Restore

Use an administrator token with write scope. Choose a random upload ID and keep it with the original file to resume an interrupted upload. Each part contains the original file bytes. Parts and commit receipts become eligible for cleanup after 24 hours. A backup above 8 MiB requires the database platform's native backup and restore path.

```bash
set -euo pipefail
file=fly-monitor-backup.json
upload_id=${FM_RESTORE_UPLOAD_ID:-$(openssl rand -hex 16)}
base="https://your-target-host/api/v1/system/backup/restore/uploads/$upload_id"
bytes=$(wc -c < "$file" | tr -d '[:space:]')
sha256=$(sha256sum "$file" | cut -d ' ' -f1)
printf 'Upload ID: %s\n' "$upload_id"
for ((i = 0; i * 262144 < bytes; i++)); do
  dd if="$file" bs=262144 skip="$i" count=1 status=none |
    curl -fsS -X PUT "$base/parts/$i" \
      -H "Authorization: Bearer ${FM_API_TOKEN}" \
      -H "Content-Type: application/octet-stream" --data-binary @-
done
curl -fsS -X POST "$base/commit" \
  -H "Authorization: Bearer ${FM_API_TOKEN}" \
  -H "Content-Type: application/json" \
  --data "{\"bytes\":$bytes,\"sha256\":\"$sha256\"}"
```

To resume, rerun with the same file and set `FM_RESTORE_UPLOAD_ID` to the printed value. Identical uploads of pending parts are accepted. To retry after losing the commit response, send the commit request again with the same ID and manifest.

## Migrating Between Cloudflare Native and Docker Standalone

1. Export an encrypted backup from the source runtime.
2. Provision the target runtime with the **same `MASTER_ENCRYPTION_KEY`**.
3. Restore the backup on the target runtime and verify each account under **Accounts & Orgs**.
4. Review proxy bindings:
   - **Docker -> Cloudflare**: Reassign any account using an HTTP/HTTPS/SOCKS5 proxy to Direct egress (proxies are Docker Only and will otherwise return `PROXY_UNSUPPORTED`).
   - **Cloudflare -> Docker**: Optionally attach per-account proxies under **Network & Proxies**.
5. Stop the old runtime after verifying the target so only one instance continues to run scheduled syncs and notifications.
