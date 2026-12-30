import {
  generateId,
  nowIso,
  safeJsonParse,
  type DataConfidence,
  type RuntimeContext,
} from '@fly-monitor/shared';
import type { AccountService } from './accounts.js';
import type { ResourceBudgetManager } from './budget.js';
import type { NotificationService } from './jobs.js';
import type { SystemLogService } from './system-logs.js';

function normalizeIsoMillis(value: string | null | undefined, fallback: string): string {
  if (!value || typeof value !== 'string') return fallback;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return fallback;
  return new Date(parsed).toISOString();
}

export type BillingPlanCode =
  | 'free'
  | 'free_no_card'
  | 'free_with_card'
  | 'developer'
  | 'team'
  | 'agent'
  | 'legacy_waiver'
  | 'enterprise'
  | 'unknown';

export type BillingCardStatus = 'on_file' | 'none' | 'unknown';

export type BillingExhaustionBehavior =
  | 'whole_month_billing_upgrade'
  | 'no_new_resources'
  | 'reserve_machine_stop'
  | 'postpaid_overage'
  | 'unknown';

export interface BillingPlanPolicy {
  version: string;
  planCode: BillingPlanCode;
  displayName: string;
  rawPlanName: string | null;
  cardStatus: BillingCardStatus;
  monthlyBaseFeeCents: number;
  monthlyAllowanceCents: number;
  oneTimeCreditCents: number;
  spritesCreditCents: number;
  autoUpgradeToPaid: boolean;
  exhaustionBehavior: BillingExhaustionBehavior;
  reservePolicy: string | null;
  notes: string;
}

export interface ResolvePlanPolicyOptions {
  /** Independent verified evidence of whether a payment card is saved on file (never inferred from credit balance). */
  cardOnFile?: boolean | null;
}

