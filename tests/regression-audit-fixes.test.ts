import * as http from 'node:http';
import * as net from 'node:net';
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  CLOUDFLARE_DEFAULT_BUDGET,
  DOCKER_DEFAULT_BUDGET,
  type AccountTransport,
  type DatabaseProvider,
  type RuntimeContext,
  type TransportRequest,
  type TransportResponse,
} from '../packages/shared/src/index.js';
import { runMigrations } from '../packages/database/src/index.js';
import {
  BoundedMemoryCache,
  NodeAccountTransport,
  NodeSelfMonitor,
  NodeSqliteProvider,
  connectSocks5Tunnel,
  createNodeCapabilities,
  createPinnedLookup,
} from '../packages/runtime/node/src/index.js';
import {
  CloudflareAccountTransport,
  CloudflareKVCacheProvider,
  type KVNamespaceLike,
} from '../packages/runtime/cloudflare/src/index.js';
import {
  AccountService,
  BillingService,
  ImageUpdateService,
  MonitoringService,
  PersistentJobEngine,
  ResourceBudgetManager,
  ResourceSyncEngine,
  createCoreApp,
} from '../packages/core/src/index.js';

function createStubTransport(): AccountTransport {
  return {
    supportedProtocols: ['direct'],
    async request(): Promise<TransportResponse> {
      return { status: 200, statusText: 'OK', headers: {}, bodyText: '{}', latencyMs: 1 };
    },
    async testProxy() {
      return { ok: true, latencyMs: 1 };
    },
  };
}

function createKvMock(store = new Map<string, string>()): { kv: KVNamespaceLike; store: Map<string, string> } {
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
  return { kv, store };
}

