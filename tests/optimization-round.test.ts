import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProxyMatcher, matchesCidr, startStandaloneServer } from '../apps/standalone/src/index.js';
import {
  AccountService,
  BillingService,
  NotificationService,
  PersistentJobEngine,
  ResourceBudgetManager,
  ResourceSyncEngine,
  createCoreApp,
  isInQuietHours,
  isTrustedAuthRealm,
  resolveLatestImageDigest,
  selectEligibleMachines,
} from '../packages/core/src/index.js';
import { runMigrations } from '../packages/database/src/index.js';
import { CloudflareAccountTransport } from '../packages/runtime/cloudflare/src/index.js';
import {
  BoundedMemoryCache,
  NodeSqliteProvider,
  connectSocks5Tunnel,
  createNodeCapabilities,
} from '../packages/runtime/node/src/index.js';
import {
  assertSafeExternalUrl,
  assertSafeProxyHost,
  decryptSecret,
  encryptSecret,
  signHmacToken,
  verifyHmacToken,
  verifyPassword,
} from '../packages/security/src/index.js';
import { CLOUDFLARE_DEFAULT_BUDGET, DOCKER_DEFAULT_BUDGET, type AccountTransport, type RuntimeContext } from '../packages/shared/src/index.js';
import {
  apiRequest,
  buildApiUrl,
  clearApiCache,
  fetchAllApps,
  getCachedResponse,
} from '../web/src/lib/api.js';

const BOOTSTRAP_TOKEN = 'opt-round-bootstrap-token-32-chars-min';
const MASTER_KEY = 'opt-round-master-key-at-least-32-chars!';
const SESSION_SECRET = 'opt-round-session-secret-32-chars-min!';

