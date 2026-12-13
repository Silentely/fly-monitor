import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  CLOUDFLARE_DEFAULT_BUDGET,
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
import {
  CloudflareAccountTransport,
  CloudflareKVCacheProvider,
  NoopCacheProvider,
  collectCloudflareDiagnostics,
  createCloudflareCapabilities,
  type KVNamespaceLike,
} from '../packages/runtime/cloudflare/src/index.js';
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
        if (req.method === 'POST') {
          return ok({ id: 'app_created_1', created_at: Date.now() });
        }
        return ok({ apps: [{ id: 'app_1', name: 'relay-api', machine_count: 1, network: 'default' }] });
      }
      if (u.pathname === '/v1/apps/new-demo-app' && req.method === 'DELETE') {
        return ok({ ok: true });
      }
      if (u.pathname === '/v1/apps/relay-api/machines') {
        if (req.method === 'POST') {
          return ok({ id: 'm_002', name: 'relay-sin-clone', state: 'created', region: 'sin' });
        }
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
              env: { ADMIN_PASSWORD: 'super-secret-password', NODE_ENV: 'production' },
              guest: { cpus: 1, cpu_kind: 'shared', memory_mb: 256 },
              services: [{ autostart: true, autostop: 'suspend' }],
            },
            checks: [{ status: 'passing' }],
          },
        ]);
      }
      if (u.pathname === '/v1/apps/relay-api/machines/m_001') {
        if (req.method === 'POST') {
          return ok({ id: 'm_001', state: 'started', region: 'sin' });
        }
        return ok({
          id: 'm_001',
          state: 'started',
          region: 'sin',
          config: { image: 'ghcr.io/org/relay:v1', guest: { cpus: 1, cpu_kind: 'shared', memory_mb: 256 } },
        });
      }
      if (u.pathname === '/v1/apps/relay-api/machines/m_001/lease') {
        if (req.method === 'POST') {
          return ok({ status: 'success', data: { nonce: 'lease_nonce_1', expires_at: Date.now() + 30000, owner: 'fly-monitor' } });
        }
        return ok({ status: 'success' });
      }
      if (/^\/v1\/apps\/relay-api\/machines\/m_001\/(start|stop|restart|suspend|cordon|uncordon)$/.test(u.pathname)) {
        return ok({ ok: true });
      }
      if (u.pathname === '/v1/apps/relay-api/secrets/API_KEY' && (req.method === 'POST' || req.method === 'DELETE')) {
        return ok({ ok: true });
      }
      if (u.pathname === '/api/v1/apps/relay-api/deployments') {
        if (req.method === 'GET') {
          return ok({ data: [{ id: 'rdep_1', ref: 'main', status: 'running' }] });
        }
        return ok({ id: 'rdep_2', status: 'running' });
      }
      if (u.pathname === '/api/v1/apps/relay-api/deployments/rdep_1/retry' || u.pathname === '/api/v1/apps/relay-api/deployments/rdep_1/cancel') {
        return ok({ ok: true });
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
        return ok({
          usage: [
            {
              service: 'apps',
              organization: 'personal',
              usage_cents: 180,
              products: [
                { product: 'Machines Shared CPU 1x (sin)', quantity: 50, unit: 'hours', usage_cents: 150 },
                { product: 'Bandwidth: Egress (sin)', quantity: 1000000, unit: null, usage_cents: 30 },
              ],
            },
          ],
        });
      }
      if (u.pathname === '/prometheus/personal/api/v1/query') {
        const q = u.searchParams.get('query') ?? '';
        if (q.includes('fly_instance_cpu')) {
          return ok({ status: 'success', data: { resultType: 'vector', result: [{ metric: { app: 'relay-api' }, value: [1797132390, '4.25'] }] } });
        }
        if (q.includes('fly_instance_memory')) {
          return ok({ status: 'success', data: { resultType: 'vector', result: [{ metric: { app: 'relay-api' }, value: [1797132390, '92.5'] }] } });
        }
        if (q.includes('net_recv_bytes')) {
          return ok({ status: 'success', data: { resultType: 'vector', result: [{ metric: { app: 'relay-api' }, value: [1797132390, '12345'] }] } });
        }
        if (q.includes('net_sent_bytes')) {
          return ok({ status: 'success', data: { resultType: 'vector', result: [{ metric: { app: 'relay-api' }, value: [1797132390, '67890'] }] } });
        }
        if (q.includes('http_responses_count')) {
          const val = q.includes('5..') ? '1' : '42';
          return ok({ status: 'success', data: { resultType: 'vector', result: [{ metric: { app: 'relay-api' }, value: [1797132390, val] }] } });
        }
        return ok({ status: 'success', data: { resultType: 'vector', result: [] } });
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
      bootstrapToken: 'test-bootstrap-token-use-only-in-tests',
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
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!', bootstrapToken: runtime.bootstrapToken }),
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

    // Sensitive env values in machine snapshot must be redacted before persisting
    const machineRow = await db.queryOne<{ config_json: string }>(
      'SELECT config_json FROM machines_snapshot WHERE app_name = ? LIMIT 1',
      ['relay-api'],
    );
    const parsedCfg = JSON.parse(machineRow!.config_json) as { env: Record<string, string> };
    expect(parsedCfg.env.ADMIN_PASSWORD).toBe('[REDACTED]');
    expect(parsedCfg.env.NODE_ENV).toBe('production');

    // 6. Scheduler dispatches billing_sync + metrics_sync + retention_cleanup and populates tables
    const scheduled = await jobs.scheduleDueJobs();
    expect(scheduled.billingSyncs).toBe(1); // Deduplicated per org even with 2 accounts
    expect(scheduled.metricsSyncs).toBe(1);
    expect(scheduled.retentionCleanups).toBe(1);

    const batchRes = await jobs.processBatch(10);
    expect(batchRes.processed).toBeGreaterThanOrEqual(3);

    const billOverview = await (await app.request('/api/v1/billing/overview', { headers: { Cookie: cookie } })).json();
    expect(billOverview.totals.usageCents).toBe(180);
    expect(billOverview.totals.creditBalanceCents).toBe(320);
    expect(billOverview.organizations[0].breakdown.apps).toBe(180);

    const usageEntries = await db.query<{ category: string; amount_cents: number }>(
      'SELECT category, amount_cents FROM billing_usage_entries ORDER BY amount_cents DESC',
    );
    expect(usageEntries.length).toBe(2);
    expect(usageEntries[0]?.category).toBe('machines');
    expect(usageEntries[1]?.category).toBe('data_transfer');

    // Metrics aggregates populated & idempotent on re-run (no duplicate NULL-key rows)
    const metricsRes = await (
      await app.request('/api/v1/monitoring/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ accountId: acc1.id, orgSlug: 'personal' }),
      })
    ).json();
    expect(metricsRes.appsSynced).toBe(1);

    const metricRows = await db.query<{ app_name: string; net_rx_bytes: number; net_tx_bytes: number }>(
      'SELECT app_name, net_rx_bytes, net_tx_bytes FROM metrics_aggregates',
    );
    expect(metricRows.length).toBe(1);
    expect(metricRows[0]?.net_rx_bytes).toBe(12345);
    expect(metricRows[0]?.net_tx_bytes).toBe(67890);

    const traffic = await (await app.request('/api/v1/monitoring/traffic?days=30', { headers: { Cookie: cookie } })).json();
    expect(traffic.totalRxBytes).toBe(12345);
    expect(traffic.totalTxBytes).toBe(67890);

    // Diagnostics runtime separation: Docker reports unlimited_local (no D1 quota)
    const diag = await (await app.request('/api/v1/system/diagnostics', { headers: { Cookie: cookie } })).json();
    expect(diag.runtime).toBe('docker');
    expect(diag.budget.dailyDbWriteBudget).toBeNull();
    expect(diag.budget.writeQuotaMode).toBe('unlimited_local');
    expect(diag.eventLoopLagMs).toBeGreaterThanOrEqual(0);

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

  it('reports realistic idle event loop lag and runtime-specific DB write budget modes', async () => {
    const monitor = new NodeSelfMonitor();
    try {
      await new Promise((r) => setTimeout(r, 250));
      const dockerDiag = await monitor.collect(
        db,
        new BoundedMemoryCache(32, 256 * 1024),
        DOCKER_DEFAULT_BUDGET,
        { pending: 0, running: 0, failed24h: 0 },
        { dbWritesToday: 7, degradedMode: false },
      );
      expect(dockerDiag.runtime).toBe('docker');
      expect(dockerDiag.budget.dbWritesToday).toBe(7);
      expect(dockerDiag.budget.dailyDbWriteBudget).toBeNull();
      expect(dockerDiag.budget.writeQuotaMode).toBe('unlimited_local');
      expect(dockerDiag.eventLoopLagMs).toBeGreaterThanOrEqual(0);
      expect(dockerDiag.eventLoopLagMs).toBeLessThan(15);
    } finally {
      monitor.stop();
    }

    const cfDiag = await collectCloudflareDiagnostics(
      new NoopCacheProvider(),
      CLOUDFLARE_DEFAULT_BUDGET,
      { pending: 0, running: 0, failed24h: 0 },
      { dbWritesToday: 42, degradedMode: false },
    );
    expect(cfDiag.runtime).toBe('cloudflare');
    expect(cfDiag.budget.dailyDbWriteBudget).toBe(CLOUDFLARE_DEFAULT_BUDGET.dailyDbWriteBudget);
    expect(cfDiag.budget.writeQuotaMode).toBe('d1_daily_limit');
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

  it('reports cloudflare-kv diagnostics when KV is bound and degrades gracefully on KV failures', async () => {
    const store = new Map<string, string>();
    const kv: KVNamespaceLike = {
      async get(key, type) {
        const raw = store.get(key);
        if (raw === undefined) return null;
        return type === 'json' ? JSON.parse(raw) : raw;
      },
      async put(key, value) {
        store.set(key, value);
      },
      async delete(key) {
        store.delete(key);
      },
    };
    const kvCache = new CloudflareKVCacheProvider(kv);
    await kvCache.set('overview:summary', { ok: true }, 30);
    expect(await kvCache.get<{ ok: boolean }>('overview:summary')).toEqual({ ok: true });

    const diag = await collectCloudflareDiagnostics(
      kvCache,
      CLOUDFLARE_DEFAULT_BUDGET,
      { pending: 0, running: 0, failed24h: 0 },
      { dbWritesToday: 1, degradedMode: false },
    );
    expect(diag.cache.provider).toBe('cloudflare-kv');
    expect(diag.cache.hits).toBe(1);

    const caps = createCloudflareCapabilities({
      version: '1.0.0',
      gitCommit: 'test',
      buildTime: 'now',
      hasKV: true,
      hasR2: false,
    });
    expect(caps.features.kvCache.status).toBe('supported');

    // Throwing KV must degrade safely instead of crashing requests
    const brokenKv: KVNamespaceLike = {
      async get() {
        throw new Error('KV quota exceeded');
      },
      async put() {
        throw new Error('KV quota exceeded');
      },
      async delete() {
        throw new Error('KV quota exceeded');
      },
    };
    const safeCache = new CloudflareKVCacheProvider(brokenKv);
    await expect(safeCache.set('k', { v: 1 })).resolves.toBeUndefined();
    await expect(safeCache.get('k')).resolves.toBeNull();
    await expect(safeCache.delete('k')).resolves.toBeUndefined();
  });

  it('supports apps create/delete, machine actions/clone, secrets CRUD, image rolling deploy/rollback, and auto-stop health accuracy', async () => {
    const { app } = createCoreApp(runtime);
    const setupRes = await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!', bootstrapToken: runtime.bootstrapToken }),
    });
    const cookie = setupRes.headers.get('set-cookie')!.split(';')[0]!;

    const acc = (await (
      await app.request('/api/v1/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Main', token: 'FlyV1 fm2_token_main' }),
      })
    ).json()) as { id: string };
    await app.request(`/api/v1/accounts/${acc.id}/verify`, { method: 'POST', headers: { Cookie: cookie } });
    await app.request(`/api/v1/accounts/${acc.id}/sync`, { method: 'POST', headers: { Cookie: cookie } });

    // Create & delete app
    const createAppRes = await app.request('/api/v1/apps', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId: acc.id, orgSlug: 'personal', appName: 'new-demo-app' }),
    });
    expect(createAppRes.status).toBe(201);
    const delAppRes = await app.request(`/api/v1/apps/new-demo-app?accountId=${acc.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    expect(delAppRes.status).toBe(200);

    // Machine cordon + invalid action rejection + clone
    const cordonRes = await app.request('/api/v1/apps/relay-api/machines/m_001/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId: acc.id, action: 'cordon' }),
    });
    expect(cordonRes.status).toBe(200);

    const invalidActionRes = await app.request('/api/v1/apps/relay-api/machines/m_001/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId: acc.id, action: 'explode' }),
    });
    expect(invalidActionRes.status).toBe(400);

    const cloneRes = await app.request('/api/v1/apps/relay-api/machines/m_001/clone', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId: acc.id }),
    });
    expect(cloneRes.status).toBe(201);

    // Secrets set & delete
    const setSecRes = await app.request('/api/v1/apps/relay-api/secrets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId: acc.id, values: { API_KEY: 'secret-val' } }),
    });
    expect(setSecRes.status).toBe(200);
    const delSecRes = await app.request(`/api/v1/apps/relay-api/secrets/API_KEY?accountId=${acc.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    expect(delSecRes.status).toBe(200);

    // Deployments: image rolling update + rollback + remote list/retry/cancel
    const imgDeployRes = await app.request('/api/v1/apps/relay-api/deployments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId: acc.id, deployType: 'image', image: 'ghcr.io/org/relay:v2' }),
    });
    expect(imgDeployRes.status).toBe(201);
    const imgDeployJson = (await imgDeployRes.json()) as { mode: string; updatedMachines: string[] };
    expect(imgDeployJson.mode).toBe('machines_rolling_image');
    expect(imgDeployJson.updatedMachines).toEqual(['m_001']);

    const rollbackRes = await app.request('/api/v1/apps/relay-api/deployments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId: acc.id, deployType: 'rollback' }),
    });
    expect(rollbackRes.status).toBe(201);
    const rollbackJson = (await rollbackRes.json()) as { image: string };
    expect(rollbackJson.image).toBe('ghcr.io/org/relay:v1');

    const depListRes = await app.request(`/api/v1/apps/relay-api/deployments?accountId=${acc.id}`, {
      headers: { Cookie: cookie },
    });
    const depListJson = (await depListRes.json()) as { local: unknown[]; remote: unknown[]; remoteAvailable: boolean };
    expect(depListJson.remoteAvailable).toBe(true);
    expect(depListJson.remote.length).toBe(1);
    expect(depListJson.local.length).toBe(2);

    const cancelDepRes = await app.request('/api/v1/apps/relay-api/deployments/rdep_1/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId: acc.id }),
    });
    expect(cancelDepRes.status).toBe(200);

    // Auto-stopped machine with critical last check must NOT count as unhealthy in overview
    await db.execute(
      `UPDATE machines_snapshot SET state = 'stopped', auto_stop = 'stop', health_status = 'critical' WHERE machine_id = 'm_001'`,
    );
    await runtime.cache.delete('overview:summary');
    const overview = (await (await app.request('/api/v1/overview', { headers: { Cookie: cookie } })).json()) as {
      machines: { stopped: number; unhealthy: number };
    };
    expect(overview.machines.stopped).toBe(1);
    expect(overview.machines.unhealthy).toBe(0);
  });
});
