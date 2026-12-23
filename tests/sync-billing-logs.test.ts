import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { createCoreApp } from '../packages/core/src/index.js';
import { runMigrations } from '../packages/database/src/index.js';
import { BoundedMemoryCache, createNodeCapabilities, NodeSqliteProvider } from '../packages/runtime/node/src/index.js';
import { DOCKER_DEFAULT_BUDGET, type AccountTransport, type RuntimeContext } from '../packages/shared/src/index.js';

function createTestRuntime(db: NodeSqliteProvider, transport: AccountTransport): RuntimeContext {
  return {
    db,
    transport,
    cache: new BoundedMemoryCache(50, 1024 * 1024),
    capabilities: createNodeCapabilities({
      version: 'test',
      gitCommit: 'test',
      buildTime: '2026-12-13T00:00:00.000Z',
      flyctlVersion: null,
    }),
    budget: DOCKER_DEFAULT_BUDGET,
    masterEncryptionKey: 'test-sync-billing-logs-master-key-32!',
    sessionSecret: 'test-sync-billing-logs-session-key-32!',
    bootstrapToken: 'test-bootstrap-token-use-only-in-tests',
    async getDiagnostics() {
      throw new Error('Diagnostics not used in test');
    },
  };
}

async function setupAdminAndCookie(app: ReturnType<typeof createCoreApp>['app']): Promise<string> {
  const res = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!', bootstrapToken: 'test-bootstrap-token-use-only-in-tests' }),
  });
  expect(res.status).toBe(201);
  const setCookie = res.headers.get('set-cookie') ?? '';
  return setCookie.split(';')[0] ?? '';
}

