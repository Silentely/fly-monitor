# Security & Data Isolation

Fly Monitor is designed for self-hosted multi-account operations where Fly.io API tokens, proxy credentials, and notification webhooks must remain strictly isolated and encrypted at rest.

## Encryption at Rest

- **Cipher & Key Derivation**: Fly.io API tokens, proxy passwords, and notification channel secrets are encrypted using **AES-256-GCM** with **HKDF-SHA256** key derivation and a versioned ciphertext prefix (`v1:<iv>:<ciphertext>`).
- **Master Key Handling**: `MASTER_ENCRYPTION_KEY` is supplied exclusively via Cloudflare Worker Secrets or Docker environment variables. It is never written to D1/SQLite or committed to Git.
- **Standalone key rotation**: If an older deployment used a built-in or example master key, use the [offline SQLite rotation procedure](./deployment-docker.md#rotate-credentials-encrypted-with-an-old-master-key) to migrate stored credentials before restarting.

> [!IMPORTANT]
> Back up `MASTER_ENCRYPTION_KEY` securely outside the database. Without it, encrypted credentials in the database or backup JSON files cannot be decrypted.

## Authentication & Authorization

- **First administrator**: Initial setup requires the separately configured `BOOTSTRAP_TOKEN` of at least 32 characters. Setup consumes it for that database in the same transaction that writes the administrator and initial session. Remove the token from configuration after setup.
- **Password Storage**: User passwords are hashed with **PBKDF2-SHA256** (100,000 iterations, 16-byte random salt, constant-time verification). Verification also enforces strict iteration (`10,000..1,000,000`), Base64 length (`<= 128`), salt (`8..64` bytes), and hash (`16..64` bytes) bounds.
- **Sessions**: Stored in `HttpOnly; SameSite=Lax` cookies (`Secure` when receiving an HTTPS URL, or when a trusted reverse proxy matched by `TRUST_PROXY` sends `X-Forwarded-Proto: https`), signed with **HMAC-SHA256**, and backed by database session revocation.
- **API Tokens**: Scoped personal API tokens (`fm_...`) are stored as SHA-256 hashes only; the plaintext token is displayed once at creation time. Tokens created through the API default to `read` when `scopes` is omitted or empty. `write` also grants read access. Protected mutations require write access and any role required by the route. The API Explorer uses the selected endpoint to decide whether its execution request requires read or write access.
- **Access Control & Abuse Protection**: Role-based access control (`admin`, `operator`, `viewer`), strict same-origin CSRF checks on cookie-authenticated mutations and `POST /api/v1/auth/logout` (validating `Sec-Fetch-Site`, `Origin`, and `Referer`, failing closed when authority is missing), and database-backed fixed-window rate limiting (`login_rate_limits`) for both login and uninitialized setup.

## Network, SSRF & Proxy Isolation

- **SSRF Protection**: Outbound webhook URLs and proxy hosts are validated by `assertSafeExternalUrl` and `assertSafeProxyHost`, blocking loopback, RFC1918 private ranges, TEST-NET/benchmark/link-local/metadata endpoints, non-canonical numeric IPv4 literals (octal, hex, shortened forms), and reserved IPv6 blocks (including 6to4, Teredo, ORCHID/ORCHIDv2, NAT64 local-use, and IPv4-translated prefixes). The transport also checks resolved addresses and validates redirect targets before following them.
- **Trusted Proxy Boundary (`TRUST_PROXY`)**: Disabled by default in Docker Standalone. Setting `TRUST_PROXY=true` trusts loopback proxies only (`127.0.0.0/8`, `::1/128`); when running behind a containerized/private reverse proxy, list explicit proxy IPs or CIDRs (comma-separated). Never use broad private ranges in topologies that SNAT external client addresses.
- **Strict Proxy Semantics**: Accounts bound to an HTTP/HTTPS/SOCKS5 proxy never silently fall back to direct egress. On Cloudflare Native, proxy-bound accounts fail explicitly with `PROXY_UNSUPPORTED`.
- **Allowlisted API Explorer**: Only cataloged Fly.io endpoints are permitted (read-only by default). Executing a cataloged write requires an administrator, write access, and explicit confirmation.

## Secret Redaction & Audit Trail

- Logs, error payloads, and generated cURL snippets automatically redact `FlyV1`, `fo1_`, `fm1r_`, `fm2_`, `Bearer` tokens, and proxy credentials.
- Application secrets views display metadata only — never plaintext secret values.
- Explorer machine details and lists include an allowlisted subset of operational metadata and exclude environment values and inline files.
- Audit entries for actions such as account changes and API Explorer requests are viewable under **Diagnostics & Settings** and `GET /api/v1/audit`.
