import { describe, expect, it, vi } from 'vitest';
import { createCoreApp } from '../packages/core/src/index.js';
import { AccountService } from '../packages/core/src/accounts.js';
import { runMigrations } from '../packages/database/src/index.js';
import { BoundedMemoryCache, NodeSqliteProvider, createNodeCapabilities } from '../packages/runtime/node/src/index.js';
import { CloudflareAccountTransport } from '../packages/runtime/cloudflare/src/index.js';
import { CLOUDFLARE_DEFAULT_BUDGET, type RuntimeContext } from '../packages/shared/src/index.js';

describe('account sync progress', () => {
  it('resumes across instances and organizations without skipping volumes at the request limit', async () => {
    const db = new NodeSqliteProvider(':memory:');
    const outbound: string[] = [];
    const runtime: RuntimeContext = {
      db,
      cache: new BoundedMemoryCache(20, 1024 * 1024),
      capabilities: createNodeCapabilities({ version: 'test', gitCommit: 'test', buildTime: 'test', flyctlVersion: null }),
      budget: { ...CLOUDFLARE_DEFAULT_BUDGET, maxApiRequestsPerTask: 4 },
      masterEncryptionKey: 'account-progress-regression-test-key',
      sessionSecret: 'account-progress-regression-test-session',
      transport: {
        supportedProtocols: ['direct'],
        async testProxy() { return { ok: true, latencyMs: 0 }; },
        async request({ url }) {
          const parsed = new URL(url);
          outbound.push(parsed.pathname + parsed.search);
          const path = parsed.pathname.split('/');
          const body = parsed.pathname === '/v1/apps'
            ? { apps: (parsed.searchParams.get('org_slug') === 'first' ? ['app-b', 'app-a'] : ['app-c']).map((name) => ({ name })) }
            : parsed.pathname.endsWith('/volumes') ? [{ id: `volume-${path[3]}` }] : [];
          return { status: 200, statusText: 'OK', headers: {}, bodyText: JSON.stringify(body), latencyMs: 0 };
        },
      },
      getDiagnostics: async () => { throw new Error('not used'); },
    };
    try {
      await runMigrations(db);
      const accounts = new AccountService(runtime);
      const account = await accounts.createAccount({ name: 'Fly account', token: 'test-fly-token' });
      await accounts.upsertOrganizationForAccount(account.id, { slug: 'second', name: 'Second' });
      await accounts.upsertOrganizationForAccount(account.id, { slug: 'first', name: 'First' });
      const lastCompleted = new Date(Date.now() - 5000).toISOString();
      await db.execute('UPDATE accounts SET last_synced_at = ? WHERE id = ?', [lastCompleted, account.id]);

      const first = await createCoreApp(runtime).sync.syncAccount(account.id);
      expect(first).toMatchObject({ partial: true, appsSynced: 1, volumesSynced: 1, errors: [] });
      expect(await db.queryOne('SELECT last_synced_at FROM accounts')).toEqual({ last_synced_at: lastCompleted });
      expect(outbound.splice(0)).toEqual(['/v1/apps?org_slug=first', '/v1/apps/app-a/machines', '/v1/apps/app-a/volumes']);

      const { jobs } = createCoreApp(runtime);
      expect(await jobs.scheduleDueAccountSyncs()).toBe(1);
      expect(await jobs.scheduleDueAccountSyncs()).toBe(0);
      expect(await jobs.processBatch(1)).toMatchObject({ processed: 1 });
      expect(outbound.splice(0)).toEqual([
        '/v1/apps?org_slug=first', '/v1/apps/app-b/machines', '/v1/apps/app-b/volumes', '/v1/apps?org_slug=second',
      ]);

      const third = await createCoreApp(runtime).sync.syncAccount(account.id);
      expect(third).toMatchObject({ partial: false, appsSynced: 1, volumesSynced: 1, errors: [] });
      expect(outbound).toEqual(['/v1/apps?org_slug=second', '/v1/apps/app-c/machines', '/v1/apps/app-c/volumes']);
      expect(await db.query('SELECT app_name FROM volumes_snapshot ORDER BY app_name')).toEqual([
        { app_name: 'app-a' }, { app_name: 'app-b' }, { app_name: 'app-c' },
      ]);
      expect(await db.queryOne('SELECT last_synced_at FROM accounts')).toEqual({ last_synced_at: expect.any(String) });
    } finally {
      await db.close();
    }
  });

  it('reserves the DNS and fetch cost of each Worker redirect before starting it', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 307, headers: { Location: '/next' } }));
    vi.stubGlobal('fetch', fetch);
    const dnsResolver = vi.fn(async () => ['1.1.1.1']);
    try {
      const transport = new CloudflareAccountTransport({ dnsResolver });
      const calls: number[] = [];
      await expect(transport.request({
        url: 'https://api.example.com/start',
        reserveSubrequests: (count) => {
          calls.push(count);
          if (calls.length > 1) throw new Error('request limit reached');
        },
      })).rejects.toThrow('request limit reached');
      expect(calls).toEqual([3, 3]);
      expect(dnsResolver).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