describe('App sync reconciliation, multi-account billing visibility, and system logs', () => {
  it('removes remotely deleted apps, machines, and volumes during account sync', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      let remoteApps = ['app-1', 'app-2', 'app-3', 'app-4', 'app-5'];
      let app1Machines = [
        { id: 'm1', name: 'm1', state: 'started', region: 'sin', config: { image: 'nginx:1' } },
        { id: 'm2', name: 'm2', state: 'started', region: 'sin', config: { image: 'nginx:1' } },
      ];
      let app1Volumes = [
        { id: 'vol1', name: 'data1', state: 'created', size_gb: 1, region: 'sin' },
        { id: 'vol2', name: 'data2', state: 'created', size_gb: 2, region: 'sin' },
      ];

      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request(req) {
          const url = new URL(req.url);
          if (url.pathname === '/v1/apps') {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              bodyText: JSON.stringify({
                apps: remoteApps.map((name) => ({ id: `id-${name}`, name, machine_count: 1, network: 'default' })),
              }),
              latencyMs: 1,
            };
          }
          if (url.pathname.endsWith('/machines')) {
            const appName = url.pathname.split('/')[3] ?? '';
            const data =
              appName === 'app-1'
                ? app1Machines
                : [{ id: `m-${appName}`, name: `m-${appName}`, state: 'started', region: 'sin', config: { image: 'nginx:1' } }];
            return { status: 200, statusText: 'OK', headers: {}, bodyText: JSON.stringify(data), latencyMs: 1 };
          }
          if (url.pathname.endsWith('/volumes')) {
            const appName = url.pathname.split('/')[3] ?? '';
            const data =
              appName === 'app-1'
                ? app1Volumes
                : [{ id: `vol-${appName}`, name: 'data', state: 'created', size_gb: 1, region: 'sin' }];
            return { status: 200, statusText: 'OK', headers: {}, bodyText: JSON.stringify(data), latencyMs: 1 };
          }
          return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}', latencyMs: 1 };
        },
        async testProxy() {
          return { ok: true, latencyMs: 1 };
        },
      };

      const runtime = createTestRuntime(db, transport);
      const { app, sync } = createCoreApp(runtime);
      const cookie = await setupAdminAndCookie(app);

      const createAcc = await app.request('/api/v1/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Main Account', token: 'fo1_secret_token_12345', orgSlug: 'my-org' }),
      });
      const acc = (await createAcc.json()) as { id: string };

      const firstSync = await sync.syncAccount(acc.id);
      expect(firstSync.appsSynced).toBe(5);
      expect(firstSync.appsDeleted).toBe(0);

      const appsAfterFirst = await db.query<{ app_name: string }>('SELECT app_name FROM apps_snapshot ORDER BY app_name');
      expect(appsAfterFirst.map((a) => a.app_name)).toEqual(['app-1', 'app-2', 'app-3', 'app-4', 'app-5']);

      // Simulate deleting app-5, m2, and vol2 on Fly.io
      remoteApps = ['app-1', 'app-2', 'app-3', 'app-4'];
      app1Machines = [app1Machines[0]!];
      app1Volumes = [app1Volumes[0]!];

      const secondSync = await sync.syncAccount(acc.id);
      expect(secondSync.appsSynced).toBe(4);
      expect(secondSync.appsDeleted).toBe(1);
      expect(secondSync.machinesDeleted).toBe(1);
      expect(secondSync.volumesDeleted).toBe(1);

      const appsAfterSecond = await db.query<{ app_name: string }>('SELECT app_name FROM apps_snapshot ORDER BY app_name');
      expect(appsAfterSecond.map((a) => a.app_name)).toEqual(['app-1', 'app-2', 'app-3', 'app-4']);

      const deletedAppMachines = await db.query('SELECT * FROM machines_snapshot WHERE app_name = ?', ['app-5']);
      const deletedAppVolumes = await db.query('SELECT * FROM volumes_snapshot WHERE app_name = ?', ['app-5']);
      expect(deletedAppMachines).toHaveLength(0);
      expect(deletedAppVolumes).toHaveLength(0);

      const app1MachinesRows = await db.query<{ machine_id: string }>(
        'SELECT machine_id FROM machines_snapshot WHERE app_name = ?',
        ['app-1'],
      );
      expect(app1MachinesRows.map((m) => m.machine_id)).toEqual(['m1']);

      const app1VolumesRows = await db.query<{ volume_id: string }>(
        'SELECT volume_id FROM volumes_snapshot WHERE app_name = ?',
        ['app-1'],
      );
      expect(app1VolumesRows.map((v) => v.volume_id)).toEqual(['vol1']);

      // Verify system logs recorded the app removal
      const logsRes = (await (
        await app.request('/api/v1/system/logs?category=sync&q=app-5', { headers: { Cookie: cookie } })
      ).json()) as { items: Array<{ message: string; appName: string | null }> };
      expect(logsRes.items.length).toBeGreaterThanOrEqual(1);
      expect(logsRes.items[0]?.appName).toBe('app-5');
    } finally {
      await db.close();
    }
  });

  it('shows all 4 accounts in billing overview even before billing snapshots exist and supports sync-all', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request(req) {
          const url = new URL(req.url);
          if (url.pathname === '/v1/tokens/current') {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              bodyText: JSON.stringify({
                tokens: [{ type: 'org', org_slug: 'org-4', organization: 'Org Four' }],
              }),
              latencyMs: 1,
            };
          }
          if (url.pathname === '/graphql') {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              bodyText: JSON.stringify({
                data: {
                  viewer: { email: 'acc4@example.com' },
                  organizations: { nodes: [{ id: 'o4', slug: 'personal', rawSlug: 'org-4', name: 'Org Four' }] },
                },
              }),
              latencyMs: 1,
            };
          }
          if (url.pathname.endsWith('/billing')) {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              bodyText: JSON.stringify({
                plan: 'Free',
                billed_by_parent: false,
                period: {
                  start: '2026-12-01T00:00:00.000Z',
                  end: '2027-01-01T00:00:00.000Z',
                  usage_cents: 100,
                  credit_used_cents: 100,
                  total_cents: 0,
                },
                credits: [{ remaining_cents: 400 }],
              }),
              latencyMs: 1,
            };
          }
          if (url.pathname.endsWith('/usage')) {
            return { status: 200, statusText: 'OK', headers: {}, bodyText: JSON.stringify({ usage: [] }), latencyMs: 1 };
          }
          return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}', latencyMs: 1 };
        },
        async testProxy() {
          return { ok: true, latencyMs: 1 };
        },
      };

      const runtime = createTestRuntime(db, transport);
      const { app, billing } = createCoreApp(runtime);
      const cookie = await setupAdminAndCookie(app);

      // Add 3 accounts with orgSlug (sync only first 2), and 1 account without orgSlug yet
      const accIds: string[] = [];
      for (const [idx, orgSlug] of ['org-1', 'org-2', 'org-3', undefined].entries()) {
        const res = await app.request('/api/v1/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({
            name: `Account ${idx + 1}`,
            token: `fo1_tok_${idx + 1}`,
            orgSlug,
          }),
        });
        const created = (await res.json()) as { id: string };
        accIds.push(created.id);
      }

      // Sync only org-1 and org-2
      await billing.syncOrganizationBilling(accIds[0]!, 'org-1');
      await billing.syncOrganizationBilling(accIds[1]!, 'org-2');

      // Overview MUST show org-1, org-2, AND unsynced org-3, plus Account 4 in unlinkedAccounts!
      const beforeOverview = (await (
        await app.request('/api/v1/billing/overview', { headers: { Cookie: cookie } })
      ).json()) as {
        totals: { usageCents: number; creditBalanceCents: number };
        organizations: Array<{ orgSlug: string; accountName: string | null; dataSource: string; syncedAt: string | null }>;
        unlinkedAccounts: Array<{ id: string; name: string }>;
      };

      expect(beforeOverview.organizations.map((o) => o.orgSlug)).toEqual(['org-1', 'org-2', 'org-3']);
      expect(beforeOverview.organizations[2]?.dataSource).toBe('unavailable');
      expect(beforeOverview.organizations[2]?.syncedAt).toBeNull();
      expect(beforeOverview.organizations[2]?.accountName).toBe('Account 3');
      expect(beforeOverview.totals.usageCents).toBe(200);
      expect(beforeOverview.unlinkedAccounts).toHaveLength(1);
      expect(beforeOverview.unlinkedAccounts[0]?.name).toBe('Account 4');

      // Sync all should auto-verify Account 4, discover org-4, and sync all 4 orgs!
      const syncAllRes = (await (
        await app.request('/api/v1/billing/sync-all', { method: 'POST', headers: { Cookie: cookie } })
      ).json()) as { synced: number; failed: number; total: number };
      expect(syncAllRes.synced).toBe(4);
      expect(syncAllRes.failed).toBe(0);

      const afterOverview = (await (
        await app.request('/api/v1/billing/overview', { headers: { Cookie: cookie } })
      ).json()) as {
        totals: { usageCents: number };
        organizations: Array<{ orgSlug: string; dataSource: string }>;
        unlinkedAccounts: Array<unknown>;
      };
      expect(afterOverview.organizations).toHaveLength(4);
      expect(afterOverview.unlinkedAccounts).toHaveLength(0);
      expect(afterOverview.totals.usageCents).toBe(400);
    } finally {
      await db.close();
    }
  });

  it('stores, filters, redacts, and clears system logs via API', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request() {
          return { status: 200, statusText: 'OK', headers: {}, bodyText: '{}', latencyMs: 1 };
        },
        async testProxy() {
          return { ok: true, latencyMs: 1 };
        },
      };

      const runtime = createTestRuntime(db, transport);
      const { app, systemLogs } = createCoreApp(runtime);
      const cookie = await setupAdminAndCookie(app);

      await systemLogs.error('billing', 'Upstream rejected Bearer fo1_super_secret_token_999', {
        orgSlug: 'acme',
        details: { authorization: 'Bearer secret', note: 'Failed with fo1_super_secret_token_999' },
      });
      await systemLogs.info('sync', 'Sync completed cleanly', { orgSlug: 'acme', appName: 'web-1' });

      const errLogs = (await (
        await app.request('/api/v1/system/logs?level=error&category=billing', { headers: { Cookie: cookie } })
      ).json()) as {
        items: Array<{ message: string; details: Record<string, unknown> }>;
        total: number;
        countsByLevel: { error: number; info: number };
        filteredCountsByLevel: { error: number; info: number };
      };

      expect(errLogs.total).toBe(1);
      expect(errLogs.countsByLevel.error).toBe(1);
      expect(errLogs.countsByLevel.info).toBe(1);
      expect(errLogs.filteredCountsByLevel.error).toBe(1);
      expect(errLogs.filteredCountsByLevel.info).toBe(0);
      expect(errLogs.items[0]?.message).not.toContain('fo1_super_secret_token_999');
      expect(errLogs.items[0]?.details.authorization).toBe('[REDACTED]');
      expect(String(errLogs.items[0]?.details.note)).not.toContain('fo1_super_secret_token_999');

      const clearRes = (await (
        await app.request('/api/v1/system/logs', { method: 'DELETE', headers: { Cookie: cookie } })
      ).json()) as { ok: boolean; deleted: number };
      expect(clearRes.ok).toBe(true);
      expect(clearRes.deleted).toBe(2);
    } finally {
      await db.close();
    }
  });

  it('cleans up stale local app when remote delete returns 404 and awaits API error logs before response', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request(req) {
          const url = new URL(req.url);
          if (req.method === 'DELETE' && url.pathname === '/v1/apps/stale-app') {
            return {
              status: 404,
              statusText: 'Not Found',
              headers: {},
              bodyText: JSON.stringify({ error: 'app not found' }),
              latencyMs: 1,
            };
          }
          return { status: 200, statusText: 'OK', headers: {}, bodyText: '{}', latencyMs: 1 };
        },
        async testProxy() {
          return { ok: true, latencyMs: 1 };
        },
      };

      const runtime = createTestRuntime(db, transport);
      const { app } = createCoreApp(runtime);
      const cookie = await setupAdminAndCookie(app);

      const acc = (await (
        await app.request('/api/v1/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ name: 'Acc', token: 'fo1_tok', orgSlug: 'david-pandur' }),
        })
      ).json()) as { id: string };

      const orgRow = await db.queryOne<{ id: string }>(
        'SELECT id FROM organizations WHERE fly_org_slug = ?',
        ['david-pandur'],
      );
      await db.execute(
        `INSERT INTO apps_snapshot (id, account_id, organization_id, org_slug, app_name, status)
         VALUES ('app_stale', ?, ?, 'david-pandur', 'stale-app', 'deployed')`,
        [acc.id, orgRow!.id],
      );

      // Deleting an already-deleted remote app should succeed and remove local snapshot
      const delRes = await app.request('/api/v1/apps/stale-app', {
        method: 'DELETE',
        headers: { Cookie: cookie },
      });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toMatchObject({ ok: true, alreadyDeletedRemotely: true });
      expect(await db.query('SELECT id FROM apps_snapshot WHERE app_name = ?', ['stale-app'])).toHaveLength(0);

      // Awaiting API error log in app.onError ensures immediate persistence (critical on Cloudflare Workers)
      const notFoundRes = await app.request('/api/v1/apps/does-not-exist', {
        headers: { Cookie: cookie },
      });
      expect(notFoundRes.status).toBe(404);

      const apiLogs = (await (
        await app.request('/api/v1/system/logs?category=api&level=warn', { headers: { Cookie: cookie } })
      ).json()) as { items: Array<{ message: string }> };
      expect(apiLogs.items.some((l) => l.message.includes('/api/v1/apps/does-not-exist'))).toBe(true);
    } finally {
      await db.close();
    }
  });

  it('prunes duplicate pending jobs, excludes orphaned snapshots from overview, and logs maintenance/metrics jobs', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request() {
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            bodyText: JSON.stringify({ status: 'success', data: { result: [] } }),
            latencyMs: 1,
          };
        },
        async testProxy() {
          return { ok: true, latencyMs: 1 };
        },
      };

      const runtime = createTestRuntime(db, transport);
      const { app, jobs } = createCoreApp(runtime);
      const cookie = await setupAdminAndCookie(app);

      const acc = (await (
        await app.request('/api/v1/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ name: 'Acc', token: 'fo1_tok', orgSlug: 'org-1' }),
        })
      ).json()) as { id: string };

      const orgRow = await db.queryOne<{ id: string }>('SELECT id FROM organizations WHERE fly_org_slug = ?', ['org-1']);

      // Valid app with 1 running machine + 1 volume
      await db.execute(
        `INSERT INTO apps_snapshot (id, account_id, organization_id, org_slug, app_name, status, machine_count, running_machine_count)
         VALUES ('app_valid', ?, ?, 'org-1', 'valid-app', 'running', 1, 1)`,
        [acc.id, orgRow!.id],
      );
      await db.execute(
        `INSERT INTO machines_snapshot (id, app_snapshot_id, account_id, app_name, machine_id, state)
         VALUES ('mch_valid', 'app_valid', ?, 'valid-app', 'm1', 'started')`,
        [acc.id],
      );
      await db.execute(
        `INSERT INTO volumes_snapshot (id, account_id, app_name, volume_id, name, size_gb)
         VALUES ('vol_valid', ?, 'valid-app', 'v1', 'data', 2)`,
        [acc.id],
      );

      // Orphaned machine & volume whose parent app no longer exists in apps_snapshot
      await db.execRaw('PRAGMA foreign_keys = OFF;');
      await db.execute(
        `INSERT INTO machines_snapshot (id, app_snapshot_id, account_id, app_name, machine_id, state)
         VALUES ('mch_orphan', 'app_deleted_missing', ?, 'deleted-app', 'm_orphan', 'started')`,
        [acc.id],
      );
      await db.execute(
        `INSERT INTO volumes_snapshot (id, account_id, app_name, volume_id, name, size_gb)
         VALUES ('vol_orphan', ?, 'deleted-app', 'v_orphan', 'orphan_vol', 10)`,
        [acc.id],
      );
      await db.execRaw('PRAGMA foreign_keys = ON;');

      // Overview must exclude orphaned machine and volume snapshots
      const overview = (await (
        await app.request('/api/v1/overview', { headers: { Cookie: cookie } })
      ).json()) as {
        apps: { total: number };
        machines: { total: number; started: number };
        volumes: { total: number; totalGb: number };
      };
      expect(overview.apps.total).toBe(1);
      expect(overview.machines.total).toBe(1);
      expect(overview.machines.started).toBe(1);
      expect(overview.volumes.total).toBe(1);
      expect(overview.volumes.totalGb).toBe(2);

      // Insert legacy duplicate pending jobs for the same (job_type, scope_key)
      for (const id of ['job_dup_1', 'job_dup_2', 'job_dup_3']) {
        await db.execute(
          `INSERT INTO jobs (id, job_type, scope_key, priority, status, payload_json, created_at, updated_at)
           VALUES (?, 'account_sync', ?, 50, 'pending', ?, '2026-12-13T10:00:00.000Z', '2026-12-13T10:00:00.000Z')`,
          [id, `account:${acc.id}`, JSON.stringify({ accountId: acc.id })],
        );
      }

      const pruned = await jobs.pruneDuplicatePendingJobs();
      expect(pruned).toBe(2);
      const remaining = await db.query<{ id: string }>(
        "SELECT id FROM jobs WHERE job_type = 'account_sync' AND status = 'pending'",
      );
      expect(remaining).toHaveLength(1);

      // Verify retention_cleanup & metrics_sync jobs write system logs upon success
      await jobs.enqueue({
        jobType: 'retention_cleanup',
        scopeKey: 'system:retention',
        priority: 1,
        payload: {},
      });
      await jobs.enqueue({
        jobType: 'metrics_sync',
        scopeKey: 'metrics:org-1',
        priority: 2,
        payload: { accountId: acc.id, orgSlug: 'org-1', bucketMinutes: 15 },
      });
      await jobs.processBatch(2);

      const jobLogs = (await (
        await app.request('/api/v1/system/logs?category=jobs', { headers: { Cookie: cookie } })
      ).json()) as { items: Array<{ message: string }> };
      expect(jobLogs.items.some((l) => l.message.includes('Pruned 2 duplicate pending job(s)'))).toBe(true);
      expect(jobLogs.items.some((l) => l.message.includes('Job "retention_cleanup"') && l.message.includes('succeeded'))).toBe(true);
      expect(jobLogs.items.some((l) => l.message.includes('Job "metrics_sync"') && l.message.includes('succeeded'))).toBe(true);

      // Verify /api/v1/jobs orders recently finished jobs ahead of older pending jobs
      const jobsList = (await (
        await app.request('/api/v1/jobs', { headers: { Cookie: cookie } })
      ).json()) as { items: Array<{ job_type: string; status: string }> };
      expect(['retention_cleanup', 'metrics_sync']).toContain(jobsList.items[0]?.job_type);
      expect(jobsList.items[0]?.status).toBe('succeeded');
    } finally {
      await db.close();
    }
  });

  it('cleans up duplicate pending jobs and orphaned snapshots via migration 0007', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      await db.execute("INSERT INTO accounts (id, name, token_enc) VALUES ('acc_1', 'Acc 1', 'enc')");
      await db.execute(
        `INSERT INTO apps_snapshot (id, account_id, org_slug, app_name, status)
         VALUES ('app_keep', 'acc_1', 'org-1', 'keep-app', 'running')`,
      );

      await db.execRaw('PRAGMA foreign_keys = OFF;');
      await db.execute(
        `INSERT INTO machines_snapshot (id, app_snapshot_id, account_id, app_name, machine_id, state)
         VALUES ('m_keep', 'app_keep', 'acc_1', 'keep-app', 'm1', 'started')`,
      );
      await db.execute(
        `INSERT INTO machines_snapshot (id, app_snapshot_id, account_id, app_name, machine_id, state)
         VALUES ('m_orphan', 'app_gone', 'acc_1', 'gone-app', 'm2', 'started')`,
      );
      await db.execute(
        `INSERT INTO volumes_snapshot (id, account_id, app_name, volume_id, name, size_gb)
         VALUES ('v_keep', 'acc_1', 'keep-app', 'v1', 'vol1', 1)`,
      );
      await db.execute(
        `INSERT INTO volumes_snapshot (id, account_id, app_name, volume_id, name, size_gb)
         VALUES ('v_orphan', 'acc_1', 'gone-app', 'v2', 'vol2', 5)`,
      );
      await db.execRaw('PRAGMA foreign_keys = ON;');

      for (const id of ['j_1', 'j_2', 'j_3']) {
        await db.execute(
          `INSERT INTO jobs (id, job_type, scope_key, status) VALUES (?, 'metrics_sync', 'metrics:org-1', 'pending')`,
          [id],
        );
      }

      const sql = await readFile(new URL('../migrations/0007_cleanup_duplicate_jobs_and_orphans.sql', import.meta.url), 'utf8');
      await db.execRaw(sql);

      expect(await db.query('SELECT id FROM jobs')).toEqual([{ id: 'j_1' }]);
      expect(await db.query('SELECT id FROM machines_snapshot')).toEqual([{ id: 'm_keep' }]);
      expect(await db.query('SELECT id FROM volumes_snapshot')).toEqual([{ id: 'v_keep' }]);
    } finally {
      await db.close();
    }
  });

  it('refreshes overview on ?refresh=1, updates app status after machine action, and cleans up deleted account jobs/orgs', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      let remoteMachineState = 'started';
      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request(req) {
          const url = new URL(req.url);
          if (req.method === 'GET' && url.pathname === '/v1/apps') {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              bodyText: JSON.stringify({ apps: [{ id: 'app_ops', name: 'ops-app', machine_count: 1, network: 'default' }] }),
              latencyMs: 1,
            };
          }
          if (req.method === 'GET' && url.pathname.endsWith('/apps/ops-app/machines')) {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              bodyText: JSON.stringify([{ id: 'm_1', name: 'm_1', state: remoteMachineState, region: 'iad', config: { image: 'nginx:1' } }]),
              latencyMs: 1,
            };
          }
          if (req.method === 'GET' && url.pathname.endsWith('/apps/ops-app/volumes')) {
            return { status: 200, statusText: 'OK', headers: {}, bodyText: '[]', latencyMs: 1 };
          }
          if (req.method === 'POST' && url.pathname.endsWith('/stop')) {
            remoteMachineState = 'stopped';
            return { status: 200, statusText: 'OK', headers: {}, bodyText: '{"ok":true}', latencyMs: 1 };
          }
          if (req.method === 'GET' && url.pathname.endsWith('/machines/m_1')) {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              bodyText: JSON.stringify({ id: 'm_1', state: remoteMachineState }),
              latencyMs: 1,
            };
          }
          return { status: 200, statusText: 'OK', headers: {}, bodyText: '{}', latencyMs: 1 };
        },
        async testProxy() {
          return { ok: true, latencyMs: 1 };
        },
      };

      const runtime = createTestRuntime(db, transport);
      const { app, jobs } = createCoreApp(runtime);
      const cookie = await setupAdminAndCookie(app);

      const acc = (await (
        await app.request('/api/v1/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ name: 'Ops Acc', token: 'fo1_tok', orgSlug: 'ops-org' }),
        })
      ).json()) as { id: string };

      const orgRow = await db.queryOne<{ id: string }>('SELECT id FROM organizations WHERE fly_org_slug = ?', ['ops-org']);
      await db.execute(
        `INSERT INTO apps_snapshot (id, account_id, organization_id, org_slug, app_name, status, machine_count, running_machine_count)
         VALUES ('app_ops', ?, ?, 'ops-org', 'ops-app', 'running', 1, 1)`,
        [acc.id, orgRow!.id],
      );
      await db.execute(
        `INSERT INTO machines_snapshot (id, app_snapshot_id, account_id, app_name, machine_id, state)
         VALUES ('mch_ops', 'app_ops', ?, 'ops-app', 'm_1', 'started')`,
        [acc.id],
      );

      // Prime overview cache
      const ov1 = (await (await app.request('/api/v1/overview', { headers: { Cookie: cookie } })).json()) as {
        cached: boolean;
        jobs: { pending: number };
        apps: { running: number };
      };
      expect(ov1.cached).toBe(false);
      expect(ov1.apps.running).toBe(1);

      // Enqueue a job directly and verify cached vs ?refresh=1
      await jobs.enqueue({
        jobType: 'account_sync',
        scopeKey: `account:${acc.id}`,
        payload: { accountId: acc.id },
      });
      const ovCached = (await (await app.request('/api/v1/overview', { headers: { Cookie: cookie } })).json()) as {
        cached: boolean;
        jobs: { pending: number };
      };
      expect(ovCached.cached).toBe(true);
      expect(ovCached.jobs.pending).toBe(0);

      const ovForce = (await (await app.request('/api/v1/overview?refresh=1', { headers: { Cookie: cookie } })).json()) as {
        cached: boolean;
        jobs: { pending: number };
      };
      expect(ovForce.cached).toBe(false);
      expect(ovForce.jobs.pending).toBe(1);

      // POST /api/v1/jobs/run must invalidate overview:summary cache
      await app.request('/api/v1/jobs/run', { method: 'POST', headers: { Cookie: cookie } });
      expect(await runtime.cache.get('overview:summary')).toBeNull();

      // Stopping the machine must immediately update apps_snapshot.running_machine_count and status
      const stopRes = await app.request('/api/v1/apps/ops-app/machines/m_1/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ accountId: acc.id, action: 'stop' }),
      });
      expect(stopRes.status).toBe(200);
      const updatedApp = await db.queryOne<{ status: string; running_machine_count: number; machine_count: number }>(
        'SELECT status, running_machine_count, machine_count FROM apps_snapshot WHERE app_name = ?',
        ['ops-app'],
      );
      expect(updatedApp).toEqual({ status: 'stopped', running_machine_count: 0, machine_count: 1 });

      // Enqueue pending jobs for account and org, then delete account and confirm cleanup
      await jobs.enqueue({
        jobType: 'account_sync',
        scopeKey: `account:${acc.id}`,
        payload: { accountId: acc.id },
      });
      await jobs.enqueue({
        jobType: 'billing_sync',
        scopeKey: 'billing:ops-org',
        payload: { accountId: acc.id, orgSlug: 'ops-org' },
      });

      const delAcc = await app.request(`/api/v1/accounts/${acc.id}`, {
        method: 'DELETE',
        headers: { Cookie: cookie },
      });
      expect(delAcc.status).toBe(200);

      expect(
        await db.query("SELECT id FROM jobs WHERE scope_key IN (?, 'billing:ops-org') AND status IN ('pending', 'retry_scheduled')", [
          `account:${acc.id}`,
        ]),
      ).toHaveLength(0);
      expect(await db.query('SELECT id FROM organizations WHERE fly_org_slug = ?', ['ops-org'])).toHaveLength(0);
    } finally {
      await db.close();
    }
  });
});