function jsonInit(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

function makeRuntime(
  db: NodeSqliteProvider,
  transport: AccountTransport,
  overrides: Partial<RuntimeContext> = {},
): RuntimeContext {
  return {
    db,
    cache: new BoundedMemoryCache(64, 1024 * 1024),
    transport,
    capabilities: createNodeCapabilities({ version: 'test', gitCommit: 'test', buildTime: 'test', flyctlVersion: null }),
    budget: DOCKER_DEFAULT_BUDGET,
    masterEncryptionKey: MASTER_KEY,
    sessionSecret: SESSION_SECRET,
    bootstrapToken: BOOTSTRAP_TOKEN,
    getDiagnostics: async () => {
      throw new Error('unused');
    },
    ...overrides,
  };
}

describe('Optimization round regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    clearApiCache();
  });

  it('blocks octal, shortened IPv4, TEST-NET, and additional reserved IPv6 SSRF ranges', () => {
    for (const host of [
      '012.0.0.1',
      '0177.0.0.1',
      '127.1',
      '10.1',
      '0x7f.0.0.1',
      '192.0.2.10',
      '198.51.100.10',
      '203.0.113.10',
      '192.88.99.1',
      '2002:7f00:0001::',
      '2001::1',
      '2001:2::1',
      '2001:10::1',
      '2001:20::1',
      '::ffff:0:127.0.0.1',
      'fec0::1',
      '64:ff9b:1::1',
    ]) {
      expect(() => assertSafeProxyHost(host, 8080), `proxy host ${host}`).toThrow();
      expect(() => assertSafeExternalUrl(`http://${host.includes(':') ? `[${host}]` : host}/x`), `url host ${host}`).toThrow();
    }
    expect(() => assertSafeProxyHost('93.184.216.34', 8080)).not.toThrow();
  });

  it('caches derived CryptoKeys and rejects malformed or oversized PBKDF2 hashes safely', async () => {
    const isolatedMasterKey = `unique-aes-master-key-${Date.now()}-${Math.random()}`;
    const isolatedSessionKey = `unique-hmac-session-key-${Date.now()}-${Math.random()}`;
    const importSpy = vi.spyOn(crypto.subtle, 'importKey');
    const enc1 = await encryptSecret('alpha', isolatedMasterKey, 'v1');
    const enc2 = await encryptSecret('beta', isolatedMasterKey, 'v1');
    expect(await decryptSecret(enc1, isolatedMasterKey)).toBe('alpha');
    expect(await decryptSecret(enc2, isolatedMasterKey)).toBe('beta');
    const hkdfImports = importSpy.mock.calls.filter((call) => call[2] === 'HKDF');
    expect(hkdfImports).toHaveLength(1);

    const tok1 = await signHmacToken('s1', isolatedSessionKey);
    const tok2 = await signHmacToken('s2', isolatedSessionKey);
    expect(await verifyHmacToken(tok1, isolatedSessionKey)).toBe('s1');
    expect(await verifyHmacToken(tok2, isolatedSessionKey)).toBe('s2');
    const hmacImports = importSpy.mock.calls.filter((call) => typeof call[2] === 'object' && call[2] && 'name' in call[2] && call[2].name === 'HMAC');
    expect(hmacImports).toHaveLength(1);

    const deriveSpy = vi.spyOn(crypto.subtle, 'deriveBits');
    expect(await verifyPassword('pw', 'pbkdf2_sha256$9999999$AAAA$AAAA')).toBe(false);
    expect(await verifyPassword('pw', 'pbkdf2_sha256$100000$!!!$!!!')).toBe(false);
    expect(await verifyPassword('pw', `pbkdf2_sha256$100000$${'A'.repeat(24)}$${'A'.repeat(130)}`)).toBe(false);
    expect(await verifyPassword('pw', `pbkdf2_sha256$100000$${'A'.repeat(130)}$${'A'.repeat(44)}`)).toBe(false);
    expect(await verifyPassword('pw', `pbkdf2_sha256$100000$${Buffer.alloc(7, 1).toString('base64')}$${Buffer.alloc(32, 2).toString('base64')}`)).toBe(false);
    expect(await verifyPassword('pw', `pbkdf2_sha256$100000$${Buffer.alloc(16, 1).toString('base64')}$${Buffer.alloc(80, 2).toString('base64')}`)).toBe(false);
    expect(deriveSpy).not.toHaveBeenCalled();
  });

  it('strips Authorization for untrusted WWW-Authenticate realms and skips cache writes when writeCache=false', async () => {
    expect(isTrustedAuthRealm('registry-1.docker.io', new URL('https://auth.docker.io/token'))).toBe(true);
    expect(isTrustedAuthRealm('ghcr.io', new URL('https://ghcr.io/token'))).toBe(true);
    expect(isTrustedAuthRealm('ghcr.io', new URL('https://ghcr.io.attacker.example/token'))).toBe(false);
    expect(isTrustedAuthRealm('ghcr.io', new URL('http://ghcr.io/token'))).toBe(false);
    expect(isTrustedAuthRealm('ghcr.io', new URL('https://ghcr.io:8443/token'))).toBe(false);
    expect(isTrustedAuthRealm('registry-1.docker.io', new URL('https://auth.docker.io:8443/token'))).toBe(false);
    expect(isTrustedAuthRealm('us.gcr.io', new URL('https://gcr.io/v2/token'))).toBe(true);
    expect(isTrustedAuthRealm('eu.gcr.io', new URL('https://oauth2.googleapis.com/token'))).toBe(true);
    expect(isTrustedAuthRealm('us.gcr.io', new URL('https://gcr.io:8443/v2/token'))).toBe(false);

    const capturedAuthHeaders: Array<string | undefined> = [];
    const transport: AccountTransport = {
      supportedProtocols: ['direct'],
      async request(req) {
        capturedAuthHeaders.push(req.headers?.Authorization);
        if (req.url.includes('/v2/')) {
          return {
            status: 401,
            statusText: 'Unauthorized',
            headers: {
              'www-authenticate': 'Bearer realm="https://untrusted.example/token",service="svc",scope="repo:pull"',
            },
            bodyText: '',
            latencyMs: 1,
          };
        }
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({ token: 'anon-tok' }),
          latencyMs: 1,
        };
      },
    };
    await expect(
      resolveLatestImageDigest({
        image: 'ghcr.io/org/app:latest',
        transport,
        registryCredentials: { username: 'u', password: 'secret-password' },
      }),
    ).rejects.toThrow();
    expect(capturedAuthHeaders[1]).toBeUndefined();

    const cache = new BoundedMemoryCache(16, 1024 * 1024);
    const setSpy = vi.spyOn(cache, 'set');
    const digest = `sha256:${'b'.repeat(64)}`;
    await resolveLatestImageDigest({
      image: 'ghcr.io/org/app:latest',
      transport: {
        supportedProtocols: ['direct'],
        async request() {
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'docker-content-digest': digest },
            bodyText: '',
            latencyMs: 1,
          };
        },
      },
      cache,
      bypassCache: true,
      writeCache: false,
    });
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('hardens CSRF (Origin: null, Sec-Fetch-Site, logout) and rate-limits uninitialized setup only', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-29T12:00:00Z'));
    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    try {
      const { app } = createCoreApp(makeRuntime(db, { supportedProtocols: ['direct'], async request() { throw new Error('unused'); } }));

      for (let i = 0; i < 16; i++) {
        const res = await app.request('/api/v1/auth/setup', jsonInit({ username: 'admin', password: 'ValidPassword!', bootstrapToken: 'wrong' }));
        expect(res.status).toBe(i === 15 ? 429 : 403);
      }

      await db.execute('DELETE FROM login_rate_limits');
      const setup = await app.request('/api/v1/auth/setup', jsonInit({ username: 'admin', password: 'ValidPassword!', bootstrapToken: BOOTSTRAP_TOKEN }));
      expect(setup.status).toBe(201);
      const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;

      // Initialized setup should return 409 without incrementing setup rate limits
      const beforeRows = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM login_rate_limits');
      const repeat = await app.request('/api/v1/auth/setup', jsonInit({ username: 'admin2', password: 'ValidPassword!', bootstrapToken: BOOTSTRAP_TOKEN }));
      expect(repeat.status).toBe(409);
      const afterRows = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM login_rate_limits');
      expect(afterRows?.cnt).toBe(beforeRows?.cnt);

      // Origin: null, Sec-Fetch-Site: cross-site/same-site, malformed Referer, and cross-origin logout (with or without cookie) must be rejected
      expect((await app.request('/api/v1/accounts', jsonInit({ name: 'a', token: 't' }, { Cookie: cookie, Origin: 'null', Host: 'app.test' }))).status).toBe(403);
      expect((await app.request('/api/v1/accounts', jsonInit({ name: 'a', token: 't' }, { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site', Host: 'app.test' }))).status).toBe(403);
      expect((await app.request('/api/v1/accounts', jsonInit({ name: 'a', token: 't' }, { Cookie: cookie, 'Sec-Fetch-Site': 'same-site', Host: 'app.test' }))).status).toBe(403);
      expect((await app.request('/api/v1/auth/logout', { method: 'POST', headers: { Cookie: cookie, Origin: 'https://evil.test', Host: 'app.test' } })).status).toBe(403);
      const cookielessLogout = await app.request('/api/v1/auth/logout', {
        method: 'POST',
        headers: { Origin: 'https://evil.test', 'Sec-Fetch-Site': 'cross-site', Host: 'app.test' },
      });
      expect(cookielessLogout.status).toBe(403);
      expect(cookielessLogout.headers.get('set-cookie')).toBeNull();
      const missingHostLogout = await app.request('/api/v1/auth/logout', {
        method: 'POST',
        headers: { Origin: 'https://evil.test' },
      });
      expect(missingHostLogout.status).toBe(403);
      expect(missingHostLogout.headers.get('set-cookie')).toBeNull();
      expect((await app.request('/api/v1/accounts', jsonInit({ name: 'a', token: 't' }, { Cookie: cookie, Referer: 'not-a-url', Host: 'app.test' }))).status).toBe(403);
    } finally {
      await db.close();
    }
  });

  it('throttles api_tokens last_used_at writes to at most once per 5 minutes', async () => {
    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    try {
      const { app } = createCoreApp(makeRuntime(db, { supportedProtocols: ['direct'], async request() { throw new Error('unused'); } }));
      const setup = await app.request('/api/v1/auth/setup', jsonInit({ username: 'admin', password: 'ValidPassword!', bootstrapToken: BOOTSTRAP_TOKEN }));
      const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
      const tokRes = await app.request('/api/v1/auth/tokens', jsonInit({ name: 'ci', scopes: ['read'] }, { Cookie: cookie }));
      const { rawToken } = (await tokRes.json()) as { rawToken: string };

      const execSpy = vi.spyOn(db, 'execute');
      expect((await app.request('/api/v1/system/capabilities', { headers: { Authorization: `Bearer ${rawToken}` } })).status).toBe(200);
      expect((await app.request('/api/v1/system/capabilities', { headers: { Authorization: `Bearer ${rawToken}` } })).status).toBe(200);
      const updates = execSpy.mock.calls.filter(([sql]) => sql.includes('UPDATE api_tokens SET last_used_at'));
      expect(updates).toHaveLength(1);
    } finally {
      await db.close();
    }
  });

  it('validates PromQL appName, fixes CPU formula without *100, and records distinct memMax', async () => {
    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    try {
      const queries: string[] = [];
      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request(req) {
          const url = new URL(req.url);
          const q = url.searchParams.get('query') ?? '';
          queries.push(q);
          let val = '10';
          if (q.startsWith('avg by (app) (fly_instance_memory')) val = '100';
          if (q.startsWith('max by (app) (fly_instance_memory')) val = '250';
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            latencyMs: 1,
            bodyText: JSON.stringify({
              status: 'success',
              data: {
                resultType: url.pathname.endsWith('query_range') ? 'matrix' : 'vector',
                result: [{ metric: { app: 'demo-app', region: 'iad' }, value: [1, val], values: [[1, val]] }],
              },
            }),
          };
        },
      };
      const { app, monitoring } = createCoreApp(makeRuntime(db, transport));
      const setup = await app.request('/api/v1/auth/setup', jsonInit({ username: 'admin', password: 'ValidPassword!', bootstrapToken: BOOTSTRAP_TOKEN }));
      const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
      const accRes = await app.request('/api/v1/accounts', jsonInit({ name: 'acc', token: 'tok', orgSlug: 'demo-org' }, { Cookie: cookie }));
      const { id: accountId } = (await accRes.json()) as { id: string };

      const badRes = await app.request(
        `/api/v1/monitoring/query?accountId=${encodeURIComponent(accountId)}&orgSlug=demo-org&appName=${encodeURIComponent('demo"\\app')}&metric=cpu`,
        { headers: { Cookie: cookie } },
      );
      expect(badRes.status).toBe(400);

      await monitoring.queryAppMetrics({ accountId, orgSlug: 'demo-org', appName: 'demo-app', window: '1h', metric: 'cpu' });
      expect(queries[0]).toContain('clamp_min');
      expect(queries[0]).toContain('on (instance, region)');
      expect(queries[0]).not.toContain('* 100');

      await monitoring.syncOrganizationMetrics(accountId, 'demo-org', 15);
      const row = await db.queryOne<{ memory_avg_mb: number; memory_max_mb: number }>(
        'SELECT memory_avg_mb, memory_max_mb FROM metrics_aggregates WHERE app_name = ?',
        ['demo-app'],
      );
      expect(row).toEqual({ memory_avg_mb: 100, memory_max_mb: 250 });
    } finally {
      await db.close();
    }
  });

  it('filters destroyed machines, updates machines_snapshot on explicit deploy, and waits when waitForSettled=true', async () => {
    expect(
      selectEligibleMachines([
        { id: 'm2', state: 'started' },
        { id: 'm0', state: 'destroyed' },
        { id: 'm3', state: 'destroying' },
        { id: 'm1', state: 'stopped' },
      ]).map((m) => m.id),
    ).toEqual(['m1', 'm2']);

    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    try {
      const calls: string[] = [];
      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request(req) {
          const path = new URL(req.url).pathname;
          calls.push(`${req.method ?? 'GET'} ${path}`);
          if (path === '/v1/apps/my-app/machines' && (req.method ?? 'GET') === 'GET') {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              latencyMs: 1,
              bodyText: JSON.stringify([
                { id: 'm2', region: 'iad', state: 'started', config: { image: 'ghcr.io/o/a:v1' } },
                { id: 'm-gone', region: 'iad', state: 'destroyed', config: { image: 'ghcr.io/o/a:v0' } },
                { id: 'm1', region: 'iad', state: 'started', config: { image: 'ghcr.io/o/a:v1' } },
              ]),
            };
          }
          if (path.endsWith('/lease') && req.method === 'POST') {
            return { status: 200, statusText: 'OK', headers: {}, latencyMs: 1, bodyText: JSON.stringify({ status: 'ok', data: { nonce: 'n1' } }) };
          }
          if (path.endsWith('/wait')) {
            return { status: 200, statusText: 'OK', headers: {}, latencyMs: 1, bodyText: JSON.stringify({ ok: true }) };
          }
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            latencyMs: 1,
            bodyText: JSON.stringify({ id: path.split('/').pop(), instance_id: 'inst-new' }),
          };
        },
      };
      const { app } = createCoreApp(makeRuntime(db, transport));
      const setup = await app.request('/api/v1/auth/setup', jsonInit({ username: 'admin', password: 'ValidPassword!', bootstrapToken: BOOTSTRAP_TOKEN }));
      const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
      const accRes = await app.request('/api/v1/accounts', jsonInit({ name: 'acc', token: 'tok', orgSlug: 'org1' }, { Cookie: cookie }));
      const { id: accountId } = (await accRes.json()) as { id: string };
      const org = await db.queryOne<{ id: string }>('SELECT id FROM organizations WHERE fly_org_slug = ?', ['org1']);
      await db.execute(
        `INSERT INTO apps_snapshot (id, account_id, organization_id, org_slug, app_name, status) VALUES ('snap1', ?, ?, 'org1', 'my-app', 'running')`,
        [accountId, org!.id],
      );
      for (const mId of ['m1', 'm2']) {
        await db.execute(
          `INSERT INTO machines_snapshot (id, app_snapshot_id, account_id, app_name, machine_id, state, image_ref) VALUES (?, 'snap1', ?, 'my-app', ?, 'started', 'ghcr.io/o/a:v1')`,
          [`ms-${mId}`, accountId, mId],
        );
      }

      const targetImage = `ghcr.io/o/a:v2@sha256:${'c'.repeat(64)}`;
      const res = await app.request(
        '/api/v1/apps/my-app/deployments',
        jsonInit({ accountId, deployType: 'image', image: targetImage, waitForSettled: true }, { Cookie: cookie }),
      );
      expect(res.status).toBe(201);
      expect(calls.some((c) => c.includes('m-gone'))).toBe(false);
      expect(calls.some((c) => c.includes('/machines/m1/wait'))).toBe(true);
      expect(calls.some((c) => c.includes('/machines/m2/wait'))).toBe(true);
      const rows = await db.query<{ machine_id: string; image_ref: string }>(
        'SELECT machine_id, image_ref FROM machines_snapshot WHERE app_name = ? ORDER BY machine_id',
        ['my-app'],
      );
      expect(rows).toEqual([
        { machine_id: 'm1', image_ref: targetImage },
        { machine_id: 'm2', image_ref: targetImage },
      ]);

      // Single-machine deployment with waitForSettled=true must still wait for that machine
      calls.length = 0;
      const singleDb = new NodeSqliteProvider(':memory:');
      await runMigrations(singleDb);
      try {
        const singleCalls: string[] = [];
        const singleTransport: AccountTransport = {
          supportedProtocols: ['direct'],
          async request(req) {
            const path = new URL(req.url).pathname;
            singleCalls.push(`${req.method ?? 'GET'} ${path}`);
            if (path === '/v1/apps/solo-app/machines' && (req.method ?? 'GET') === 'GET') {
              return {
                status: 200,
                statusText: 'OK',
                headers: {},
                latencyMs: 1,
                bodyText: JSON.stringify([
                  { id: 'm-solo', region: 'iad', state: 'started', config: { image: 'ghcr.io/o/a:v1' } },
                ]),
              };
            }
            if (path.endsWith('/lease') && req.method === 'POST') {
              return { status: 200, statusText: 'OK', headers: {}, latencyMs: 1, bodyText: JSON.stringify({ status: 'ok', data: { nonce: 'n1' } }) };
            }
            if (path.endsWith('/wait')) {
              return { status: 200, statusText: 'OK', headers: {}, latencyMs: 1, bodyText: JSON.stringify({ ok: true }) };
            }
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              latencyMs: 1,
              bodyText: JSON.stringify({ id: path.split('/').pop(), instance_id: 'inst-solo' }),
            };
          },
        };
        const singleBundle = createCoreApp(makeRuntime(singleDb, singleTransport));
        const sSetup = await singleBundle.app.request('/api/v1/auth/setup', jsonInit({ username: 'admin', password: 'ValidPassword!', bootstrapToken: BOOTSTRAP_TOKEN }));
        const sCookie = sSetup.headers.get('set-cookie')!.split(';')[0]!;
        const sAcc = await singleBundle.app.request('/api/v1/accounts', jsonInit({ name: 'acc', token: 'tok', orgSlug: 'org1' }, { Cookie: sCookie }));
        const { id: sAccountId } = (await sAcc.json()) as { id: string };
        const sOrg = await singleDb.queryOne<{ id: string }>('SELECT id FROM organizations WHERE fly_org_slug = ?', ['org1']);
        await singleDb.execute(
          `INSERT INTO apps_snapshot (id, account_id, organization_id, org_slug, app_name, status) VALUES ('snap-s', ?, ?, 'org1', 'solo-app', 'running')`,
          [sAccountId, sOrg!.id],
        );
        const sRes = await singleBundle.app.request(
          '/api/v1/apps/solo-app/deployments',
          jsonInit({ accountId: sAccountId, deployType: 'image', image: targetImage, waitForSettled: true }, { Cookie: sCookie }),
        );
        expect(sRes.status).toBe(201);
        expect(singleCalls.some((c) => c.includes('/machines/m-solo/wait'))).toBe(true);
      } finally {
        await singleDb.close();
      }
    } finally {
      await db.close();
    }
  });

  it('prevents head-of-line blocking when the highest-priority job scope is already running', async () => {
    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    try {
      const runtime = makeRuntime(db, { supportedProtocols: ['direct'], async request() { throw new Error('unused'); } });
      const budget = new ResourceBudgetManager(runtime.budget, { db, runtimeMode: 'docker' });
      const accounts = new AccountService(runtime);
      const sync = new ResourceSyncEngine(runtime, accounts, budget);
      const jobs = new PersistentJobEngine(runtime, sync, new BillingService(runtime, accounts, budget), budget, undefined, undefined, {
        leaseRenewIntervalMs: 0,
      });

      const futureLease = new Date(Date.now() + 60_000).toISOString();
      await db.execute(
        `INSERT INTO jobs (id, job_type, scope_key, priority, status, lease_owner, lease_expires_at)
         VALUES ('active1', 'account_sync', 'account:busy', 10, 'running', 'owner1', ?)`,
        [futureLease],
      );
      const blocked = await jobs.enqueue({ jobType: 'account_sync', scopeKey: 'account:busy', priority: 1 });
      const free = await jobs.enqueue({ jobType: 'retention_cleanup', scopeKey: 'system:retention', priority: 90 });

      await expect(jobs.processBatch(1)).resolves.toMatchObject({ processed: 1 });
      expect(await db.queryOne('SELECT status FROM jobs WHERE id = ?', [blocked.id])).toEqual({ status: 'pending' });
      expect(await db.queryOne('SELECT status FROM jobs WHERE id = ?', [free.id])).toEqual({ status: 'succeeded' });
    } finally {
      await db.close();
    }
  });

  it('evaluates quiet hours, rejects unsupported email/rules/protection modes, normalizes billing period, and fires budget threshold alerts', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-29T12:00:00Z'));
    expect(isInQuietHours({ start: '23:00', end: '07:00', tz: 'UTC' }, new Date('2026-12-29T01:30:00Z'))).toBe(true);
    expect(isInQuietHours({ start: '23:00', end: '07:00', tz: 'UTC' }, new Date('2026-12-29T12:00:00Z'))).toBe(false);
    expect(isInQuietHours({ start: '09:00', end: '17:00', tz: 'UTC' }, new Date('2026-12-29T10:00:00Z'))).toBe(true);
    expect(isInQuietHours({ start: 'bad', end: '17:00', tz: 'UTC' }, new Date('2026-12-29T10:00:00Z'))).toBe(false);

    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    try {
      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request(req) {
          const url = new URL(req.url);
          if (url.pathname.endsWith('/billing')) {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              latencyMs: 1,
              bodyText: JSON.stringify({
                organization: 'org1',
                billed_by_parent: false,
                plan: 'Developer Plan',
                credits: [],
                period: { start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z', usage_cents: 850, credit_used_cents: 0, total_cents: 850 },
                spend_alert_available: false,
                spend_alert: null,
                unavailable: [],
              }),
            };
          }
          return { status: 200, statusText: 'OK', headers: {}, latencyMs: 1, bodyText: JSON.stringify({ usage: [] }) };
        },
      };
      const runtime = makeRuntime(db, transport);
      const { app, billing, notifications } = createCoreApp(runtime);
      const setup = await app.request('/api/v1/auth/setup', jsonInit({ username: 'admin', password: 'ValidPassword!', bootstrapToken: BOOTSTRAP_TOKEN }));
      const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;

      expect((await app.request('/api/v1/automation/rules', jsonInit({ name: 'r', ruleType: 'auto_recover' }, { Cookie: cookie }))).status).toBe(422);
      expect((await app.request('/api/v1/billing/budgets', jsonInit({ name: 'b', scopeType: 'organization', scopeId: 'org1', monthlyLimitCents: 1000, protectionMode: 'stop_app' }, { Cookie: cookie }))).status).toBe(422);
      expect((await notifications.createChannel({ name: 'mail', channelType: 'email', config: {} }).catch((e) => e)).statusCode).toBe(422);

      const accRes = await app.request('/api/v1/accounts', jsonInit({ name: 'acc', token: 'tok', orgSlug: 'org1' }, { Cookie: cookie }));
      const { id: accountId } = (await accRes.json()) as { id: string };
      expect((await app.request('/api/v1/billing/budgets', jsonInit({ name: 'Monthly', scopeType: 'organization', scopeId: 'org1', monthlyLimitCents: 1000, alertThresholds: [60, 80, 90] }, { Cookie: cookie }))).status).toBe(201);

      await billing.syncOrganizationBilling(accountId, 'org1');
      const snap = await db.queryOne<{ period_start: string }>('SELECT period_start FROM billing_snapshots WHERE org_slug = ?', ['org1']);
      expect(snap?.period_start).toBe('2026-12-01T00:00:00.000Z');
      expect(await db.query('SELECT id FROM notification_logs WHERE event_type = ?', ['billing.budget_threshold'])).toHaveLength(1);

      // Re-sync in same period at same usage should not duplicate alert
      await billing.syncOrganizationBilling(accountId, 'org1');
      expect(await db.query('SELECT id FROM notification_logs WHERE event_type = ?', ['billing.budget_threshold'])).toHaveLength(1);

      // Quiet hours suppress warning (and do not mark budget threshold triggered), while critical passes
      await notifications.createChannel({
        name: 'quiet-in-app',
        channelType: 'in_app',
        config: {},
        quietHours: { start: '00:00', end: '23:59', tz: 'UTC' },
      });
      const warnDispatch = await notifications.dispatch({ eventType: 'test.warn', severity: 'warning', title: 'w', body: 'b' });
      const critDispatch = await notifications.dispatch({ eventType: 'test.crit', severity: 'critical', title: 'c', body: 'b' });
      expect(warnDispatch.sent).toBe(0);
      expect(warnDispatch.suppressed).toBeGreaterThanOrEqual(1);
      expect(critDispatch.sent).toBe(1);

      // /api/v1/notifications/test explicitly bypasses quiet hours
      const testNotifyRes = await app.request('/api/v1/notifications/test', jsonInit({}, { Cookie: cookie }));
      expect(testNotifyRes.status).toBe(200);
      const testNotifyJson = (await testNotifyRes.json()) as { sent: number; suppressed: number };
      expect(testNotifyJson.sent).toBe(1);
      expect(testNotifyJson.suppressed).toBe(0);

      // Budget alert at 80% (warning) is suppressed during quiet hours and NOT persisted in triggered_thresholds
      const quietOrg = await new AccountService(runtime).upsertOrganizationForAccount(accountId, { slug: 'org-quiet', name: 'Quiet Org' });
      expect(quietOrg).toBeTruthy();
      const quietBudgetRes = await app.request(
        '/api/v1/billing/budgets',
        jsonInit({ name: 'QuietMonthly', scopeType: 'organization', scopeId: 'org-quiet', monthlyLimitCents: 1000, alertThresholds: [80, 90] }, { Cookie: cookie }),
      );
      expect(quietBudgetRes.status).toBe(201);
      const { id: quietBudgetId } = (await quietBudgetRes.json()) as { id: string };

      const prevFetch = transport.request;
      let quietUsage = 800;
      transport.request = async (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/billing')) {
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            latencyMs: 1,
            bodyText: JSON.stringify({
              organization: 'org-quiet',
              billed_by_parent: false,
              plan: 'Developer Plan',
              credits: [],
              period: { start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z', usage_cents: quietUsage, credit_used_cents: 0, total_cents: quietUsage },
              spend_alert_available: false,
              spend_alert: null,
              unavailable: [],
            }),
          };
        }
        return prevFetch(req);
      };

      await billing.syncOrganizationBilling(accountId, 'org-quiet');
      const afterWarn = await db.queryOne<{ triggered_thresholds: string }>(
        'SELECT triggered_thresholds FROM budgets WHERE id = ?',
        [quietBudgetId],
      );
      expect(JSON.parse(afterWarn!.triggered_thresholds)).toEqual([]);

      // Escalating to 90% (critical) fires even during quiet hours and marks triggered_thresholds
      quietUsage = 900;
      await billing.syncOrganizationBilling(accountId, 'org-quiet');
      const afterCrit = await db.queryOne<{ triggered_thresholds: string }>(
        'SELECT triggered_thresholds FROM budgets WHERE id = ?',
        [quietBudgetId],
      );
      expect(JSON.parse(afterCrit!.triggered_thresholds)).toEqual([80, 90]);

      // Concurrent billing syncs must claim the budget threshold atomically so the webhook fires once
      await new AccountService(runtime).upsertOrganizationForAccount(accountId, { slug: 'org-race', name: 'Race Org' });
      await app.request(
        '/api/v1/billing/budgets',
        jsonInit({ name: 'RaceMonthly', scopeType: 'organization', scopeId: 'org-race', monthlyLimitCents: 1000, alertThresholds: [90] }, { Cookie: cookie }),
      );
      await notifications.createChannel({
        name: 'race-hook',
        channelType: 'webhook',
        config: { webhookUrl: 'https://hooks.example.com/budget-race' },
        eventTypes: ['billing.budget_threshold'],
      });
      let raceWebhookCalls = 0;
      const racePrevFetch = transport.request;
      transport.request = async (req) => {
        const url = new URL(req.url);
        if (url.hostname === 'hooks.example.com') {
          raceWebhookCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 40));
          return { status: 200, statusText: 'OK', headers: {}, latencyMs: 40, bodyText: 'ok' };
        }
        if (url.pathname.endsWith('/billing')) {
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            latencyMs: 1,
            bodyText: JSON.stringify({
              organization: 'org-race',
              billed_by_parent: false,
              plan: 'Developer Plan',
              credits: [],
              period: { start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z', usage_cents: 950, credit_used_cents: 0, total_cents: 950 },
              spend_alert_available: false,
              spend_alert: null,
              unavailable: [],
            }),
          };
        }
        return racePrevFetch(req);
      };
      await Promise.all([
        billing.syncOrganizationBilling(accountId, 'org-race'),
        billing.syncOrganizationBilling(accountId, 'org-race'),
      ]);
      expect(raceWebhookCalls).toBe(1);

      // Orphan org cleanup clears billing_attempt:*
      const org2 = await new AccountService(runtime).upsertOrganizationForAccount(accountId, { slug: 'orphan-org', name: 'Orphan' });
      await db.execute("INSERT INTO system_settings (key, value_json) VALUES (?, '\"2026-12-01\"')", [`billing_attempt:${org2}`]);
      await new AccountService(runtime).deleteAccount(accountId);
      expect(await db.queryOne('SELECT key FROM system_settings WHERE key = ?', [`billing_attempt:${org2}`])).toBeNull();
    } finally {
      await db.close();
    }
  });

  it('exempts registry.fly.io from DoH, validates SOCKS5 hostname length, and enforces Standalone TRUST_PROXY + CSP/ETag', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const reserved: number[] = [];
    await new CloudflareAccountTransport().request({
      url: 'https://registry.fly.io/v2/app/manifests/latest',
      reserveSubrequests: (n) => reserved.push(n),
    });
    expect(reserved).toEqual([1]);
    vi.unstubAllGlobals();

    // SOCKS5 rejects >255 byte hostname and credentials with 400 BEFORE opening a socket
    await expect(
      connectSocks5Tunnel(
        { id: 'p', name: 'p', protocol: 'socks5', host: '127.0.0.1', port: 1, timeoutMs: 1000 },
        { address: '127.0.0.1', family: 4 },
        `${'a'.repeat(260)}.example.com`,
        443,
        1000,
      ),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/255 bytes/i) });
    await expect(
      connectSocks5Tunnel(
        { id: 'p', name: 'p', protocol: 'socks5', host: '127.0.0.1', port: 1, username: 'u'.repeat(256), password: 'ok', timeoutMs: 1000 },
        { address: '127.0.0.1', family: 4 },
        'example.com',
        443,
        1000,
      ),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/255 bytes/i) });

    const staticDir = await mkdtemp(join(tmpdir(), 'fm-static-'));
    await writeFile(join(staticDir, 'index.html'), '<!doctype html><script src="/theme-init.js"></script>');
    const server = await startStandaloneServer({
      dbPath: ':memory:',
      port: 0,
      host: '127.0.0.1',
      staticDir,
      masterEncryptionKey: MASTER_KEY,
      sessionSecret: SESSION_SECRET,
      bootstrapToken: BOOTSTRAP_TOKEN,
      enableScheduler: false,
      trustProxy: true,
    });
    const waitListening = async (srv: typeof server.server): Promise<number> => {
      if (srv.listening) {
        return (srv.address() as { port: number }).port;
      }
      await new Promise<void>((resolve, reject) => {
        srv.once('listening', resolve);
        srv.once('error', reject);
      });
      return (srv.address() as { port: number }).port;
    };

    try {
      const htmlRes = await server.app.request('/');
      expect(htmlRes.status).toBe(200);
      const csp = htmlRes.headers.get('content-security-policy') ?? '';
      expect(csp).toMatch(/script-src 'self'(?:;|$)/);
      const etag = htmlRes.headers.get('etag');
      expect(etag).toBeTruthy();
      const notModified = await server.app.request('/', { headers: { 'If-None-Match': etag! } });
      expect(notModified.status).toBe(304);
      const strongEtag = etag!.replace(/^W\//, '');
      expect((await server.app.request('/', { headers: { 'If-None-Match': strongEtag } })).status).toBe(304);
      expect((await server.app.request('/', { headers: { 'If-None-Match': '*' } })).status).toBe(304);

      // End-to-end TRUST_PROXY check via real HTTP listener
      const port = await waitListening(server.server);
      const trustedRes = await fetch(`http://127.0.0.1:${port}/api/v1/auth/setup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connection': 'close',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-For': '203.0.113.42',
        },
        body: JSON.stringify({ username: 'admin', password: 'ValidPassword!', bootstrapToken: BOOTSTRAP_TOKEN }),
      });
      expect(trustedRes.status).toBe(201);
      expect(trustedRes.headers.get('set-cookie') ?? '').toContain('Secure');

      const loginRes = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connection': 'close',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-For': '203.0.113.42',
        },
        body: JSON.stringify({ username: 'admin', password: 'ValidPassword!' }),
      });
      expect(loginRes.status).toBe(200);
      expect(loginRes.headers.get('set-cookie') ?? '').toContain('Secure');
      const session = await server.runtime.db.queryOne<{ ip_address: string | null }>(
        'SELECT ip_address FROM sessions ORDER BY created_at DESC LIMIT 1',
      );
      const audit = await server.runtime.db.queryOne<{ ip_address: string | null }>(
        "SELECT ip_address FROM audit_logs WHERE action = 'auth.login' ORDER BY created_at DESC LIMIT 1",
      );
      expect(session?.ip_address).toBe('203.0.113.42');
      expect(audit?.ip_address).toBe('203.0.113.42');
    } finally {
      await server.shutdown();
      await rm(staticDir, { recursive: true, force: true });
    }

    const untrustedStaticDir = await mkdtemp(join(tmpdir(), 'fm-static-u-'));
    const untrustedServer = await startStandaloneServer({
      dbPath: ':memory:',
      port: 0,
      host: '127.0.0.1',
      staticDir: untrustedStaticDir,
      masterEncryptionKey: MASTER_KEY,
      sessionSecret: SESSION_SECRET,
      bootstrapToken: BOOTSTRAP_TOKEN,
      enableScheduler: false,
      trustProxy: false,
    });
    try {
      const port = await waitListening(untrustedServer.server);
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/auth/setup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connection': 'close',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-For': '203.0.113.42',
        },
        body: JSON.stringify({ username: 'admin', password: 'ValidPassword!', bootstrapToken: BOOTSTRAP_TOKEN }),
      });
      expect(res.status).toBe(201);
      expect(res.headers.get('set-cookie') ?? '').not.toContain('Secure');

      const loginRes = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connection': 'close',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-For': '203.0.113.42',
        },
        body: JSON.stringify({ username: 'admin', password: 'ValidPassword!' }),
      });
      expect(loginRes.status).toBe(200);
      expect(loginRes.headers.get('set-cookie') ?? '').not.toContain('Secure');
      const session = await untrustedServer.runtime.db.queryOne<{ ip_address: string | null }>(
        'SELECT ip_address FROM sessions ORDER BY created_at DESC LIMIT 1',
      );
      const audit = await untrustedServer.runtime.db.queryOne<{ ip_address: string | null }>(
        "SELECT ip_address FROM audit_logs WHERE action = 'auth.login' ORDER BY created_at DESC LIMIT 1",
      );
      expect(session?.ip_address).toBe('127.0.0.1');
      expect(audit?.ip_address).toBe('127.0.0.1');
    } finally {
      await untrustedServer.shutdown();
      await rm(untrustedStaticDir, { recursive: true, force: true });
    }
  });

  it('builds canonical API URLs, matches cache prefixes on boundaries, and honors explicit POST cache invalidation', async () => {
    expect(buildApiUrl('/api/v1/apps', { q: '', pageSize: 100, accountId: undefined, page: 1 })).toBe(
      '/api/v1/apps?page=1&pageSize=100',
    );

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await apiRequest('/api/v1/apps?pageSize=100');
    await apiRequest('/api/v1/apps-other');
    clearApiCache('/api/v1/apps');
    expect(getCachedResponse('/api/v1/apps?pageSize=100')).toBeNull();
    expect(getCachedResponse('/api/v1/apps-other')).toEqual({ ok: true });

    await apiRequest('/api/v1/explorer/execute', { method: 'POST', body: {}, invalidate: 'none' });
    expect(getCachedResponse('/api/v1/apps-other')).toEqual({ ok: true });

    await apiRequest('/api/v1/notifications/logs');
    await apiRequest('/api/v1/notifications/test', { method: 'POST', body: {}, invalidate: ['/api/v1/notifications'] });
    expect(getCachedResponse('/api/v1/notifications/logs')).toBeNull();
    expect(getCachedResponse('/api/v1/apps-other')).toEqual({ ok: true });

    await apiRequest('/api/v1/explorer/execute', { method: 'POST', body: { allowWrite: true } });
    expect(getCachedResponse('/api/v1/apps-other')).toBeNull();
  });

  it('invalidates overview:summary when an account recovers from error to active with no snapshot writes', async () => {
    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    try {
      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request(req) {
          const url = new URL(req.url);
          if (url.pathname === '/v1/apps') {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              latencyMs: 1,
              bodyText: JSON.stringify({ total_apps: 0, apps: [] }),
            };
          }
          throw new Error(`Unexpected request: ${req.url}`);
        },
      };
      const runtime = makeRuntime(db, transport);
      const accounts = new AccountService(runtime);
      const { id: accountId } = await accounts.createAccount({ name: 'acc', token: 'tok', orgSlug: 'org1' });
      await db.execute("UPDATE accounts SET status = 'error', last_error = 'temporary failure' WHERE id = ?", [accountId]);
      await runtime.cache.set('overview:summary', { stale: true }, 60);

      const budget = new ResourceBudgetManager(runtime.budget, { db, runtimeMode: 'docker' });
      const sync = new ResourceSyncEngine(runtime, accounts, budget);
      await sync.syncAccount(accountId);

      const acc = await db.queryOne<{ status: string; last_error: string | null }>(
        'SELECT status, last_error FROM accounts WHERE id = ?',
        [accountId],
      );
      expect(acc).toEqual({ status: 'active', last_error: null });
      expect(await runtime.cache.get('overview:summary')).toBeNull();
    } finally {
      await db.close();
    }
  });

  it('re-fetches multi-arch platform digests when needed and isolates runDigestCache across accounts', async () => {
    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    try {
      const indexDigest = `sha256:${'1'.repeat(64)}`;
      const platformDigest = `sha256:${'2'.repeat(64)}`;
      const indexType = 'application/vnd.oci.image.index.v1+json';
      const indexBody = JSON.stringify({
        mediaType: indexType,
        manifests: [{ digest: platformDigest, platform: { os: 'linux', architecture: 'amd64' } }],
      });

      const manifestRequests: Array<{ method: string; auth: string | undefined }> = [];
      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request(req) {
          const url = new URL(req.url);
          if (url.hostname === 'api.machines.dev') {
            return {
              status: 404,
              statusText: 'Not Found',
              headers: {},
              latencyMs: 1,
              bodyText: '{}',
            };
          }
          if (url.hostname === 'ghcr.io') {
            const method = req.method ?? 'GET';
            manifestRequests.push({ method, auth: req.headers?.Authorization });
            return {
              status: 200,
              statusText: 'OK',
              headers: {
                'content-type': indexType,
                'docker-content-digest': indexDigest,
              },
              latencyMs: 1,
              bodyText: method === 'GET' ? indexBody : '',
            };
          }
          throw new Error(`Unexpected request: ${req.url}`);
        },
      };

      const runtime = makeRuntime(db, transport);
      const { imageUpdate } = createCoreApp(runtime);
      const accounts = new AccountService(runtime);
      const acc1 = await accounts.createAccount({ name: 'acc1', token: 'tok1', orgSlug: 'org1' });
      const acc2 = await accounts.createAccount({ name: 'acc2', token: 'tok2', orgSlug: 'org2' });
      const org1 = await db.queryOne<{ id: string }>('SELECT id FROM organizations WHERE fly_org_slug = ?', ['org1']);
      const org2 = await db.queryOne<{ id: string }>('SELECT id FROM organizations WHERE fly_org_slug = ?', ['org2']);

      // App A (acc1) matches top-level index digest -> HEAD skips platformDigests fetch
      await db.execute(
        `INSERT INTO apps_snapshot (id, account_id, organization_id, org_slug, app_name, status, current_image, current_digest)
         VALUES ('s1', ?, ?, 'org1', 'app-a', 'running', 'ghcr.io/org/app:latest', ?)`,
        [acc1.id, org1!.id, indexDigest],
      );
      // App B (acc1) uses platform digest -> must NOT blindly reuse App A's empty platformDigests cache
      await db.execute(
        `INSERT INTO apps_snapshot (id, account_id, organization_id, org_slug, app_name, status, current_image, current_digest)
         VALUES ('s2', ?, ?, 'org1', 'app-b', 'running', 'ghcr.io/org/app:latest', ?)`,
        [acc1.id, org1!.id, platformDigest],
      );
      // App C (acc2) uses same image tag in another account -> must NOT share acc1's runDigestCache entry
      await db.execute(
        `INSERT INTO apps_snapshot (id, account_id, organization_id, org_slug, app_name, status, current_image, current_digest)
         VALUES ('s3', ?, ?, 'org2', 'app-c', 'running', 'ghcr.io/org/app:latest', ?)`,
        [acc2.id, org2!.id, platformDigest],
      );

      await db.execute(
        `INSERT INTO automation_rules (id, name, rule_type, enabled, scope_type, scope_id, cron_expr, timezone, condition_json, action_json, cooldown_sec, dry_run)
         VALUES ('rul_multi', 'multi', 'auto_image_update', 1, 'all', NULL, '*/15 * * * *', 'UTC', '{}', '{"mode":"notify_only"}', 300, 0)`,
      );

      const summary = await imageUpdate.runImageCheckRule('rul_multi');
      expect('skipped' in summary).toBe(false);
      if ('skipped' in summary) return;
      expect(summary.items).toHaveLength(3);
      expect(summary.updatesFound).toBe(0);
      expect(summary.failedCount).toBe(0);
      expect(summary.items.every((item) => item.status === 'up_to_date')).toBe(true);
      // App A: HEAD (1) + App B: HEAD+GET (2) + App C: HEAD+GET (2) = 5 registry requests (cross-account isolated)
      expect(manifestRequests.filter((r) => r.method === 'HEAD')).toHaveLength(3);
      expect(manifestRequests.filter((r) => r.method === 'GET')).toHaveLength(2);
    } finally {
      await db.close();
    }
  });

  it('waits on started machines and skips /wait on stopped machines in imageUpdate.pullLatestForApp', async () => {
    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    try {
      const digestV2 = `sha256:${'d'.repeat(64)}`;
      const calls: string[] = [];
      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request(req) {
          const url = new URL(req.url);
          calls.push(`${req.method ?? 'GET'} ${url.pathname}`);
          if (url.hostname === 'ghcr.io') {
            return {
              status: 200,
              statusText: 'OK',
              headers: { 'docker-content-digest': digestV2, 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
              latencyMs: 1,
              bodyText: '{}',
            };
          }
          if (url.pathname === '/v1/apps/pull-app/machines' && (req.method ?? 'GET') === 'GET') {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              latencyMs: 1,
              bodyText: JSON.stringify([
                { id: 'm-stop', region: 'iad', state: 'stopped', config: { image: 'ghcr.io/org/pull:v1' } },
                { id: 'm-start', region: 'iad', state: 'started', config: { image: 'ghcr.io/org/pull:v1' } },
              ]),
            };
          }
          if (url.pathname.endsWith('/lease') && req.method === 'POST') {
            return { status: 200, statusText: 'OK', headers: {}, latencyMs: 1, bodyText: JSON.stringify({ status: 'ok', data: { nonce: 'n1' } }) };
          }
          if (url.pathname.endsWith('/wait')) {
            return { status: 200, statusText: 'OK', headers: {}, latencyMs: 1, bodyText: JSON.stringify({ ok: true }) };
          }
          if (url.pathname.includes('/machines/') && req.method === 'POST') {
            return { status: 200, statusText: 'OK', headers: {}, latencyMs: 1, bodyText: JSON.stringify({ id: url.pathname.split('/').pop(), instance_id: 'inst-2' }) };
          }
          return { status: 404, statusText: 'Not Found', headers: {}, latencyMs: 1, bodyText: '{}' };
        },
      };
      const runtime = makeRuntime(db, transport);
      const { imageUpdate } = createCoreApp(runtime);
      const accounts = new AccountService(runtime);
      const { id: accountId } = await accounts.createAccount({ name: 'acc', token: 'tok', orgSlug: 'org1' });
      const org = await db.queryOne<{ id: string }>('SELECT id FROM organizations WHERE fly_org_slug = ?', ['org1']);
      await db.execute(
        `INSERT INTO apps_snapshot (id, account_id, organization_id, org_slug, app_name, status, current_image)
         VALUES ('snap-p', ?, ?, 'org1', 'pull-app', 'running', 'ghcr.io/org/pull:v1')`,
        [accountId, org!.id],
      );

      await imageUpdate.pullLatestForApp({
        accountId,
        appName: 'pull-app',
        respectStoppedState: true,
        waitForSettled: true,
        useCache: false,
      });

      expect(calls.some((c) => c.includes('/machines/m-start/wait'))).toBe(true);
      expect(calls.some((c) => c.includes('/machines/m-stop/wait'))).toBe(false);
    } finally {
      await db.close();
    }
  });

  it('fetches all app pages without truncating beyond 100 items and deduplicates results', async () => {
    const requestedUrls: string[] = [];
    const allApps = Array.from({ length: 250 }, (_, idx) => ({
      id: `app_${idx + 1}`,
      app_name: `app-${idx + 1}`,
      account_id: 'acc_1',
    }));

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      requestedUrls.push(`${url.pathname}${url.search}`);
      const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));
      const pageSize = Number(url.searchParams.get('pageSize') ?? 50);
      const start = (page - 1) * pageSize;
      const items = allApps.slice(start, start + pageSize);
      return new Response(JSON.stringify({ items, total: allApps.length, page, pageSize }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const res = await fetchAllApps<{ id: string; app_name: string; account_id: string }>();
      expect(res.total).toBe(250);
      expect(res.truncated).toBe(false);
      expect(res.items).toHaveLength(250);
      expect(res.items[249]?.app_name).toBe('app-250');
      expect(requestedUrls).toHaveLength(3);

      clearApiCache();
      requestedUrls.length = 0;
      fetchMock.mockImplementationOnce(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), 'http://localhost');
        requestedUrls.push(`${url.pathname}${url.search}`);
        return new Response(JSON.stringify({ items: allApps.slice(0, 40), total: 40, page: 1, pageSize: 100 }), { status: 200 });
      });
      const single = await fetchAllApps<{ id: string; app_name: string; account_id: string }>();
      expect(single.items).toHaveLength(40);
      expect(single.truncated).toBe(false);
      expect(requestedUrls).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('probes flyctlVersion cleanly when enabled, absent, or disabled in Standalone', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'fm-flyctl-'));
    const markerFile = join(tmpDir, 'invoked');
    const fakeFlyctl = join(tmpDir, 'flyctl');
    await writeFile(fakeFlyctl, `#!/bin/sh\necho 1 >> "${markerFile}"\necho '{"Version":"0.3.99"}'\n`);
    await chmod(fakeFlyctl, 0o755);

    const staticDir = join(tmpDir, 'static');
    const servers: Array<Awaited<ReturnType<typeof startStandaloneServer>>> = [];
    try {
      const enabledSrv = await startStandaloneServer({
        dbPath: ':memory:',
        port: 0,
        host: '127.0.0.1',
        staticDir,
        masterEncryptionKey: MASTER_KEY,
        sessionSecret: SESSION_SECRET,
        bootstrapToken: BOOTSTRAP_TOKEN,
        enableScheduler: false,
        enableFlyctl: true,
        flyctlBinaryPath: fakeFlyctl,
      });
      servers.push(enabledSrv);
      expect(enabledSrv.runtime.capabilities.flyctlVersion).toBe('0.3.99');

      const missingSrv = await startStandaloneServer({
        dbPath: ':memory:',
        port: 0,
        host: '127.0.0.1',
        staticDir,
        masterEncryptionKey: MASTER_KEY,
        sessionSecret: SESSION_SECRET,
        bootstrapToken: BOOTSTRAP_TOKEN,
        enableScheduler: false,
        enableFlyctl: true,
        flyctlBinaryPath: join(tmpDir, 'nonexistent-flyctl'),
      });
      servers.push(missingSrv);
      expect(missingSrv.runtime.capabilities.flyctlVersion).toBeNull();

      const disabledSrv = await startStandaloneServer({
        dbPath: ':memory:',
        port: 0,
        host: '127.0.0.1',
        staticDir,
        masterEncryptionKey: MASTER_KEY,
        sessionSecret: SESSION_SECRET,
        bootstrapToken: BOOTSTRAP_TOKEN,
        enableScheduler: false,
        enableFlyctl: false,
        flyctlBinaryPath: fakeFlyctl,
      });
      servers.push(disabledSrv);
      expect(disabledSrv.runtime.capabilities.flyctlVersion).toBeNull();
      const { readFile } = await import('node:fs/promises');
      expect((await readFile(markerFile, 'utf8')).trim().split('\n')).toHaveLength(1);
    } finally {
      for (const srv of servers) {
        await srv.shutdown();
      }
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('migrates legacy non-millisecond billing snapshots without keeping stale MAX(period_start) rows and isolates malformed budgets', async () => {
    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    try {
      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request(req) {
          const url = new URL(req.url);
          if (url.pathname.endsWith('/billing')) {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              latencyMs: 1,
              bodyText: JSON.stringify({
                organization: 'legacy-org',
                billed_by_parent: false,
                plan: 'Developer Plan',
                credits: [],
                period: { start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z', usage_cents: 900, credit_used_cents: 0, total_cents: 900 },
                spend_alert_available: false,
                spend_alert: null,
                unavailable: [],
              }),
            };
          }
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            latencyMs: 1,
            bodyText: JSON.stringify({ usage: [{ service: 'apps', usage_cents: 900 }] }),
          };
        },
      };
      const runtime = makeRuntime(db, transport);
      const { app, billing } = createCoreApp(runtime);
      const setup = await app.request('/api/v1/auth/setup', jsonInit({ username: 'admin', password: 'ValidPassword!', bootstrapToken: BOOTSTRAP_TOKEN }));
      const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
      const accRes = await app.request('/api/v1/accounts', jsonInit({ name: 'acc', token: 'tok', orgSlug: 'legacy-org' }, { Cookie: cookie }));
      const { id: accountId } = (await accRes.json()) as { id: string };
      const org = await db.queryOne<{ id: string }>('SELECT id FROM organizations WHERE fly_org_slug = ?', ['legacy-org']);

      // Seed legacy rows without milliseconds
      await db.execute(
        `INSERT INTO billing_snapshots (id, organization_id, account_id, org_slug, period_start, period_end, usage_cents, total_due_cents, credit_balance_cents, billing_status, data_source)
         VALUES ('bil-old', ?, ?, 'legacy-org', '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', 100, 100, 0, 'ok', 'official')`,
        [org!.id, accountId],
      );
      await db.execute(
        `INSERT INTO billing_usage_entries (id, organization_id, period_start, group_type, group_key, category, quantity, amount_cents, data_source)
         VALUES ('bue-old', ?, '2026-12-01T00:00:00Z', 'service', 'apps', 'compute', 0, 100, 'official')`,
        [org!.id],
      );

      // Non-array alertThresholds must be rejected by API
      expect(
        (await app.request('/api/v1/billing/budgets', jsonInit({ name: 'bad', scopeType: 'organization', scopeId: 'legacy-org', monthlyLimitCents: 1000, alertThresholds: '80' }, { Cookie: cookie }))).status,
      ).toBe(400);

      // Pre-existing malformed budget row must NOT prevent evaluating subsequent valid budget
      await db.execute(
        `INSERT INTO budgets (id, scope_type, scope_id, name, monthly_limit_cents, alert_thresholds, triggered_thresholds, enabled)
         VALUES ('bdg-bad', 'organization', 'legacy-org', 'Bad', 1000, '"80"', '[]', 1)`,
      );
      await app.request('/api/v1/billing/budgets', jsonInit({ name: 'Good', scopeType: 'organization', scopeId: 'legacy-org', monthlyLimitCents: 1000, alertThresholds: [80] }, { Cookie: cookie }));

      await billing.syncOrganizationBilling(accountId, 'legacy-org');

      expect(await db.query('SELECT id, period_start, usage_cents FROM billing_snapshots WHERE organization_id = ?', [org!.id])).toHaveLength(1);
      expect(await db.query('SELECT id, period_start, amount_cents FROM billing_usage_entries WHERE organization_id = ?', [org!.id])).toHaveLength(1);
      expect((await billing.getBillingTotals()).usageCents).toBe(900);
      const overview = await billing.getBillingOverview();
      expect(overview.organizations[0]?.usageCents).toBe(900);
      expect(overview.organizations[0]?.billingStatus).toBe('ok');
      const goodLogs = await db.query("SELECT id FROM notification_logs WHERE event_type = 'billing.budget_threshold'");
      expect(goodLogs.length).toBeGreaterThanOrEqual(1);
    } finally {
      await db.close();
    }
  });

  it('rejects failed /wait states, updates snapshot on pull_latest failure, clears stale tag digests, guards concurrent explicit deploys, and enforces CF subrequest budget', async () => {
    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    try {
      const digestV1 = `sha256:${'1'.repeat(64)}`;
      const digestV2 = `sha256:${'2'.repeat(64)}`;
      let waitState = 'failed';
      let waitCalledOnRetry = false;
      const transport: AccountTransport = {
        supportedProtocols: ['direct'],
        async request(req) {
          const url = new URL(req.url);
          if (url.hostname === 'ghcr.io') {
            return {
              status: 200,
              statusText: 'OK',
              headers: { 'docker-content-digest': digestV2, 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
              latencyMs: 1,
              bodyText: '{}',
            };
          }
          if (url.pathname === '/v1/apps/settle-app/machines' && (req.method ?? 'GET') === 'GET') {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              latencyMs: 1,
              bodyText: JSON.stringify([
                { id: 'm1', region: 'iad', state: waitCalledOnRetry ? 'failed' : 'started', instance_id: 'i1', image_ref: { digest: waitCalledOnRetry ? digestV2 : digestV1 }, config: { image: 'ghcr.io/o/a:v1' } },
              ]),
            };
          }
          if (url.pathname.endsWith('/lease')) {
            return { status: 200, statusText: 'OK', headers: {}, latencyMs: 1, bodyText: JSON.stringify({ status: 'ok', data: { nonce: 'n1' } }) };
          }
          if (url.pathname.endsWith('/wait')) {
            return { status: 200, statusText: 'OK', headers: {}, latencyMs: 1, bodyText: JSON.stringify({ ok: true, state: waitState }) };
          }
          if (url.pathname.includes('/machines/') && req.method === 'POST') {
            return { status: 200, statusText: 'OK', headers: {}, latencyMs: 1, bodyText: JSON.stringify({ id: 'm1', instance_id: 'i2' }) };
          }
          return { status: 404, statusText: 'Not Found', headers: {}, latencyMs: 1, bodyText: '{}' };
        },
      };
      const runtime = makeRuntime(db, transport);
      const { app, imageUpdate } = createCoreApp(runtime);
      const setup = await app.request('/api/v1/auth/setup', jsonInit({ username: 'admin', password: 'ValidPassword!', bootstrapToken: BOOTSTRAP_TOKEN }));
      const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
      const accRes = await app.request('/api/v1/accounts', jsonInit({ name: 'acc', token: 'tok', orgSlug: 'org1' }, { Cookie: cookie }));
      const { id: accountId } = (await accRes.json()) as { id: string };
      const org = await db.queryOne<{ id: string }>('SELECT id FROM organizations WHERE fly_org_slug = ?', ['org1']);
      await db.execute(
        `INSERT INTO apps_snapshot (id, account_id, organization_id, org_slug, app_name, status, current_image, current_digest)
         VALUES ('s1', ?, ?, 'org1', 'settle-app', 'running', 'ghcr.io/o/a:v1', ?)`,
        [accountId, org!.id, digestV1],
      );
      await db.execute(
        `INSERT INTO machines_snapshot (id, app_snapshot_id, account_id, app_name, machine_id, state, image_ref, image_digest)
         VALUES ('ms1', 's1', ?, 'settle-app', 'm1', 'started', 'ghcr.io/o/a:v1', ?)`,
        [accountId, digestV1],
      );

      // pullLatestForApp fails when /wait returns terminal state "failed" AND updates machines_snapshot
      await expect(
        imageUpdate.pullLatestForApp({
          accountId,
          appName: 'settle-app',
          waitForSettled: true,
          idempotencyKey: 'idem-fail-1',
          useCache: false,
        }),
      ).rejects.toThrow(/failed/i);
      const snapAfterFail = await db.queryOne<{ image_digest: string | null }>(
        "SELECT image_digest FROM machines_snapshot WHERE machine_id = 'm1'",
      );
      expect(snapAfterFail?.image_digest).toBe(digestV2);

      // Retrying with same idempotencyKey when machine is still failed must NOT silently succeed
      waitCalledOnRetry = true;
      await expect(
        imageUpdate.pullLatestForApp({
          accountId,
          appName: 'settle-app',
          waitForSettled: true,
          idempotencyKey: 'idem-fail-1',
          useCache: false,
        }),
      ).rejects.toThrow(/failed/i);

      // Tag-only explicit deploy clears stale digest instead of keeping old v1 digest
      waitCalledOnRetry = false;
      waitState = 'started';
      const tagRes = await app.request(
        '/api/v1/apps/settle-app/deployments',
        jsonInit({ accountId, deployType: 'image', image: 'ghcr.io/o/a:v2', waitForSettled: true }, { Cookie: cookie }),
      );
      expect(tagRes.status).toBe(201);
      expect(await db.queryOne("SELECT current_image, current_digest FROM apps_snapshot WHERE app_name = 'settle-app'")).toEqual({
        current_image: 'ghcr.io/o/a:v2',
        current_digest: null,
      });
      expect(await db.queryOne("SELECT image_ref, image_digest FROM machines_snapshot WHERE machine_id = 'm1'")).toEqual({
        image_ref: 'ghcr.io/o/a:v2',
        image_digest: null,
      });

      // Concurrent explicit image deploys must allow only one active deployment (409 for the loser)
      await db.execute(
        `INSERT INTO deployments (id, account_id, app_name, deploy_type, status, image_ref, triggered_by, started_at, updated_at)
         VALUES ('dep-active', ?, 'settle-app', 'image', 'running', 'ghcr.io/o/a:v2', 'admin', datetime('now'), datetime('now'))`,
        [accountId],
      );
      const conflictRes = await app.request(
        '/api/v1/apps/settle-app/deployments',
        jsonInit({ accountId, deployType: 'image', image: 'ghcr.io/o/a:v3' }, { Cookie: cookie }),
      );
      expect(conflictRes.status).toBe(409);
      await db.execute("DELETE FROM deployments WHERE id = 'dep-active'");

      // Cloudflare worker subrequest budget rejects pull_latest across too many machines before mutating
      const cfDb = new NodeSqliteProvider(':memory:');
      await runMigrations(cfDb);
      try {
        let cfMutations = 0;
        const cfTransport: AccountTransport = {
          supportedProtocols: ['direct'],
          async testProxy() {
            return { ok: true, latencyMs: 1 };
          },
          async request(req) {
            const url = new URL(req.url);
            if (url.hostname === 'ghcr.io') {
              return { status: 200, statusText: 'OK', headers: { 'docker-content-digest': digestV2, 'content-type': 'application/vnd.oci.image.manifest.v1+json' }, latencyMs: 1, bodyText: '{}' };
            }
            if (url.hostname === 'api.fly.io' || url.hostname === 'api.machines.dev' && url.pathname.endsWith('/image')) {
              return { status: 404, statusText: 'Not Found', headers: {}, latencyMs: 1, bodyText: '{}' };
            }
            if (url.pathname.endsWith('/machines') && (req.method ?? 'GET') === 'GET') {
              return {
                status: 200,
                statusText: 'OK',
                headers: {},
                latencyMs: 1,
                bodyText: JSON.stringify(
                  Array.from({ length: 8 }, (_, i) => ({
                    id: `cm${i}`,
                    region: 'iad',
                    state: 'started',
                    image_ref: { digest: digestV1 },
                    config: { image: 'ghcr.io/o/a:v1' },
                  })),
                ),
              };
            }
            if (url.pathname.includes('/lease') || (req.method === 'POST' && url.pathname.includes('/machines/'))) {
              cfMutations++;
            }
            return { status: 200, statusText: 'OK', headers: {}, latencyMs: 1, bodyText: '{}' };
          },
        };
        const cfBundle = createCoreApp(
          makeRuntime(cfDb, cfTransport, {
            capabilities: {
              runtime: 'cloudflare',
              version: 'test',
              gitCommit: 'test',
              buildTime: 'test',
              apiCoverageVersion: '2026.12',
              schemaVersion: '0010',
              flyctlVersion: null,
              features: createNodeCapabilities({ version: 'test', gitCommit: 'test', buildTime: 'test', flyctlVersion: null }).features,
            },
            budget: CLOUDFLARE_DEFAULT_BUDGET,
          }),
        );
        const cfSetup = await cfBundle.app.request('/api/v1/auth/setup', jsonInit({ username: 'admin', password: 'ValidPassword!', bootstrapToken: BOOTSTRAP_TOKEN }));
        const cfCookie = cfSetup.headers.get('set-cookie')!.split(';')[0]!;
        const cfAcc = await cfBundle.app.request('/api/v1/accounts', jsonInit({ name: 'acc', token: 'tok', orgSlug: 'org1' }, { Cookie: cfCookie }));
        const { id: cfAccId } = (await cfAcc.json()) as { id: string };
        const cfOrg = await cfDb.queryOne<{ id: string }>('SELECT id FROM organizations WHERE fly_org_slug = ?', ['org1']);
        await cfDb.execute(
          `INSERT INTO apps_snapshot (id, account_id, organization_id, org_slug, app_name, status, current_image, current_digest)
           VALUES ('cfs1', ?, ?, 'org1', 'big-app', 'running', 'ghcr.io/o/a:v1', ?)`,
          [cfAccId, cfOrg!.id, digestV1],
        );
        const cfRes = await cfBundle.app.request(
          '/api/v1/apps/big-app/deployments',
          jsonInit({ accountId: cfAccId, deployType: 'pull_latest', waitForSettled: true }, { Cookie: cfCookie }),
        );
        expect(cfRes.status).toBe(429);
        expect(cfMutations).toBe(0);
      } finally {
        await cfDb.close();
      }
    } finally {
      await db.close();
    }
  });

  it('validates quietHours config and hardens TRUST_PROXY CIDR & loopback-only defaults', async () => {
    expect(matchesCidr('127.0.0.1', '127.0.0.1/')).toBe(false);
    expect(matchesCidr('203.0.113.9', '127.0.0.1/')).toBe(false);
    expect(matchesCidr('0:0:0:0:0:0:0:1', '::1')).toBe(true);
    const loopbackOnly = createProxyMatcher(true)!;
    expect(loopbackOnly('127.0.0.1')).toBe(true);
    expect(loopbackOnly('::1')).toBe(true);
    expect(loopbackOnly('172.17.0.1')).toBe(false);
    expect(loopbackOnly('10.0.0.1')).toBe(false);

    const db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    try {
      const runtime = makeRuntime(db, { supportedProtocols: ['direct'], async request() { throw new Error('unused'); } });
      const notifications = new NotificationService(runtime);
      await expect(
        notifications.createChannel({ name: 'bad1', channelType: 'in_app', config: {}, quietHours: { start: '9:00', end: '17:00', tz: 'UTC' } }),
      ).rejects.toMatchObject({ statusCode: 400 });
      await expect(
        notifications.createChannel({ name: 'bad2', channelType: 'in_app', config: {}, quietHours: { start: '09:00', end: '17:00', tz: 'Asia/Shangai' } }),
      ).rejects.toMatchObject({ statusCode: 400 });
      await expect(
        notifications.createChannel({ name: 'bad3', channelType: 'in_app', config: {}, quietHours: { start: '09:00', end: '09:00', tz: 'UTC' } }),
      ).rejects.toMatchObject({ statusCode: 400 });
    } finally {
      await db.close();
    }
  });
});
