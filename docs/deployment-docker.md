# Docker Standalone Deployment Guide

Fly Monitor's **Docker Standalone** mode packages the React SPA, Hono REST API, built-in `node:sqlite` (WAL) database, bounded LRU cache, persistent job scheduler, and HTTP/HTTPS/SOCKS5 per-account proxy transport into a **single lightweight Node.js 22 container**.

## Requirements

- Docker Engine `24+` and Docker Compose `v2`
- **Memory**: `256 MB` minimum (`NODE_OPTIONS="--max-old-space-size=160"`), `512 MB` recommended
- **Storage**: Persistent volume mounted at `/data` (stores `fly-monitor.sqlite` + WAL files)

---

## Quick Start

```bash
# 1. Copy environment template
cp .env.example .env

# 2. Generate strong secrets (>= 32 chars)
openssl rand -hex 32   # paste into MASTER_ENCRYPTION_KEY
openssl rand -hex 32   # paste into SESSION_SECRET
openssl rand -hex 32   # paste into BOOTSTRAP_TOKEN for first-time setup

# 3. Build and launch
docker compose up -d --build
```

Verify health checks:

```bash
curl http://127.0.0.1:8080/healthz
# -> {"status":"ok","runtime":"docker","version":"1.0.0"}

curl http://127.0.0.1:8080/readyz
# -> {"status":"ready","db":true}
```

Open the console from localhost or over HTTPS, then enter the separate `BOOTSTRAP_TOKEN` when creating the administrator account. Remove the token from the environment after setup.

---

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `MASTER_ENCRYPTION_KEY` | **Yes** | — | AES-256-GCM master encryption key (`>= 16` chars, recommend 32-byte hex). |
| `SESSION_SECRET` | **Yes** | — | HMAC-SHA256 session cookie signing key (`>= 16` chars, recommend 32-byte hex). |
| `BOOTSTRAP_TOKEN` | For initial setup | — | One-time setup credential (at least 32 characters). Existing installations can leave it unset. |
| `DOCKER_HUB_USERNAME` | No | — | Docker Hub account for authenticated manual and scheduled tag checks. Set together with `DOCKER_HUB_TOKEN`. |
| `DOCKER_HUB_TOKEN` | No | — | Read-only Docker Hub access token. Store it in the deployment environment. |
| `PORT` | No | `8080` | Internal HTTP server port. |
| `DATA_DIR` | No | `/data` | SQLite database directory inside container. |
| `TRUST_PROXY` | No | `false` | Set `true` to trust loopback proxies only (`127.0.0.0/8`, `::1/128`), or comma-separated proxy IPs/CIDRs behind a reverse proxy. |
| `NODE_OPTIONS` | No | `--max-old-space-size=160` | V8 heap cap for low-RAM containers. |

---

## Reverse Proxy Examples

Terminate TLS in front of Fly Monitor for public deployments. Configure `TRUST_PROXY` (`true` for loopback proxies, or explicit comma-separated proxy IPs/CIDRs) so the app honors `X-Forwarded-Proto: https` and `X-Forwarded-For`. See [session cookies behind a reverse proxy](./troubleshooting.md#session-cookie-attributes-behind-a-reverse-proxy).

### Caddy

```caddyfile
fly-monitor.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

### Nginx

Replace the certificate paths with those for your domain.

```nginx
server {
  listen 443 ssl;
  server_name fly-monitor.example.com;
  ssl_certificate /path/to/fullchain.pem;
  ssl_certificate_key /path/to/privkey.pem;

  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

---

## Safe Upgrades & Backup

1. **Before upgrading**, export an encrypted backup from **Diagnostics & Settings -> Export Encrypted Backup** or use a [SQLite file backup](./backup-and-restore.md#sqlite-file-backup).
2. Pull the pinned image version or rebuild from the target tag.
3. Restart with `docker compose up -d`. Incremental SQLite migrations run automatically on startup without overwriting accounts, snapshots, or billing history.

### Rotate credentials encrypted with an old master key

Standalone rejects missing keys and the old built-in and example values. Generate independent random values for `MASTER_ENCRYPTION_KEY` and `SESSION_SECRET`. If the SQLite volume contains credentials encrypted with the old master key, rotate them before starting the upgraded service.

1. Stop all Standalone processes using the SQLite volume and make a [file-level backup](./backup-and-restore.md#sqlite-file-backup).
2. Set the new `MASTER_ENCRYPTION_KEY` and `SESSION_SECRET` in `.env`. Load the actual previous master key into the shell environment as `PREVIOUS_MASTER_ENCRYPTION_KEY` without exposing it in the command line or logs.
3. Run the rotation command from the upgraded image with the existing volume attached.

   ```bash
   docker compose build fly-monitor
   docker compose run --rm --no-deps -e PREVIOUS_MASTER_ENCRYPTION_KEY fly-monitor node apps/standalone/dist/rotate-master-key.js
   unset PREVIOUS_MASTER_ENCRYPTION_KEY
   ```

4. After rotation succeeds, use `docker compose up -d`, sign in again, and verify account, proxy, and notification connectivity. Export a new backup. Treat credentials previously protected by a known key as exposed and replace them at their providers.

For a source installation, run `node apps/standalone/dist/rotate-master-key.js` after building, using the same `SQLITE_PATH` or `DATA_DIR` as the stopped service and supplying the two master keys through the environment. Rotation leaves the database unchanged if any credential cannot be decrypted or the transaction fails. Keep the old key securely if you still need an older backup.
