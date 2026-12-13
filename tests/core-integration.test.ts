import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  DOCKER_DEFAULT_BUDGET,
  type AccountTransport,
  type RuntimeContext,
  type TransportRequest,
  type TransportResponse,
} from '../packages/shared/src/index.js';
import { runMigrations } from '../packages/database/src/index.js';
import {
  NodeSqliteProvider,
  BoundedMemoryCache,
  NodeSelfMonitor,
  createNodeCapabilities,
} from '../packages/runtime/node/src/index.js';
import { CloudflareAccountTransport } from '../packages/runtime/cloudflare/src/index.js';
import { createCoreApp } from '../packages/core/src/index.js';

function createMockTransport(): AccountTransport {
  return {
    supportedProtocols: ['direct'],
    async request(req: TransportRequest): Promise<TransportResponse> {
      const u = new URL(req.url);
      const ok = (body: unknown): TransportResponse => ({
        status: 200,
        statusText: 'OK',
        headers: { 'fly-request-id': 'req_mock_1' },
        bodyText: JSON.stringify(body),
        latencyMs: 5,
      });

      if (u.pathname === '/v1/tokens/current') {
        return ok({ tokens: [{ type: 'org', org_slug: 'personal', capabilities: ['read', 'write'] }] });
      }
      if (u.pathname === '/graphql') {
        return ok({
          data: {
            viewer: { email: 'ops@example.com' },
            organizations: {
              nodes: [{ id: 'org_fly_1', slug: 'personal', name: 'Personal', type: 'PERSONAL', billingStatus: 'CURRENT' }],
            },
          },
        });
      }
      if (u.pathname === '/v1/apps') {
        return ok({ apps: [{ id: 'app_1', name: 'relay-api', machine_count: 1, network: 'default' }] });
      }
      if (u.pathname === '/v1/apps/relay-api/machines') {
        return ok([
          {
            id: 'm_001',
            name: 'relay-sin-1',
            state: 'started',
            region: 'sin',
            instance_id: 'inst_1',
            private_ip: 'fdaa::1',
            image_ref: { digest: 'sha256:abc123' },
            config: {
              image: 'ghcr.io/org/relay:v1',
              guest: { cpus: 1, cpu_kind: 'shared', memory_mb: 256 },
              services: [{ autostart: true, autostop: 'suspend' }],
            },
            checks: [{ status: 'passing' }],
          },
        ]);
      }
      if (u.pathname === '/v1/apps/relay-api/volumes') {
        return ok([]);
      }
      if (u.pathname === '/api/v1/organizations/personal/billing') {
        return ok({
          organization: 'personal',
          billed_by_parent: false,
          plan: 'Free',
          credits: [{ kind: 'free', name: 'Monthly Free Credit', remaining_cents: 320, granted_cents: 500, expires_at: null }],
          period: { start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z', usage_cents: 180, credit_used_cents: 180, total_cents: 0 },
          spend_alert_available: true,
          spend_alert: null,
          unavailable: [],
        });
      }
      if (u.pathname === '/api/v1/organizations/personal/billing/usage') {
        return ok({ usage: [{ service: 'Apps', amount_cents: 180 }] });
      }
      return ok({});
    },
    async testProxy() {
      return { ok: true, latencyMs: 5 };
    },
  };
}

describe('Core Integration & Runtime Guarantees', () => {
  let db: NodeSqliteProvider;
  let selfMonitor: NodeSelfMonitor;
  let runtime: RuntimeContext;

  beforeEach(async () => {
    db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    const cache = new BoundedMemoryCache(100, 1024 * 1024);
    selfMonitor = new NodeSelfMonitor();
    runtime = {
      db,
      cache,
      transport: createMockTransport(),
      capabilities: createNodeCapabilities({ version: '1.0.0', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
      budget: DOCKER_DEFAULT_BUDGET,
      masterEncryptionKey: 'integration-test-master-key-32-chars!',
      sessionSecret: 'integration-test-session-secret-32-ch!',
      getDiagnostics: (j, b) => selfMonitor.collect(db, cache, DOCKER_DEFAULT_BUDGET, j, b),
    };
  });

  afterEach(async () => {
    selfMonitor.stop();
    await db.close();
  });

  it('handles setup, auth, account sync (with incremental hash skip), org deduplication, billing, jobs & encrypted backup', async () => {
    const { app, jobs } = createCoreApp(runtime);

    // 1. Health endpoints require no auth
    const health = await app.request('/healthz');
    expect(health.status).toBe(200);
    expect((await health.json()).status).toBe('ok');

    // 2. Protected route rejects unauthenticated
    const unauth = await app.request('/api/v1/overview');
    expect(unauth.status).toBe(401);

    // 3. Bootstrap admin
    const setupRes = await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!' }),
    });
    expect(setupRes.status).toBe(201);
    const cookie = setupRes.headers.get('set-cookie')!.split(';')[0]!;

    // 4. Add two accounts pointing to the same org -> must deduplicate org!
    const acc1Res = await app.request('/api/v1/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'Primary', token: 'FlyV1 fm2_token_one' }),
    });
    const acc1 = (await acc1Res.json()) as { id: string };

    const acc2Res = await app.request('/api/v1/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'Secondary Same Org', token: 'FlyV1 fm2_token_two' }),
    });
    const acc2 = (await acc2Res.json()) as { id: string };

    await app.request(`/api/v1/accounts/${acc1.id}/verify`, { method: 'POST', headers: { Cookie: cookie } });
    await app.request(`/api/v1/accounts/${acc2.id}/verify`, { method: 'POST', headers: { Cookie: cookie } });

    const orgRows = await db.query('SELECT * FROM organizations');
    expect(orgRows.length).toBe(1); // Deduplicated!

    // 5. First sync writes snapshots; second identical sync skips DB writes via hash!
    const sync1 = await (await app.request(`/api/v1/accounts/${acc1.id}/sync`, { method: 'POST', headers: { Cookie: cookie } })).json();
    expect(sync1.appsSynced).toBe(1);
    expect(sync1.machinesSynced).toBe(1);
    expect(sync1.dbWritesSkipped).toBe(0);

    const sync2 = await (await app.request(`/api/v1/accounts/${acc1.id}/sync`, { method: 'POST', headers: { Cookie: cookie } })).json();
    expect(sync2.dbWritesSkipped).toBe(2); // Both app + machine skipped!

    // 6. Billing sync & overview
    const billSync = await (
      await app.request('/api/v1/billing/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ accountId: acc1.id, orgSlug: 'personal' }),
      })
    ).json();
    expect(billSync.ok).toBe(true);
    expect(billSync.dataSource).toBe('official');

    const billOverview = await (await app.request('/api/v1/billing/overview', { headers: { Cookie: cookie } })).json();
    expect(billOverview.totals.usageCents).toBe(180);
    expect(billOverview.totals.creditBalanceCents).toBe(320);

    // 7. Job idempotency & expired lease recovery
    const j1 = await jobs.enqueue({ jobType: 'account_sync', idempotencyKey: 'idem_1', payload: { accountId: acc1.id } });
    const j2 = await jobs.enqueue({ jobType: 'account_sync', idempotencyKey: 'idem_1', payload: { accountId: acc1.id } });
    expect(j1.deduplicated).toBe(false);
    expect(j2.deduplicated).toBe(true);
    expect(j2.id).toBe(j1.id);

    // Simulate crashed worker with expired lease
    await db.execute(
      `UPDATE jobs SET status = 'running', lease_owner = 'dead_worker', lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`,
      [j1.id],
    );
    const recovered = await jobs.recoverExpiredLeases();
    expect(recovered).toBe(1);

    // 8. Encrypted backup export & restore into a fresh DB
    const backup = await (await app.request('/api/v1/system/backup/export', { method: 'POST', headers: { Cookie: cookie } })).json();
    expect(backup.format).toBe('fly-monitor-backup-v1');

    const restoreRes = await (
      await app.request('/api/v1/system/backup/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(backup),
      })
    ).json();
    expect(restoreRes.tablesRestored.accounts).toBe(2);
  });

  it('strictly rejects non-direct proxies on Cloudflare transport without silent fallback', async () => {
    const cfTransport = new CloudflareAccountTransport();
    await expect(
      cfTransport.request({
        url: 'https://api.machines.dev/v1/platform/regions',
        proxy: { id: 'p1', name: 'Socks', protocol: 'socks5', host: 'proxy.example.com', port: 1080, timeoutMs: 5000 },
      }),
    ).rejects.toThrow(/Docker Only/);
  });
});
