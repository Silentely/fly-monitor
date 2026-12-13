import { describe, it, expect } from 'vitest';
import {
  DOCKER_DEFAULT_BUDGET,
  type AccountTransport,
  type RuntimeContext,
  type TransportRequest,
  type TransportResponse,
} from '../packages/shared/src/index.js';
import { FlyApiClient, parseRetryAfterMs, computeRetryDelayMs } from '../packages/providers/fly/src/index.js';
import { runMigrations } from '../packages/database/src/index.js';
import {
  NodeSqliteProvider,
  BoundedMemoryCache,
  NodeSelfMonitor,
  createNodeCapabilities,
} from '../packages/runtime/node/src/index.js';
import { createCoreApp, AccountService, MonitoringService } from '../packages/core/src/index.js';

describe('FlyApiClient & Live-Verified Edge Cases', () => {
  it('cleans up inFlightGets without emitting unhandledRejection when a GET request fails', async () => {
    let unhandled = 0;
    const listener = () => {
      unhandled++;
    };
    process.on('unhandledRejection', listener);

    let calls = 0;
    const transport: AccountTransport = {
      supportedProtocols: ['direct'],
      async request(): Promise<TransportResponse> {
        calls++;
        return {
          status: 404,
          statusText: 'Not Found',
          headers: {},
          bodyText: JSON.stringify({ error: 'not found' }),
          latencyMs: 2,
        };
      },
      async testProxy() {
        return { ok: true, latencyMs: 1 };
      },
    };

    try {
      const client = new FlyApiClient({ token: 'fm2_test_token', transport });
      await expect(client.getBillingSummary('missing-org')).rejects.toThrow(/not found/i);
      // Wait a microtask tick to ensure no unhandledRejection fired
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toBe(0);

      // Subsequent identical GET should not return a stale cached rejected promise
      await expect(client.getBillingSummary('missing-org')).rejects.toThrow(/not found/i);
      expect(calls).toBe(2);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('merges personal org alias with GraphQL rawSlug, passes org_slug to postgres, and handles 202 pending billing usage', async () => {
    const seenUrls: string[] = [];
    const transport: AccountTransport = {
      supportedProtocols: ['direct'],
      async request(req: TransportRequest): Promise<TransportResponse> {
        seenUrls.push(req.url);
        const u = new URL(req.url);
        const respond = (body: unknown, status = 200): TransportResponse => ({
          status,
          statusText: status === 202 ? 'Accepted' : 'OK',
          headers: { 'fly-request-id': 'req_live_like' },
          bodyText: JSON.stringify(body),
          latencyMs: 4,
        });

        if (u.pathname === '/v1/tokens/current') {
          return respond({
            tokens: [
              {
                organization: 'Demo Owner',
                org_slug: 'demo-owner',
                token_id: 'tok_123',
                user: 'owner@example.com',
              },
            ],
          });
        }
        if (u.pathname === '/graphql') {
          return respond({
            data: {
              viewer: { email: 'owner@example.com' },
              organizations: {
                nodes: [
                  {
                    id: 'org_1',
                    slug: 'personal',
                    rawSlug: 'demo-owner',
                    name: 'Demo Owner',
                    type: 'PERSONAL',
                    billingStatus: 'CURRENT',
                    creditBalance: 0,
                    paidPlan: false,
                    billable: true,
                  },
                ],
              },
            },
          });
        }
        if (u.pathname === '/api/v1/organizations/demo-owner/billing') {
          return respond({
            organization: 'demo-owner',
            billed_by_parent: false,
            plan: 'Free Plan',
            credits: [
              { kind: 'other', name: 'Free Plan Credit', remaining_cents: 405, granted_cents: 500, expires_at: '2027-01-01T00:00:00Z' },
            ],
            period: { start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z', usage_cents: 95, credit_used_cents: 95, total_cents: 0 },
            spend_alert_available: true,
            spend_alert: null,
            unavailable: [],
          });
        }
        if (u.pathname === '/api/v1/organizations/demo-owner/billing/usage') {
          return respond({ status: 'pending', days_ready: 3, days_total: 13 }, 202);
        }
        if (u.pathname === '/v1/postgres') {
          if (!u.searchParams.get('org_slug')) {
            return respond({ error: 'org_slug is required' }, 400);
          }
          return respond({ data: [{ id: 'pg_1', name: 'main-pg', org_slug: u.searchParams.get('org_slug') }] });
        }
        return respond({});
      },
      async testProxy() {
        return { ok: true, latencyMs: 1 };
      },
    };

    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    const cache = new BoundedMemoryCache(50, 512 * 1024);
    const selfMonitor = new NodeSelfMonitor();
    const runtime: RuntimeContext = {
      db,
      cache,
      transport,
      capabilities: createNodeCapabilities({ version: '1.0.0', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
      budget: DOCKER_DEFAULT_BUDGET,
      masterEncryptionKey: 'live-edge-test-master-key-32-chars!!',
      sessionSecret: 'live-edge-test-session-secret-32-ch!',
      bootstrapToken: 'test-bootstrap-token-use-only-in-tests',
      getDiagnostics: (j, b) => selfMonitor.collect(db, cache, DOCKER_DEFAULT_BUDGET, j, b),
    };

    try {
      const { app } = createCoreApp(runtime);
      const setup = await app.request('/api/v1/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!', bootstrapToken: runtime.bootstrapToken }),
      });
      const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;

      const acc = (await (
        await app.request('/api/v1/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ name: 'RealLike', token: 'fm2_demo_token' }),
        })
      ).json()) as { id: string };

      const verified = (await (
        await app.request(`/api/v1/accounts/${acc.id}/verify`, { method: 'POST', headers: { Cookie: cookie } })
      ).json()) as { organizations: Array<{ slug: string }>; email: string };

      // Must collapse "personal" + "demo-owner" into a single canonical rawSlug org
      expect(verified.email).toBe('owner@example.com');
      expect(verified.organizations).toHaveLength(1);
      expect(verified.organizations[0]?.slug).toBe('demo-owner');

      const orgRows = await db.query<{ fly_org_slug: string }>('SELECT fly_org_slug FROM organizations');
      expect(orgRows).toEqual([{ fly_org_slug: 'demo-owner' }]);

      // Billing sync must succeed with rawSlug and gracefully record 202 pending usage
      const billRes = (await (
        await app.request('/api/v1/billing/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ accountId: acc.id, orgSlug: 'demo-owner' }),
        })
      ).json()) as { ok: boolean; dataSource: string };
      expect(billRes.ok).toBe(true);
      expect(billRes.dataSource).toBe('official');

      const overview = (await (await app.request('/api/v1/billing/overview', { headers: { Cookie: cookie } })).json()) as {
        organizations: Array<{ unavailableFields: string[]; usageCents: number }>;
      };
      expect(overview.organizations[0]?.usageCents).toBe(95);
      expect(overview.organizations[0]?.unavailableFields[0]).toContain('usage_breakdown_pending');

      // Managed Postgres endpoint must automatically resolve org_slug and unwrap { data: [...] }
      const pgRes = (await (
        await app.request(`/api/v1/postgres?accountId=${acc.id}`, { headers: { Cookie: cookie } })
      ).json()) as { items: Array<{ id: string }> };
      expect(pgRes.items).toHaveLength(1);
      expect(pgRes.items[0]?.id).toBe('pg_1');
      expect(seenUrls.some((u) => u.includes('/v1/postgres?org_slug=demo-owner'))).toBe(true);
    } finally {
      selfMonitor.stop();
      await db.close();
    }
  });

  it('parses Retry-After headers with <=3s cap + jitter and respects AbortSignal in FlyApiClient', async () => {
    expect(parseRetryAfterMs('2')).toBe(2000);
    const futureDate = new Date(Date.now() + 1500).toUTCString();
    const parsedDateMs = parseRetryAfterMs(futureDate);
    expect(parsedDateMs).not.toBeNull();
    expect(parsedDateMs!).toBeGreaterThanOrEqual(0);
    expect(parsedDateMs!).toBeLessThanOrEqual(3000);

    // Oversized Retry-After is capped at <= 3000ms with jitter
    const cappedDelay = computeRetryDelayMs(429, 1, '60', () => 0.5);
    expect(cappedDelay).toBeGreaterThan(0);
    expect(cappedDelay).toBeLessThanOrEqual(3000);

    // 429 retry respects small Retry-After and forwards AbortSignal to transport
    let attempts = 0;
    const seenSignals: Array<AbortSignal | undefined> = [];
    const transport: AccountTransport = {
      supportedProtocols: ['direct'],
      async request(req: TransportRequest): Promise<TransportResponse> {
        attempts++;
        seenSignals.push(req.signal);
        if (attempts === 1) {
          return {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after': '0' },
            bodyText: JSON.stringify({ error: 'rate limit' }),
            latencyMs: 1,
          };
        }
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({ ok: true }),
          latencyMs: 1,
        };
      },
      async testProxy() {
        return { ok: true, latencyMs: 1 };
      },
    };

    const client = new FlyApiClient({ token: 'fm2_test_token', transport });
    const controller = new AbortController();
    const res = await client.request<{ ok: boolean }>({ path: '/v1/apps', signal: controller.signal });
    expect(res.data.ok).toBe(true);
    expect(attempts).toBe(2);
    expect(seenSignals[0]).toBe(controller.signal);

    // Already aborted signal fails immediately without calling transport
    const aborted = new AbortController();
    aborted.abort();
    await expect(client.request({ path: '/v1/apps', signal: aborted.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(attempts).toBe(2);
  });

  it('stops remaining Prometheus batches early when syncOrganizationMetrics hits 429', async () => {
    let queryCount = 0;
    const transport: AccountTransport = {
      supportedProtocols: ['direct'],
      async request(): Promise<TransportResponse> {
        queryCount++;
        return {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'retry-after': '0' },
          bodyText: JSON.stringify({ error: 'rate limited Bearer%20secret_token_xyz' }),
          latencyMs: 1,
        };
      },
      async testProxy() {
        return { ok: true, latencyMs: 1 };
      },
    };

    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    const cache = new BoundedMemoryCache(50, 512 * 1024);
    const selfMonitor = new NodeSelfMonitor();
    const runtime: RuntimeContext = {
      db,
      cache,
      transport,
      capabilities: createNodeCapabilities({ version: '1.0.0', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
      budget: DOCKER_DEFAULT_BUDGET,
      masterEncryptionKey: 'metrics-rate-limit-test-key-32-chars!',
      sessionSecret: 'metrics-rate-limit-session-32-chars!!',
      getDiagnostics: (j, b) => selfMonitor.collect(db, cache, DOCKER_DEFAULT_BUDGET, j, b),
    };

    try {
      const accounts = new AccountService(runtime);
      const monitoring = new MonitoringService(runtime, accounts);
      const created = await accounts.createAccount({ name: 'RateLimitAcc', token: 'fm2_rate_limit_token' });
      const syncRes = await monitoring.syncOrganizationMetrics(created.id, 'demo-org', 15);
      // First batch has 2 queries (each retries once = 4 transport calls); remaining 5 queries must NOT execute
      expect(queryCount).toBe(4);
      expect(syncRes.errors.length).toBe(2);
      expect(syncRes.errors.join(' ')).not.toContain('secret_token_xyz');
    } finally {
      selfMonitor.stop();
      await db.close();
    }
  });

  it('excludes token_enc and paginates listAccounts, and redacts persisted account/proxy errors', async () => {
    const executedSql: string[] = [];
    const transport: AccountTransport = {
      supportedProtocols: ['direct'],
      async request(): Promise<TransportResponse> {
        return {
          status: 401,
          statusText: 'Unauthorized',
          headers: {},
          bodyText: JSON.stringify({ error: 'bad auth Bearer%20leaked_tok_12345' }),
          latencyMs: 1,
        };
      },
      async testProxy() {
        return { ok: false, latencyMs: 5, error: 'connect failed via http://alice:supersecret@1.1.1.1:8080' };
      },
    };

    const rawDb = new NodeSqliteProvider(':memory:');
    await runMigrations(rawDb);
    const wrappedDb: RuntimeContext['db'] = {
      dialect: rawDb.dialect,
      query: async (sql, params) => {
        executedSql.push(sql);
        return rawDb.query(sql, params);
      },
      queryOne: (sql, params) => rawDb.queryOne(sql, params),
      execute: (sql, params) => rawDb.execute(sql, params),
      batch: (stmts) => rawDb.batch(stmts),
      execRaw: (sql) => rawDb.execRaw(sql),
      healthCheck: () => rawDb.healthCheck(),
      getStats: () => rawDb.getStats(),
      close: () => rawDb.close(),
    };
    const cache = new BoundedMemoryCache(50, 512 * 1024);
    const selfMonitor = new NodeSelfMonitor();
    const runtime: RuntimeContext = {
      db: wrappedDb,
      cache,
      transport,
      capabilities: createNodeCapabilities({ version: '1.0.0', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
      budget: DOCKER_DEFAULT_BUDGET,
      masterEncryptionKey: 'accounts-p2-test-master-key-32-chars!',
      sessionSecret: 'accounts-p2-test-session-key-32-char!',
      getDiagnostics: (j, b) => selfMonitor.collect(rawDb, cache, DOCKER_DEFAULT_BUDGET, j, b),
    };

    try {
      const accounts = new AccountService(runtime);
      const a1 = await accounts.createAccount({ name: 'Acc-1', token: 'fm2_secret_token_one_123456' });
      await accounts.createAccount({ name: 'Acc-2', token: 'fm2_secret_token_two_123456' });
      await accounts.createAccount({ name: 'Acc-3', token: 'fm2_secret_token_three_1234' });

      executedSql.length = 0;
      const page1 = await accounts.listAccounts({ limit: 2, offset: 0 });
      const page2 = await accounts.listAccounts({ limit: 2, offset: 2 });
      expect(page1).toHaveLength(2);
      expect(page2).toHaveLength(1);
      const accountsSql = executedSql.find((s) => s.includes('FROM accounts'));
      expect(accountsSql).toBeDefined();
      expect(accountsSql).not.toContain('SELECT *');
      expect(accountsSql).not.toContain('token_enc');
      expect(accountsSql).toContain('LIMIT ? OFFSET ?');

      // verifyAccount 401 persists redacted last_error
      await expect(accounts.verifyAccount(a1.id)).rejects.toThrow();
      const accRow = await rawDb.queryOne<{ last_error: string | null }>('SELECT last_error FROM accounts WHERE id = ?', [a1.id]);
      expect(accRow?.last_error).toBeTruthy();
      expect(accRow?.last_error).not.toContain('leaked_tok_12345');

      // testProxy failure persists redacted last_error
      const prx = await accounts.createProxy({
        name: 'TestProxy',
        protocol: 'http',
        host: '1.1.1.1',
        port: 8080,
      });
      const testRes = await accounts.testProxy(prx.id);
      expect(testRes.ok).toBe(false);
      expect(testRes.error).not.toContain('supersecret');
      const prxRow = await rawDb.queryOne<{ last_error: string | null }>('SELECT last_error FROM proxies WHERE id = ?', [prx.id]);
      expect(prxRow?.last_error).not.toContain('supersecret');
    } finally {
      selfMonitor.stop();
      await rawDb.close();
    }
  });
});
