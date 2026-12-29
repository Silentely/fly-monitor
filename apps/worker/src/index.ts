import { CLOUDFLARE_DEFAULT_BUDGET, type RuntimeContext } from '@fly-monitor/shared';
import {
  CloudflareAccountTransport,
  CloudflareD1Provider,
  CloudflareKVCacheProvider,
  CloudflareR2Provider,
  NoopCacheProvider,
  collectCloudflareDiagnostics,
  createCloudflareCapabilities,
  type D1DatabaseLike,
  type KVNamespaceLike,
  type R2BucketLike,
} from '@fly-monitor/runtime-cloudflare';
import { createCoreApp, requireRuntimeSecret } from '@fly-monitor/core';

export interface WorkerEnv {
  DB: D1DatabaseLike;
  CACHE?: KVNamespaceLike;
  BACKUPS?: R2BucketLike;
  ASSETS?: { fetch(req: Request): Promise<Response> };
  MASTER_ENCRYPTION_KEY?: string;
  SESSION_SECRET?: string;
  BOOTSTRAP_TOKEN?: string;
  DOCKER_HUB_USERNAME?: string;
  DOCKER_HUB_TOKEN?: string;
  APP_VERSION?: string;
  GIT_COMMIT?: string;
  BUILD_TIME?: string;
}

const WORKER_BOOT_TIME = new Date().toISOString();
const SHARED_TRANSPORT = new CloudflareAccountTransport();

function createRuntimeFromEnv(env: WorkerEnv): RuntimeContext {
  const masterEncryptionKey = requireRuntimeSecret('MASTER_ENCRYPTION_KEY', env.MASTER_ENCRYPTION_KEY);
  const sessionSecret = requireRuntimeSecret('SESSION_SECRET', env.SESSION_SECRET);
  const dockerHubUsername = env.DOCKER_HUB_USERNAME?.trim();
  const dockerHubToken = env.DOCKER_HUB_TOKEN?.trim();
  const db = new CloudflareD1Provider(env.DB);
  const cache = env.CACHE ? new CloudflareKVCacheProvider(env.CACHE) : new NoopCacheProvider();
  const objectStorage = new CloudflareR2Provider(env.BACKUPS);
  const transport = SHARED_TRANSPORT;
  const budget = CLOUDFLARE_DEFAULT_BUDGET;
  const capabilities = createCloudflareCapabilities({
    version: env.APP_VERSION?.trim() || '1.0.0',
    gitCommit: env.GIT_COMMIT?.trim() || 'local',
    buildTime: env.BUILD_TIME?.trim() || WORKER_BOOT_TIME,
    hasKV: Boolean(env.CACHE),
    hasR2: Boolean(env.BACKUPS),
  });

  return {
    db,
    cache,
    transport,
    objectStorage,
    capabilities,
    budget,
    masterEncryptionKey,
    sessionSecret,
    bootstrapToken: env.BOOTSTRAP_TOKEN,
    dockerHubCredentials: dockerHubUsername && dockerHubToken ? { username: dockerHubUsername, password: dockerHubToken } : undefined,
    getDiagnostics: (jobStats, budgetStats) =>
      collectCloudflareDiagnostics(cache, budget, jobStats, budgetStats),
  };
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void; props?: unknown },
  ): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || url.pathname === '/healthz' || url.pathname === '/readyz') {
      const runtime = createRuntimeFromEnv(env);
      const { app } = createCoreApp(runtime);
      return app.fetch(request, { clientAddress: request.headers.get('CF-Connecting-IP') ?? undefined }, ctx as never);
    }

    // Delegate static assets & SPA routes to Workers Static Assets
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status !== 404) return assetRes;
      // SPA history fallback for client-side routes
      return env.ASSETS.fetch(new Request(new URL('/index.html', url.origin), request));
    }

    return new Response('Fly Monitor Worker API is running. Static assets binding not attached.', { status: 200 });
  },

  async scheduled(
    _event: { cron: string; scheduledTime: number },
    env: WorkerEnv,
    ctx: { waitUntil(p: Promise<unknown>): void },
  ): Promise<void> {
    const runtime = createRuntimeFromEnv(env);
    const { jobs, budget, systemLogs } = createCoreApp(runtime);
    ctx.waitUntil(
      (async () => {
        try {
          // Bound both enqueue fan-out and batch execution to stay well within Cloudflare Free 50 subrequests / 10ms CPU
          try {
            await jobs.scheduleDueJobs({ maxEnqueue: 10 });
          } catch (err) {
            await systemLogs.error('jobs', `Cloudflare cron enqueue failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          await jobs.processBatch(1);
        } catch (err) {
          await systemLogs.error('jobs', `Cloudflare cron tick failed: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          await budget.flushDbWrites();
        }
      })(),
    );
  },
};
