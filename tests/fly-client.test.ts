import { describe, it, expect } from 'vitest';
import {
  DOCKER_DEFAULT_BUDGET,
  type AccountTransport,
  type RuntimeContext,
  type TransportRequest,
  type TransportResponse,
} from '../packages/shared/src/index.js';
import { FlyApiClient } from '../packages/providers/fly/src/index.js';
import { runMigrations } from '../packages/database/src/index.js';
import {
  NodeSqliteProvider,
  BoundedMemoryCache,
  NodeSelfMonitor,
  createNodeCapabilities,
} from '../packages/runtime/node/src/index.js';
import { createCoreApp } from '../packages/core/src/index.js';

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
      getDiagnostics: (j, b) => selfMonitor.collect(db, cache, DOCKER_DEFAULT_BUDGET, j, b),
    };

    try {
      const { app } = createCoreApp(runtime);
      const setup = await app.request('/api/v1/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!' }),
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
});