export const BILLING_POLICIES_2026_12: Record<string, BillingPlanPolicy> = {
  free: {
    version: '2026-12',
    planCode: 'free',
    displayName: 'Free Plan',
    rawPlanName: null,
    cardStatus: 'unknown',
    monthlyBaseFeeCents: 0,
    monthlyAllowanceCents: 0,
    oneTimeCreditCents: 0,
    spritesCreditCents: 0,
    autoUpgradeToPaid: false,
    exhaustionBehavior: 'unknown',
    reservePolicy: null,
    notes:
      'Personal org only. Card status is unknown from billing summary alone: without a card, $1 one-time credit (7-day expiry, 5-minute Machine stop); with a card, $5/mo recurring usage credit (resets on the 1st; exhausting the $5 moves the org to Developer and bills the entire month from the first cent).',
  },
  free_no_card: {
    version: '2026-12',
    planCode: 'free_no_card',
    displayName: 'Free Plan (No Card)',
    rawPlanName: null,
    cardStatus: 'none',
    monthlyBaseFeeCents: 0,
    monthlyAllowanceCents: 0,
    oneTimeCreditCents: 100, // $1 one-time credit, expires after 7 days
    spritesCreditCents: 0,
    autoUpgradeToPaid: false,
    exhaustionBehavior: 'no_new_resources',
    reservePolicy: null,
    notes:
      'Personal org without a card: $1 one-time credit expiring after 7 days; Machines stop after 5 minutes of continuous runtime, and new resources cannot be created once the $1 is exhausted or expires.',
  },
  free_with_card: {
    version: '2026-12',
    planCode: 'free_with_card',
    displayName: 'Free Plan ($5/mo)',
    rawPlanName: null,
    cardStatus: 'on_file',
    monthlyBaseFeeCents: 0,
    monthlyAllowanceCents: 500, // $5/month recurring usage credit on personal org
    oneTimeCreditCents: 100,
    spritesCreditCents: 0,
    autoUpgradeToPaid: true,
    exhaustionBehavior: 'whole_month_billing_upgrade',
    reservePolicy: null,
    notes:
      'Personal org with a card: $5/mo usage credit resetting on the 1st (adding a card does not upgrade the plan). When the $5 runs out, Fly.io automatically moves the org to Developer without stopping resources, removes the $5 credit, and bills the entire month from the first cent.',
  },
  developer: {
    version: '2026-12',
    planCode: 'developer',
    displayName: 'Developer Plan',
    rawPlanName: null,
    cardStatus: 'unknown',
    monthlyBaseFeeCents: 0,
    monthlyAllowanceCents: 0,
    oneTimeCreditCents: 0,
    spritesCreditCents: 0,
    autoUpgradeToPaid: false,
    exhaustionBehavior: 'postpaid_overage',
    reservePolicy: null,
    notes:
      'Formerly Pay As You Go. $0/mo base fee; billed monthly per organization for actual resource usage at standard rates with no hard spending cap.',
  },
  team: {
    version: '2026-12',
    planCode: 'team',
    displayName: 'Team Plan',
    rawPlanName: null,
    cardStatus: 'unknown',
    monthlyBaseFeeCents: 25000, // $250/month base fee
    monthlyAllowanceCents: 15000, // $150/month included usage credit
    oneTimeCreditCents: 0,
    spritesCreditCents: 0,
    autoUpgradeToPaid: false,
    exhaustionBehavior: 'postpaid_overage',
    reservePolicy: null,
    notes:
      '$250/mo plan including $150/mo usage credit (resets monthly, does not roll over; excludes plan fee, support, compliance, and Sprites subscriptions), Standard support, and higher limits (2,500 Machines / 2,500 active Sprites). Usage above $150 is billed at standard rates.',
  },
  agent: {
    version: '2026-12',
    planCode: 'agent',
    displayName: 'Agent Plan',
    rawPlanName: null,
    cardStatus: 'unknown',
    monthlyBaseFeeCents: 0,
    monthlyAllowanceCents: 0,
    oneTimeCreditCents: 0,
    spritesCreditCents: 0,
    autoUpgradeToPaid: false,
    exhaustionBehavior: 'reserve_machine_stop',
    reservePolicy:
      'Stops Machines and Sprites before credit hits $0, reserving the greater of $1 or 3 hours of usage plus 7 days of Managed Postgres.',
    notes:
      'Prepaid credit plan funded via MPP (Link or USDC on Tempo) without a card on file; shares Free plan resource limits. Fly.io stops Machines and Sprites before balance hits $0 (reserving max($1, 3h usage) + 7 days of Managed Postgres), while Managed Postgres keeps running until topped up.',
  },
  legacy_waiver: {
    version: '2026-12',
    planCode: 'legacy_waiver',
    displayName: 'Legacy Plan',
    rawPlanName: null,
    cardStatus: 'unknown',
    monthlyBaseFeeCents: 0,
    monthlyAllowanceCents: 0,
    oneTimeCreditCents: 0,
    spritesCreditCents: 0,
    autoUpgradeToPaid: false,
    exhaustionBehavior: 'postpaid_overage',
    reservePolicy: null,
    notes:
      'Discontinued legacy plan (e.g. Legacy Hobby, Launch, Scale) or grandfathered invoice waiver; terms follow existing Fly.io account allowances.',
  },
  enterprise: {
    version: '2026-12',
    planCode: 'enterprise',
    displayName: 'Enterprise',
    rawPlanName: null,
    cardStatus: 'unknown',
    monthlyBaseFeeCents: 0,
    monthlyAllowanceCents: 0,
    oneTimeCreditCents: 0,
    spritesCreditCents: 0,
    autoUpgradeToPaid: false,
    exhaustionBehavior: 'postpaid_overage',
    reservePolicy: null,
    notes: 'Custom enterprise contract billing with custom limits, SSO, audit logs, and enterprise support.',
  },
};

