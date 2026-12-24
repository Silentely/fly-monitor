# Billing, Credits & Policy Engine

Fly Monitor tracks organization spend, remaining credits, and usage breakdowns directly from Fly.io's official billing REST endpoints, paired with a versioned policy engine (`v2026-12`) aligned with Fly.io's current plan terms.

## Upstream Endpoints

Verified directly against `superfly/flyctl` (`internal/uiex/billing.go` & `internal/command/billing/billing.go`):

| Endpoint | Purpose | Token Requirement |
|---|---|---|
| `GET https://fly.io/api/v1/organizations/{org_slug}/billing` | Plan identifier (`plan`), remaining credits (`credits`), current period totals (`usage_cents`, `credit_used_cents`, `total_cents`), and spend alert state | Org-scoped or personal token |
| `GET https://fly.io/api/v1/organizations/{org_slug}/billing/usage?by=service\|app\|sprite` | Granular usage breakdown by service, app, or sprite | Org-scoped or personal token |
| `GET / PUT / DELETE https://fly.io/api/v1/organizations/{org_slug}/billing/spend_alert` | Read or manage Fly.io's native organization spend alert | Org admin token |

## Policy Engine (`v2026-12`)

The policy engine resolves upstream plan names against Fly.io's official [Resource Pricing](https://fly.io/docs/about/pricing/), [Free Plan](https://fly.io/docs/about/free-plan/), [Buy Credit with MPP](https://fly.io/docs/about/mpp-credits/), and [Discontinued Plans](https://fly.io/docs/about/discontinued-plans/) documentation while always preserving `rawPlanName` and an `unknown` fallback for unrecognized or missing plan names.

- **Free Plan (`free`, `free_no_card`, `free_with_card`)**: Personal organization only.
  - **Card status is never inferred from credit balance**: Because `GET /api/v1/organizations/{org_slug}/billing` does not return a `card_on_file` field, Fly Monitor marks `cardStatus` as `unknown` (`planCode: 'free'`) unless independent verified card evidence is supplied.
  - **Without a card (`free_no_card`)**: $1 one-time credit expiring after 7 days; Machines stop after 5 minutes of continuous runtime, and new resources cannot be created once the $1 is exhausted or expires.
  - **With a card (`free_with_card`)**: $5/month recurring usage credit resetting on the 1st of each month (adding a card does not upgrade the plan). **Exhaustion behavior**: When the $5 runs out, Fly.io automatically moves the organization to **Developer** without stopping resources, removes the $5 credit, and bills the **entire month's usage from the first cent** at standard rates.
- **Developer Plan (`developer`)**: Formerly **Pay As You Go** (legacy `Pay As You Go` / `PAYG` names map compatibly to `developer` while preserving `rawPlanName`). $0/month base fee; billed monthly per organization for actual resource usage with no hard spending cap.
- **Team Plan (`team`)**: $250/month base fee including $150/month usage credit (resets monthly, does not roll over; excludes plan fee, support, compliance, and Sprites subscriptions), Standard support, and higher limits (2,500 Machines / 2,500 active Sprites). Usage above $150 is billed at standard rates.
- **Agent Plan (`agent`)**: Prepaid credit plan funded via MPP (Link or USDC on Tempo) without a card on file; shares Free plan resource limits. **Reserve & machine-stop policy**: Unlike Free's whole-month billing upgrade, Fly.io stops Machines and Sprites **before** credit reaches $0, reserving the greater of **$1 or 3 hours of usage, plus 7 days of Managed Postgres**. Managed Postgres keeps running until topped up.
- **Legacy Plan (`legacy_waiver`)**: Discontinued legacy plans (e.g., Legacy Hobby, Launch, Scale) or grandfathered invoice waivers subject to existing Fly.io account terms.
- **Enterprise (`enterprise`)**: Custom enterprise contract billing.
- **Unknown (`unknown`)**: Preserves any unrecognized raw upstream plan name (or falls back to `Unknown Plan` when missing).

## Forecasts & Zero-Balance Estimates

`computeBillingForecast()` calculates a linear month-end spend projection and, when daily average usage and remaining credits are both positive, an `estimatedExhaustionDate` representing when credits would linearly reach $0.

- **Never a guaranteed stop time** (`isGuaranteedStopTime: false`):
  - On **Free (with card)**, exhausting $5 does **not** stop resources; it triggers an automatic move to Developer and bills the entire month from the first cent.
  - On **Agent**, Machines and Sprites are stopped **before** reaching $0 because of the prepaid reserve (`max($1, 3 hours of usage) + 7 days of Managed Postgres`).
  - On **Developer** and **Team**, reaching $0 credit does **not** stop resources; overages are billed at standard rates.

## Data Confidence Badges

Organization rows show their snapshot's `dataSource` as a badge. The API returns that field alongside `forecast.confidence` for the projection. `billingStatus` is the upstream organization billing state when available.

| Badge | Meaning |
|---|---|
| `Official` | Freshly returned by Fly.io's billing API. |
| `Forecast` | Month-end spend projection calculated from current period pace. |
| `Cached` | Served from local D1/SQLite snapshot when upstream was not recently polled. |
| `Estimated` | Derived estimate when only partial telemetry is available. |
| `Unavailable` | Upstream billing failed or returned `403` (for example, an app-scoped deploy token). The billing page hides unavailable organization amounts, and totals exclude unavailable snapshots. API consumers should check `dataSource` before displaying numeric fields, which can contain zero placeholders. |

## Accuracy & Anti-Double-Counting Guarantees

- **Amounts in Cents**: Summary amounts (`usageCents`, `creditUsedCents`, `totalDueCents`, `creditBalanceCents`) come directly from upstream integer-cent fields. Projections round to cents, and usage breakdowns can include fractional cents.
- **Cross-Token Deduplication**: Organizations accessible through multiple Fly.io tokens are deduplicated by `fly_org_slug`.
- **Parent-Billed Exclusion**: Child organizations flagged `billed_by_parent = true` are excluded from global spend totals.
- **Soft Budget Alerts**: Configurable alerts default to `notify_only` at `[60%, 70%, 80%, 90%]`. They provide early warnings only and never claim to enforce hard Fly.io billing caps.
