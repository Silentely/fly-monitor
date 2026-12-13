# Docker Standalone Deployment Guide

## Requirements

- Docker Engine 24+ / Docker Compose v2
- Memory: **256MB minimum** (`NODE_OPTIONS="--max-old-space-size=160"`), **512MB recommended**
- Persistent volume mounted at `/data` (stores `fly-monitor.sqlite` + WAL)

## Quick Start

```bash
cp .env.example .env
# Generate strong secrets:
# openssl rand -hex 32
docker compose up -d --build
```

## Reverse Proxy Example (Caddy)

```caddyfile
fly-monitor.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

## Reverse Proxy Example (Nginx)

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

## Upgrading Safely

1. Export an encrypted backup via **Diagnostics & Settings -> Export Encrypted Backup** or copy `/data/fly-monitor.sqlite`.
2. Pull the pinned image tag or digest (e.g., `ghcr.io/silentely/fly-monitor:v1.0.0`).
3. Restart container (`docker compose up -d`). Incremental SQLite migrations run automatically on startup without overwriting accounts or billing history.
