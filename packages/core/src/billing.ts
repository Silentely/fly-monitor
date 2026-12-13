import {
  generateId,
  nowIso,
  safeJsonParse,
  type DataConfidence,
  type RuntimeContext,
} from '@fly-monitor/shared';
import type { AccountService } from './accounts.js';
import type { ResourceBudgetManager } from './budget.js';
import type { SystemLogService } from './system-logs.js';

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
  private readonly systemLogs?: SystemLogService;

  constructor(
    runtime: RuntimeContext,
    accounts: AccountService,
    budget: ResourceBudgetManager,
    systemLogs?: SystemLogService,
  ) {
    this.runtime = runtime;
    this.accounts = accounts;
    this.budget = budget;
    this.systemLogs = systemLogs;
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
        await this.runtime.db.execute(
          `INSERT INTO system_settings (key, value_json, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          [`billing_attempt:${org.id}`, JSON.stringify(now), now],
        );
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
          await this.systemLogs?.info('billing', `Synced billing for organization "${orgSlug}"`, {
            accountId,
            orgSlug,
            details: {
              plan: s.plan ?? null,
              usageCents: s.period?.usage_cents ?? 0,
              totalDueCents: s.period?.total_cents ?? 0,
              creditBalanceCents,
              usageEntriesSynced: usageEntryRows.length,
              unavailableFields,
            },
          });
          return {
            ok: true,
            dataSource: 'official' as DataConfidence,
            orgSlug,
            usageEntriesSynced: usageEntryRows.length,
          };
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          // Record unavailable snapshot honestly — NEVER fabricate $0!
          await this.runtime.db.execute(
            `INSERT INTO billing_snapshots (
               id, organization_id, account_id, org_slug, period_start, period_end,
               data_source, policy_version, unavailable_fields, synced_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'unavailable', '2026-12', ?, ?)
             ON CONFLICT(organization_id, period_start) DO NOTHING`,
            [
              generateId('bil'),
              org.id,
              accountId,
              orgSlug,
              defaultStart,
              nextMonth,
              JSON.stringify([errMsg || 'Billing API unavailable']),
              now,
            ],
          );
          await this.systemLogs?.error('billing', `Billing sync failed for organization "${orgSlug}": ${errMsg}`, {
            accountId,
            orgSlug,
            details: { error: errMsg },
          });
          return {
            ok: false,
            dataSource: 'unavailable' as DataConfidence,
            orgSlug,
            error: errMsg,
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

  async syncAllOrganizationsBilling() {
    // First, best-effort verify any enabled account that has no discovered organizations yet
    const unlinked = await this.runtime.db.query<{ id: string; name: string }>(
      `SELECT a.id, a.name
       FROM accounts a
       WHERE a.enabled = 1
         AND NOT EXISTS (SELECT 1 FROM account_organizations ao WHERE ao.account_id = a.id)`,
    );
    for (const acc of unlinked) {
      try {
        await this.accounts.verifyAccount(acc.id);
      } catch (err) {
        await this.systemLogs?.warn(
          'billing',
          `Auto-verify before billing sync failed for account "${acc.name}": ${err instanceof Error ? err.message : String(err)}`,
          { accountId: acc.id },
        );
      }
    }

    const targets = await this.runtime.db.query<{
      organization_id: string;
      org_slug: string;
      account_id: string;
    }>(
      `SELECT
         o.id AS organization_id,
         o.fly_org_slug AS org_slug,
         a.id AS account_id
       FROM organizations o
       JOIN account_organizations ao ON ao.organization_id = o.id
       JOIN accounts a ON a.id = ao.account_id
       WHERE a.enabled = 1
       ORDER BY CASE WHEN o.primary_account_id = a.id THEN 0 ELSE 1 END, ao.is_primary DESC, a.created_at ASC`,
    );

    const seenOrgs = new Set<string>();
    const results: Array<{ ok: boolean; orgSlug: string; dataSource: DataConfidence; error?: string }> = [];
    let synced = 0;
    let failed = 0;

    for (const row of targets) {
      if (seenOrgs.has(row.organization_id)) continue;
      seenOrgs.add(row.organization_id);
      const res = await this.syncOrganizationBilling(row.account_id, row.org_slug);
      results.push({ ok: res.ok, orgSlug: res.orgSlug, dataSource: res.dataSource, error: 'error' in res ? res.error : undefined });
      if (res.ok) synced++;
      else failed++;
    }

    return { synced, failed, total: results.length, results };
  }

  async getBillingTotals(): Promise<{ usageCents: number; dueCents: number; creditBalanceCents: number }> {
    const row = await this.runtime.db.queryOne<{
      usage_cents: number;
      due_cents: number;
      credit_balance_cents: number;
    }>(
      `SELECT
         COALESCE(SUM(CASE WHEN bs.billed_by_parent = 0 AND bs.data_source != 'unavailable' THEN bs.usage_cents ELSE 0 END), 0) AS usage_cents,
         COALESCE(SUM(CASE WHEN bs.billed_by_parent = 0 AND bs.data_source != 'unavailable' THEN bs.total_due_cents ELSE 0 END), 0) AS due_cents,
         COALESCE(SUM(CASE WHEN bs.billed_by_parent = 0 AND bs.data_source != 'unavailable' THEN bs.credit_balance_cents ELSE 0 END), 0) AS credit_balance_cents
       FROM billing_snapshots bs
       INNER JOIN (
         SELECT organization_id, MAX(period_start) AS max_period
         FROM billing_snapshots
         GROUP BY organization_id
       ) latest ON bs.organization_id = latest.organization_id AND bs.period_start = latest.max_period`,
    );
    return {
      usageCents: Number(row?.usage_cents ?? 0),
      dueCents: Number(row?.due_cents ?? 0),
      creditBalanceCents: Number(row?.credit_balance_cents ?? 0),
    };
  }

  async getBillingOverview() {
    const now = nowIso();
    const defaultStart = `${now.slice(0, 7)}-01T00:00:00.000Z`;
    const nextMonth = new Date(Date.UTC(Number(now.slice(0, 4)), Number(now.slice(5, 7)), 1)).toISOString();

    // Run all 4 independent read queries in parallel to cut remote D1 latency from 4 RTTs to 1 RTT
    const [rows, orgAccountLinks, unlinkedAccounts, budgets] = await Promise.all([
      this.runtime.db.query<{
        snapshot_id: string | null;
        organization_id: string;
        account_id: string | null;
        org_slug: string;
        org_name: string | null;
        period_start: string | null;
        period_end: string | null;
        plan_name: string | null;
        billing_status: string | null;
        billed_by_parent: number;
        usage_cents: number;
        credit_used_cents: number;
        total_due_cents: number;
        credit_balance_cents: number;
        credits_json: string | null;
        spend_alert_cents: number | null;
        spend_alert_reached: number;
        data_source: DataConfidence | null;
        policy_version: string | null;
        breakdown_json: string | null;
        unavailable_fields: string | null;
        synced_at: string | null;
        last_attempt_at: string | null;
      }>(
        `SELECT
           bs.id AS snapshot_id,
           o.id AS organization_id,
           COALESCE(
             bs.account_id,
             o.primary_account_id,
             (SELECT ao.account_id FROM account_organizations ao WHERE ao.organization_id = o.id ORDER BY ao.is_primary DESC LIMIT 1)
           ) AS account_id,
           o.fly_org_slug AS org_slug,
           o.name AS org_name,
           bs.period_start,
           bs.period_end,
           COALESCE(bs.plan_name, o.plan_name) AS plan_name,
           COALESCE(bs.billing_status, o.billing_status) AS billing_status,
           COALESCE(bs.billed_by_parent, o.billed_by_parent, 0) AS billed_by_parent,
           COALESCE(bs.usage_cents, 0) AS usage_cents,
           COALESCE(bs.credit_used_cents, 0) AS credit_used_cents,
           COALESCE(bs.total_due_cents, 0) AS total_due_cents,
           COALESCE(bs.credit_balance_cents, 0) AS credit_balance_cents,
           bs.credits_json,
           bs.spend_alert_cents,
           COALESCE(bs.spend_alert_reached, 0) AS spend_alert_reached,
           bs.data_source,
           bs.policy_version,
           bs.breakdown_json,
           bs.unavailable_fields,
           bs.synced_at,
           (SELECT updated_at FROM system_settings WHERE key = 'billing_attempt:' || o.id) AS last_attempt_at
         FROM organizations o
         LEFT JOIN (
           SELECT bs1.*
           FROM billing_snapshots bs1
           INNER JOIN (
             SELECT organization_id, MAX(period_start) AS max_period
             FROM billing_snapshots
             GROUP BY organization_id
           ) latest ON bs1.organization_id = latest.organization_id AND bs1.period_start = latest.max_period
         ) bs ON bs.organization_id = o.id
         WHERE bs.id IS NOT NULL
            OR EXISTS (SELECT 1 FROM account_organizations ao JOIN accounts a ON a.id = ao.account_id WHERE ao.organization_id = o.id)
            OR EXISTS (SELECT 1 FROM accounts a WHERE a.id = o.primary_account_id)
         ORDER BY CASE WHEN bs.id IS NULL THEN 1 ELSE 0 END ASC, COALESCE(bs.usage_cents, 0) DESC, o.fly_org_slug ASC`,
      ),
      this.runtime.db.query<{
        organization_id: string;
        account_id: string;
        account_name: string;
      }>(
        `SELECT ao.organization_id, a.id AS account_id, a.name AS account_name
         FROM account_organizations ao
         JOIN accounts a ON a.id = ao.account_id
         ORDER BY ao.is_primary DESC, a.created_at ASC`,
      ),
      this.runtime.db.query<{
        id: string;
        name: string;
        email: string | null;
        status: string;
        enabled: number;
        last_error: string | null;
      }>(
        `SELECT a.id, a.name, a.email, a.status, a.enabled, a.last_error
         FROM accounts a
         WHERE NOT EXISTS (SELECT 1 FROM account_organizations ao WHERE ao.account_id = a.id)
           AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.primary_account_id = a.id)
           AND NOT EXISTS (SELECT 1 FROM billing_snapshots bs WHERE bs.account_id = a.id)
         ORDER BY a.created_at DESC`,
      ),
      this.runtime.db.query<Record<string, unknown>>('SELECT * FROM budgets ORDER BY created_at DESC'),
    ]);

    const accountsByOrg = new Map<string, Array<{ id: string; name: string }>>();
    for (const link of orgAccountLinks) {
      const list = accountsByOrg.get(link.organization_id) ?? [];
      list.push({ id: link.account_id, name: link.account_name });
      accountsByOrg.set(link.organization_id, list);
    }

    let totalUsageCents = 0;
    let totalDueCents = 0;
    let totalCreditBalanceCents = 0;

    const organizations = rows.map((r) => {
      const hasSnapshot = Boolean(r.snapshot_id);
      const dataSource: DataConfidence = hasSnapshot && r.data_source ? r.data_source : 'unavailable';
      const periodStart = r.period_start ?? defaultStart;
      const periodEnd = r.period_end ?? nextMonth;

      if (hasSnapshot && !r.billed_by_parent && dataSource !== 'unavailable') {
        totalUsageCents += r.usage_cents;
        totalDueCents += r.total_due_cents;
        totalCreditBalanceCents += r.credit_balance_cents;
      }
      const policy = resolvePlanPolicy(r.plan_name, r.credit_balance_cents > 0);
      const forecast = computeBillingForecast({
        periodStart,
        periodEnd,
        usageCents: r.usage_cents,
        creditBalanceCents: r.credit_balance_cents,
        dataSource,
      });

      const linkedAccounts = accountsByOrg.get(r.organization_id) ?? [];
      const primaryLinked = linkedAccounts.find((a) => a.id === r.account_id) ?? linkedAccounts[0] ?? null;

      return {
        id: r.snapshot_id ?? `org:${r.organization_id}`,
        organizationId: r.organization_id,
        accountId: r.account_id ?? primaryLinked?.id ?? '',
        accountName: primaryLinked?.name ?? null,
        accountNames: linkedAccounts.map((a) => a.name),
        orgSlug: r.org_slug,
        periodStart,
        periodEnd,
        planName: r.plan_name,
        billingStatus: r.billing_status ?? null,
        policy,
        billedByParent: Boolean(r.billed_by_parent),
        usageCents: r.usage_cents,
        creditUsedCents: r.credit_used_cents,
        totalDueCents: r.total_due_cents,
        creditBalanceCents: r.credit_balance_cents,
        credits: safeJsonParse<unknown[]>(r.credits_json ?? '[]', []),
        spendAlertCents: r.spend_alert_cents,
        spendAlertReached: Boolean(r.spend_alert_reached),
        dataSource,
        breakdown: safeJsonParse<Record<string, number>>(r.breakdown_json ?? '{}', {}),
        unavailableFields: hasSnapshot
          ? safeJsonParse<string[]>(r.unavailable_fields ?? '[]', [])
          : ['Billing snapshot not synced yet'],
        forecast,
        syncedAt: dataSource === 'unavailable' ? null : r.synced_at,
        lastAttemptAt: r.last_attempt_at,
        officialDashboardUrl: `https://fly.io/dashboard/${encodeURIComponent(r.org_slug)}/billing`,
      };
    });

    return {
      policyVersion: '2026-12',
      totals: {
        usageCents: totalUsageCents,
        dueCents: totalDueCents,
        creditBalanceCents: totalCreditBalanceCents,
      },
      organizations,
      unlinkedAccounts: unlinkedAccounts.map((a) => ({
        id: a.id,
        name: a.name,
        email: a.email,
        status: a.status,
        enabled: Boolean(a.enabled),
        lastError: a.last_error,
      })),
      budgets,
    };
  }
}
