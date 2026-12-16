import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { DOCKER_DEFAULT_BUDGET, type RuntimeContext } from '@fly-monitor/shared';
import { runMigrations } from '@fly-monitor/database';
import {
  BoundedMemoryCache,
  NodeAccountTransport,
  NodeFlyctlAdapter,
  NodeSelfMonitor,
  NodeSqliteProvider,
  createNodeCapabilities,
} from '@fly-monitor/runtime-node';
import { createCoreApp, requireRuntimeSecret } from '@fly-monitor/core';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

const SERVER_BOOT_TIME = new Date().toISOString();

export interface StandaloneServerOptions {
  port?: number;
  host?: string;
  dbPath?: string;
  staticDir?: string;
  masterEncryptionKey?: string;
  sessionSecret?: string;
  bootstrapToken?: string;
  enableScheduler?: boolean;
}

export async function startStandaloneServer(opts: StandaloneServerOptions = {}) {
  const port = opts.port ?? Number(process.env.PORT ?? 8080);
  const host = opts.host ?? process.env.HOST ?? '0.0.0.0';
  const dataDir = process.env.DATA_DIR ?? resolve(process.cwd(), 'data');
  const dbPath = opts.dbPath ?? process.env.SQLITE_PATH ?? join(dataDir, 'fly-monitor.sqlite');
  const staticDir = opts.staticDir ?? process.env.STATIC_DIR ?? resolve(process.cwd(), 'web/dist');

  const masterEncryptionKey = requireRuntimeSecret('MASTER_ENCRYPTION_KEY', opts.masterEncryptionKey ?? process.env.MASTER_ENCRYPTION_KEY);
  const sessionSecret = requireRuntimeSecret('SESSION_SECRET', opts.sessionSecret ?? process.env.SESSION_SECRET);
  const bootstrapToken = opts.bootstrapToken ?? process.env.BOOTSTRAP_TOKEN;
  const dockerHubUsername = process.env.DOCKER_HUB_USERNAME?.trim();
  const dockerHubToken = process.env.DOCKER_HUB_TOKEN?.trim();

  const db = new NodeSqliteProvider(dbPath);
  await runMigrations(db);

  const budget = {
    ...DOCKER_DEFAULT_BUDGET,
    maxCacheEntries: Number(process.env.MAX_CACHE_ENTRIES ?? DOCKER_DEFAULT_BUDGET.maxCacheEntries),
  };
  const cache = new BoundedMemoryCache(budget.maxCacheEntries, budget.maxCacheBytes);
  const transport = new NodeAccountTransport();
  const flyctl = new NodeFlyctlAdapter({
    enabled: process.env.ENABLE_FLYCTL !== 'false',
    maxConcurrency: budget.maxCliConcurrency,
  });
  const flyctlVersion = await flyctl.getVersion();
  const selfMonitor = new NodeSelfMonitor();

  const capabilities = createNodeCapabilities({
    version: process.env.APP_VERSION?.trim() || '1.0.0',
    gitCommit: process.env.GIT_COMMIT?.trim() || 'local',
    buildTime: process.env.BUILD_TIME?.trim() || SERVER_BOOT_TIME,
    flyctlVersion,
  });

  let lastSchedulerSuccessAt: string | null = null;
  const runtime: RuntimeContext = {
    db,
    cache,
    transport,
    flyctl,
    capabilities,
    budget,
    masterEncryptionKey,
    sessionSecret,
    bootstrapToken,
    dockerHubCredentials: dockerHubUsername && dockerHubToken ? { username: dockerHubUsername, password: dockerHubToken } : undefined,
    getDiagnostics: async (jobStats, budgetStats) => ({
      ...await selfMonitor.collect(db, cache, budget, jobStats, budgetStats),
      scheduler: { enabled: opts.enableScheduler !== false, lastSuccessAt: lastSchedulerSuccessAt },
    }),
  };

  const { app, jobs, systemLogs } = createCoreApp(runtime);
  await systemLogs.info('system', `Standalone server initialized (host=${host}, port=${port})`, {
    details: { runtime: 'docker', flyctlVersion: flyctlVersion ?? null },
  });

  // Serve built frontend static assets + SPA fallback
  app.get('*', (c) => {
    const reqPath = c.req.path === '/' ? '/index.html' : c.req.path;
    const safePath = resolve(staticDir, `.${reqPath}`);
    if (safePath.startsWith(resolve(staticDir)) && existsSync(safePath) && statSync(safePath).isFile()) {
      const ext = extname(safePath);
      const body = readFileSync(safePath);
      return c.body(body, 200, {
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'Cache-Control': reqPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      });
    }
    const indexPath = join(staticDir, 'index.html');
    if (existsSync(indexPath)) {
      return c.body(readFileSync(indexPath), 200, { 'Content-Type': 'text/html; charset=utf-8' });
    }
    return c.text('Fly Monitor API is running. Build frontend with `pnpm build:web` to serve UI.', 200);
  });

  // Lightweight persistent background scheduler (every 60s, bounded batch)
  let schedulerTimer: NodeJS.Timeout | null = null;
  if (opts.enableScheduler !== false) {
    schedulerTimer = setInterval(async () => {
      try {
        await jobs.scheduleDueJobs();
        await jobs.processBatch(3);
        lastSchedulerSuccessAt = new Date().toISOString();
      } catch (err) {
        // Isolated scheduler tick
        await systemLogs.error('jobs', `Background scheduler tick failed: ${err instanceof Error ? err.message : String(err)}`, {
          details: { lastSchedulerSuccessAt },
        });
      }
    }, 60_000);
    schedulerTimer.unref();
  }

  const server = serve({
    fetch: (request, env) => app.fetch(request, { clientAddress: env.incoming.socket.remoteAddress }),
    port,
    hostname: host,
  });

  const shutdown = async () => {
    if (schedulerTimer) clearInterval(schedulerTimer);
    selfMonitor.stop();
    transport.destroy();
    server.close();
    await db.close();
  };

  return { server, app, runtime, shutdown };
}

// Direct CLI execution guard
const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith('apps/standalone/src/index.ts') ||
    process.argv[1].endsWith('apps/standalone/dist/index.js'));

if (isMain) {
  startStandaloneServer()
    .then(({ shutdown }) => {
      const port = process.env.PORT ?? 8080;
      console.log(`[fly-monitor] Docker Standalone server listening on http://0.0.0.0:${port}`);
      for (const sig of ['SIGINT', 'SIGTERM'] as const) {
        process.on(sig, () => {
          console.log(`[fly-monitor] Received ${sig}, shutting down gracefully...`);
          shutdown().finally(() => process.exit(0));
        });
      }
    })
    .catch((err) => {
      console.error('[fly-monitor] Failed to start server:', err);
      process.exit(1);
    });
}
