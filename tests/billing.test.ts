import { describe, it, expect } from 'vitest';
import { AccountService } from '../packages/core/src/accounts.js';
import { BillingService, resolvePlanPolicy, computeBillingForecast } from '../packages/core/src/billing.js';
import { ResourceBudgetManager } from '../packages/core/src/budget.js';
import { runMigrations } from '../packages/database/src/index.js';
import { BoundedMemoryCache, createNodeCapabilities, NodeSqliteProvider } from '../packages/runtime/node/src/index.js';
import { DOCKER_DEFAULT_BUDGET, type RuntimeContext } from '../packages/shared/src/index.js';

describe('Billing Policy Engine & Forecast', () => {
  it('resolves Free Plan honestly without inferring card status unless verified evidence is provided', () => {
    // No independent card evidence -> cardStatus is unknown, never guessed
    const freeUnknown = resolvePlanPolicy('Free');
    expect(freeUnknown.planCode).toBe('free');
    expect(freeUnknown.cardStatus).toBe('unknown');
    expect(freeUnknown.rawPlanName).toBe('Free');
    expect(freeUnknown.monthlyAllowanceCents).toBe(0);
    expect(freeUnknown.spritesCreditCents).toBe(0);

    // Verified no card on file
    const freeNoCard = resolvePlanPolicy('Free', false);
    expect(freeNoCard.planCode).toBe('free_no_card');
    expect(freeNoCard.cardStatus).toBe('none');
    expect(freeNoCard.oneTimeCreditCents).toBe(100);
    expect(freeNoCard.monthlyAllowanceCents).toBe(0);
    expect(freeNoCard.exhaustionBehavior).toBe('no_new_resources');

    // Verified card on file: $5/mo recurring, moves to Developer and bills whole month upon exhaustion
    const freeWithCard = resolvePlanPolicy('Free Plan', { cardOnFile: true });
    expect(freeWithCard.planCode).toBe('free_with_card');
    expect(freeWithCard.cardStatus).toBe('on_file');
    expect(freeWithCard.rawPlanName).toBe('Free Plan');
    expect(freeWithCard.monthlyAllowanceCents).toBe(500);
    expect(freeWithCard.spritesCreditCents).toBe(0);
    expect(freeWithCard.autoUpgradeToPaid).toBe(true);
    expect(freeWithCard.exhaustionBehavior).toBe('whole_month_billing_upgrade');
    expect(freeWithCard.notes.toLowerCase()).toContain('first cent');
  });

  it('maps legacy Pay As You Go to Developer compatibly and supports explicit Team, Agent, Legacy, Enterprise, and unknown fallback', () => {
    const payg = resolvePlanPolicy('Pay As You Go');
    expect(payg.planCode).toBe('developer');
    expect(payg.displayName).toBe('Developer Plan');
    expect(payg.rawPlanName).toBe('Pay As You Go');
    expect(payg.cardStatus).toBe('unknown');
    expect(payg.exhaustionBehavior).toBe('postpaid_overage');

    const dev = resolvePlanPolicy('Developer Plan', { cardOnFile: true });
    expect(dev.planCode).toBe('developer');
    expect(dev.rawPlanName).toBe('Developer Plan');
    expect(dev.cardStatus).toBe('on_file');

    const team = resolvePlanPolicy('Team Plan');
    expect(team.planCode).toBe('team');
    expect(team.displayName).toBe('Team Plan');
    expect(team.rawPlanName).toBe('Team Plan');
    expect(team.monthlyBaseFeeCents).toBe(25000);
    expect(team.monthlyAllowanceCents).toBe(15000);
    expect(team.exhaustionBehavior).toBe('postpaid_overage');

    const agent = resolvePlanPolicy('Agent Plan');
    expect(agent.planCode).toBe('agent');
    expect(agent.displayName).toBe('Agent Plan');
    expect(agent.rawPlanName).toBe('Agent Plan');
    expect(agent.autoUpgradeToPaid).toBe(false);
    expect(agent.exhaustionBehavior).toBe('reserve_machine_stop');
    expect(agent.reservePolicy).toContain('$1');
    expect(agent.reservePolicy).toContain('3 hours');
    expect(agent.reservePolicy).toContain('7 days');

    const legacyHobby = resolvePlanPolicy('Legacy Hobby');
    expect(legacyHobby.planCode).toBe('legacy_waiver');
    expect(legacyHobby.rawPlanName).toBe('Legacy Hobby');

    const enterprise = resolvePlanPolicy('Enterprise');
    expect(enterprise.planCode).toBe('enterprise');
    expect(enterprise.rawPlanName).toBe('Enterprise');

    const unknownCustom = resolvePlanPolicy('Custom Partner Tier');
    expect(unknownCustom.planCode).toBe('unknown');
    expect(unknownCustom.displayName).toBe('Custom Partner Tier');
    expect(unknownCustom.rawPlanName).toBe('Custom Partner Tier');
    expect(unknownCustom.exhaustionBehavior).toBe('unknown');

    const missingPlan = resolvePlanPolicy(null);
    expect(missingPlan.planCode).toBe('unknown');
    expect(missingPlan.displayName).toBe('Unknown Plan');
    expect(missingPlan.rawPlanName).toBeNull();
  });

  it('computes integer-cents month-end forecast and never treats zero-balance date as a guaranteed stop time', () => {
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
    expect(forecast.isGuaranteedStopTime).toBe(false);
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
    expect(forecast.isGuaranteedStopTime).toBe(false);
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

  it('handles regression fixtures for legacy/new plans, missing fields, and positive/zero/unknown balances without inferring card status', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      const fixtures: Record<string, { status: number; body: Record<string, unknown> }> = {
        'free-positive': {
          status: 200,
          body: {
            plan: 'Free',
            billed_by_parent: false,
            period: { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z', usage_cents: 120, credit_used_cents: 120, total_cents: 0 },
            credits: [{ kind: 'starter', name: 'Welcome credit', remaining_cents: 380 }],
          },
        },
        'free-zero': {
          status: 200,
          body: {
            plan: 'Free Plan',
            billed_by_parent: false,
            period: { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z', usage_cents: 500, credit_used_cents: 500, total_cents: 0 },
            credits: [],
          },
        },
        'legacy-payg': {
          status: 200,
          body: {
            plan: 'Pay As You Go',
            billed_by_parent: false,
            period: { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z', usage_cents: 1240, credit_used_cents: 1000, total_cents: 240 },
            credits: [{ kind: 'purchased', name: 'Purchased credit', remaining_cents: 0 }],
          },
        },
        'new-team': {
          status: 200,
          body: {
            plan: 'Team Plan',
            billed_by_parent: false,
            period: { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z', usage_cents: 18000, credit_used_cents: 15000, total_cents: 28000 },
            credits: [{ kind: 'other', name: 'Monthly included credit', remaining_cents: 0 }],
          },
        },
        'new-agent': {
          status: 200,
          body: {
            plan: 'Agent Plan',
            billed_by_parent: false,
            period: { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z', usage_cents: 350, credit_used_cents: 350, total_cents: 0 },
            credits: [{ kind: 'purchased', name: 'MPP prepaid credit', remaining_cents: 650 }],
          },
        },
        'missing-fields': {
          status: 200,
          body: {
            organization: 'missing-fields',
            billed_by_parent: false,
            plan: null,
            credits: [],
            period: null,
            unavailable: ['period', 'credits'],
          },
        },
        'unknown-balance': {
          status: 403,
          body: { error: 'forbidden' },
        },
      };

      const runtime: RuntimeContext = {
        db,
        transport: {
          supportedProtocols: ['direct'],
          async request(req) {
            const u = new URL(req.url);
            if (u.pathname.endsWith('/usage')) {
              return { status: 200, statusText: 'OK', headers: {}, bodyText: JSON.stringify({ usage: [] }), latencyMs: 1 };
            }
            const m = u.pathname.match(/\/organizations\/([^/]+)\/billing$/);
            const slug = m ? decodeURIComponent(m[1]!) : '';
            const fx = fixtures[slug] ?? { status: 404, body: { error: 'not found' } };
            return {
              status: fx.status,
              statusText: fx.status === 200 ? 'OK' : 'Error',
              headers: {},
              bodyText: JSON.stringify(fx.body),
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

      for (const slug of Object.keys(fixtures)) {
        const { id } = await accounts.createAccount({ name: `Acc ${slug}`, token: `tok-${slug}`, orgSlug: slug });
        await billing.syncOrganizationBilling(id, slug);
      }

      const overview = await billing.getBillingOverview();
      const bySlug = new Map(overview.organizations.map((o) => [o.orgSlug, o]));

      // Positive balance on Free must NOT infer card on file
      const freePos = bySlug.get('free-positive')!;
      expect(freePos.policy.planCode).toBe('free');
      expect(freePos.policy.cardStatus).toBe('unknown');
      expect(freePos.policy.rawPlanName).toBe('Free');
      expect(freePos.creditBalanceCents).toBe(380);
      expect(freePos.forecast.isGuaranteedStopTime).toBe(false);

      // Zero balance on Free must NOT infer no card
      const freeZero = bySlug.get('free-zero')!;
      expect(freeZero.policy.planCode).toBe('free');
      expect(freeZero.policy.cardStatus).toBe('unknown');
      expect(freeZero.policy.rawPlanName).toBe('Free Plan');
      expect(freeZero.creditBalanceCents).toBe(0);

      // Legacy Pay As You Go maps to Developer compatibly with raw name preserved
      const legacyPayg = bySlug.get('legacy-payg')!;
      expect(legacyPayg.policy.planCode).toBe('developer');
      expect(legacyPayg.policy.displayName).toBe('Developer Plan');
      expect(legacyPayg.policy.rawPlanName).toBe('Pay As You Go');
      expect(legacyPayg.usageCents).toBe(1240);
      expect(legacyPayg.creditUsedCents).toBe(1000);
      expect(legacyPayg.totalDueCents).toBe(240);

      // Team plan explicit policy
      const team = bySlug.get('new-team')!;
      expect(team.policy.planCode).toBe('team');
      expect(team.policy.monthlyBaseFeeCents).toBe(25000);
      expect(team.policy.monthlyAllowanceCents).toBe(15000);
      expect(team.usageCents).toBe(18000);
      expect(team.totalDueCents).toBe(28000);

      // Agent plan explicit reserve/machine-stop policy
      const agent = bySlug.get('new-agent')!;
      expect(agent.policy.planCode).toBe('agent');
      expect(agent.policy.exhaustionBehavior).toBe('reserve_machine_stop');
      expect(agent.policy.reservePolicy).toBeTruthy();
      expect(agent.creditBalanceCents).toBe(650);
      expect(agent.forecast.isGuaranteedStopTime).toBe(false);

      // Missing fields fallback safely without throwing or fabricating plan
      const missing = bySlug.get('missing-fields')!;
      expect(missing.policy.planCode).toBe('unknown');
      expect(missing.policy.rawPlanName).toBeNull();
      expect(missing.unavailableFields).toEqual(['period', 'credits']);

      // Unknown/unavailable balance excluded from totals and marked unavailable
      const unavailable = bySlug.get('unknown-balance')!;
      expect(unavailable.dataSource).toBe('unavailable');
      expect(unavailable.forecast.confidence).toBe('unavailable');
      expect(unavailable.forecast.isGuaranteedStopTime).toBe(false);

      // Upstream usage, credit balances, and amount-due totals preserved accurately
      expect(overview.totals).toEqual({
        usageCents: 120 + 500 + 1240 + 18000 + 350,
        dueCents: 0 + 0 + 240 + 28000 + 0,
        creditBalanceCents: 380 + 0 + 0 + 0 + 650,
      });
    } finally {
      await db.close();
    }
  });

  it('returns null billing totals when no official/cached snapshot is available, and numeric 0 for real zero spend', async () => {
    const db = new NodeSqliteProvider(':memory:');
    let statusCode = 403;
    let payload: Record<string, unknown> = { error: 'forbidden' };
    try {
      await runMigrations(db);
      const runtime: RuntimeContext = {
        db,
        transport: {
          supportedProtocols: ['direct'],
          async request(req) {
            if (new URL(req.url).pathname.endsWith('/usage')) {
              return { status: 200, statusText: 'OK', headers: {}, bodyText: JSON.stringify({ usage: [] }), latencyMs: 1 };
            }
            return {
              status: statusCode,
              statusText: statusCode === 200 ? 'OK' : 'Forbidden',
              headers: {},
              bodyText: JSON.stringify(payload),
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

      // 1. No accounts / snapshots yet -> null (never $0.00)
      expect(await billing.getBillingTotals()).toEqual({
        usageCents: null,
        dueCents: null,
        creditBalanceCents: null,
      });
      expect((await billing.getBillingOverview()).totals).toEqual({
        usageCents: null,
        dueCents: null,
        creditBalanceCents: null,
      });

      // 2. All orgs unavailable -> still null
      const { id } = await accounts.createAccount({ name: 'Unavail', token: 'tok-unavail', orgSlug: 'unavail-org' });
      await billing.syncOrganizationBilling(id, 'unavail-org');
      expect(await billing.getBillingTotals()).toEqual({
        usageCents: null,
        dueCents: null,
        creditBalanceCents: null,
      });
      expect((await billing.getBillingOverview()).totals).toEqual({
        usageCents: null,
        dueCents: null,
        creditBalanceCents: null,
      });

      // 3. Partial availability with genuine official $0.00 -> numeric 0
      statusCode = 200;
      payload = {
        plan: 'Free',
        billed_by_parent: false,
        period: { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z', usage_cents: 0, credit_used_cents: 0, total_cents: 0 },
        credits: [],
      };
      const { id: zeroId } = await accounts.createAccount({ name: 'Zero', token: 'tok-zero', orgSlug: 'zero-org' });
      await billing.syncOrganizationBilling(zeroId, 'zero-org');
      expect(await billing.getBillingTotals()).toEqual({
        usageCents: 0,
        dueCents: 0,
        creditBalanceCents: 0,
      });
      expect((await billing.getBillingOverview()).totals).toEqual({
        usageCents: 0,
        dueCents: 0,
        creditBalanceCents: 0,
      });
    } finally {
      await db.close();
    }
  });
});