export function resolvePlanPolicy(
  planName: string | null | undefined,
  cardEvidence?: boolean | null | ResolvePlanPolicyOptions,
): BillingPlanPolicy {
  const cardOnFile =
    typeof cardEvidence === 'boolean'
      ? cardEvidence
      : cardEvidence && typeof cardEvidence === 'object'
        ? (cardEvidence.cardOnFile ?? null)
        : null;
  const cardStatus: BillingCardStatus =
    cardOnFile === true ? 'on_file' : cardOnFile === false ? 'none' : 'unknown';

  const rawPlanName = typeof planName === 'string' && planName.trim().length > 0 ? planName.trim() : null;
  const lower = (rawPlanName ?? '').toLowerCase();

  if (lower) {
    if (lower.includes('enterprise')) {
      return { ...BILLING_POLICIES_2026_12.enterprise!, rawPlanName, cardStatus };
    }
    if (/\bteam\b/.test(lower)) {
      return { ...BILLING_POLICIES_2026_12.team!, rawPlanName, cardStatus };
    }
    if (/\bagent\b/.test(lower)) {
      return { ...BILLING_POLICIES_2026_12.agent!, rawPlanName, cardStatus };
    }
    if (
      lower.includes('developer') ||
      lower.includes('pay as you go') ||
      lower.includes('pay-as-you-go') ||
      lower.includes('pay_as_you_go') ||
      /\bpayg\b/.test(lower)
    ) {
      return { ...BILLING_POLICIES_2026_12.developer!, rawPlanName, cardStatus };
    }
    if (
      lower.includes('legacy') ||
      /\bhobby\b/.test(lower) ||
      /\blaunch\b/.test(lower) ||
      /\bscale\b/.test(lower)
    ) {
      return { ...BILLING_POLICIES_2026_12.legacy_waiver!, rawPlanName, cardStatus };
    }
    if (/\bfree\b/.test(lower)) {
      if (cardOnFile === true) {
        return { ...BILLING_POLICIES_2026_12.free_with_card!, rawPlanName, cardStatus };
      }
      if (cardOnFile === false) {
        return { ...BILLING_POLICIES_2026_12.free_no_card!, rawPlanName, cardStatus };
      }
      return { ...BILLING_POLICIES_2026_12.free!, rawPlanName, cardStatus };
    }
  }

  return {
    version: '2026-12',
    planCode: 'unknown',
    displayName: rawPlanName || 'Unknown Plan',
    rawPlanName,
    cardStatus,
    monthlyBaseFeeCents: 0,
    monthlyAllowanceCents: 0,
    oneTimeCreditCents: 0,
    spritesCreditCents: 0,
    autoUpgradeToPaid: false,
    exhaustionBehavior: 'unknown',
    reservePolicy: null,
    notes: rawPlanName
      ? `Unrecognized upstream plan "${rawPlanName}". Refer to the Fly.io billing dashboard for authoritative terms.`
      : 'Plan details not returned by upstream billing API.',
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
  /** Linear zero-balance estimate only — never a guaranteed resource stop time. */
  estimatedExhaustionDate: string | null;
  isGuaranteedStopTime: false;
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
    isGuaranteedStopTime: false,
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
  private readonly notifications?: NotificationService;

  constructor(
    runtime: RuntimeContext,
    accounts: AccountService,
    budget: ResourceBudgetManager,
    systemLogs?: SystemLogService,
    notifications?: NotificationService,
  ) {
    this.runtime = runtime;
    this.accounts = accounts;
    this.budget = budget;
    this.systemLogs = systemLogs;
    this.notifications = notifications;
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
          const periodStart = normalizeIsoMillis(s.period?.start, defaultStart);
          const periodEnd = normalizeIsoMillis(s.period?.end, nextMonth);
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

          const legacySnapshot = !resolvedBillingStatus
            ? await this.runtime.db.queryOne<{ billing_status: string | null }>(
                `SELECT billing_status FROM billing_snapshots
                 WHERE organization_id = ? AND period_start != ? AND datetime(period_start) = datetime(?)
                 LIMIT 1`,
                [org.id, periodStart, periodStart],
              )
            : null;
          const finalBillingStatus = resolvedBillingStatus ?? legacySnapshot?.billing_status ?? null;

          await this.runtime.db.batch([
            {
              sql: `DELETE FROM billing_snapshots
                    WHERE organization_id = ? AND period_start != ? AND datetime(period_start) = datetime(?)`,
              params: [org.id, periodStart, periodStart],
            },
            {
              sql: `INSERT INTO billing_snapshots (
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
              params: [
                generateId('bil'),
                org.id,
                accountId,
                orgSlug,
                periodStart,
                periodEnd,
                s.plan ?? null,
                finalBillingStatus,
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
            },
          ]);
          this.budget.recordDbWrite(1);

          if (usageReady && usageEntryRows.length > 0) {
            await this.replaceUsageEntriesIfChanged(org.id, periodStart, usageEntryRows, now);
          }

          await this.runtime.db.execute(
            'UPDATE organizations SET plan_name = COALESCE(?, plan_name), billing_status = COALESCE(?, billing_status), billed_by_parent = ?, updated_at = ? WHERE id = ?',
            [s.plan ?? null, summaryBillingStatus, s.billed_by_parent ? 1 : 0, now, org.id],
          );

          await this.runtime.cache.delete('overview:summary');
          await this.evaluateOrganizationBudgets(
            accountId,
            orgSlug,
            periodStart,
            Number(s.period?.usage_cents ?? 0),
          ).catch(() => {});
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

  private async evaluateOrganizationBudgets(
    accountId: string,
    orgSlug: string,
    periodStart: string,
    usageCents: number,
  ): Promise<void> {
    if (!this.notifications || !Number.isFinite(usageCents) || usageCents <= 0) return;

    const budgets = await this.runtime.db.query<{
      id: string;
      name: string;
      monthly_limit_cents: number;
      alert_thresholds: string;
      triggered_thresholds: string;
      current_period: string | null;
    }>(
      `SELECT id, name, monthly_limit_cents, alert_thresholds, triggered_thresholds, current_period
       FROM budgets
       WHERE enabled = 1 AND scope_type = 'organization' AND scope_id = ? AND monthly_limit_cents > 0`,
      [orgSlug],
    );

    const now = nowIso();
    for (const budget of budgets) {
      try {
        const limitCents = Number(budget.monthly_limit_cents);
        if (!Number.isFinite(limitCents) || limitCents <= 0) continue;
        const pct = (usageCents / limitCents) * 100;
        const parsedThresholds = safeJsonParse<unknown>(budget.alert_thresholds, [60, 70, 80, 90]);
        const thresholds = (Array.isArray(parsedThresholds) ? parsedThresholds : [60, 70, 80, 90])
          .map((n) => Number(n))
          .filter((n) => Number.isFinite(n) && n > 0)
          .sort((a, b) => a - b);
        const samePeriod = normalizeIsoMillis(budget.current_period, '') === periodStart;
        const parsedTriggered = samePeriod ? safeJsonParse<unknown>(budget.triggered_thresholds, []) : [];
        const alreadyTriggered = new Set(
          (Array.isArray(parsedTriggered) ? parsedTriggered : [])
            .map((n) => Number(n))
            .filter((n) => Number.isFinite(n)),
        );

        const newlyCrossed = thresholds.filter((th) => pct >= th && !alreadyTriggered.has(th));
        if (newlyCrossed.length === 0) continue;

        const highest = newlyCrossed[newlyCrossed.length - 1]!;
        const nextTriggered = Array.from(new Set([...alreadyTriggered, ...newlyCrossed])).sort((a, b) => a - b);
        const nextTriggeredJson = JSON.stringify(nextTriggered);
        const claim = await this.runtime.db.execute(
          `UPDATE budgets
           SET current_period = ?, triggered_thresholds = ?, updated_at = ?
           WHERE id = ? AND current_period IS ? AND triggered_thresholds IS ?`,
          [periodStart, nextTriggeredJson, now, budget.id, budget.current_period, budget.triggered_thresholds],
        );
        this.budget.recordDbWrite(1);
        if (claim.changes !== 1) continue;

        const severity = highest >= 90 ? 'critical' : 'warning';
        let sent = 0;
        try {
          const dispatchRes = await this.notifications.dispatch({
            eventType: 'billing.budget_threshold',
            severity,
            title: `Budget threshold ${highest}% reached for ${orgSlug}`,
            body: `Budget "${budget.name}" reached ${Math.round(pct)}% ($${(usageCents / 100).toFixed(2)} / $${(limitCents / 100).toFixed(2)}).`,
            dedupKey: `budget:${budget.id}:${periodStart}:${highest}`,
            accountId,
          });
          sent = dispatchRes.sent;
        } catch {
          sent = 0;
        }
        if (sent === 0) {
          await this.runtime.db
            .execute(
              `UPDATE budgets
               SET current_period = ?, triggered_thresholds = ?, updated_at = ?
               WHERE id = ? AND current_period IS ? AND triggered_thresholds IS ?`,
              [budget.current_period, budget.triggered_thresholds, nowIso(), budget.id, periodStart, nextTriggeredJson],
            )
            .catch(() => {});
          this.budget.recordDbWrite(1);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.systemLogs?.warn('billing', `Failed evaluating budget "${budget.id}" for "${orgSlug}": ${msg}`, {
          accountId,
          orgSlug,
        }).catch(() => {});
      }
    }
  }

  private async replaceUsageEntriesIfChanged(
    organizationId: string,
    periodStart: string,
    entries: BillingUsageEntry[],
    syncedAt: string,
  ): Promise<void> {
    const existing = await this.runtime.db.query<BillingUsageEntry & { dataSource: string; periodStart: string }>(
      `SELECT group_type AS groupType, group_key AS groupKey, category, quantity, unit,
              amount_cents AS amountCents, data_source AS dataSource, period_start AS periodStart
       FROM billing_usage_entries
       WHERE organization_id = ? AND (period_start = ? OR datetime(period_start) = datetime(?))`,
      [organizationId, periodStart, periodStart],
    );
    if (existing.length === entries.length && existing.every((entry) => entry.periodStart === periodStart)) {
      const storedKeys = existing.map((entry) => usageEntryKey(entry, entry.dataSource)).sort();
      const incomingKeys = entries.map((entry) => usageEntryKey(entry, 'official')).sort();
      if (storedKeys.every((key, index) => key === incomingKeys[index])) return;
    }

    await this.runtime.db.batch([
      {
        sql: 'DELETE FROM billing_usage_entries WHERE organization_id = ? AND (period_start = ? OR datetime(period_start) = datetime(?))',
        params: [organizationId, periodStart, periodStart],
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

  async getBillingTotals(): Promise<{
    usageCents: number | null;
    dueCents: number | null;
    creditBalanceCents: number | null;
  }> {
    const row = await this.runtime.db.queryOne<{
      available_count: number;
      usage_cents: number;
      due_cents: number;
      credit_balance_cents: number;
    }>(
      `SELECT
         COALESCE(SUM(CASE WHEN bs.billed_by_parent = 0 AND bs.data_source != 'unavailable' THEN 1 ELSE 0 END), 0) AS available_count,
         COALESCE(SUM(CASE WHEN bs.billed_by_parent = 0 AND bs.data_source != 'unavailable' THEN bs.usage_cents ELSE 0 END), 0) AS usage_cents,
         COALESCE(SUM(CASE WHEN bs.billed_by_parent = 0 AND bs.data_source != 'unavailable' THEN bs.total_due_cents ELSE 0 END), 0) AS due_cents,
         COALESCE(SUM(CASE WHEN bs.billed_by_parent = 0 AND bs.data_source != 'unavailable' THEN bs.credit_balance_cents ELSE 0 END), 0) AS credit_balance_cents
       FROM billing_snapshots bs
       WHERE bs.id = (
         SELECT bs2.id
         FROM billing_snapshots bs2
         WHERE bs2.organization_id = bs.organization_id
         ORDER BY datetime(bs2.period_start) DESC, bs2.synced_at DESC, bs2.id DESC
         LIMIT 1
       )`,
    );
    const availableCount = Number(row?.available_count ?? 0);
    if (availableCount === 0) {
      return {
        usageCents: null,
        dueCents: null,
        creditBalanceCents: null,
      };
    }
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
           WHERE bs1.id = (
             SELECT bs2.id
             FROM billing_snapshots bs2
             WHERE bs2.organization_id = bs1.organization_id
             ORDER BY datetime(bs2.period_start) DESC, bs2.synced_at DESC, bs2.id DESC
             LIMIT 1
           )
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

    let availableOrgCount = 0;
    let totalUsageCents = 0;
    let totalDueCents = 0;
    let totalCreditBalanceCents = 0;

    const organizations = rows.map((r) => {
      const hasSnapshot = Boolean(r.snapshot_id);
      const dataSource: DataConfidence = hasSnapshot && r.data_source ? r.data_source : 'unavailable';
      const periodStart = r.period_start ?? defaultStart;
      const periodEnd = r.period_end ?? nextMonth;

      if (hasSnapshot && !r.billed_by_parent && dataSource !== 'unavailable') {
        availableOrgCount += 1;
        totalUsageCents += r.usage_cents;
        totalDueCents += r.total_due_cents;
        totalCreditBalanceCents += r.credit_balance_cents;
      }
      const policy = resolvePlanPolicy(r.plan_name);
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
      totals:
        availableOrgCount === 0
          ? {
              usageCents: null,
              dueCents: null,
              creditBalanceCents: null,
            }
          : {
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
