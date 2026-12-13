# Fly.io API Coverage & Live Verification Matrix

- **Verification Date**: `2026-12-13`
- **Verification Scope**:
  - **Read-only live probes** executed via `@fly-monitor/provider-fly` (`FlyApiClient`) against a real authenticated Fly.io account (`flyctl v0.5.33`, `fm2_` FlyV1 token, zero remote mutations).
  - **OpenAPI & CLI source cross-check**:
    - Machines API OpenAPI Spec: `https://docs.fly.io/api/machines/openapi.json` (73 paths)
    - Deployments API OpenAPI Spec: `https://fly.io/openapi/deployments.json` (16 paths)
    - Billing REST API: `superfly/flyctl` (`internal/uiex/billing.go`, base URL `https://fly.io`)
    - Logs HTTP Polling API: `superfly/fly-go` (`resource_logs.go`, `https://api.fly.io/api/v1/apps/{app}/logs`)
    - Prometheus Metrics API: `https://docs.fly.io/monitoring/` (`https://api.fly.io/prometheus/{org}/api/v1/...`)

---

## Live Verification Findings (Integrated into Code)

The following real-world upstream behaviors were discovered during live verification and have been fixed/adapted in `@fly-monitor/provider-fly` and `@fly-monitor/core`:

1. **Personal Org `rawSlug` vs `"personal"` Alias**:
   - GraphQL returns `slug: "personal"` alongside `rawSlug: "<actual-slug>"`, while `/v1/tokens/current` returns `org_slug: "<actual-slug>"`.
   - `https://fly.io/api/v1/organizations/personal/billing` returns **`404 Not Found`**, whereas using `rawSlug` returns **`200 OK`** with full plan, credits, and period totals.
   - **Resolution**: `AccountService.verifyAccount` now queries GraphQL `rawSlug` and prefers `rawSlug || slug`, preventing duplicate org records and ensuring Billing, Machines, Postgres, and Prometheus all work uniformly.
2. **Managed Postgres Requires `org_slug` Query & Wraps Response**:
   - `GET https://api.machines.dev/v1/postgres` without `?org_slug=` returns **`400 org_slug is required`**.
   - With `?org_slug=<slug>`, it returns `200 OK` with `{ "data": [...] }`.
   - **Resolution**: `listPostgresClusters(orgSlug)` now passes `query: { org_slug: orgSlug }` and unwraps `res.data.data ?? []`.
3. **Billing Usage Async Aggregation (`202 Accepted`)**:
   - `GET /api/v1/organizations/{raw_slug}/billing/usage?by=service` may return `202 Accepted` with `{"status":"pending","days_ready":N,"days_total":M}` while Fly.io computes breakdowns.
   - **Resolution**: `BillingService.syncOrganizationBilling` handles `202 pending` cleanly without failing the billing sync.
4. **Spend Alert Envelope & Token Inspection Fields**:
   - `GET /api/v1/organizations/{raw_slug}/billing/spend_alert` returns `{ "organization": "...", "spend_alert": null | {...} }`.
   - `GET /v1/tokens/current` returns `{ "tokens": [{ "organization", "org_slug", "token_id", "user" }] }` for user `fm2_` tokens.
5. **Prometheus Queries Verified Live**:
   - All 5 built-in PromQL queries (`cpu`, `memory`, `net_rx`, `net_tx`, `http_requests`) returned live vector/matrix data for running Fly Machines.
6. **Sprites API Auth Separation**:
   - `GET https://api.sprites.dev/v1/sprites` returns `401 authentication failed` with a standard Fly `fm2_` token; it requires a dedicated Sprites API token.

---

## Coverage Matrix

