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
import {
  createCoreApp,
  parseImageReference,
  buildPinnedImageRef,
  resolveLatestImageDigest,
  isDigestUpToDate,
  MANIFEST_ACCEPT_HEADER,
} from '../packages/core/src/index.js';

const DIGEST_OLD = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
const DIGEST_NEW = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
const DIGEST_AMD64 = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';
const DIGEST_ARM64 = 'sha256:4444444444444444444444444444444444444444444444444444444444444444';
const DIGEST_ATTEST = 'sha256:5555555555555555555555555555555555555555555555555555555555555555';

describe('parseImageReference & buildPinnedImageRef', () => {
  it('parses registry.fly.io, ghcr.io, and docker.io references accurately', () => {
    const flyRef = parseImageReference('registry.fly.io/my-app:latest');
    expect(flyRef.registry).toBe('registry.fly.io');
    expect(flyRef.apiHost).toBe('registry.fly.io');
    expect(flyRef.repository).toBe('my-app');
    expect(flyRef.tag).toBe('latest');
    expect(flyRef.digest).toBeNull();
    expect(buildPinnedImageRef(flyRef, DIGEST_NEW)).toBe(`registry.fly.io/my-app:latest@${DIGEST_NEW}`);

    const ghcrPinned = parseImageReference(`ghcr.io/acme/relay:v1@${DIGEST_OLD}`);
    expect(ghcrPinned.registry).toBe('ghcr.io');
    expect(ghcrPinned.repository).toBe('acme/relay');
    expect(ghcrPinned.tag).toBe('v1');
    expect(ghcrPinned.digest).toBe(DIGEST_OLD);

    const official = parseImageReference('nginx:1.27');
    expect(official.registry).toBe('docker.io');
    expect(official.apiHost).toBe('registry-1.docker.io');
    expect(official.repository).toBe('library/nginx');
    expect(official.tag).toBe('1.27');

    const defaultTag = parseImageReference('user/web');
    expect(defaultTag.registry).toBe('docker.io');
    expect(defaultTag.repository).toBe('user/web');
    expect(defaultTag.tag).toBe('latest');
  });

  it('rejects private/SSRF registry hosts and reports digest-only refs without tag', () => {
    expect(() => parseImageReference('127.0.0.1:5000/app:latest')).toThrow(/Blocked private IPv4/i);
    expect(() => parseImageReference('localhost:5000/app:latest')).toThrow(/Blocked internal/i);

    const digestOnly = parseImageReference(`ghcr.io/acme/relay@${DIGEST_OLD}`);
    expect(digestOnly.tag).toBeNull();
    expect(digestOnly.digest).toBe(DIGEST_OLD);
  });
});