describe('P0-1: Node 22 DNS lookup options.all compatibility', () => {
  it('createPinnedLookup returns an array when options.all is true and scalar otherwise', async () => {
    const lookup = createPinnedLookup([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);

    const allRes = await new Promise<unknown>((resolve, reject) => {
      (lookup as unknown as (h: string, o: unknown, cb: (err: unknown, res: unknown) => void) => void)(
        'example.com',
        { all: true },
        (err, res) => (err ? reject(err) : resolve(res)),
      );
    });
    expect(allRes).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);

    const singleRes = await new Promise<{ address: unknown; family: unknown }>((resolve, reject) => {
      (lookup as unknown as (h: string, o: unknown, cb: (err: unknown, addr: unknown, fam: unknown) => void) => void)(
        'example.com',
        { family: 6 },
        (err, address, family) => (err ? reject(err) : resolve({ address, family })),
      );
    });
    expect(singleRes).toEqual({
      address: '2606:2800:220:1:248:1893:25c8:1946',
      family: 6,
    });
  });

  it('completes real Node 22 direct hostname HTTP requests with autoSelectFamily enabled', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, host: req.headers.host, url: req.url }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as net.AddressInfo).port;

    const transport = new NodeAccountTransport();
    try {
      // Exercise NodeAccountTransport.doDirectRequest directly with a hostname (triggers Node 22 autoSelectFamily -> lookup with { all: true })
      const doDirectRequest = (
        transport as unknown as {
          doDirectRequest: (
            parsedUrl: URL,
            resolvedTargets: Array<{ address: string; family: 4 | 6 }>,
            req: TransportRequest,
            timeoutMs: number,
            maxBytes: number,
            started: number,
          ) => Promise<TransportResponse>;
        }
      ).doDirectRequest.bind(transport);

      const res = await doDirectRequest(
        new URL(`http://docker-direct.example.test:${port}/v1/ping`),
        [{ address: '127.0.0.1', family: 4 }],
        { url: `http://docker-direct.example.test:${port}/v1/ping`, method: 'GET' },
        5_000,
        1024 * 1024,
        Date.now(),
      );

      expect(res.status).toBe(200);
      expect(JSON.parse(res.bodyText)).toMatchObject({
        ok: true,
        host: `docker-direct.example.test:${port}`,
        url: '/v1/ping',
      });
    } finally {
      transport.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('P1-2: Fair per-type job scheduling prevents starvation', () => {
  it('enqueues all due job types under maxEnqueue=5 instead of letting account_sync starve others', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      const cache = new BoundedMemoryCache(50, 256 * 1024);
      const runtime: RuntimeContext = {
        db,
        cache,
        transport: createStubTransport(),
        capabilities: createNodeCapabilities({ version: '1.0.0', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
        budget: DOCKER_DEFAULT_BUDGET,
        masterEncryptionKey: 'sched-fair-test-master-key-32char!',
        sessionSecret: 'sched-fair-test-session-key-32char',
        async getDiagnostics() {
          throw new Error('unused');
        },
      };

      const budget = new ResourceBudgetManager(runtime.budget, { db, runtimeMode: 'docker' });
      const accounts = new AccountService(runtime);
      const sync = new ResourceSyncEngine(runtime, accounts, budget);
      const billing = new BillingService(runtime, accounts, budget);
      const monitoring = new MonitoringService(runtime, accounts, budget);
      const imageUpdate = new ImageUpdateService(runtime, accounts);

      // Create 6 due accounts so account_sync alone exceeds maxEnqueue=5
      let firstAccId = '';
      for (let i = 1; i <= 6; i++) {
        const created = await accounts.createAccount({ name: `Acc${i}`, token: `tok_${i}`, orgSlug: `org-${i}` });
        if (i === 1) firstAccId = created.id;
      }

      // Seed an app snapshot so metrics_sync is due
      await db.execute(
        `INSERT INTO apps_snapshot (id, account_id, org_slug, app_name, status, running_machine_count, machine_count, updated_at)
         VALUES ('app_1', ?, 'org-1', 'demo-app', 'deployed', 1, 1, datetime('now'))`,
        [firstAccId],
      );

      // Seed an enabled auto_image_update rule so image_check is due
      await db.execute(
        `INSERT INTO automation_rules (id, name, rule_type, enabled, scope_type, scope_id, condition_json, action_json, created_at, updated_at)
         VALUES ('rule_1', 'Nightly image check', 'auto_image_update', 1, 'app', 'demo-app', '{"intervalSec":300}', '{"mode":"notify_only"}', datetime('now'), datetime('now'))`,
      );

      const jobs = new PersistentJobEngine(runtime, sync, billing, budget, monitoring, imageUpdate);
      const scheduled = await jobs.scheduleDueJobs({ maxEnqueue: 5 });

      expect(scheduled.total).toBe(5);
      expect(scheduled.accountSyncs).toBe(1);
      expect(scheduled.billingSyncs).toBe(1);
      expect(scheduled.metricsSyncs).toBe(1);
      expect(scheduled.imageChecks).toBe(1);
      expect(scheduled.retentionCleanups).toBe(1);
    } finally {
      await db.close();
    }
  });
});

describe('P1-3: SSRF DNS/IP assertion across Cloudflare and Node proxy boundaries', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Cloudflare transport resolves DNS via DoH before fetch and blocks sslip.io metadata resolution', async () => {
    const calledUrls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calledUrls.push(url);
      if (url.startsWith('https://cloudflare-dns.com/dns-query')) {
        if (url.includes('type=A&') || url.endsWith('type=A')) {
          return new Response(
            JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '169.254.169.254' }] }),
            { status: 200, headers: { 'Content-Type': 'application/dns-json' } },
          );
        }
        return new Response(JSON.stringify({ Status: 0, Answer: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/dns-json' },
        });
      }
      return new Response('SHOULD NEVER REACH TARGET', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const transport = new CloudflareAccountTransport();
    await expect(
      transport.request({ url: 'http://169.254.169.254.sslip.io/latest/meta-data/' }),
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });

    // Target URL must NEVER be fetched
    expect(calledUrls.some((u) => u.includes('sslip.io/latest'))).toBe(false);
    expect(calledUrls.every((u) => u.startsWith('https://cloudflare-dns.com/dns-query'))).toBe(true);
  });

  it('Cloudflare transport blocks redirects whose target hostname resolves to a private IP', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response('', {
        status: 302,
        headers: { Location: 'https://internal-rebind.example.net/secret' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const transport = new CloudflareAccountTransport({
      dnsResolver: async (hostname) => {
        if (hostname === 'public.example.com') return ['93.184.216.34'];
        if (hostname === 'internal-rebind.example.net') return ['10.0.0.8'];
        return [];
      },
    });

    await expect(transport.request({ url: 'https://public.example.com/start' })).rejects.toMatchObject({
      code: 'SSRF_BLOCKED',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('Node transport validates target hostname DNS even when routing through an external proxy', async () => {
    const transport = new NodeAccountTransport({
      dnsLookup: async (hostname) => {
        if (hostname === 'proxy.public.example') return [{ address: '93.184.216.34', family: 4 }];
        if (hostname === '169.254.169.254.sslip.io') return [{ address: '169.254.169.254', family: 4 }];
        return [];
      },
    });
    try {
      await expect(
        transport.request({
          url: 'http://169.254.169.254.sslip.io/latest/meta-data/',
          proxy: { id: 'p1', name: 'ext', protocol: 'http', host: 'proxy.public.example', port: 8080, timeoutMs: 3000 },
        }),
      ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    } finally {
      transport.destroy();
    }
  });
});

describe('P1-4 & P2-6: Accounts D1 100-param chunking and pagination metadata', () => {
  it('handles 105 accounts without exceeding D1 100 bound parameters and supports limit/offset/total/hasMore', async () => {
    const rawDb = new NodeSqliteProvider(':memory:');
    const selfMonitor = new NodeSelfMonitor();
    let maxParamsSeen = 0;

    // Wrap DB to enforce Cloudflare D1's hard 100-parameter limit per SQL statement
    const d1BoundedDb: DatabaseProvider = {
      dialect: rawDb.dialect,
      async query(sql, params) {
        if (params && params.length > 100) {
          throw new Error(`D1_ERROR: too many SQL variables (${params.length} > 100)`);
        }
        maxParamsSeen = Math.max(maxParamsSeen, params?.length ?? 0);
        return rawDb.query(sql, params);
      },
      async queryOne(sql, params) {
        if (params && params.length > 100) {
          throw new Error(`D1_ERROR: too many SQL variables (${params.length} > 100)`);
        }
        maxParamsSeen = Math.max(maxParamsSeen, params?.length ?? 0);
        return rawDb.queryOne(sql, params);
      },
      async execute(sql, params) {
        if (params && params.length > 100) {
          throw new Error(`D1_ERROR: too many SQL variables (${params.length} > 100)`);
        }
        return rawDb.execute(sql, params);
      },
      execRaw: (sql) => rawDb.execRaw(sql),
      batch: (statements) => rawDb.batch(statements),
      transaction: (fn) => rawDb.transaction(fn),
      close: () => rawDb.close(),
    };

    try {
      await runMigrations(d1BoundedDb);
      const cache = new BoundedMemoryCache(50, 256 * 1024);
      const runtime: RuntimeContext = {
        db: d1BoundedDb,
        cache,
        transport: createStubTransport(),
        capabilities: createNodeCapabilities({ version: '1.0.0', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
        budget: DOCKER_DEFAULT_BUDGET,
        masterEncryptionKey: 'd1-chunk-test-master-key-32chars!!',
        sessionSecret: 'd1-chunk-test-session-key-32chars!',
        bootstrapToken: 'test-bootstrap-token-use-only-in-tests',
        getDiagnostics: (j, b) => selfMonitor.collect(rawDb, cache, DOCKER_DEFAULT_BUDGET, j, b),
      };

      const { app } = createCoreApp(runtime);
      const accounts = new AccountService(runtime);
      const setupRes = await app.request('/api/v1/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!', bootstrapToken: runtime.bootstrapToken }),
      });
      const cookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;

      // Insert 105 accounts with linked organizations
      for (let i = 1; i <= 105; i++) {
        await accounts.createAccount({
          name: `Account-${String(i).padStart(3, '0')}`,
          token: `fm2_tok_${i}`,
          orgSlug: `org-${i}`,
        });
      }

      // Fetch all 105 in a single page -> triggers chunked IN (...) queries (max 50 params each)
      const fullRes = await app.request('/api/v1/accounts?limit=200&offset=0', {
        headers: { Cookie: cookie },
      });
      expect(fullRes.status).toBe(200);
      const fullBody = (await fullRes.json()) as {
        items: Array<{ id: string; organizations: Array<{ fly_org_slug: string }> }>;
        total: number;
        limit: number;
        offset: number;
        hasMore: boolean;
      };
      expect(fullBody.items).toHaveLength(105);
      expect(fullBody.total).toBe(105);
      expect(fullBody.limit).toBe(200);
      expect(fullBody.offset).toBe(0);
      expect(fullBody.hasMore).toBe(false);
      expect(fullBody.items.every((a) => a.organizations.length === 1)).toBe(true);
      expect(maxParamsSeen).toBeLessThanOrEqual(50);

      // Verify pagination slicing & hasMore
      const page1 = (await (
        await app.request('/api/v1/accounts?limit=50&offset=0', { headers: { Cookie: cookie } })
      ).json()) as { items: unknown[]; total: number; limit: number; offset: number; hasMore: boolean };
      expect(page1.items).toHaveLength(50);
      expect(page1.total).toBe(105);
      expect(page1.hasMore).toBe(true);

      const page3 = (await (
        await app.request('/api/v1/accounts?limit=50&offset=100', { headers: { Cookie: cookie } })
      ).json()) as { items: unknown[]; total: number; limit: number; offset: number; hasMore: boolean };
      expect(page3.items).toHaveLength(5);
      expect(page3.total).toBe(105);
      expect(page3.hasMore).toBe(false);

      // Invalid pagination params return 400
      expect((await app.request('/api/v1/accounts?limit=0', { headers: { Cookie: cookie } })).status).toBe(400);
      expect((await app.request('/api/v1/accounts?offset=-1', { headers: { Cookie: cookie } })).status).toBe(400);
    } finally {
      selfMonitor.stop();
      await rawDb.close();
    }
  });
});

describe('P1-5, P2-8, P2-9: Budget accounting, concurrent flush, and day rollover', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not double-count writes recorded concurrently during flushDbWrites', async () => {
    const store = new Map<string, string>();
    let releaseRead!: () => void;
    let firstReadPaused = false;

    const kv: KVNamespaceLike = {
      async get(key, type) {
        if (!firstReadPaused) {
          firstReadPaused = true;
          await new Promise<void>((r) => {
            releaseRead = r;
          });
        }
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

    const manager = new ResourceBudgetManager(
      { ...CLOUDFLARE_DEFAULT_BUDGET, dailyDbWriteBudget: 1000 },
      { cache: new CloudflareKVCacheProvider(kv), runtimeMode: 'cloudflare' },
    );

    manager.recordDbWrite(10);
    const flushPromise = manager.flushDbWrites();
    // Wait a tick so flushDbWrites is suspended inside readPersistedCount
    await Promise.resolve();
    // Record 3 concurrent writes while flush is in flight
    manager.recordDbWrite(3);
    releaseRead();
    await flushPromise;

    // Must be 13, NOT 16
    expect(manager.getStats().dbWritesToday).toBe(13);

    // Flush the remaining 3
    await manager.flushDbWrites();
    expect(manager.getStats().dbWritesToday).toBe(13);

    const fresh = new ResourceBudgetManager(
      { ...CLOUDFLARE_DEFAULT_BUDGET, dailyDbWriteBudget: 1000 },
      { cache: new CloudflareKVCacheProvider(kv), runtimeMode: 'cloudflare' },
    );
    await fresh.loadPersistedDbWrites();
    expect(fresh.getStats().dbWritesToday).toBe(13);
  });

  it('flushes previous day pending writes before resetting on UTC day rollover', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T23:59:50.000Z'));

    const { kv, store } = createKvMock();
    const manager = new ResourceBudgetManager(
      { ...CLOUDFLARE_DEFAULT_BUDGET, dailyDbWriteBudget: 1000 },
      { cache: new CloudflareKVCacheProvider(kv), runtimeMode: 'cloudflare' },
    );

    manager.recordDbWrite(25);
    // Advance across midnight UTC without calling flushDbWrites first
    vi.setSystemTime(new Date('2026-12-14T00:00:10.000Z'));
    manager.recordDbWrite(4);
    await manager.flushDbWrites();

    const prevRaw = store.get('budget:db_writes:2026-12-13');
    const currRaw = store.get('budget:db_writes:2026-12-14');
    expect(prevRaw).toBeDefined();
    expect(currRaw).toBeDefined();
    expect(JSON.parse(prevRaw!)).toEqual({ day: '2026-12-13', count: 25 });
    expect(JSON.parse(currRaw!)).toEqual({ day: '2026-12-14', count: 4 });
  });

  it('accounts for job queue DB writes in budget manager and redacts tokens from job error_message (P2-7 & P2-8)', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      const cache = new BoundedMemoryCache(50, 256 * 1024);
      const runtime: RuntimeContext = {
        db,
        cache,
        transport: createStubTransport(),
        capabilities: createNodeCapabilities({ version: '1.0.0', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
        budget: DOCKER_DEFAULT_BUDGET,
        masterEncryptionKey: 'jobs-redact-test-master-key-32ch!',
        sessionSecret: 'jobs-redact-test-session-key-32ch',
        async getDiagnostics() {
          throw new Error('unused');
        },
      };

      const budget = new ResourceBudgetManager(runtime.budget, { db, runtimeMode: 'docker' });
      const accounts = new AccountService(runtime);
      const sync = new ResourceSyncEngine(runtime, accounts, budget);
      const billing = new BillingService(runtime, accounts, budget);
      const jobs = new PersistentJobEngine(runtime, sync, billing, budget);

      const secretToken = 'fm2_super_secret_token_leak_check_999';
      vi.spyOn(sync, 'syncAccount').mockRejectedValueOnce(
        new Error(`Upstream rejected Authorization: Bearer ${secretToken} for account`),
      );

      const { id: jobId } = await jobs.enqueue({
        jobType: 'account_sync',
        payload: { accountId: 'acc_missing' },
        maxAttempts: 1,
      });
      expect(budget.getStats().dbWritesToday).toBeGreaterThanOrEqual(1);

      const res = await jobs.processBatch(1);
      expect(res.processed).toBe(1);
      // enqueue (1) + claim (1) + fail update (1) + flushDbWrites DB persistence (1) = 4
      expect(budget.getStats().dbWritesToday).toBeGreaterThanOrEqual(4);

      const row = await db.queryOne<{ status: string; error_message: string | null }>(
        'SELECT status, error_message FROM jobs WHERE id = ?',
        [jobId],
      );
      expect(row?.status).toBe('failed');
      expect(row?.error_message).toBeTruthy();
      expect(row?.error_message).not.toContain(secretToken);
      expect(row?.error_message).toContain('[REDACTED]');
    } finally {
      await db.close();
    }
  });
});

describe('P2-10: POST /api/v1/auth/tokens validates body.scopes is an array', () => {
  it('returns 400 when scopes is a string, number, or array-like object', async () => {
    const db = new NodeSqliteProvider(':memory:');
    const selfMonitor = new NodeSelfMonitor();
    try {
      await runMigrations(db);
      const cache = new BoundedMemoryCache(50, 256 * 1024);
      const runtime: RuntimeContext = {
        db,
        cache,
        transport: createStubTransport(),
        capabilities: createNodeCapabilities({ version: '1.0.0', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
        budget: DOCKER_DEFAULT_BUDGET,
        masterEncryptionKey: 'scopes-val-test-master-key-32char!',
        sessionSecret: 'scopes-val-test-session-key-32char',
        bootstrapToken: 'test-bootstrap-token-use-only-in-tests',
        getDiagnostics: (j, b) => selfMonitor.collect(db, cache, DOCKER_DEFAULT_BUDGET, j, b),
      };

      const { app } = createCoreApp(runtime);
      const setupRes = await app.request('/api/v1/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!', bootstrapToken: runtime.bootstrapToken }),
      });
      const cookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;

      for (const badScopes of ['admin', 123, { length: 1 }]) {
        const res = await app.request('/api/v1/auth/tokens', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ name: 'bad-token', scopes: badScopes }),
        });
        expect(res.status).toBe(400);
      }
    } finally {
      selfMonitor.stop();
      await db.close();
    }
  });
});