| Capability | Method | Endpoint | Auth | Cloudflare | Docker | Verification Level | Implementation |
|---|---|---|---|---|---|---|---|
| Token Inspection | `GET` | `https://api.machines.dev/v1/tokens/current` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + Service + UI |
| Platform Regions | `GET` | `https://api.machines.dev/v1/platform/regions` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + Explorer |
| Org Discovery (`rawSlug`) | `POST` | `https://api.fly.io/graphql` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + Service + UI |
| Apps List / Get | `GET` | `https://api.machines.dev/v1/apps[/{app}]` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + Service + UI |
| Apps Create / Delete | `POST`/`DELETE` | `https://api.machines.dev/v1/apps[/{app}]` | `FlyV1`/`Bearer` | Supported | Supported | Schema + Contract Tested | Client + Management API + UI + Explorer |
| Machines List / Get / Events | `GET` | `https://api.machines.dev/v1/apps/{app}/machines[/{id}[/events]]` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + Service + UI for list and details, Client + Explorer for events |
| Machines Lifecycle / Lease / Exec | `POST`/`DELETE` | `https://api.machines.dev/v1/apps/{app}/machines/{id}/...` | `FlyV1`/`Bearer` | Supported | Supported | Schema + Contract Tested | Client + Service + UI for lifecycle and lease, Client for exec |
| Volumes & Snapshots (Read) | `GET` | `https://api.machines.dev/v1/apps/{app}/volumes[/{id}/snapshots]` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + Service + UI for volumes, Client + Explorer for snapshots |
| Volumes Mutate / Extend | `POST`/`PUT`/`DELETE` | `/v1/apps/{app}/volumes` (create), `/v1/apps/{app}/volumes/{id}/extend` (extend), `/v1/apps/{app}/volumes/{id}` (delete) on `api.machines.dev` | `FlyV1`/`Bearer` | Supported | Supported | Schema Verified | Client |
| IP Assignments (Read) | `GET` | `https://api.machines.dev/v1/apps/{app}/ip_assignments` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + Service + UI |
| TLS Certificates (Read) | `GET` | `https://api.machines.dev/v1/apps/{app}/certificates` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + Service + UI |
| Secrets Metadata (Read) | `GET` | `https://api.machines.dev/v1/apps/{app}/secrets` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + Service + UI |
| Secrets Set / Delete | `POST`/`DELETE` | `https://api.machines.dev/v1/apps/{app}/secrets[/{name}]` | `FlyV1`/`Bearer` | Supported | Supported | Schema Verified | Client + Service + UI |
| Deployments List | `GET` | `https://api.fly.io/api/v1/apps/{app}/deployments` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + Service + UI |
| Deployments Create / Retry / Cancel | `POST` | `https://api.fly.io/api/v1/apps/{app}/deployments[/{id}/...]` | `FlyV1`/`Bearer` | Supported | Supported | Schema + Contract Tested | Client + Service + UI |
| Billing Summary & Credits | `GET` | `https://fly.io/api/v1/organizations/{raw_slug}/billing` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + Policy + UI |
| Billing Usage Breakdown | `GET` | `https://fly.io/api/v1/organizations/{raw_slug}/billing/usage` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (202 pending) | Client + Service |
| Spend Alerts (Read) | `GET` | `https://fly.io/api/v1/organizations/{raw_slug}/billing/spend_alert` | `FlyV1`/`Bearer` | Requires Permission | Requires Permission | **Live Verified** (200) | Client + Explorer |
| Application Logs (HTTP Poll) | `GET` | `https://api.fly.io/api/v1/apps/{app}/logs` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + Redacted UI |
| Prometheus MetricsQL | `GET` | `https://api.fly.io/prometheus/{org}/api/v1/query[_range]` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + Chart UI |
| Managed Postgres List | `GET` | `https://api.machines.dev/v1/postgres?org_slug={slug}` | `FlyV1`/`Bearer` | Supported | Supported | **Live Verified** (200) | Client + API + Explorer |
| Sprites List | `GET` | `https://api.sprites.dev/v1/sprites` | Dedicated Token | Requires Permission | Requires Permission | Live Probed (401 w/ `fm2_`) | Client + API + Explorer |
| NATS Real-time Log Stream | TCP/NATS | Internal WireGuard NATS | Org WireGuard | Not built in | Not built in | Documented limitation | Use HTTP polling for application logs |

---

## Fly Monitor Account Listing

`GET /api/v1/accounts?limit=200&offset=0` defaults to 200 accounts per page and caps the page size at 500. The response includes `items`, `total`, `limit`, `offset`, and `hasMore`. While `hasMore` is true, advance `offset` by the number of returned items.

## Verification Legend

- **Live Verified**: Executed directly against real Fly.io production endpoints via `FlyApiClient` (read-only) with verified HTTP status codes and response schemas.
- **Schema + Contract Tested**: Verified against official Fly.io OpenAPI specs and covered by local automated integration/unit tests (write endpoints are intentionally never mutated against live user accounts during automated verification).
