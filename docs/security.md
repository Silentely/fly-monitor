# Security & Data Isolation

## Encryption at Rest

- Fly.io API tokens, proxy passwords, and notification channel secrets are encrypted using **AES-256-GCM** with **HKDF-SHA256** key derivation and a key version prefix (`v1:<iv>:<ciphertext>`).
- Master key (`MASTER_ENCRYPTION_KEY`) is injected exclusively via Cloudflare Secrets or Docker environment variables — never stored in the database or committed to Git.

## Authentication & Authorization

- Passwords hashed with **PBKDF2-SHA256** (100,000 iterations, 16-byte random salt, constant-time comparison).
- Sessions stored in `HttpOnly; SameSite=Lax` cookies (`Secure` over HTTPS) signed with **HMAC-SHA256** + DB-backed session revocation.
- Scoped API tokens (`fm_...`) stored as SHA-256 hashes only; raw token shown once upon creation.
- Role-based access control (`admin`, `operator`, `viewer`), CSRF `Origin` validation, and bounded sliding-window login rate limiting.

## SSRF, Proxy & Log Redaction

- All outbound webhook URLs and proxy hosts are checked by `assertSafeExternalUrl` / `assertSafeProxyHost` to block loopback, RFC1918 private ranges, link-local, and cloud metadata IPs (`169.254.169.254`, `metadata.google.internal`).
- API Explorer strictly allows only cataloged Fly.io endpoints (read-only by default; no arbitrary URL forwarding or open proxy).
- Logs, error messages, and cURL exports automatically redact `FlyV1`, `fo1_`, `fm1r_`, `fm2_`, `Bearer`, and proxy credentials.
