# ADR-0001: Dual-Runtime Modular Monolith with Built-in `node:sqlite` and Web Crypto

- **Status**: Accepted
- **Date**: 2026-12-13

## Context

Fly Monitor must run independently on both **Cloudflare Native** (Workers + D1 + Cron Triggers, Free Plan friendly) and **Docker Standalone** (256MB container, single `/data` volume, zero external databases), without introducing a third Hybrid or Companion runtime.

## Decision

1. **HTTP Router**: Use `hono` (Web Standard Request/Response, <20KB gzipped, zero runtime-specific coupling).
2. **Crypto & Auth**: Use standard Web Crypto API (`crypto.subtle`) for AES-256-GCM, HKDF, PBKDF2-SHA256, and HMAC-SHA256 across both runtimes.
3. **Docker SQLite**: Use Node.js 22 built-in `node:sqlite` (`DatabaseSync`) with WAL mode and bounded `cache_size = -8000` (8 MiB) instead of `better-sqlite3`.
4. **Proxy Transport**: Implement Direct/HTTP/HTTPS/SOCKS5 in `packages/runtime/node` using built-in `node:http`/`node:https`/`node:net`/`node:tls`; explicitly mark non-direct proxies as `Docker Only` on Cloudflare Workers.

## Benefits

- Zero native C++ compilation (`node-gyp`) during Docker multi-arch (`amd64`/`arm64`) builds.
- Minimal Docker image size and low idle RSS.
- Single codebase for all business logic, SQL migrations, and tests.

## Trade-offs & Limitations

- `node:sqlite` requires Node.js `>=22.13.0` (satisfied by `node:22-alpine`).
- Cloudflare Workers cannot run HTTP/SOCKS5 proxies or `flyctl` subprocesses reliably on Free Plan; these are transparently surfaced via `/api/v1/system/capabilities`.
