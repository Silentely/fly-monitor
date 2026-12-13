import * as http from 'node:http';
import * as net from 'node:net';
import { describe, it, expect, afterEach, vi } from 'vitest';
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
  BoundedMemoryCache,
  NodeAccountTransport,
  NodeSelfMonitor,
  NodeSqliteProvider,
  connectHttpTunnel,
  connectSocks5Tunnel,
  createNodeCapabilities,
} from '../packages/runtime/node/src/index.js';
import {
  CloudflareAccountTransport,
  CloudflareKVCacheProvider,
  type KVNamespaceLike,
} from '../packages/runtime/cloudflare/src/index.js';
import {
  AccountService,
  BillingService,
  PersistentJobEngine,
  ResourceBudgetManager,
  ResourceSyncEngine,
  createCoreApp,
} from '../packages/core/src/index.js';

function createMockTransport(): AccountTransport {
  return {
    supportedProtocols: ['direct'],
    async request(req: TransportRequest): Promise<TransportResponse> {
      const u = new URL(req.url);
      const ok = (body: unknown): TransportResponse => ({
        status: 200,
        statusText: 'OK',
        headers: {},
        bodyText: JSON.stringify(body),
        latencyMs: 2,
      });

      if (u.pathname === '/v1/tokens/current') {
        return ok({ tokens: [{ type: 'org', org_slug: 'personal', capabilities: ['read', 'write'] }] });
      }
      if (u.pathname === '/graphql') {
        return ok({
          data: {
            viewer: { email: 'ops@example.com' },
            organizations: {
              nodes: [{ id: 'org_1', slug: 'personal', name: 'Personal', type: 'PERSONAL', billingStatus: 'CURRENT' }],
            },
          },
        });
      }
      if (u.pathname === '/v1/apps') {
        if (req.method === 'POST') return ok({ id: 'app_new' });
        return ok({ apps: [{ id: 'app_1', name: 'relay-api', machine_count: 1 }] });
      }
      if (u.pathname === '/v1/apps/relay-api' && req.method === 'DELETE') {
        return ok({ ok: true });
      }
      if (u.pathname === '/v1/apps/relay-api/machines') {
        return ok([]);
      }
      if (u.pathname === '/v1/apps/relay-api/volumes') {
        return ok([]);
      }
      if (u.pathname.startsWith('/v1/apps/relay-api/secrets')) {
        return ok({ ok: true, secrets: [] });
      }
      return ok({});
    },
    async testProxy() {
      return { ok: true, latencyMs: 2 };
    },
  };
}