describe('resolveLatestImageDigest (Registry HTTP v2)', () => {
  it('authenticates registry.fly.io with Fly token and never leaks Fly token to other registries', async () => {
    const seenAuthByHost = new Map<string, string | undefined>();
    const transport: AccountTransport = {
      supportedProtocols: ['direct'],
      async request(req: TransportRequest): Promise<TransportResponse> {
        const u = new URL(req.url);
        seenAuthByHost.set(u.host, req.headers?.Authorization);

        if (u.host === 'registry.fly.io') {
          expect(req.headers?.Accept).toBe(MANIFEST_ACCEPT_HEADER);
          if (!req.headers?.Authorization?.startsWith('Basic ')) {
            return { status: 401, statusText: 'Unauthorized', headers: {}, bodyText: '', latencyMs: 2 };
          }
          return {
            status: 200,
            statusText: 'OK',
            headers: {
              'docker-content-digest': DIGEST_NEW,
              'content-type': 'application/vnd.oci.image.manifest.v1+json',
            },
            bodyText: '',
            latencyMs: 5,
          };
        }

        if (u.host === 'ghcr.io' && u.pathname.startsWith('/v2/')) {
          if (req.headers?.Authorization === 'Bearer ghcr_pub_tok') {
            return {
              status: 200,
              statusText: 'OK',
              headers: {
                'docker-content-digest': DIGEST_NEW,
                'content-type': 'application/vnd.docker.distribution.manifest.v2+json',
              },
              bodyText: '',
              latencyMs: 5,
            };
          }
          return {
            status: 401,
            statusText: 'Unauthorized',
            headers: {
              'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:acme/public:pull"',
            },
            bodyText: '',
            latencyMs: 3,
          };
        }

        if (u.host === 'ghcr.io' && u.pathname === '/token') {
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ token: 'ghcr_pub_tok' }),
            latencyMs: 3,
          };
        }

        return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '', latencyMs: 1 };
      },
      async testProxy() {
        return { ok: true, latencyMs: 1 };
      },
    };

    const flyRes = await resolveLatestImageDigest({
      image: 'registry.fly.io/my-app:latest',
      transport,
      flyToken: 'fm2_secret_fly_token_value',
    });
    expect(flyRes.digest).toBe(DIGEST_NEW);
    expect(flyRes.isMultiArch).toBe(false);
    expect(seenAuthByHost.get('registry.fly.io')).toMatch(/^Basic /);

    // Query ghcr.io while flyToken is accidentally passed — must NEVER send flyToken to ghcr.io
    seenAuthByHost.clear();
    const ghcrRes = await resolveLatestImageDigest({
      image: 'ghcr.io/acme/public:latest',
      transport,
      flyToken: 'fm2_secret_fly_token_value',
    });
    expect(ghcrRes.digest).toBe(DIGEST_NEW);
    expect(seenAuthByHost.get('ghcr.io')).toBe('Bearer ghcr_pub_tok');
  });

  it('handles multi-arch OCI image index and HEAD 405 fallback to GET', async () => {
    const methods: string[] = [];
    const indexPayload = JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [
        { digest: DIGEST_AMD64, platform: { architecture: 'amd64', os: 'linux' } },
        { digest: DIGEST_ARM64, platform: { architecture: 'arm64', os: 'linux' } },
        {
          digest: DIGEST_ATTEST,
          platform: { architecture: 'unknown', os: 'unknown' },
          annotations: { 'vnd.docker.reference.type': 'attestation-manifest' },
        },
      ],
    });

    const transport: AccountTransport = {
      supportedProtocols: ['direct'],
      async request(req: TransportRequest): Promise<TransportResponse> {
        methods.push(req.method ?? 'GET');
        const u = new URL(req.url);
        if (u.host === 'auth.docker.io') {
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ token: 'docker_anon_tok' }),
            latencyMs: 2,
          };
        }
        if (u.host === 'registry-1.docker.io') {
          if (!req.headers?.Authorization) {
            return {
              status: 401,
              statusText: 'Unauthorized',
              headers: {
                'www-authenticate':
                  'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"',
              },
              bodyText: '',
              latencyMs: 2,
            };
          }
          if (req.method === 'HEAD') {
            return { status: 405, statusText: 'Method Not Allowed', headers: {}, bodyText: '', latencyMs: 2 };
          }
          return {
            status: 200,
            statusText: 'OK',
            headers: {
              'docker-content-digest': DIGEST_NEW,
              'content-type': 'application/vnd.oci.image.index.v1+json',
            },
            bodyText: indexPayload,
            latencyMs: 4,
          };
        }
        return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '', latencyMs: 1 };
      },
      async testProxy() {
        return { ok: true, latencyMs: 1 };
      },
    };

    const cache = new BoundedMemoryCache(100, 1024 * 1024);
    const res = await resolveLatestImageDigest({
      image: 'nginx:1.27',
      transport,
      cache,
      currentDigests: [DIGEST_AMD64],
    });

    expect(res.digest).toBe(DIGEST_NEW);
    expect(res.isMultiArch).toBe(true);
    expect(res.platformDigests).toEqual([DIGEST_AMD64, DIGEST_ARM64]);
    expect(isDigestUpToDate(DIGEST_AMD64, res)).toBe(true);
    expect(isDigestUpToDate(DIGEST_NEW, res)).toBe(true);
    expect(isDigestUpToDate(DIGEST_OLD, res)).toBe(false);
    expect(methods).toContain('GET');

    // Second call uses short-TTL cache without hitting transport again
    const prevCount = methods.length;
    const cachedRes = await resolveLatestImageDigest({
      image: 'nginx:1.27',
      transport,
      cache,
    });
    expect(cachedRes.cached).toBe(true);
    expect(cachedRes.digest).toBe(DIGEST_NEW);
    expect(methods.length).toBe(prevCount);
  });

  it('reports UNSUPPORTED_CAPABILITY when private registry rejects unauthenticated requests', async () => {
    const transport: AccountTransport = {
      supportedProtocols: ['direct'],
      async request(req: TransportRequest): Promise<TransportResponse> {
        const u = new URL(req.url);
        if (u.pathname === '/token') {
          return { status: 403, statusText: 'Forbidden', headers: {}, bodyText: 'denied', latencyMs: 2 };
        }
        return {
          status: 401,
          statusText: 'Unauthorized',
          headers: {
            'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:acme/private:pull"',
          },
          bodyText: '',
          latencyMs: 2,
        };
      },
      async testProxy() {
        return { ok: true, latencyMs: 1 };
      },
    };

    await expect(
      resolveLatestImageDigest({
        image: 'ghcr.io/acme/private:latest',
        transport,
      }),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      statusCode: 422,
    });
  });
});

