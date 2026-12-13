# Security & Data Isolation

Fly Monitor is designed for self-hosted multi-account operations where Fly.io API tokens, proxy credentials, and notification webhooks must remain strictly isolated and encrypted at rest.

## Encryption at Rest

- **Cipher & Key Derivation**: Fly.io API tokens, proxy passwords, and notification channel secrets are encrypted using **AES-256-GCM** with **HKDF-SHA256** key derivation and a versioned ciphertext prefix (`v1:<iv>:<ciphertext>`).
- **Master Key Handling**: `MASTER_ENCRYPTION_KEY` is supplied exclusively via Cloudflare Worker Secrets or Docker environment variables. It is never written to D1/SQLite or committed to Git.

> [!IMPORTANT]
> Back up `MASTER_ENCRYPTION_KEY` securely outside the database. Without it, encrypted credentials in the database or backup JSON files cannot be decrypted.

## Authentication & Authorization

- **Password Storage**: User passwords are hashed with **PBKDF2-SHA256** (100,000 iterations, 16-byte random salt, constant-time verification).
- **Sessions**: Stored in `HttpOnly; SameSite=Lax` cookies (`Secure` over HTTPS), signed with **HMAC-SHA256**, and backed by database session revocation.
- **API Tokens**: Scoped personal API tokens (`fm_...`) are stored as SHA-256 hashes only; the plaintext token is displayed once at creation time.
- **Access Control & Abuse Protection**: Role-based access control (`admin`, `operator`, `viewer`), CSRF `Origin` checks on state-changing requests, and bounded sliding-window login rate limiting.

## Network, SSRF & Proxy Isolation

- **SSRF Protection**: Outbound webhook URLs and proxy hosts are validated by `assertSafeExternalUrl` and `assertSafeProxyHost`, blocking loopback, RFC1918 private ranges, link-local addresses, and cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`).
- **Strict Proxy Semantics**: Accounts bound to an HTTP/HTTPS/SOCKS5 proxy never silently fall back to direct egress. On Cloudflare Native, proxy-bound accounts fail explicitly with `PROXY_UNSUPPORTED`.
- **Allowlisted API Explorer**: Only cataloged Fly.io endpoints are permitted (read-only by default). Arbitrary URL forwarding and open-proxy behavior are disabled.

## Secret Redaction & Audit Trail

- Logs, error payloads, and generated cURL snippets automatically redact `FlyV1`, `fo1_`, `fm1r_`, `fm2_`, `Bearer` tokens, and proxy credentials.
- Application secrets views display metadata only — never plaintext secret values.
- Destructive and state-changing actions record audit log entries viewable under **Diagnostics & Settings** and `GET /api/v1/audit`.
