import { describe, it, expect } from 'vitest';
import { AccountService } from '../packages/core/src/accounts.js';
import { BillingService, resolvePlanPolicy, computeBillingForecast } from '../packages/core/src/billing.js';
import { ResourceBudgetManager } from '../packages/core/src/budget.js';
import { runMigrations } from '../packages/database/src/index.js';
import { BoundedMemoryCache, createNodeCapabilities, NodeSqliteProvider } from '../packages/runtime/node/src/index.js';
import { DOCKER_DEFAULT_BUDGET, type RuntimeContext } from '../packages/shared/src/index.js';

describe('Billing Policy Engine & Forecast', () => {
  it('resolves verified Dec 2026 Free Plan rules accurately', () => {
    const freeNoCard = resolvePlanPolicy('Free', false);
    expect(freeNoCard.oneTimeCreditCents).toBe(100);
    expect(freeNoCard.monthlyAllowanceCents).toBe(0);

    const freeWithCard = resolvePlanPolicy('Free', true);
    expect(freeWithCard.monthlyAllowanceCents).toBe(500);
    expect(freeWithCard.spritesCreditCents).toBe(3000);
    expect(freeWithCard.autoUpgradeToPaid).toBe(false);

    const payg = resolvePlanPolicy('Pay As You Go', true);
    expect(payg.planCode).toBe('pay_as_you_go');
  });

  it('computes integer-cents month-end forecast and credit exhaustion date', () => {
    const forecast = computeBillingForecast({
      periodStart: '2026-12-01T00:00:00.000Z',
      periodEnd: '2027-01-01T00:00:00.000Z',
      usageCents: 250, // $2.50 in 10 days -> $0.25/day
      creditBalanceCents: 250, // $2.50 left -> 10 days left
      now: new Date('2026-12-11T00:00:00.000Z'),
      dataSource: 'official',
    });

    expect(forecast.dailyAvgCents).toBe(25);
    expect(forecast.projectedMonthEndCents).toBe(775); // 31 * 25 cents
    expect(forecast.estimatedExhaustionDate).toBe('2026-12-21');
    expect(forecast.confidence).toBe('forecast');
  });

  it('preserves unavailable confidence when upstream billing is unavailable', () => {
    const forecast = computeBillingForecast({
      periodStart: '2026-12-01T00:00:00.000Z',
      periodEnd: '2027-01-01T00:00:00.000Z',
      usageCents: 0,
      creditBalanceCents: 0,
      now: new Date('2026-12-11T00:00:00.000Z'),
      dataSource: 'unavailable',
    });
    expect(forecast.confidence).toBe('unavailable');
  });
});