describe('P0-1: Scoped API Token authorization', () => {
  it('blocks read-only API tokens from all write operations while allowing read operations', async () => {
    const db = new NodeSqliteProvider(':memory:');
    const selfMonitor = new NodeSelfMonitor();
    try {
      await runMigrations(db);
      const cache = new BoundedMemoryCache(50, 512 * 1024);
      const runtime: RuntimeContext = {
        db,
        cache,
        transport: createMockTransport(),
        capabilities: createNodeCapabilities({ version: '1.0.0', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
        budget: DOCKER_DEFAULT_BUDGET,
        masterEncryptionKey: 'scoped-token-test-master-key-32ch!',
        sessionSecret: 'scoped-token-test-session-key-32ch',
        bootstrapToken: 'test-bootstrap-token-use-only-in-tests',
        getDiagnostics: (j, b) => selfMonitor.collect(db, cache, DOCKER_DEFAULT_BUDGET, j, b),
      };
      const { app } = createCoreApp(runtime);

      // 1. Setup admin session
      const setupRes = await app.request('/api/v1/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!', bootstrapToken: runtime.bootstrapToken }),
      });
      expect(setupRes.status).toBe(201);
      const cookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;

      // Create an account and sync app snapshot via admin session
      const createAccRes = await app.request('/api/v1/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Main', token: 'fm2_mock_token', orgSlug: 'personal' }),
      });
      expect(createAccRes.status).toBe(201);
      const acc = (await createAccRes.json()) as { id: string };
      const syncRes = await app.request(`/api/v1/accounts/${acc.id}/sync`, {
        method: 'POST',
        headers: { Cookie: cookie },
      });
      expect(syncRes.status).toBe(200);

      // 2. Issue default read-only token (scopes default to ['read']) and a read+write token
      const roTokRes = await app.request('/api/v1/auth/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'readonly-monitor' }),
      });
      expect(roTokRes.status).toBe(201);
      const roTok = (await roTokRes.json()) as { id: string; rawToken: string; scopes: string[] };
      expect(roTok.scopes).toEqual(['read']);

      const rwTokRes = await app.request('/api/v1/auth/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'readwrite-ops', scopes: ['read', 'write'] }),
      });
      expect(rwTokRes.status).toBe(201);
      const rwTok = (await rwTokRes.json()) as { rawToken: string };

      const roHeaders = { Authorization: `Bearer ${roTok.rawToken}`, 'Content-Type': 'application/json' };
      const rwHeaders = { Authorization: `Bearer ${rwTok.rawToken}`, 'Content-Type': 'application/json' };

      // 3. Read-only token CAN call read routes & readOnly explorer endpoints
      expect((await app.request('/api/v1/apps', { headers: roHeaders })).status).toBe(200);
      expect((await app.request('/api/v1/overview', { headers: roHeaders })).status).toBe(200);
      const roExplorerRead = await app.request('/api/v1/explorer/execute', {
        method: 'POST',
        headers: roHeaders,
        body: JSON.stringify({ accountId: acc.id, endpointId: 'tokens-current' }),
      });
      expect(roExplorerRead.status).toBe(200);

      // 4. Read-only token MUST be rejected (403) on every write / sensitive operation
      const deniedCalls: Array<[string, RequestInit]> = [
        ['/api/v1/apps/relay-api', { method: 'DELETE', headers: roHeaders }],
        ['/api/v1/apps/relay-api/secrets', { method: 'POST', headers: roHeaders, body: JSON.stringify({ values: { API_KEY: 'v' } }) }],
        ['/api/v1/apps/relay-api/secrets/API_KEY', { method: 'DELETE', headers: roHeaders }],
        ['/api/v1/system/backup/export', { method: 'POST', headers: roHeaders }],
        ['/api/v1/system/backup/restore', { method: 'POST', headers: roHeaders, body: JSON.stringify({}) }],
        [
          '/api/v1/explorer/execute',
          {
            method: 'POST',
            headers: roHeaders,
            body: JSON.stringify({
              accountId: acc.id,
              endpointId: 'apps-delete',
              pathParams: { app_name: 'relay-api' },
              allowWrite: true,
            }),
          },
        ],
        ['/api/v1/auth/tokens', { method: 'POST', headers: roHeaders, body: JSON.stringify({ name: 'escalate', scopes: ['*'] }) }],
        [`/api/v1/auth/tokens/${roTok.id}`, { method: 'DELETE', headers: roHeaders }],
        [`/api/v1/accounts/${acc.id}/sync`, { method: 'POST', headers: roHeaders }],
      ];

      for (const [url, init] of deniedCalls) {
        const res = await app.request(url, init);
        expect(res.status, `expected 403 for read-only token on ${init.method} ${url}`).toBe(403);
      }

      // 5. Write-scoped token CAN execute write operations, but cannot escalate to admin/* token issuance
      expect(
        (
          await app.request('/api/v1/apps/relay-api/secrets', {
            method: 'POST',
            headers: rwHeaders,
            body: JSON.stringify({ values: { API_KEY: 'new-val' } }),
          })
        ).status,
      ).toBe(200);
      expect((await app.request('/api/v1/system/backup/export', { method: 'POST', headers: rwHeaders })).status).toBe(200);
      expect(
        (
          await app.request('/api/v1/auth/tokens', {
            method: 'POST',
            headers: rwHeaders,
            body: JSON.stringify({ name: 'try-admin', scopes: ['admin'] }),
          })
        ).status,
      ).toBe(403);
    } finally {
      selfMonitor.stop();
      await db.close();
    }
  });
});

