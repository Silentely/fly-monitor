# Billing, Credits & Policy Engine

## Verified Upstream Endpoints (Dec 2026)

Verified directly from `superfly/flyctl/internal/uiex/billing.go` & `client.go`:
- `GET https://fly.io/api/v1/organizations/{org_slug}/billing` — Organization plan, credits, current billing period (`usage_cents`, `credit_used_cents`, `total_cents`), spend alert state.
- `GET https://fly.io/api/v1/organizations/{org_slug}/billing/usage?by=service|app|sprite` — Breakdown by service/app/sprite.
- `GET / PUT / DELETE https://fly.io/api/v1/organizations/{org_slug}/billing/spend_alert` — Official org spend alert (requires org admin token).

## Policy Engine (`v2026-12`)

Verified against `https://docs.fly.io/about/free-plan.md`:
- **Free Plan (No Card)**: $1 one-time credit, expires after 7 days.
- **Free Plan (With Card)**: $5/month recurring usage credit on personal org (resets 1st of month; adding a card does not auto-upgrade to Pay As You Go) + $30 Sprites credit for new Free orgs with a card.
- **Pay As You Go**: Monthly per-org billing for Machines, Volumes, Snapshots, Data Transfer, IPs, Managed Postgres, Sprites.

## Accuracy & Anti-Double-Counting Guarantees

- All currency calculations use **exact integer cents** (no floating-point drift).
- Organizations shared across multiple tokens are deduplicated by `fly_org_slug`, and child orgs with `billed_by_parent = true` are excluded from global totals.
- Every billing figure carries an explicit `dataSource` badge (`official`, `estimated`, `forecast`, `cached`, `unavailable`). When upstream billing returns an error or 403, Fly Monitor displays `Unavailable` instead of fabricating `$0.00`.
- Soft budget alerts default to `notify_only` at `[60%, 70%, 80%, 90%]` and are never misrepresented as official Fly.io hard spending caps.
