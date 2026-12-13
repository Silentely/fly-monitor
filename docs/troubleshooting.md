# Troubleshooting

- **`PROXY_UNSUPPORTED` on Cloudflare Native**: HTTP/HTTPS/SOCKS5 proxies are `Docker Only`. Fly Monitor intentionally refuses to silently fall back to Direct egress when a proxy is bound to an account. Either switch the account to Direct or deploy via Docker Standalone.
- **`Billing Unavailable` / HTTP 403**: Ensure the Fly.io token has organization-level permissions. App-scoped deploy tokens cannot query `/api/v1/organizations/{slug}/billing`.
- **Failed to decrypt stored credential**: `MASTER_ENCRYPTION_KEY` changed since the token was saved. Restore the original key or re-save the account token.
- **High D1 Writes on Cloudflare Free Plan**: Increase `syncIntervalSec` per account (e.g., `600` seconds) and bind an optional KV namespace (`CACHE`) to absorb dashboard reads.