describe('P1-2: Transport SSRF, DNS rebinding, and redirect validation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Cloudflare transport uses redirect: manual and blocks redirects to metadata or IPv4-mapped IPv6', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response('', {
        status: 302,
        headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const transport = new CloudflareAccountTransport({
      dnsResolver: async () => ['93.184.216.34'],
    });
    await expect(
      transport.request({ url: 'https://api.example.com/start', headers: { Authorization: 'Bearer secret' } }),
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe('manual');
  });

  it('Cloudflare transport follows safe redirects and strips Authorization across origins', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('', {
          status: 302,
          headers: { Location: 'https://cdn.other-domain.example/data' },
        }),
      )
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const transport = new CloudflareAccountTransport({
      dnsResolver: async () => ['93.184.216.34'],
    });
    const res = await transport.request({
      url: 'https://api.example.com/start',
      headers: { Authorization: 'Bearer top-secret', Accept: 'application/json' },
    });

    expect(res.status).toBe(200);
    expect(res.bodyText).toBe('{"ok":true}');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
    expect(secondHeaders.Authorization).toBeUndefined();
    expect(secondHeaders.Accept).toBe('application/json');
  });

  it('Node transport resolves DNS before connecting and blocks rebinding to private/mapped IPs', async () => {
    const transportLoopback = new NodeAccountTransport({
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    await expect(
      transportLoopback.request({ url: 'https://rebind.example.com/test' }),
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });

    const transportMapped = new NodeAccountTransport({
      dnsLookup: async () => [{ address: '::ffff:169.254.169.254', family: 6 }],
    });
    await expect(
      transportMapped.request({ url: 'https://rebind6.example.com/test' }),
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });

    transportLoopback.destroy();
    transportMapped.destroy();
  });

  it('skips redundant DoH lookups for built-in Fly.io hosts while still validating external redirects', async () => {
    const seenSubrequestCosts: number[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://fly.io/api/v1/organizations/acme/billing') {
        return new Response('{"plan":"Free"}', { status: 200 });
      }
      if (url === 'https://api.fly.io/redirect-out') {
        return new Response('', {
          status: 302,
          headers: { Location: 'https://external.example/data' },
        });
      }
      if (url.startsWith('https://cloudflare-dns.com/dns-query')) {
        const u = new URL(url);
        const type = u.searchParams.get('type');
        return new Response(
          JSON.stringify({ Answer: [{ type: type === 'A' ? 1 : 28, data: type === 'A' ? '93.184.216.34' : '2606:2800:220:1:248:1893:25c8:1946' }] }),
          { status: 200 },
        );
      }
      if (url === 'https://external.example/data') {
        return new Response('{"external":true}', { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    try {
      const transport = new CloudflareAccountTransport();

      // 1. Direct call to trusted built-in Fly.io host: 1 fetch, 0 DoH lookups, cost=1
      const res1 = await transport.request({
        url: 'https://fly.io/api/v1/organizations/acme/billing',
        reserveSubrequests: (c) => seenSubrequestCosts.push(c),
      });
      expect(res1.status).toBe(200);
      expect(seenSubrequestCosts).toEqual([1]);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 2. Built-in host redirecting to arbitrary third-party host: hop 1 cost=1, hop 2 cost=3 (triggers A + AAAA DoH + fetch)
      seenSubrequestCosts.length = 0;
      fetchMock.mockClear();
      const res2 = await transport.request({
        url: 'https://api.fly.io/redirect-out',
        reserveSubrequests: (c) => seenSubrequestCosts.push(c),
      });
      expect(res2.status).toBe(200);
      expect(res2.bodyText).toBe('{"external":true}');
      expect(seenSubrequestCosts).toEqual([1, 3]);
      expect(fetchMock).toHaveBeenCalledTimes(4); // api.fly.io + DoH A + DoH AAAA + external.example
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('P1-4: Budget persistence, bounded scheduling, and job lease renewal', () => {
  it('persists dbWritesToday to SQLite (Node) and KV (Cloudflare) across manager instances', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      const smallBudget = { ...DOCKER_DEFAULT_BUDGET, dailyDbWriteBudget: 100 };

      // Node/DB persistence (includes +1 DB write overhead per flush to system_settings)
      const m1 = new ResourceBudgetManager(smallBudget, { db, runtimeMode: 'docker' });
      m1.recordDbWrite(60);
      await m1.flushDbWrites();

      const m2 = new ResourceBudgetManager(smallBudget, { db, runtimeMode: 'docker' });
      await m2.loadPersistedDbWrites();
      expect(m2.getStats().dbWritesToday).toBe(61);
      expect(m2.canRunBackgroundSync()).toBe(true);

      m2.recordDbWrite(35);
      await m2.flushDbWrites();

      const m3 = new ResourceBudgetManager(smallBudget, { db, runtimeMode: 'docker' });
      await m3.loadPersistedDbWrites();
      expect(m3.getStats().dbWritesToday).toBe(97);
      expect(m3.canRunBackgroundSync()).toBe(false);
      expect(m3.isDegraded()).toBe(true);

      // Cloudflare/KV persistence
      const kvStore = new Map<string, string>();
      const kv: KVNamespaceLike = {
        async get(key, type) {
          const raw = kvStore.get(key);
          if (raw === undefined) return null;
          return type === 'json' ? JSON.parse(raw) : raw;
        },
        async put(key, value) {
          kvStore.set(key, value);
        },
        async delete(key) {
          kvStore.delete(key);
        },
      };
      const kvCache = new CloudflareKVCacheProvider(kv);
      const cf1 = new ResourceBudgetManager(
        { ...CLOUDFLARE_DEFAULT_BUDGET, dailyDbWriteBudget: 50 },
        { cache: kvCache, db, runtimeMode: 'cloudflare' },
      );
      cf1.recordDbWrite(46);
      await cf1.flushDbWrites();
      expect(kvStore.size).toBe(1);

      const cf2 = new ResourceBudgetManager(
        { ...CLOUDFLARE_DEFAULT_BUDGET, dailyDbWriteBudget: 50 },
        { cache: kvCache, db, runtimeMode: 'cloudflare' },
      );
      await cf2.loadPersistedDbWrites();
      expect(cf2.getStats().dbWritesToday).toBe(46);
      expect(cf2.canRunBackgroundSync()).toBe(false);
      expect(cf2.isDegraded()).toBe(true);
    } finally {
      await db.close();
    }
  });

  it('caps scheduleDueJobs enqueue count and renews leases during long-running jobs', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      const cache = new BoundedMemoryCache(50, 256 * 1024);
      const runtime: RuntimeContext = {
        db,
        cache,
        transport: createMockTransport(),
        capabilities: createNodeCapabilities({ version: '1.0.0', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
        budget: DOCKER_DEFAULT_BUDGET,
        masterEncryptionKey: 'jobs-test-master-key-at-least-32!',
        sessionSecret: 'jobs-test-session-key-at-least-32',
        async getDiagnostics() {
          throw new Error('unused');
        },
      };

      const budget = new ResourceBudgetManager(runtime.budget, { db, runtimeMode: 'docker' });
      const accounts = new AccountService(runtime);
      const sync = new ResourceSyncEngine(runtime, accounts, budget);
      const billing = new BillingService(runtime, accounts, budget);

      // Create 3 enabled accounts so multiple account_sync + billing_sync jobs are due
      await accounts.createAccount({ name: 'A1', token: 'tok1', orgSlug: 'org-1' });
      await accounts.createAccount({ name: 'A2', token: 'tok2', orgSlug: 'org-2' });
      await accounts.createAccount({ name: 'A3', token: 'tok3', orgSlug: 'org-3' });

      const jobs = new PersistentJobEngine(runtime, sync, billing, budget, undefined, undefined, {
        leaseTtlByType: { account_sync: 200 },
        leaseRenewIntervalMs: 25,
      });

      // Verify per-type lease TTLs
      expect(jobs.getLeaseDurationMs('account_sync')).toBe(200);
      expect(jobs.getLeaseDurationMs('image_check')).toBe(180_000);
      expect(jobs.getLeaseDurationMs('metrics_sync')).toBe(120_000);

      // Verify maxEnqueue cap
      const scheduled = await jobs.scheduleDueJobs({ maxEnqueue: 2 });
      expect(scheduled.total).toBe(2);

      // Verify heartbeat lease renewal while a slow job runs
      let initialLease: string | null = null;
      let renewedLease: string | null = null;
      const syncSpy = vi.spyOn(sync, 'syncAccount').mockImplementation(async (accountId: string) => {
        const row1 = await db.queryOne<{ lease_expires_at: string | null }>(
          `SELECT lease_expires_at FROM jobs WHERE status = 'running' LIMIT 1`,
        );
        initialLease = row1?.lease_expires_at ?? null;
        await new Promise((r) => setTimeout(r, 90));
        const row2 = await db.queryOne<{ lease_expires_at: string | null }>(
          `SELECT lease_expires_at FROM jobs WHERE status = 'running' LIMIT 1`,
        );
        renewedLease = row2?.lease_expires_at ?? null;
        return { accountId, appsSynced: 0, machinesSynced: 0, volumesSynced: 0, skippedUnchanged: 0 };
      });

      const res = await jobs.processBatch(1);
      expect(res.processed).toBe(1);
      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(initialLease).toBeTruthy();
      expect(renewedLease).toBeTruthy();
      expect(new Date(renewedLease!).getTime()).toBeGreaterThan(new Date(initialLease!).getTime());
    } finally {
      await db.close();
    }
  });
});

describe('P1-5: Node proxy tunnel abort and socket cleanup', () => {
  it('aborts hanging HTTP CONNECT and SOCKS5 handshakes via AbortSignal and destroys sockets', async () => {
    const serverSockets = new Set<net.Socket>();
    const server = net.createServer((sock) => {
      serverSockets.add(sock);
      sock.once('close', () => serverSockets.delete(sock));
      // Intentionally stall handshake without replying
      sock.on('error', () => {});
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as net.AddressInfo).port;

    try {
      const httpAc = new AbortController();
      const httpPromise = connectHttpTunnel(
        { id: 'p1', name: 'http-stall', protocol: 'http', host: 'proxy.test', port, timeoutMs: 5000 },
        { address: '127.0.0.1', family: 4 },
        'api.machines.dev',
        443,
        5000,
        httpAc.signal,
      );
      setTimeout(() => httpAc.abort(), 30);
      await expect(httpPromise).rejects.toMatchObject({ statusCode: 499 });

      const socksAc = new AbortController();
      const socksPromise = connectSocks5Tunnel(
        { id: 'p2', name: 'socks-stall', protocol: 'socks5', host: 'proxy.test', port, timeoutMs: 5000 },
        { address: '127.0.0.1', family: 4 },
        'api.machines.dev',
        443,
        5000,
        socksAc.signal,
      );
      setTimeout(() => socksAc.abort(), 30);
      await expect(socksPromise).rejects.toMatchObject({ statusCode: 499 });
    } finally {
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('destroys non-pooled proxy socket after sendOverSocket completes', async () => {
    const httpServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as net.AddressInfo).port;

    const clientSocket = net.connect({ host: '127.0.0.1', port });
    await new Promise<void>((resolve, reject) => {
      clientSocket.once('connect', () => resolve());
      clientSocket.once('error', reject);
    });

    try {
      const transport = new NodeAccountTransport();
      const sendOverSocket = (transport as unknown as {
        sendOverSocket: (
          parsedUrl: URL,
          req: TransportRequest,
          socket: net.Socket,
          rawSocket: net.Socket,
          isHttps: boolean,
          timeoutMs: number,
          maxBytes: number,
          started: number,
        ) => Promise<TransportResponse>;
      }).sendOverSocket.bind(transport);

      const res = await sendOverSocket(
        new URL(`http://example.com:${port}/ping`),
        { url: `http://example.com:${port}/ping`, method: 'GET' },
        clientSocket,
        clientSocket,
        false,
        5000,
        1024 * 1024,
        Date.now(),
      );

      expect(res.status).toBe(200);
      expect(res.bodyText).toBe('{"ok":true}');
      expect(clientSocket.destroyed).toBe(true);
      transport.destroy();
    } finally {
      if (!clientSocket.destroyed) clientSocket.destroy();
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