describe('P2-11: Redirect chain enforces shared overall deadline', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Cloudflare transport aborts multi-hop redirect chain when total elapsed time exceeds timeoutMs', async () => {
    let hop = 0;
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      hop++;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 60);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
      return new Response('', {
        status: 302,
        headers: { Location: `https://api.example.com/hop-${hop + 1}` },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const transport = new CloudflareAccountTransport({
      dnsResolver: async () => ['93.184.216.34'],
    });
    const started = Date.now();
    await expect(
      transport.request({ url: 'https://api.example.com/hop-1', timeoutMs: 110 }),
    ).rejects.toMatchObject({ code: 'UPSTREAM_TIMEOUT', statusCode: 504 });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(260);
  });

  it('Node transport enforces shared deadline across redirect hops', async () => {
    const transport = new NodeAccountTransport({
      dnsLookup: async () => {
        await new Promise((r) => setTimeout(r, 70));
        return [{ address: '93.184.216.34', family: 4 }];
      },
    });
    try {
      await expect(
        transport.request({ url: 'https://slow-dns.example.com/test', timeoutMs: 50 }),
      ).rejects.toMatchObject({ code: 'UPSTREAM_TIMEOUT', statusCode: 504 });
    } finally {
      transport.destroy();
    }
  });
});

describe('P2-12: SOCKS5 tunnel buffers fragmented replies and preserves trailing data', () => {
  it('handles byte-by-byte fragmented SOCKS5 greeting + CONNECT reply with coalesced trailing HTTP payload', async () => {
    const server = net.createServer((sock) => {
      let step = 0;
      sock.on('data', () => {
        step++;
        if (step === 1) {
          // Send 2-byte greeting split across 2 TCP writes
          sock.write(Buffer.from([0x05]));
          setTimeout(() => sock.write(Buffer.from([0x00])), 10);
        } else if (step === 2) {
          // Send 10-byte IPv4 CONNECT reply split into 3 chunks, plus coalesced HTTP payload in last chunk
          const part1 = Buffer.from([0x05, 0x00, 0x00]);
          const part2 = Buffer.from([0x01, 127, 0]);
          const part3 = Buffer.concat([
            Buffer.from([0, 1, 0x1f, 0x90]),
            Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'),
          ]);
          sock.write(part1);
          setTimeout(() => sock.write(part2), 10);
          setTimeout(() => sock.write(part3), 20);
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as net.AddressInfo).port;

    let tunnel: net.Socket | null = null;
    try {
      tunnel = await connectSocks5Tunnel(
        { id: 'p_socks', name: 'frag-socks', protocol: 'socks5', host: 'proxy.test', port, timeoutMs: 3000 },
        { address: '127.0.0.1', family: 4 },
        'api.machines.dev',
        80,
        3000,
      );

      // The coalesced HTTP payload must be intact (not corrupted by leftover SOCKS5 bytes and not dropped)
      const trailing = await new Promise<string>((resolve) => {
        const chunks: Buffer[] = [];
        tunnel!.on('data', (c: Buffer) => {
          chunks.push(c);
          const text = Buffer.concat(chunks).toString('utf8');
          if (text.endsWith('ok')) resolve(text);
        });
      });

      expect(trailing).toBe('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
    } finally {
      tunnel?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
