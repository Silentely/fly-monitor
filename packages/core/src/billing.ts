import {
  generateId,
  nowIso,
  safeJsonParse,
  type DataConfidence,
  type RuntimeContext,
} from '@fly-monitor/shared';
import type { AccountService } from './accounts.js';
import type { ResourceBudgetManager } from './budget.js';

export interface BillingPlanPolicy {
  version: string;
  planCode: 'free_no_card' | 'free_with_card' | 'pay_as_you_go' | 'legacy_waiver' | 'enterprise' | 'unknown';
  displayName: string;
  monthlyAllowanceCents: number;
  oneTimeCreditCents: number;
  spritesCreditCents: number;
  autoUpgradeToPaid: boolean;
  notes: string;
}

export const BILLING_POLICIES_2026_12: Record<string, BillingPlanPolicy> = {
  free_no_card: {
    version: '2026-12',
    planCode: 'free_no_card',
    displayName: 'Free Plan (No Card)',
    monthlyAllowanceCents: 0,
    oneTimeCreditCents: 100, // $1 one-time credit, expires after 7 days (verified Dec 2026)
    spritesCreditCents: 0,
    autoUpgradeToPaid: false,
    notes: 'Includes $1 one-time credit expiring after 7 days; add a card for $5/mo recurring usage credit.',
  },
  free_with_card: {
    version: '2026-12',
    planCode: 'free_with_card',
    displayName: 'Free Plan ($5/mo)',
    monthlyAllowanceCents: 500, // $5/month recurring usage credit on personal org (verified Dec 2026)
    oneTimeCreditCents: 100,
    spritesCreditCents: 3000, // $30 Sprites credit for new Free orgs with card
    autoUpgradeToPaid: false,
    notes: 'Resets on 1st of month. Adding a card does not auto-upgrade to Pay As You Go.',
  },
  pay_as_you_go: {
    version: '2026-12',
    planCode: 'pay_as_you_go',
    displayName: 'Pay As You Go',
    monthlyAllowanceCents: 0,
    oneTimeCreditCents: 0,
    spritesCreditCents: 0,
    autoUpgradeToPaid: false,
    notes: 'Billed monthly per organization for actual resource usage (Machines, Volumes, Snapshots, Data Transfer, IPs, Postgres, Sprites).',
  },
  legacy_waiver: {
    version: '2026-12',
    planCode: 'legacy_waiver',
    displayName: 'Legacy Plan',
    monthlyAllowanceCents: 500,
    oneTimeCreditCents: 0,
    spritesCreditCents: 0,
    autoUpgradeToPaid: false,
    notes: 'Legacy invoice waiver / allowance subject to Fly.io account terms.',
  },
  enterprise: {
    version: '2026-12',
    planCode: 'enterprise',
    displayName: 'Enterprise',
    monthlyAllowanceCents: 0,
    oneTimeCreditCents: 0,
    spritesCreditCents: 0,
    autoUpgradeToPaid: false,
    notes: 'Custom enterprise contract billing.',
  },
};

export function resolvePlanPolicy(planName: string | null | undefined, hasCardOrCredits = true): BillingPlanPolicy {
  const lower = (planName ?? '').toLowerCase();
  if (lower.includes('enterprise')) return BILLING_POLICIES_2026_12.enterprise!;
  if (lower.includes('pay') || lower.includes('launch') || lower.includes('scale')) {
    return BILLING_POLICIES_2026_12.pay_as_you_go!;
  }
  if (lower.includes('legacy')) return BILLING_POLICIES_2026_12.legacy_waiver!;
  if (lower.includes('free')) {
    return hasCardOrCredits ? BILLING_POLICIES_2026_12.free_with_card! : BILLING_POLICIES_2026_12.free_no_card!;
  }
  return {
    version: '2026-12',
    planCode: 'unknown',
    displayName: planName || 'Unknown Plan',
    monthlyAllowanceCents: 0,
    oneTimeCreditCents: 0,
    spritesCreditCents: 0,
    autoUpgradeToPaid: false,
    notes: 'Plan details not returned by upstream billing API.',
  };
}

