# Billing, Credits & Policy Engine

Fly Monitor tracks organization spend, remaining credits, and usage breakdowns directly from Fly.io's official billing REST endpoints, paired with a versioned policy engine (`v2026-12`) for Free Plan and Pay-As-You-Go clarity.

## Upstream Endpoints

Verified directly against `superfly/flyctl` (`internal/uiex/billing.go` & `client.go`):

| Endpoint | Purpose | Token Requirement |
|---|---|---|
| `GET https://fly.io/api/v1/organizations/{org_slug}/billing` | Plan type, remaining credits, current period totals (`usage_cents`, `credit_used_cents`, `total_cents`), and spend alert state | Org-scoped or personal token |
| `GET https://fly.io/api/v1/organizations/{org_slug}/billing/usage?by=service\|app\|sprite` | Granular usage breakdown by service, app, or sprite | Org-scoped or personal token |
| `GET / PUT / DELETE https://fly.io/api/v1/organizations/{org_slug}/billing/spend_alert` | Read or manage Fly.io's native organization spend alert | Org admin token |

## Policy Engine (`v2026-12`)

The policy engine displays plan information. Fly.io bills according to its [Free Plan terms](https://docs.fly.io/about/free-plan).

- **Free Plan (No Card)**: $1 one-time trial credit, expires after 7 days.
- **Free Plan (With Card)**: $5/month recurring usage credit on personal organizations (resets on the 1st of each month; adding a card does not auto-upgrade to Pay As You Go), plus $30 Sprites credit for eligible new Free organizations with a card. Fly.io automatically switches the organization to Pay As You Go when the monthly $5 runs out and charges the standard rates for the full month’s usage.
- **Pay As You Go**: Monthly per-organization billing covering Machines, Volumes, Snapshots, Data Transfer, IPs, Managed Postgres, and Sprites.

## Data Confidence Badges

Organization rows show their snapshot’s `dataSource` as a badge. The API returns that field alongside `forecast.confidence` for the projection. `billingStatus` is the upstream organization billing state when available.

| Badge | Meaning |
|---|---|
| `Official` | Freshly returned by Fly.io's billing API. |
| `Forecast` | Month-end spend projection calculated from current period pace. |
| `Cached` | Served from local D1/SQLite snapshot when upstream was not recently polled. |
| `Estimated` | Derived estimate when only partial telemetry is available. |
| `Unavailable` | Upstream billing failed or returned `403` (for example, an app-scoped deploy token). The billing page hides unavailable organization amounts, and totals exclude unavailable snapshots. API consumers should check `dataSource` before displaying numeric fields, which can contain zero placeholders. |

## Accuracy & Anti-Double-Counting Guarantees

- **Amounts in Cents**: Summary amounts use cents. The projection rounds its results to cents, and usage breakdowns can include fractional cents.
- **Cross-Token Deduplication**: Organizations accessible through multiple Fly.io tokens are deduplicated by `fly_org_slug`.
- **Parent-Billed Exclusion**: Child organizations flagged `billed_by_parent = true` are excluded from global spend totals.
- **Soft Budget Alerts**: Configurable alerts default to `notify_only` at `[60%, 70%, 80%, 90%]`. They provide early warnings only and never claim to enforce hard Fly.io billing caps.
