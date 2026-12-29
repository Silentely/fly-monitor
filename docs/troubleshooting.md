# Troubleshooting

Quick diagnostics and fixes for the most common deployment and runtime issues.

## Health Endpoints

Before digging into logs, check the built-in health endpoints:

- `GET /healthz` — Confirms the HTTP server / Worker is reachable.
- `GET /readyz` — Confirms database connectivity (D1 or `node:sqlite`).
- `GET /api/v1/system/capabilities` (authenticated) — Confirms active runtime (`cloudflare` vs `docker`), version, schema version, and enabled optional features.

---

## Common Issues

### `PROXY_UNSUPPORTED` on Cloudflare Native

- **Cause**: An account is bound to an HTTP, HTTPS, or SOCKS5 proxy, which is a **Docker Only** capability. Fly Monitor intentionally blocks the request instead of silently falling back to Direct egress.
- **Fix**: Either switch the account transport to **Direct** under **Accounts**, or migrate the instance to [Docker Standalone](./deployment-docker.md).

### `Billing Unavailable` or HTTP `403` on Billing Page

- **Cause**: The configured Fly.io token lacks organization-level billing permissions. App-scoped deploy tokens cannot query `https://fly.io/api/v1/organizations/{slug}/billing`.
- **Fix**: Replace the token with an organization-scoped or personal Fly.io token, then run **Accounts & Orgs → Verify** and **Billing & Budgets → Sync**.

### Failed to Decrypt Stored Credential

- **Cause**: `MASTER_ENCRYPTION_KEY` was changed after the account token, proxy password, or notification channel secret was saved.
- **Fix**: Restore the original `MASTER_ENCRYPTION_KEY` in Cloudflare Secrets or `.env`. If the original key is lost, re-enter and save the affected credentials.

### High D1 Write Usage on Cloudflare Free Plan

- **Cause**: Aggressive sync intervals across many accounts can consume the 100k rows/day D1 write quota.
- **Fix**:
  1. Increase `syncIntervalSec` per account (for example, `600` seconds or higher).
  2. Bind an optional KV namespace (`CACHE`) in `wrangler.jsonc` to offload repeated dashboard reads.
  3. Check **Diagnostics & Settings** for Fly Monitor’s tracked write count and degraded mode. Use the Cloudflare dashboard to check actual D1 usage.

### Container Fails Health Check or Exits on Startup (Docker)

- **Cause**: Missing required secrets (`MASTER_ENCRYPTION_KEY`, `SESSION_SECRET`), unwritable `/data` mount permissions, or insufficient memory.
- **Fix**:
  1. Inspect container logs: `docker compose logs --tail=100 fly-monitor`.
  2. Verify `.env` defines both `MASTER_ENCRYPTION_KEY` and `SESSION_SECRET` (at least 16 characters each, with 32 random bytes encoded as hex recommended).
  3. Ensure the `/data` volume is writable by container user `flymon` and the container has at least 256MB RAM available.

### Session Cookie Attributes Behind a Reverse Proxy

Inspect the login response’s `Set-Cookie` header over your public URL. In Docker Standalone, when a reverse proxy terminates TLS and forwards over HTTP, `TRUST_PROXY` defaults to disabled so untrusted clients cannot spoof `X-Forwarded-For` or `X-Forwarded-Proto` (cookies are issued without `Secure`). Set `TRUST_PROXY=true` if the proxy connects from loopback (`127.0.0.0/8` or `::1/128`), or set `TRUST_PROXY` to comma-separated proxy IPs/CIDRs (for example, `172.18.0.2/32`) so Fly Monitor honors `X-Forwarded-Proto: https` and records real client IPs for rate limiting and audit logs.