export interface BillingForecast {
  periodStart: string;
  periodEnd: string;
  elapsedDays: number;
  totalDays: number;
  currentUsageCents: number;
  dailyAvgCents: number;
  projectedMonthEndCents: number;
  remainingAllowanceCents: number;
  estimatedExhaustionDate: string | null;
  confidence: DataConfidence;
}

export function computeBillingForecast(input: {
  periodStart: string;
  periodEnd: string;
  usageCents: number;
  creditBalanceCents: number;
  now?: Date;
  dataSource: DataConfidence;
}): BillingForecast {
  const now = input.now ?? new Date();
  const start = new Date(input.periodStart);
  const end = new Date(input.periodEnd);
  const totalMs = Math.max(86_400_000, end.getTime() - start.getTime());
  const elapsedMs = Math.max(3_600_000, Math.min(totalMs, now.getTime() - start.getTime()));
  const totalDays = Math.max(1, Math.round(totalMs / 86_400_000));
  const elapsedDays = Math.max(0.1, elapsedMs / 86_400_000);

  const dailyAvgCents = Math.round(input.usageCents / elapsedDays);
  const projectedMonthEndCents = Math.round(dailyAvgCents * totalDays);

  let estimatedExhaustionDate: string | null = null;
  if (dailyAvgCents > 0 && input.creditBalanceCents > 0) {
    const daysLeft = input.creditBalanceCents / dailyAvgCents;
    if (daysLeft <= 60) {
      estimatedExhaustionDate = new Date(now.getTime() + daysLeft * 86_400_000).toISOString().slice(0, 10);
    }
  }

  return {
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    elapsedDays: Number(elapsedDays.toFixed(1)),
    totalDays,
    currentUsageCents: input.usageCents,
    dailyAvgCents,
    projectedMonthEndCents,
    remainingAllowanceCents: input.creditBalanceCents,
    estimatedExhaustionDate,
    confidence: input.dataSource === 'unavailable' ? 'unavailable' : 'forecast',
  };
}

function classifyUsageCategory(service: string, productName: string): string {
  const s = service.toLowerCase();
  const p = productName.toLowerCase();
  if (s.includes('sprite') || p.includes('sprite')) return 'sprites';
  if (p.includes('postgres')) return 'postgres';
  if (p.includes('snapshot')) return 'snapshots';
  if (p.includes('volume')) return 'volumes';
  if (p.includes('bandwidth') || p.includes('egress') || p.includes('transfer')) return 'data_transfer';
  if (p.includes('ipv4') || p.includes('ip address') || p.includes('dedicated ip')) return 'ipv4';
  if (p.includes('machine') || p.includes('cpu') || p.includes('ram') || p.includes('gpu')) return 'machines';
  return 'other';
}

interface BillingUsageEntry {
  groupType: string;
  groupKey: string;
  category: string;
  quantity: number;
  unit: string | null;
  amountCents: number;
}

function usageEntryKey(entry: BillingUsageEntry, dataSource: string): string {
  return JSON.stringify([
    entry.groupType,
    entry.groupKey,
    entry.category,
    entry.quantity,
    entry.unit,
    entry.amountCents,
    dataSource,
  ]);
}

export class BillingService {
  private readonly runtime: RuntimeContext;
  private readonly accounts: AccountService;
  private readonly budget: ResourceBudgetManager;

  constructor(runtime: RuntimeContext, accounts: AccountService, budget: ResourceBudgetManager) {
    this.runtime = runtime;
    this.accounts = accounts;
    this.budget = budget;
  }

