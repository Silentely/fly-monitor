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

Open `http://<your-host>:8080` to create the administrator account.

---

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `MASTER_ENCRYPTION_KEY` | **Yes** | — | AES-256-GCM master encryption key (`>= 16` chars, recommend 32-byte hex). |
| `SESSION_SECRET` | **Yes** | — | HMAC-SHA256 session cookie signing key (`>= 16` chars, recommend 32-byte hex). |
| `PORT` | No | `8080` | Internal HTTP server port. |
| `DATA_DIR` | No | `/data` | SQLite database directory inside container. |
| `NODE_OPTIONS` | No | `--max-old-space-size=160` | V8 heap cap for low-RAM containers. |

---

## Reverse Proxy Examples

Terminate TLS in front of Fly Monitor for public deployments. The app sets the session cookie’s `Secure` attribute when the request URL it receives uses HTTPS. See [session cookies behind a reverse proxy](./troubleshooting.md#session-cookie-attributes-behind-a-reverse-proxy).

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