describe('POST /api/v1/apps/:appName/deployments pull_latest integration', () => {
  let db: NodeSqliteProvider;
  let cache: BoundedMemoryCache;
  let monitor: NodeSelfMonitor;
  let remoteDigest: string;
  let remoteIsMultiArch: boolean;
  let remotePlatformDigests: string[];
  let registryUnauthorized: boolean;
  let failMachineUpdate: boolean;
  let machineUpdateCalls: Array<{ machineId: string; image: string }>;

  function createStubTransport(): AccountTransport {
    return {
      supportedProtocols: ['direct'],
      async request(req: TransportRequest): Promise<TransportResponse> {
        const u = new URL(req.url);
        const ok = (body: unknown, headers: Record<string, string> = {}): TransportResponse => ({
          status: 200,
          statusText: 'OK',
          headers: { 'fly-request-id': 'req_stub_1', ...headers },
          bodyText: JSON.stringify(body),
          latencyMs: 3,
        });

        // Registry endpoints
        if (u.host === 'ghcr.io' && u.pathname === '/token') {
          if (registryUnauthorized) {
            return { status: 403, statusText: 'Forbidden', headers: {}, bodyText: 'denied', latencyMs: 2 };
          }
          return ok({ token: 'ghcr_tok_ok' }, { 'content-type': 'application/json' });
        }
        if (u.host === 'ghcr.io' && u.pathname === '/v2/org/relay/manifests/v1') {
          if (registryUnauthorized || req.headers?.Authorization !== 'Bearer ghcr_tok_ok') {
            return {
              status: 401,
              statusText: 'Unauthorized',
              headers: {
                'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:org/relay:pull"',
              },
              bodyText: '',
              latencyMs: 2,
            };
          }
          if (remoteIsMultiArch) {
            return {
              status: 200,
              statusText: 'OK',
              headers: {
                'docker-content-digest': remoteDigest,
                'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json',
              },
              bodyText:
                req.method === 'GET'
                  ? JSON.stringify({
                      schemaVersion: 2,
                      manifests: remotePlatformDigests.map((d) => ({
                        digest: d,
                        platform: { architecture: 'amd64', os: 'linux' },
                      })),
                    })
                  : '',
              latencyMs: 3,
            };
          }
          return {
            status: 200,
            statusText: 'OK',
            headers: {
              'docker-content-digest': remoteDigest,
              'content-type': 'application/vnd.oci.image.manifest.v1+json',
            },
            bodyText: '',
            latencyMs: 3,
          };
        }

        // Fly API endpoints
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
              image_ref: { digest: DIGEST_OLD },
              config: {
                image: 'ghcr.io/org/relay:v1',
                guest: { cpus: 1, cpu_kind: 'shared', memory_mb: 256 },
              },
              checks: [{ status: 'passing' }],
            },
          ]);
        }
        if (u.pathname === '/v1/apps/relay-api/machines/m_001/lease') {
          if (req.method === 'POST') {
            return ok({ status: 'success', data: { nonce: 'lease_1', expires_at: Date.now() + 30000 } });
          }
          return ok({ status: 'success' });
        }
        if (u.pathname === '/v1/apps/relay-api/machines/m_001' && req.method === 'POST') {
          if (failMachineUpdate) {
            return { status: 500, statusText: 'Internal Error', headers: {}, bodyText: 'machine update failed', latencyMs: 3 };
          }
          const payload = JSON.parse(String(req.body ?? '{}')) as { config?: { image?: string } };
          machineUpdateCalls.push({ machineId: 'm_001', image: payload.config?.image ?? '' });
          return ok({ id: 'm_001', state: 'started', region: 'sin' });
        }
        if (u.pathname === '/v1/apps/relay-api/volumes') {
          return ok([]);
        }
        return ok({});
      },
      async testProxy() {
        return { ok: true, latencyMs: 1 };
      },
    };
  }

  let app: ReturnType<typeof createCoreApp>['app'];
  let cookie: string;
  let accountId: string;

  beforeEach(async () => {
    remoteDigest = DIGEST_OLD;
    remoteIsMultiArch = false;
    remotePlatformDigests = [];
    registryUnauthorized = false;
    failMachineUpdate = false;
    machineUpdateCalls = [];

    db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    cache = new BoundedMemoryCache(500, 1024 * 1024);
    monitor = new NodeSelfMonitor();

    const runtime: RuntimeContext = {
      db,
      cache,
      transport: createStubTransport(),
      capabilities: createNodeCapabilities({ version: '1.0.0', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
      budget: DOCKER_DEFAULT_BUDGET,
      masterEncryptionKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      sessionSecret: 'test-session-secret-0123456789abcdef',
      getDiagnostics: (jobStats, budgetStats) => monitor.collect(db, cache, DOCKER_DEFAULT_BUDGET, jobStats, budgetStats),
    };

    const bundle = createCoreApp(runtime);
    app = bundle.app;

    const boot = await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'strong-password-123' }),
    });
    expect(boot.status).toBe(201);
    cookie = boot.headers.get('set-cookie')?.split(';')[0] ?? '';

    const accRes = await app.request('/api/v1/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'Test Fly', token: 'fm2_test_token_1234567890' }),
    });
    expect(accRes.status).toBe(201);
    const accData = (await accRes.json()) as { id: string };
    accountId = accData.id;

    await app.request(`/api/v1/accounts/${accountId}/verify`, { method: 'POST', headers: { Cookie: cookie } });
    await bundle.sync.syncAccount(accountId);
  });

  afterEach(async () => {
    monitor.stop();
    await db.close?.();
  });

  it('returns noop (updated: false) when remote digest matches current digest', async () => {
    remoteDigest = DIGEST_OLD;
    const res = await app.request('/api/v1/apps/relay-api/deployments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId, deployType: 'pull_latest' }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { updated: boolean; reason: string; digest: string; updatedMachines: string[] };
    expect(data.updated).toBe(false);
    expect(data.reason).toBe('already latest');
    expect(data.digest).toBe(DIGEST_OLD);
    expect(data.updatedMachines).toEqual([]);
    expect(machineUpdateCalls).toHaveLength(0);
  });

  it('recognizes multi-arch platform digest match as already latest', async () => {
    remoteDigest = DIGEST_NEW;
    remoteIsMultiArch = true;
    remotePlatformDigests = [DIGEST_OLD, DIGEST_ARM64];

    const res = await app.request('/api/v1/apps/relay-api/deployments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId, deployType: 'pull_latest' }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { updated: boolean; isMultiArch: boolean; reason: string };
    expect(data.updated).toBe(false);
    expect(data.isMultiArch).toBe(true);
    expect(data.reason).toBe('already latest');
    expect(machineUpdateCalls).toHaveLength(0);
  });

  it('performs rolling update and records new digest when remote digest changed (and supports image without body.image)', async () => {
    remoteDigest = DIGEST_NEW;
    const res = await app.request('/api/v1/apps/relay-api/deployments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId, deployType: 'image' }),
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as {
      id: string;
      updated: boolean;
      image: string;
      digest: string;
      previousDigest: string;
      updatedMachines: string[];
    };
    expect(data.updated).toBe(true);
    expect(data.digest).toBe(DIGEST_NEW);
    expect(data.previousDigest).toBe(DIGEST_OLD);
    expect(data.image).toBe(`ghcr.io/org/relay:v1@${DIGEST_NEW}`);
    expect(data.updatedMachines).toEqual(['m_001']);
    expect(machineUpdateCalls).toEqual([{ machineId: 'm_001', image: `ghcr.io/org/relay:v1@${DIGEST_NEW}` }]);

    const snap = await db.queryOne<{ current_image: string; current_digest: string }>(
      'SELECT current_image, current_digest FROM apps_snapshot WHERE app_name = ?',
      ['relay-api'],
    );
    expect(snap?.current_image).toBe(`ghcr.io/org/relay:v1@${DIGEST_NEW}`);
    expect(snap?.current_digest).toBe(DIGEST_NEW);

    const dep = await db.queryOne<{ status: string; image_digest: string; previous_image_ref: string; previous_image_digest: string }>(
      'SELECT status, image_digest, previous_image_ref, previous_image_digest FROM deployments WHERE id = ?',
      [data.id],
    );
    expect(dep?.status).toBe('succeeded');
    expect(dep?.image_digest).toBe(DIGEST_NEW);
    expect(dep?.previous_image_ref).toBe('ghcr.io/org/relay:v1');
    expect(dep?.previous_image_digest).toBe(DIGEST_OLD);
  });

  it('returns 422 UNSUPPORTED_CAPABILITY without clearing snapshot when registry requires credentials', async () => {
    registryUnauthorized = true;
    const res = await app.request('/api/v1/apps/relay-api/deployments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId, deployType: 'pull_latest' }),
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('UNSUPPORTED_CAPABILITY');

    const snap = await db.queryOne<{ current_image: string; current_digest: string }>(
      'SELECT current_image, current_digest FROM apps_snapshot WHERE app_name = ?',
      ['relay-api'],
    );
    expect(snap?.current_image).toBe('ghcr.io/org/relay:v1');
    expect(snap?.current_digest).toBe(DIGEST_OLD);
  });

  it('enforces single-app deployment mutex and preserves snapshot on rolling update failure', async () => {
    // 1. Mutex check when an active deployment exists
    await db.execute(
      `INSERT INTO deployments (id, account_id, app_name, deploy_type, status) VALUES ('dep_active', ?, 'relay-api', 'pull_latest', 'running')`,
      [accountId],
    );
    const conflictRes = await app.request('/api/v1/apps/relay-api/deployments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId, deployType: 'pull_latest' }),
    });
    expect(conflictRes.status).toBe(409);

    // Clear active lock and test failure path
    await db.execute(`UPDATE deployments SET status = 'succeeded' WHERE id = 'dep_active'`);
    remoteDigest = DIGEST_NEW;
    failMachineUpdate = true;

    const failRes = await app.request('/api/v1/apps/relay-api/deployments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accountId, deployType: 'pull_latest' }),
    });
    expect(failRes.status).toBeGreaterThanOrEqual(500);

    // Snapshot must remain untouched
    const snap = await db.queryOne<{ current_image: string; current_digest: string }>(
      'SELECT current_image, current_digest FROM apps_snapshot WHERE app_name = ?',
      ['relay-api'],
    );
    expect(snap?.current_image).toBe('ghcr.io/org/relay:v1');
    expect(snap?.current_digest).toBe(DIGEST_OLD);

    const failedDep = await db.queryOne<{ status: string; error_message: string | null }>(
      `SELECT status, error_message FROM deployments WHERE app_name = 'relay-api' AND status = 'failed' LIMIT 1`,
    );
    expect(failedDep?.status).toBe('failed');
    expect(failedDep?.error_message).toBeTruthy();
  });
});
