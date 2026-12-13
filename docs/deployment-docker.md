# Docker Standalone Deployment Guide

Deploy Fly Monitor as a single lightweight Node.js 22 container with built-in SQLite (`node:sqlite` in WAL mode), bounded in-memory LRU caching, per-account proxy support (HTTP/HTTPS/SOCKS5), and optional `flyctl` integration.

## Requirements

- **Docker Engine 24+** and **Docker Compose v2**
- **Memory**: **256MB minimum** (`NODE_OPTIONS="--max-old-space-size=160"` is preconfigured in the image), **512MB recommended**
- **Persistent storage**: One volume mounted at `/data` (holds `fly-monitor.sqlite` and WAL files)

## Quick Start

### 1. Prepare Environment Variables

```bash
cp .env.example .env
```

Generate strong secrets and paste them into `.env`:

```bash
openssl rand -hex 32   # -> MASTER_ENCRYPTION_KEY
openssl rand -hex 32   # -> SESSION_SECRET
```

### 2. Start the Container

Build locally from source:

```bash
docker compose up -d --build
```

Or pull a prebuilt multi-arch image (`linux/amd64`, `linux/arm64`) from GHCR:

```bash
docker compose pull
docker compose up -d
```

### 3. Verify & Initialize

```bash
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/readyz
```

Open `http://localhost:8080` in your browser to create the initial administrator account.

## Environment Variables

| Variable | Required | Default | Description |
|---|:---:|---|---|
| `MASTER_ENCRYPTION_KEY` | Yes | — | 32+ char key for AES-256-GCM encryption of Fly.io tokens, proxy passwords, and backups. |
| `SESSION_SECRET` | Yes | — | 32+ char secret for HMAC-SHA256 session cookie signing. |
| `PORT` | No | `8080` | HTTP server port inside the container. |
| `HOST` | No | `0.0.0.0` | Bind interface inside the container. |
| `DATA_DIR` | No | `/data` | Persistent directory for SQLite database and WAL files. |
| `SQLITE_PATH` | No | `${DATA_DIR}/fly-monitor.sqlite` | Override exact SQLite database file path. |
| `MAX_CACHE_ENTRIES` | No | `500` | Maximum entries kept in the bounded in-memory LRU cache. |
| `ENABLE_FLYCTL` | No | `false` | Set to `true` only if `flyctl` is installed and you want CLI JSON fallback enabled. |

## Reverse Proxy Examples

Always terminate TLS in front of Fly Monitor when exposing it beyond localhost so `Secure` session cookies and CSRF `Origin` checks work properly.

### Caddy

```caddyfile
fly-monitor.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

### Nginx

```nginx
server {
  listen 443 ssl http2;
  server_name fly-monitor.example.com;

  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

## Safe Upgrades

1. Export an encrypted backup from **Diagnostics & Settings -> Export Encrypted Backup** (or back up `/data/fly-monitor.sqlite` while stopped).
2. Pin the target image tag in `docker-compose.yml` (for example, `ghcr.io/silentely/fly-monitor:v1.0.0`) and pull it:
   ```bash
   docker compose pull
   docker compose up -d
   ```
3. Incremental SQLite migrations execute automatically on startup without overwriting accounts, settings, or billing history.

> [!IMPORTANT]
> Never delete the `fly_monitor_data` volume or change `MASTER_ENCRYPTION_KEY` during an upgrade.

## Related Guides

- [Runtime Compatibility Matrix](./runtime-compatibility.md)
- [Backup, Restore & Cross-Runtime Migration](./backup-and-restore.md)
- [Performance & Memory Report](./performance.md)
- [Troubleshooting](./troubleshooting.md)
