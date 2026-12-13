# Fly.io API Coverage Matrix

Verification Date: **2026-12-13**
Primary Sources Verified:
- Machines API OpenAPI Spec: `https://docs.fly.io/api/machines/openapi.json` (73 paths verified)
- Deployments API OpenAPI Spec: `https://fly.io/openapi/deployments.json` (16 paths verified)
- Billing REST API: `superfly/flyctl` (`internal/uiex/billing.go`, `internal/uiex/client.go`, base URL `https://fly.io`)
- Logs HTTP Polling API: `superfly/fly-go` (`resource_logs.go`, `https://api.fly.io/api/v1/apps/{app}/logs`)
- Prometheus Metrics API: `https://docs.fly.io/monitoring/` (`https://api.fly.io/prometheus/{org}/api/v1/...`)
- Free Plan Policy: `https://docs.fly.io/about/free-plan.md`

## Coverage Matrix

| Capability | Method | Endpoint | Auth | Stability | Cloudflare | Docker | Verification | Status |
|---|---|---|---|---|---|---|---|---|
| Token Inspection | GET | `https://api.machines.dev/v1/tokens/current` | Bearer/FlyV1 | Official Stable | Supported | Supported | Schema Verified + Contract Tested | Full (Client + Service + UI) |
| Platform Regions | GET | `https://api.machines.dev/v1/platform/regions` | Bearer/FlyV1 | Official Stable | Supported | Supported | Schema Verified | Client + Explorer |
| Org Discovery | POST | `https://api.fly.io/graphql` | Bearer/FlyV1 | Official GraphQL | Supported | Supported | Docs Verified + Contract Tested | Full (Client + Service + UI) |
| Apps List / Get / Create / Delete | GET/POST/DELETE | `https://api.machines.dev/v1/apps[/{app}]` | Bearer/FlyV1 | Official Stable | Supported | Supported | Schema Verified + Contract Tested | Full (Client + Service + UI) |
| Machines CRUD & Lifecycle | GET/POST/DELETE | `https://api.machines.dev/v1/apps/{app}/machines[/{id}/{action}]` | Bearer/FlyV1 | Official Stable | Supported | Supported | Schema Verified + Contract Tested | Full (Client + Service + UI) |
| Machine Lease / Events / Exec | GET/POST/DELETE | `https://api.machines.dev/v1/apps/{app}/machines/{id}/lease\|events\|exec` | Bearer/FlyV1 | Official Stable | Supported | Supported | Schema Verified | Client + Service |
| Volumes & Snapshots | GET/POST/PUT/DELETE | `https://api.machines.dev/v1/apps/{app}/volumes[/{id}/extend\|snapshots]` | Bearer/FlyV1 | Official Stable | Supported | Supported | Schema Verified | Full (Client + Service + UI) |
| IP Assignments | GET/POST/DELETE | `https://api.machines.dev/v1/apps/{app}/ip_assignments[/{ip}]` | Bearer/FlyV1 | Official Stable | Supported | Supported | Schema Verified | Client + Service + UI |
| TLS Certificates | GET/POST/DELETE | `https://api.machines.dev/v1/apps/{app}/certificates[/{host}]` | Bearer/FlyV1 | Official Stable | Supported | Supported | Schema Verified | Client + Service + UI |
| Secrets Metadata / Set / Delete | GET/POST/DELETE | `https://api.machines.dev/v1/apps/{app}/secrets[/{name}]` | Bearer/FlyV1 | Official Stable | Supported | Supported | Schema Verified | Full (Metadata Only, No Plaintext) |
| Deployments (Source & Image) | GET/POST | `https://api.fly.io/api/v1/apps/{app}/deployments[/{id}/logs\|diagnosis\|retry\|cancel]` | Bearer/FlyV1 | Official Stable | Supported | Supported | Schema Verified | Full (Client + Service + UI) |
| Billing Summary & Credits | GET | `https://fly.io/api/v1/organizations/{org}/billing` | Bearer/FlyV1 | CLI Verified (`uiex`) | Supported | Supported | Source Verified (`flyctl`) + Contract Tested | Full (Client + Policy + UI) |
| Billing Usage Breakdown | GET | `https://fly.io/api/v1/organizations/{org}/billing/usage` | Bearer/FlyV1 | CLI Verified (`uiex`) | Supported | Supported | Source Verified (`flyctl`) | Client + Service |
| Spend Alerts | GET/PUT/DELETE | `https://fly.io/api/v1/organizations/{org}/billing/spend_alert` | Bearer/FlyV1 | CLI Verified (`uiex`) | Requires Permission | Requires Permission | Source Verified (`flyctl`) | Client + Explorer |
| Application Logs (HTTP Poll) | GET | `https://api.fly.io/api/v1/apps/{app}/logs` | Bearer/FlyV1 | CLI Verified (`fly-go`) | Supported | Supported | Source Verified (`fly-go`) | Full (Client + Redacted UI) |
| Prometheus MetricsQL | GET | `https://api.fly.io/prometheus/{org}/api/v1/query[_range]` | Bearer/FlyV1 | Official Stable | Supported | Supported | Docs Verified | Full (On-Demand + Chart UI) |
| Managed Postgres | GET | `https://api.machines.dev/v1/postgres` | Bearer/FlyV1 | Official Stable | Supported | Supported | Schema Verified | Client + API + Explorer |
| Sprites | GET | `https://api.sprites.dev/v1/sprites` | Bearer/FlyV1 | Experimental | Supported | Supported | Docs Verified | Client + API + Explorer |
| NATS Real-time Log Stream | TCP/NATS | Internal WireGuard NATS | Org WireGuard | Internal/CLI | Unsupported | Requires Configuration | Docs Verified | Documented Limitation |

## Coverage Distinction

- **Low-level Client (`@fly-monitor/provider-fly`)**: 35+ typed endpoint methods across Machines, Apps, Deployments, Billing, Logs, Prometheus, Volumes, IPs, Certs, Secrets, Postgres, Sprites, GraphQL.
- **Business Services (`@fly-monitor/core`)**: Incremental sync, billing policy & forecast, lease-protected machine updates, deployment locking, persistent jobs, allowlisted API Explorer.
- **Frontend UI (`web/`)**: Full operational console dynamically gated by `/api/v1/system/capabilities`.
- **Live Tested Status**: Automated tests run against local SQLite + mock upstream HTTP contracts (no live Fly.io production credentials are stored or mutated in CI).