  async syncOrganizationBilling(accountId: string, orgSlug: string) {
    return this.budget.withConcurrency(
      `billing:${orgSlug}`,
      this.runtime.budget.maxBillingConcurrency,
      async () => {
        const org = await this.runtime.db.queryOne<{
          id: string;
          fly_org_slug: string;
          billing_status: string | null;
        }>(
          'SELECT id, fly_org_slug, billing_status FROM organizations WHERE fly_org_slug = ?',
          [orgSlug],
        );
        if (!org) throw new Error(`Organization not found: ${orgSlug}`);

        const { client } = await this.accounts.createFlyClient(accountId);
        const now = nowIso();
        const defaultStart = `${now.slice(0, 7)}-01T00:00:00.000Z`;
        const nextMonth = new Date(Date.UTC(Number(now.slice(0, 4)), Number(now.slice(5, 7)), 1)).toISOString();

        try {
          const summaryRes = await client.getBillingSummary(orgSlug);
          const s = summaryRes.data;
          const rawSummaryBillingStatus = (s as unknown as Record<string, unknown>).billing_status;
          const summaryBillingStatus =
            typeof rawSummaryBillingStatus === 'string' && rawSummaryBillingStatus.trim().length > 0
              ? rawSummaryBillingStatus.trim()
              : null;
          const resolvedBillingStatus = summaryBillingStatus ?? org.billing_status ?? null;
          const periodStart = s.period?.start ?? defaultStart;
          const periodEnd = s.period?.end ?? nextMonth;
          const creditBalanceCents = (s.credits ?? []).reduce((sum, c) => sum + (c.remaining_cents ?? 0), 0);

          let breakdown: Record<string, number> = {};
          const usageEntryRows: BillingUsageEntry[] = [];
          const unavailableFields = [...(s.unavailable ?? [])];
          let usageReady = false;
          try {
            const usageRes = await client.getBillingUsage(orgSlug, { by: 'service' });
            if (usageRes.status === 202 || usageRes.data.status === 'pending') {
              const ready = usageRes.data.days_ready ?? 0;
              const total = usageRes.data.days_total ?? 0;
              unavailableFields.push(`usage_breakdown_pending (${ready}/${total} days ready)`);
            } else {
              usageReady = true;
              const maxEntries = this.runtime.budget.maxRecordsPerBatch;
              for (const entry of usageRes.data.usage ?? []) {
                const key = entry.service || entry.app || entry.name || 'other';
                const products = entry.products ?? [];
                const entryCents =
                  entry.usage_cents ??
                  entry.amount_cents ??
                  products.reduce((acc, p) => acc + Number(p.usage_cents ?? p.amount_cents ?? 0), 0);
                breakdown[key] = Number(((breakdown[key] ?? 0) + Number(entryCents ?? 0)).toFixed(2));

                if (products.length > 0) {
                  for (const prod of products) {
                    if (usageEntryRows.length >= maxEntries) break;
                    const prodName = prod.product || prod.name || key;
                    const rawCents = Number(prod.usage_cents ?? prod.amount_cents ?? 0);
                    usageEntryRows.push({
                      groupType: 'service',
                      groupKey: `${key}:${prodName}`.slice(0, 180),
                      category: classifyUsageCategory(key, prodName),
                      quantity: Number(prod.quantity ?? 0),
                      unit: prod.unit ?? null,
                      amountCents: Math.round(rawCents),
                    });
                  }
                } else if (usageEntryRows.length < maxEntries) {
                  usageEntryRows.push({
                    groupType: 'service',
                    groupKey: key,
                    category: classifyUsageCategory(key, key),
                    quantity: 0,
                    unit: null,
                    amountCents: Math.round(Number(entryCents ?? 0)),
                  });
                }
              }
            }
          } catch {
            // Usage endpoint may require higher permissions
          }

          await this.runtime.db.execute(
            `INSERT INTO billing_snapshots (
               id, organization_id, account_id, org_slug, period_start, period_end,
               plan_name, billing_status, billed_by_parent, usage_cents, credit_used_cents,
               total_due_cents, credit_balance_cents, credits_json, spend_alert_cents,
               spend_alert_reached, data_source, policy_version, breakdown_json, unavailable_fields, synced_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'official', '2026-12', ?, ?, ?)
             ON CONFLICT(organization_id, period_start) DO UPDATE SET
               plan_name = excluded.plan_name,
               billing_status = COALESCE(excluded.billing_status, billing_snapshots.billing_status),
               billed_by_parent = excluded.billed_by_parent,
               usage_cents = excluded.usage_cents,
               credit_used_cents = excluded.credit_used_cents,
               total_due_cents = excluded.total_due_cents,
               credit_balance_cents = excluded.credit_balance_cents,
               credits_json = excluded.credits_json,
               spend_alert_cents = excluded.spend_alert_cents,
               spend_alert_reached = excluded.spend_alert_reached,
               data_source = 'official',
               breakdown_json = excluded.breakdown_json,
               unavailable_fields = excluded.unavailable_fields,
               synced_at = excluded.synced_at`,
            [
              generateId('bil'),
              org.id,
              accountId,
              orgSlug,
              periodStart,
              periodEnd,
              s.plan ?? null,
              resolvedBillingStatus,
              s.billed_by_parent ? 1 : 0,
              s.period?.usage_cents ?? 0,
              s.period?.credit_used_cents ?? 0,
              s.period?.total_cents ?? 0,
              creditBalanceCents,
              JSON.stringify(s.credits ?? []),
              s.spend_alert?.amount_cents ?? null,
              s.spend_alert?.reached ? 1 : 0,
              JSON.stringify(breakdown),
              JSON.stringify(unavailableFields),
              now,
            ],
          );
          this.budget.recordDbWrite(1);

          if (usageReady && usageEntryRows.length > 0) {
            await this.replaceUsageEntriesIfChanged(org.id, periodStart, usageEntryRows, now);
          }

          await this.runtime.db.execute(
            'UPDATE organizations SET plan_name = COALESCE(?, plan_name), billing_status = COALESCE(?, billing_status), billed_by_parent = ?, updated_at = ? WHERE id = ?',
            [s.plan ?? null, summaryBillingStatus, s.billed_by_parent ? 1 : 0, now, org.id],
          );

          await this.runtime.cache.delete('overview:summary');
          return {
            ok: true,
            dataSource: 'official' as DataConfidence,
            orgSlug,
            usageEntriesSynced: usageEntryRows.length,
          };
        } catch (err) {
          // Record unavailable snapshot honestly — NEVER fabricate $0!
          await this.runtime.db.execute(
            `INSERT INTO billing_snapshots (
               id, organization_id, account_id, org_slug, period_start, period_end,
               data_source, policy_version, unavailable_fields, synced_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'unavailable', '2026-12', ?, ?)
             ON CONFLICT(organization_id, period_start) DO UPDATE SET
               unavailable_fields = excluded.unavailable_fields,
               synced_at = excluded.synced_at`,
            [
              generateId('bil'),
              org.id,
              accountId,
              orgSlug,
              defaultStart,
              nextMonth,
              JSON.stringify([err instanceof Error ? err.message : 'Billing API unavailable']),
              now,
            ],
          );
          return {
            ok: false,
            dataSource: 'unavailable' as DataConfidence,
            orgSlug,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    );
  }

  private async replaceUsageEntriesIfChanged(
    organizationId: string,
    periodStart: string,
    entries: BillingUsageEntry[],
    syncedAt: string,
  ): Promise<void> {
    const existing = await this.runtime.db.query<BillingUsageEntry & { dataSource: string }>(
      `SELECT group_type AS groupType, group_key AS groupKey, category, quantity, unit,
              amount_cents AS amountCents, data_source AS dataSource
       FROM billing_usage_entries
       WHERE organization_id = ? AND period_start = ?`,
      [organizationId, periodStart],
    );
    if (existing.length === entries.length) {
      const storedKeys = existing.map((entry) => usageEntryKey(entry, entry.dataSource)).sort();
      const incomingKeys = entries.map((entry) => usageEntryKey(entry, 'official')).sort();
      if (storedKeys.every((key, index) => key === incomingKeys[index])) return;
    }

    await this.runtime.db.batch([
      {
        sql: 'DELETE FROM billing_usage_entries WHERE organization_id = ? AND period_start = ?',
        params: [organizationId, periodStart],
      },
      ...entries.map((entry) => ({
        sql: `INSERT INTO billing_usage_entries (
                id, organization_id, period_start, group_type, group_key, category,
                quantity, unit, amount_cents, data_source, synced_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'official', ?)`,
        params: [
          generateId('bue'),
          organizationId,
          periodStart,
          entry.groupType,
          entry.groupKey,
          entry.category,
          entry.quantity,
          entry.unit,
          entry.amountCents,
          syncedAt,
        ],
      })),
    ]);
    this.budget.recordDbWrite(existing.length + entries.length);
  }

  async getBillingOverview() {
    // Deduplicated per organization (latest snapshot per org, ignoring billed_by_parent double-count)
    const rows = await this.runtime.db.query<{
      id: string;
      organization_id: string;
      account_id: string;
      org_slug: string;
      period_start: string;
      period_end: string;
      plan_name: string | null;
      billing_status: string | null;
      billed_by_parent: number;
      usage_cents: number;
      credit_used_cents: number;
      total_due_cents: number;
      credit_balance_cents: number;
      credits_json: string;
      spend_alert_cents: number | null;
      spend_alert_reached: number;
      data_source: DataConfidence;
      policy_version: string;
      breakdown_json: string;
      unavailable_fields: string;
      synced_at: string;
    }>(
      `SELECT bs.*, COALESCE(bs.billing_status, o.billing_status) AS billing_status
       FROM billing_snapshots bs
       INNER JOIN (
         SELECT organization_id, MAX(period_start) AS max_period
         FROM billing_snapshots
         GROUP BY organization_id
       ) latest ON bs.organization_id = latest.organization_id AND bs.period_start = latest.max_period
       LEFT JOIN organizations o ON o.id = bs.organization_id
       ORDER BY bs.usage_cents DESC`,
    );

    let totalUsageCents = 0;
    let totalDueCents = 0;
    let totalCreditBalanceCents = 0;

    const organizations = rows.map((r) => {
      if (!r.billed_by_parent && r.data_source !== 'unavailable') {
        totalUsageCents += r.usage_cents;
        totalDueCents += r.total_due_cents;
        totalCreditBalanceCents += r.credit_balance_cents;
      }
      const policy = resolvePlanPolicy(r.plan_name, r.credit_balance_cents > 0);
      const forecast = computeBillingForecast({
        periodStart: r.period_start,
        periodEnd: r.period_end,
        usageCents: r.usage_cents,
        creditBalanceCents: r.credit_balance_cents,
        dataSource: r.data_source,
      });

      return {
        id: r.id,
        organizationId: r.organization_id,
        accountId: r.account_id,
        orgSlug: r.org_slug,
        periodStart: r.period_start,
        periodEnd: r.period_end,
        planName: r.plan_name,
        billingStatus: r.billing_status ?? null,
        policy,
        billedByParent: Boolean(r.billed_by_parent),
        usageCents: r.usage_cents,
        creditUsedCents: r.credit_used_cents,
        totalDueCents: r.total_due_cents,
        creditBalanceCents: r.credit_balance_cents,
        credits: safeJsonParse<unknown[]>(r.credits_json, []),
        spendAlertCents: r.spend_alert_cents,
        spendAlertReached: Boolean(r.spend_alert_reached),
        dataSource: r.data_source,
        breakdown: safeJsonParse<Record<string, number>>(r.breakdown_json, {}),
        unavailableFields: safeJsonParse<string[]>(r.unavailable_fields, []),
        forecast,
        syncedAt: r.synced_at,
        officialDashboardUrl: `https://fly.io/dashboard/${encodeURIComponent(r.org_slug)}/billing`,
      };
    });

    const budgets = await this.runtime.db.query<Record<string, unknown>>('SELECT * FROM budgets ORDER BY created_at DESC');

    return {
      policyVersion: '2026-12',
      totals: {
        usageCents: totalUsageCents,
        dueCents: totalDueCents,
        creditBalanceCents: totalCreditBalanceCents,
      },
      organizations,
      budgets,
    };
  }
}