describe('Billing usage sync', () => {
  it('keeps existing detail rows when the same products arrive in another order', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      const cpu = { product: 'Shared CPU', usage_cents: 30, quantity: 2.5, unit: 'hours' };
      const transfer = { product: 'Egress', usage_cents: 10, quantity: 1, unit: null };
      let products = [cpu, transfer, cpu];
      let pending = false;
      const runtime: RuntimeContext = {
        db,
        transport: {
          supportedProtocols: ['direct'],
          async request(req) {
            const usage = new URL(req.url).pathname.endsWith('/usage');
            const status = usage && pending ? 202 : 200;
            const body = usage
              ? (pending ? { status: 'pending' } : { usage: [{ service: 'apps', products }] })
              : { period: { start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z' } };
            return { status, statusText: 'OK', headers: {}, bodyText: JSON.stringify(body), latencyMs: 0 };
          },
          async testProxy() {
            return { ok: true };
          },
        },
        cache: new BoundedMemoryCache(10, 1024),
        capabilities: createNodeCapabilities({ version: 'test', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
        budget: DOCKER_DEFAULT_BUDGET,
        masterEncryptionKey: 'test-billing-master-key-32-chars!',
        sessionSecret: 'test-billing-session-key-32-chars!',
        async getDiagnostics() {
          throw new Error('Diagnostics are unused by billing sync');
        },
      };
      const accounts = new AccountService(runtime);
      const billing = new BillingService(runtime, accounts, new ResourceBudgetManager(runtime.budget));
      const { id } = await accounts.createAccount({ name: 'Billing test', token: 'test-token', orgSlug: 'personal' });
      const sync = () => billing.syncOrganizationBilling(id, 'personal');
      const entries = () => db.query<{ id: string; group_key: string; synced_at: string }>(
        'SELECT id, group_key, synced_at FROM billing_usage_entries ORDER BY group_key, id',
      );

      expect(await sync()).toMatchObject({ ok: true, usageEntriesSynced: 3 });
      const original = await entries();
      expect(original.map((row) => row.group_key)).toEqual(['apps:Egress', 'apps:Shared CPU', 'apps:Shared CPU']);
      await db.execute('UPDATE billing_snapshots SET synced_at = ?', ['2000-01-01T00:00:00.000Z']);

      products = [cpu, cpu, transfer];
      expect(await sync()).toMatchObject({ ok: true, usageEntriesSynced: 3 });
      expect(await entries()).toEqual(original);
      expect(await db.queryOne<{ synced_at: string }>('SELECT synced_at FROM billing_snapshots'))
        .toMatchObject({ synced_at: expect.not.stringMatching(/^2000-/) });

      products = [cpu, transfer, transfer];
      expect(await sync()).toMatchObject({ ok: true, usageEntriesSynced: 3 });
      const changed = await entries();
      expect(changed.map((row) => row.group_key)).toEqual(['apps:Egress', 'apps:Egress', 'apps:Shared CPU']);

      pending = true;
      expect(await sync()).toMatchObject({ ok: true, usageEntriesSynced: 0 });
      expect(await entries()).toEqual(changed);
    } finally {
      await db.close();
    }
  });

  it('persists and updates billing_status from organizations and exposes billingStatus in overview', async () => {
    const db = new NodeSqliteProvider(':memory:');
    let upstreamUnavailable = false;
    try {
      await runMigrations(db);
      const runtime: RuntimeContext = {
        db,
        transport: {
          supportedProtocols: ['direct'],
          async request(req) {
            const u = new URL(req.url);
            if (upstreamUnavailable) {
              return { status: 403, statusText: 'Forbidden', headers: {}, bodyText: '{}', latencyMs: 1 };
            }
            if (u.pathname.endsWith('/usage')) {
              return { status: 200, statusText: 'OK', headers: {}, bodyText: JSON.stringify({ usage: [] }), latencyMs: 1 };
            }
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              bodyText: JSON.stringify({
                plan: 'Free',
                billed_by_parent: false,
                period: { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z', usage_cents: 120, credit_used_cents: 120, total_cents: 0 },
                credits: [{ remaining_cents: 380 }],
              }),
              latencyMs: 1,
            };
          },
          async testProxy() {
            return { ok: true, latencyMs: 1 };
          },
        },
        cache: new BoundedMemoryCache(10, 4096),
        capabilities: createNodeCapabilities({ version: 'test', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
        budget: DOCKER_DEFAULT_BUDGET,
        masterEncryptionKey: 'test-billing-master-key-32-chars!',
        sessionSecret: 'test-billing-session-key-32-chars!',
        async getDiagnostics() {
          throw new Error('Diagnostics are unused by billing sync');
        },
      };

      const accounts = new AccountService(runtime);
      const billing = new BillingService(runtime, accounts, new ResourceBudgetManager(runtime.budget));
      const { id } = await accounts.createAccount({ name: 'Status test', token: 'test-token', orgSlug: 'personal' });

      // Simulate GraphQL organization discovery populating billing_status
      await db.execute('UPDATE organizations SET billing_status = ? WHERE fly_org_slug = ?', ['CURRENT', 'personal']);
      expect(await billing.syncOrganizationBilling(id, 'personal')).toMatchObject({ ok: true, dataSource: 'official' });

      const firstSnap = await db.queryOne<{ billing_status: string | null }>(
        'SELECT billing_status FROM billing_snapshots WHERE org_slug = ?',
        ['personal'],
      );
      expect(firstSnap?.billing_status).toBe('CURRENT');

      const firstOverview = await billing.getBillingOverview();
      expect(firstOverview.organizations[0]?.billingStatus).toBe('CURRENT');

      // Verify ON CONFLICT DO UPDATE refreshes billing_status when organization status changes
      await db.execute('UPDATE organizations SET billing_status = ? WHERE fly_org_slug = ?', ['DELINQUENT', 'personal']);
      expect(await billing.syncOrganizationBilling(id, 'personal')).toMatchObject({ ok: true, dataSource: 'official' });

      const updatedSnap = await db.queryOne<{ billing_status: string | null }>(
        'SELECT billing_status FROM billing_snapshots WHERE org_slug = ?',
        ['personal'],
      );
      expect(updatedSnap?.billing_status).toBe('DELINQUENT');

      const snapshots = await db.query('SELECT id, data_source, synced_at, unavailable_fields FROM billing_snapshots');
      upstreamUnavailable = true;
      expect(await billing.syncOrganizationBilling(id, 'personal')).toMatchObject({ ok: false });
      expect(await db.query('SELECT id, data_source, synced_at, unavailable_fields FROM billing_snapshots WHERE data_source = ?',
        ['official'])).toEqual(snapshots);
      expect(await db.queryOne("SELECT updated_at FROM system_settings WHERE key LIKE 'billing_attempt:%'"))
        .toMatchObject({ updated_at: expect.any(String) });

      const updatedOverview = await billing.getBillingOverview();
      expect(updatedOverview.organizations[0]?.billingStatus).toBe('DELINQUENT');
    } finally {
      await db.close();
    }
  });
});
