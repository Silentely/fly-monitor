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

    const untagged = parseImageReference('user/web');
    expect(untagged.registry).toBe('docker.io');
    expect(untagged.repository).toBe('user/web');
    expect(untagged.tag).toBeNull();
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
  it.each([200, 429])('checks the same Docker Hub tag through the Hub API after a registry 429 (Hub HTTP %s)', async (hubStatus) => {
    const requests: string[] = [];
    const transport: AccountTransport = {
      supportedProtocols: ['direct'],
      async request(req) {
        requests.push(req.url);
        if (req.url.startsWith('https://registry-1.docker.io/')) {
          return { status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': '120' }, bodyText: '', latencyMs: 1 };
        }
        expect(req.headers?.Authorization).toBeUndefined();
        return {
          status: hubStatus,
          statusText: '',
          headers: {},
          bodyText: JSON.stringify({
            name: 'dev', digest: DIGEST_NEW, media_type: 'application/vnd.oci.image.index.v1+json',
            images: [
              { architecture: 'amd64', os: 'linux', digest: DIGEST_AMD64 },
              { architecture: 'unknown', os: 'unknown', digest: DIGEST_ATTEST },
            ],
          }),
          latencyMs: 1,
        };
      },
      async testProxy() { return { ok: true, latencyMs: 1 }; },
    };
    const result = resolveLatestImageDigest({ image: 'docker.io/acme/web:dev', transport, registryCredentials: { token: 'registry-token' } });
    if (hubStatus === 200) {
      await expect(result).resolves.toMatchObject({ tag: 'dev', digest: DIGEST_NEW, isMultiArch: true, platformDigests: [DIGEST_AMD64] });
    } else {
      await expect(result).rejects.toMatchObject({ code: 'RATE_LIMITED', statusCode: 429, details: { retryAfterSeconds: 120 } });
    }
    expect(requests).toEqual([
      'https://registry-1.docker.io/v2/acme/web/manifests/dev',
      'https://hub.docker.com/v2/namespaces/acme/repositories/web/tags/dev',
    ]);
  });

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

  it('prefers authoritative source registry over stale Fly GraphQL digest and falls back to Fly on transport error', async () => {
    const flyLookups: string[] = [];
    const okTransport: AccountTransport = {
      supportedProtocols: ['direct'],
      async request(req: TransportRequest): Promise<TransportResponse> {
        const u = new URL(req.url);
        if (u.host === 'ghcr.io' && u.pathname === '/token') {
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ token: 'ghcr_pub_tok' }),
            latencyMs: 1,
          };
        }
        if (u.host === 'ghcr.io' && u.pathname === '/v2/acme/app/manifests/dev') {
          if (req.headers?.Authorization !== 'Bearer ghcr_pub_tok') {
            return {
              status: 401,
              statusText: 'Unauthorized',
              headers: {
                'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:acme/app:pull"',
              },
              bodyText: '',
              latencyMs: 1,
            };
          }
          return {
            status: 200,
            statusText: 'OK',
            headers: {
              'docker-content-digest': DIGEST_NEW,
              'content-type': 'application/vnd.oci.image.index.v1+json',
            },
            bodyText: JSON.stringify({
              schemaVersion: 2,
              mediaType: 'application/vnd.oci.image.index.v1+json',
              manifests: [{ digest: DIGEST_AMD64, platform: { architecture: 'amd64', os: 'linux' } }],
            }),
            latencyMs: 1,
          };
        }
        return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '', latencyMs: 1 };
      },
      async testProxy() { return { ok: true, latencyMs: 1 }; },
    };

    const res = await resolveLatestImageDigest({
      image: 'ghcr.io/acme/app:dev',
      transport: okTransport,
      currentDigests: [DIGEST_OLD],
      flyResolver: {
        accountId: 'acc_1',
        appName: 'my-app',
        async resolve(taggedImage) {
          flyLookups.push(taggedImage);
          return { ref: taggedImage, digest: DIGEST_OLD, manifest: { mediaType: 'application/vnd.oci.image.manifest.v1+json' } };
        },
      },
    });
    expect(res.digest).toBe(DIGEST_NEW);
    expect(res.platformDigests).toEqual([DIGEST_AMD64]);
    expect(flyLookups).toEqual([]);

    const brokenTransport: AccountTransport = {
      supportedProtocols: ['direct'],
      async request() {
        throw new Error('ECONNRESET');
      },
      async testProxy() { return { ok: true, latencyMs: 1 }; },
    };
    const fallbackRes = await resolveLatestImageDigest({
      image: 'ghcr.io/acme/app:dev',
      transport: brokenTransport,
      flyResolver: {
        accountId: 'acc_1',
        appName: 'my-app',
        async resolve(taggedImage) {
          flyLookups.push(taggedImage);
          return { ref: taggedImage, digest: DIGEST_NEW, manifest: { mediaType: 'application/vnd.oci.image.manifest.v1+json' } };
        },
      },
    });
    expect(fallbackRes.digest).toBe(DIGEST_NEW);
    expect(flyLookups).toEqual(['ghcr.io/acme/app:dev']);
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
  let manifestPaths: string[];
  let liveImageTag: string | undefined;
  let missingDockerHubTag: boolean;
  let dockerHubRateLimited: boolean;
  let runtime: RuntimeContext;
  let failMachineUpdate: boolean;
  let machineUpdateCalls: Array<{ machineId: string; image: string }>;
  let liveMachineImages: Map<string, string>;
  let liveMachineDigest: string | undefined;
  let flyImageLookups: string[];
  let flyResolvedDigest: string | undefined;
  let failMachineId: string | null;
  let holdMachineUpdate: (() => Promise<void>) | null;
  let remoteDeployments: Array<{ id: number; status: string; created_at: string; git: { ref: string } }>;
  let deploymentLookupUnavailable: boolean;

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
        if (u.host === 'auth.docker.io' && u.pathname === '/token') {
          expect(req.headers?.Authorization).toBe('Basic ' + btoa('hub-user:hub-read-token'));
          expect(u.searchParams.get('scope')).toBe('repository:org/relay:pull');
          return ok({ token: 'hub-bearer' });
        }
        if (u.host === 'hub.docker.com') {
          return { ...ok({}), status: 403, statusText: 'Forbidden' };
        }
        if (u.host === 'ghcr.io' && u.pathname === '/token') {
          if (registryUnauthorized) {
            return { status: 403, statusText: 'Forbidden', headers: {}, bodyText: 'denied', latencyMs: 2 };
          }
          return ok({ token: 'ghcr_tok_ok' }, { 'content-type': 'application/json' });
        }
        if (u.host === 'registry-1.docker.io' && u.pathname.startsWith('/v2/org/relay/manifests/')) {
          manifestPaths.push(`${u.host}${u.pathname}`);
          if (dockerHubRateLimited && req.headers?.Authorization !== 'Bearer hub-bearer') {
            return { ...ok({}), status: 429, statusText: 'Too Many Requests' };
          }
          if (missingDockerHubTag) return { ...ok({}), status: 404, statusText: 'Not Found' };
          return ok({}, { 'docker-content-digest': remoteDigest });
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
          const { variables } = JSON.parse(String(req.body)) as { variables?: { appName: string; imageRef: string } };
          if (variables?.imageRef) {
            expect(u.host).toBe('api.fly.io');
            expect(variables.appName).toBe('relay-api');
            flyImageLookups.push(variables.imageRef);
            const image = flyResolvedDigest ? {
              ref: variables.imageRef.replace(/^docker\.io\//, 'docker-hub-mirror.fly.io/'),
              digest: flyResolvedDigest,
              manifest: { mediaType: 'application/vnd.oci.image.manifest.v1+json' },
            } : null;
            return ok({ data: { app: { image } } });
          }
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
        if (u.pathname === '/api/v1/apps/relay-api/deployments') {
          if (req.method !== 'POST') return ok({ data: remoteDeployments });
          const { ref } = JSON.parse(String(req.body)) as { ref: string };
          const deployment = {
            id: 100 + remoteDeployments.length,
            status: 'running',
            created_at: new Date().toISOString(),
            git: { ref },
          };
          remoteDeployments.unshift(deployment);
          return ok({ data: deployment });
        }
        const deployment = u.pathname.match(/^\/api\/v1\/apps\/relay-api\/deployments\/(\d+)$/);
        if (deployment) {
          if (deploymentLookupUnavailable) {
            return { status: 503, statusText: 'Unavailable', headers: {}, bodyText: '', latencyMs: 3 };
          }
          return ok({ data: remoteDeployments.find((item) => item.id === Number(deployment[1])) });
        }
        if (u.pathname === '/v1/apps/relay-api/machines') {
          return ok([...liveMachineImages].map(([id, image]) => (
            {
              id,
              name: id,
              state: 'started',
              region: 'sin',
              image_ref: { digest: liveMachineDigest ?? (image.includes('@') ? image.split('@')[1] : DIGEST_OLD), tag: liveImageTag },
              config: {
                image,
                guest: { cpus: 1, cpu_kind: 'shared', memory_mb: 256 },
              },
              checks: [{ status: 'passing' }],
            }
          )));
        }
        if (/^\/v1\/apps\/relay-api\/machines\/m_\d+\/lease$/.test(u.pathname)) {
          if (req.method === 'POST') {
            return ok({ status: 'success', data: { nonce: 'lease_1', expires_at: Date.now() + 30000 } });
          }
          return ok({ status: 'success' });
        }
        const machine = u.pathname.match(/^\/v1\/apps\/relay-api\/machines\/(m_\d+)$/)?.[1];
        if (machine && req.method === 'POST') {
          if (failMachineUpdate || machine === failMachineId) {
            return { status: 500, statusText: 'Internal Error', headers: {}, bodyText: 'machine update failed', latencyMs: 3 };
          }
          await holdMachineUpdate?.();
          const payload = JSON.parse(String(req.body ?? '{}')) as { config?: { image?: string } };
          const image = payload.config?.image ?? '';
          liveMachineImages.set(machine, image);
          machineUpdateCalls.push({ machineId: machine, image });
          return ok({ id: machine, state: 'started', region: 'sin' });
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
  let sync: ReturnType<typeof createCoreApp>['sync'];

  beforeEach(async () => {
    remoteDigest = DIGEST_OLD;
    remoteIsMultiArch = false;
    remotePlatformDigests = [];
    registryUnauthorized = false;
    manifestPaths = [];
    liveImageTag = undefined;
    missingDockerHubTag = false;
    dockerHubRateLimited = false;
    failMachineUpdate = false;
    machineUpdateCalls = [];
    liveMachineImages = new Map([['m_001', 'ghcr.io/org/relay:v1']]);
    liveMachineDigest = undefined;
    flyImageLookups = [];
    flyResolvedDigest = undefined;
    failMachineId = null;
    holdMachineUpdate = null;
    remoteDeployments = [];
    deploymentLookupUnavailable = false;

    db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    cache = new BoundedMemoryCache(500, 1024 * 1024);
    monitor = new NodeSelfMonitor();

    runtime = {
      db,
      cache,
      transport: createStubTransport(),
      capabilities: createNodeCapabilities({ version: '1.0.0', gitCommit: 'test', buildTime: 'now', flyctlVersion: null }),
      budget: DOCKER_DEFAULT_BUDGET,
      masterEncryptionKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      sessionSecret: 'test-session-secret-0123456789abcdef',
      bootstrapToken: 'test-bootstrap-token-use-only-in-tests',
      getDiagnostics: (jobStats, budgetStats) => monitor.collect(db, cache, DOCKER_DEFAULT_BUDGET, jobStats, budgetStats),
    };

    const bundle = createCoreApp(runtime);
    app = bundle.app;
    sync = bundle.sync;

    const boot = await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'strong-password-123', bootstrapToken: runtime.bootstrapToken }),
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

  const deploy = (body: Record<string, unknown>) => app.request('/api/v1/apps/relay-api/deployments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ accountId, ...body }),
  });

  const saveUpdateTag = (tag: string | null, selectedAccountId = accountId) => app.request('/api/v1/apps/relay-api/image-update-tag', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ accountId: selectedAccountId, tag }),
  });

  it('saves a tag for a digest-only app and uses it after sync without updating on save', async () => {
    const currentImage = `docker-hub-mirror.fly.io/org/relay@${DIGEST_OLD}`;
    liveMachineImages.set('m_001', currentImage);
    await sync.syncAccount(accountId);
    expect((await saveUpdateTag('latest', 'other-account')).status).toBe(404);
    expect((await saveUpdateTag('docker.io/another/repository:dev')).status).toBe(400);
    const saved = await saveUpdateTag(' latest ');
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ imageUpdateTag: 'latest' });
    expect(flyImageLookups).toEqual([]);
    expect(machineUpdateCalls).toEqual([]);

    await sync.syncAccount(accountId);
    const detail = await app.request(`/api/v1/apps/relay-api?accountId=${accountId}`, { headers: { Cookie: cookie } });
    expect(await detail.json()).toMatchObject({ app: { current_image: currentImage, image_update_tag: 'latest' } });

    flyResolvedDigest = DIGEST_OLD;
    const same = await deploy({ deployType: 'pull_latest' });
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ updated: false });
    expect(manifestPaths).toEqual(['registry-1.docker.io/v2/org/relay/manifests/latest']);
    expect(flyImageLookups).toEqual([]);
    expect(machineUpdateCalls).toEqual([]);

    const cleared = await saveUpdateTag(null);
    expect(await cleared.json()).toEqual({ imageUpdateTag: null });
    expect((await deploy({ deployType: 'pull_latest' })).status).toBe(422);
    expect(manifestPaths).toEqual(['registry-1.docker.io/v2/org/relay/manifests/latest']);
    expect(flyImageLookups).toEqual([]);
  });

  it.each(['latest', 'dev'])('falls back to Fly remote image resolution when Docker Hub is rate limited for %s', async (tag) => {
    liveMachineImages.set('m_001', `docker-hub-mirror.fly.io/org/relay:${tag}@${DIGEST_OLD}`);
    flyResolvedDigest = DIGEST_NEW;
    dockerHubRateLimited = true;

    const res = await deploy({ deployType: 'pull_latest' });
    expect(res.status).toBe(201);
    expect(manifestPaths).toEqual([`registry-1.docker.io/v2/org/relay/manifests/${tag}`]);
    expect(flyImageLookups).toEqual([`docker.io/org/relay:${tag}`]);
    expect(machineUpdateCalls).toEqual([{ machineId: 'm_001', image: `docker-hub-mirror.fly.io/org/relay:${tag}@${DIGEST_NEW}` }]);
  });

  it('ignores stale Fly GraphQL digest when GHCR has a newer multi-arch image and stays noop after rollout', async () => {
    liveMachineImages.set('m_001', 'ghcr.io/org/relay:v1');
    liveMachineDigest = DIGEST_OLD;
    remoteDigest = DIGEST_NEW;
    remoteIsMultiArch = true;
    remotePlatformDigests = [DIGEST_AMD64];
    flyResolvedDigest = DIGEST_OLD;

    const updated = await deploy({ deployType: 'pull_latest' });
    expect(updated.status).toBe(201);
    expect(await updated.json()).toMatchObject({
      updated: true,
      digest: DIGEST_NEW,
      image: `ghcr.io/org/relay:v1@${DIGEST_NEW}`,
    });
    expect(flyImageLookups).toEqual([]);
    expect(machineUpdateCalls).toEqual([{ machineId: 'm_001', image: `ghcr.io/org/relay:v1@${DIGEST_NEW}` }]);

    // After rollout, Fly reports the running linux/amd64 platform digest
    liveMachineDigest = DIGEST_AMD64;
    const noop = await deploy({ deployType: 'pull_latest' });
    expect(noop.status).toBe(200);
    expect(await noop.json()).toMatchObject({ updated: false, reason: 'already latest', digest: DIGEST_NEW });
    expect(flyImageLookups).toEqual([]);
    expect(machineUpdateCalls).toHaveLength(1);
  });

  it('falls back to Fly remote image resolution when a private registry returns 401/403', async () => {
    registryUnauthorized = true;
    flyResolvedDigest = DIGEST_NEW;

    const res = await deploy({ deployType: 'pull_latest' });
    expect(res.status).toBe(201);
    expect(flyImageLookups).toEqual(['ghcr.io/org/relay:v1']);
    expect(machineUpdateCalls).toEqual([{ machineId: 'm_001', image: `ghcr.io/org/relay:v1@${DIGEST_NEW}` }]);
  });

  it.each(['', `@${DIGEST_OLD}`])('rejects an untagged image %s before looking up a registry', async (suffix) => {
    liveMachineImages.set('m_001', `docker-hub-mirror.fly.io/org/relay${suffix}`);
    await db.execute('UPDATE apps_snapshot SET current_image = ? WHERE app_name = ?', ['docker.io/org/relay', 'relay-api']);
    flyResolvedDigest = DIGEST_NEW;

    const res = await deploy({ deployType: 'pull_latest' });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: {
      code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('No image tag is recorded'),
    } });
    expect(flyImageLookups).toEqual([]);
    expect(manifestPaths).toEqual([]);
    expect(machineUpdateCalls).toEqual([]);
  });

  it('does not redeploy when Fly fallback resolves to the running digest even if config pins an image index', async () => {
    liveMachineImages.set('m_001', `docker.io/org/relay:latest@${DIGEST_OLD}`);
    liveMachineDigest = DIGEST_AMD64;
    flyResolvedDigest = DIGEST_AMD64;
    dockerHubRateLimited = true;

    const res = await deploy({ deployType: 'pull_latest' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ updated: false, digest: DIGEST_AMD64 });
    expect(manifestPaths).toEqual(['registry-1.docker.io/v2/org/relay/manifests/latest']);
    expect(flyImageLookups).toEqual(['docker.io/org/relay:latest']);
    expect(machineUpdateCalls).toEqual([]);
  });

  it('logs the Docker Hub fallback HTTP status when the manifest lookup is rate limited', async () => {
    liveMachineImages.set('m_001', `docker-hub-mirror.fly.io/org/relay:dev@${DIGEST_OLD}`);
    dockerHubRateLimited = true;
    const res = await deploy({ deployType: 'pull_latest' });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: { details: { fallbackStatus: 403 } } });
    const log = await db.queryOne<{ details_json: string }>(
      "SELECT details_json FROM system_logs WHERE category = 'deploy' AND app_name = 'relay-api'",
    );
    expect(JSON.parse(log?.details_json ?? '{}')).toMatchObject({ registryStatus: 429, fallbackStatus: 403, outcome: 'http_error', tag: 'dev' });
    expect(machineUpdateCalls).toEqual([]);
  });

  it('uses server-side Docker Hub credentials for a pull-latest request without credentials in the body', async () => {
    runtime.dockerHubCredentials = { username: 'hub-user', password: 'hub-read-token' };
    dockerHubRateLimited = true;
    remoteDigest = DIGEST_NEW;
    liveMachineImages.set('m_001', `docker-hub-mirror.fly.io/org/relay:latest@${DIGEST_OLD}`);

    const res = await deploy({ deployType: 'pull_latest' });
    expect(res.status).toBe(201);
    expect(manifestPaths).toEqual(['registry-1.docker.io/v2/org/relay/manifests/latest']);
    expect(machineUpdateCalls).toEqual([{ machineId: 'm_001', image: `docker.io/org/relay:latest@${DIGEST_NEW}` }]);
  });

  it.each([
    { configTag: ':latest', flyTag: undefined, expectedTag: 'latest' },
    { configTag: '', flyTag: 'dev', expectedTag: 'dev' },
    { configTag: ':stable', flyTag: 'dev', expectedTag: 'stable' },
  ])('resolves a mirrored image through Docker Hub using $expectedTag', async ({ configTag, flyTag, expectedTag }) => {
    const image = `docker-hub-mirror.fly.io/org/relay${configTag}@${DIGEST_OLD}`;
    liveMachineImages.set('m_001', image);
    liveImageTag = flyTag;
    await db.execute('UPDATE apps_snapshot SET current_image = ? WHERE app_name = ?', [image, 'relay-api']);
    remoteDigest = DIGEST_NEW;

    const res = await deploy({ deployType: 'pull_latest' });
    expect(res.status).toBe(201);
    const target = `docker.io/org/relay:${expectedTag}@${DIGEST_NEW}`;
    expect(manifestPaths).toEqual([`registry-1.docker.io/v2/org/relay/manifests/${expectedTag}`]);
    expect(await res.json()).toMatchObject({ image: target, previousDigest: DIGEST_OLD });
    expect(machineUpdateCalls).toEqual([{ machineId: 'm_001', image: target }]);

    liveImageTag = undefined;
    liveMachineImages.set('m_001', `docker-hub-mirror.fly.io/org/relay@${DIGEST_NEW}`);
    await sync.syncAccount(accountId);
    expect(await db.queryOne('SELECT current_image FROM apps_snapshot WHERE app_name = ?', ['relay-api']))
      .toEqual({ current_image: target });
  });

  it('reports a missing configured tag without falling back to latest or updating Machines', async () => {
    liveMachineImages.set('m_001', `docker-hub-mirror.fly.io/org/relay:dev@${DIGEST_OLD}`);
    missingDockerHubTag = true;

    const res = await deploy({ deployType: 'pull_latest' });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { message: expect.stringContaining('docker.io/org/relay:dev') } });
    expect(flyImageLookups).toEqual(['docker.io/org/relay:dev']);
    expect(manifestPaths).toEqual(['registry-1.docker.io/v2/org/relay/manifests/dev']);
    expect(machineUpdateCalls).toEqual([]);
  });

  it.each([
    { tag: 'dev', machineTag: 'dev', configuredTag: null },
    { tag: 'dev', machineTag: 'latest', configuredTag: 'dev' },
    { tag: null, machineTag: undefined, configuredTag: null },
  ])('uses the selected tag in automatic rolling updates ($tag, configured $configuredTag)', async ({ tag, machineTag, configuredTag }) => {
    runtime.dockerHubCredentials = { username: 'hub-user', password: 'hub-read-token' };
    dockerHubRateLimited = true;
    liveMachineImages.set('m_001', `docker-hub-mirror.fly.io/org/relay@${DIGEST_OLD}`);
    liveImageTag = machineTag;
    await sync.syncAccount(accountId);
    if (configuredTag) expect((await saveUpdateTag(configuredTag)).status).toBe(200);
    remoteDigest = DIGEST_NEW;

    const rule = await app.request('/api/v1/automation/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Check dev tag',
        ruleType: 'auto_image_update',
        scopeType: 'app',
        condition: { intervalSec: 3600, appNames: ['relay-api'] },
        action: { mode: 'auto_update', notifyOnUpdate: false },
      }),
    });
    expect(rule.status).toBe(201);
    const { id } = await rule.json() as { id: string };
    const run = await app.request(`/api/v1/automation/rules/${id}/run`, { method: 'POST', headers: { Cookie: cookie } });
    expect(run.status).toBe(200);
    if (!tag) {
      expect(await run.json()).toMatchObject({ unsupportedCount: 1, updatedCount: 0, items: [{
        status: 'unsupported', message: expect.stringContaining('No image tag is recorded'),
      }] });
      expect(manifestPaths).toEqual([]);
      expect(machineUpdateCalls).toEqual([]);
      return;
    }
    expect(await run.json()).toMatchObject({ updatedCount: 1, items: [{ status: 'updated' }] });
    expect(manifestPaths).toEqual(['registry-1.docker.io/v2/org/relay/manifests/dev']);
    expect(machineUpdateCalls).toEqual([{ machineId: 'm_001', image: `docker.io/org/relay:dev@${DIGEST_NEW}` }]);
  });

  it.each([
    ['complete', 'succeeded'],
    ['failed', 'failed'],
    ['stopped', 'cancelled'],
  ])('reconciles an upstream source deployment in %s before allowing another', async (remoteStatus, localStatus) => {
    const first = await deploy({ deployType: 'source', ref: 'main' });
    expect(first.status).toBe(201);
    const { id } = await first.json() as { id: string };
    expect(await db.queryOne('SELECT remote_deployment_id, status FROM deployments WHERE id = ?', [id]))
      .toEqual({ remote_deployment_id: '100', status: 'running' });

    expect((await deploy({ deployType: 'source', ref: 'main' })).status).toBe(409);
    remoteDeployments[0]!.status = remoteStatus;
    expect((await deploy({ deployType: 'source', ref: 'main' })).status).toBe(201);
    expect(await db.queryOne('SELECT status, finished_at FROM deployments WHERE id = ?', [id]))
      .toEqual({ status: localStatus, finished_at: expect.any(String) });
  });

  it('keeps an unknown or unavailable source state locked, and repairs a legacy missing remote ID', async () => {
    const first = await deploy({ deployType: 'source', ref: 'refs/heads/main' });
    expect(first.status).toBe(201);
    const { id } = await first.json() as { id: string };
    remoteDeployments[0]!.status = 'unknown_new_status';
    expect((await deploy({ deployType: 'source', ref: 'main' })).status).toBe(409);
    remoteDeployments[0]!.status = 'complete';
    deploymentLookupUnavailable = true;
    expect((await deploy({ deployType: 'source', ref: 'main' })).status).toBe(409);
    expect(await db.queryOne('SELECT status FROM deployments WHERE id = ?', [id])).toEqual({ status: 'running' });

    await db.execute("UPDATE deployments SET remote_deployment_id = '' WHERE id = ?", [id]);
    deploymentLookupUnavailable = false;
    remoteDeployments.push({ ...remoteDeployments[0]!, id: 999 });
    expect((await deploy({ deployType: 'source', ref: 'main' })).status).toBe(409);
    remoteDeployments.pop();
    const list = await app.request(`/api/v1/apps/relay-api/deployments?accountId=${accountId}`, {
      headers: { Cookie: cookie },
    });
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ local: [{ id, remote_deployment_id: '100', status: 'succeeded' }] });
  });

  it('reconciles the active source rows shown in the general deployment list', async () => {
    const first = await deploy({ deployType: 'source', ref: 'main' });
    expect(first.status).toBe(201);
    const { id } = await first.json() as { id: string };
    remoteDeployments[0]!.status = 'complete';
    const list = await app.request('/api/v1/deployments?appName=relay-api', { headers: { Cookie: cookie } });
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ items: [{ id, status: 'succeeded' }] });
  });

  it('retries a partially failed rollout under the same key and updates only the remaining machine', async () => {
    liveMachineImages.set('m_002', 'ghcr.io/org/relay:v1');
    remoteDigest = DIGEST_NEW;
    failMachineId = 'm_002';
    const body = { deployType: 'pull_latest', idempotencyKey: 'rollout-retry' };
    const first = await deploy(body);
    expect(first.status).toBeGreaterThanOrEqual(500);
    const failed = await db.queryOne<{ id: string; status: string }>(
      'SELECT id, status FROM deployments WHERE idempotency_key = ?',
      [body.idempotencyKey],
    );
    expect(failed?.status).toBe('failed');
    expect(machineUpdateCalls.map((call) => call.machineId)).toEqual(['m_001']);

    failMachineId = null;
    let started!: () => void;
    let finish!: () => void;
    const updateStarted = new Promise<void>((resolve) => { started = resolve; });
    const updateCanFinish = new Promise<void>((resolve) => { finish = resolve; });
    holdMachineUpdate = () => { started(); return updateCanFinish; };
    const retry = deploy(body);
    try {
      const earlyResponse = await Promise.race([updateStarted, retry]);
      expect(earlyResponse).toBeUndefined();
      expect((await deploy(body)).status).toBe(409);
    } finally {
      finish();
    }
    const response = await retry;
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ id: failed?.id, updatedMachines: ['m_002'] });
    expect(machineUpdateCalls.map((call) => call.machineId)).toEqual(['m_001', 'm_002']);
    expect(await db.queryOne(
      'SELECT id, status, error_message, previous_image_digest FROM deployments WHERE idempotency_key = ?',
      [body.idempotencyKey],
    )).toEqual({ id: failed?.id, status: 'succeeded', error_message: null, previous_image_digest: DIGEST_OLD });
    const replay = await deploy(body);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ id: failed?.id, reason: 'idempotent_replay' });
    expect(machineUpdateCalls.map((call) => call.machineId)).toEqual(['m_001', 'm_002']);
  });

  it('resumes a failed image rule against live machines when the available snapshot looks current', async () => {
    expect((await deploy({ deployType: 'source', ref: 'main' })).status).toBe(201);
    remoteDeployments[0]!.status = 'complete';
    liveMachineImages.set('m_002', 'ghcr.io/org/relay:v1');
    remoteDigest = DIGEST_NEW;
    failMachineId = 'm_002';

    const rule = await app.request('/api/v1/automation/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Relay Image Rule',
        ruleType: 'auto_image_update',
        scopeType: 'app',
        condition: { intervalSec: 3600, appNames: ['relay-api'] },
        action: { mode: 'auto_update', notifyOnUpdate: false },
      }),
    });
    expect(rule.status).toBe(201);
    const { id } = await rule.json() as { id: string };
    const run = () => app.request(`/api/v1/automation/rules/${id}/run`, { method: 'POST', headers: { Cookie: cookie } });
    const initialRun = await run();
    expect(initialRun.status).toBe(200);
    expect(await initialRun.json()).toMatchObject({ failedCount: 1, items: [{ status: 'update_failed' }] });
    expect(machineUpdateCalls.map((call) => call.machineId)).toEqual(['m_001']);
    expect(await db.queryOne("SELECT status FROM deployments WHERE deploy_type = 'source'")).toEqual({ status: 'succeeded' });
    // Only the first machine was part of the prior snapshot.
    await db.execute("UPDATE machines_snapshot SET image_digest = ? WHERE machine_id = 'm_001'", [DIGEST_NEW]);
    failMachineId = null;

    const retry = await run();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ updatedCount: 1, items: [{ status: 'updated' }] });
    expect(machineUpdateCalls.map((call) => call.machineId)).toEqual(['m_001', 'm_002']);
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
