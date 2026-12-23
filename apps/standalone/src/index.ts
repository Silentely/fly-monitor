import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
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

  const resolvedStaticDir = await realpath(staticDir).catch(() => resolve(staticDir));
  const resolvedStaticPrefix = resolvedStaticDir.endsWith(sep) ? resolvedStaticDir : `${resolvedStaticDir}${sep}`;

  // Serve built frontend static assets + SPA fallback (async I/O + realpath symlink guard)
  app.get('*', async (c) => {
    const reqPath = c.req.path === '/' ? '/index.html' : c.req.path;
    const safePath = resolve(resolvedStaticDir, `.${reqPath}`);
    if (safePath === resolvedStaticDir || safePath.startsWith(resolvedStaticPrefix)) {
      try {
        const realFilePath = await realpath(safePath);
        if (realFilePath === resolvedStaticDir || realFilePath.startsWith(resolvedStaticPrefix)) {
          const st = await stat(realFilePath);
          if (st.isFile()) {
            const ext = extname(realFilePath);
            const body = await readFile(realFilePath);
            return c.body(body, 200, {
              'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
              'Cache-Control': reqPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
            });
          }
        }
      } catch {
        // Fall through to SPA index.html
      }
    }
    const indexPath = join(resolvedStaticDir, 'index.html');
    try {
      const html = await readFile(indexPath);
      return c.body(html, 200, { 'Content-Type': 'text/html; charset=utf-8' });
    } catch {
      return c.text('Fly Monitor API is running. Build frontend with `pnpm build:web` to serve UI.', 200);
    }
  });

  // Lightweight persistent background scheduler (every 60s, bounded batch, non-reentrant)
  let schedulerTimer: NodeJS.Timeout | null = null;
  let schedulerStopped = false;
  let schedulerInFlight: Promise<void> | null = null;
  if (opts.enableScheduler !== false) {
    const runSchedulerTick = () => {
      if (schedulerStopped || schedulerInFlight) return;
      schedulerInFlight = (async () => {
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
      })().finally(() => {
        schedulerInFlight = null;
      });
    };
    schedulerTimer = setInterval(runSchedulerTick, 60_000);
    schedulerTimer.unref();
  }

  const server = serve({
    fetch: (request, env) => app.fetch(request, { clientAddress: env.incoming.socket.remoteAddress }),
    port,
    hostname: host,
  });

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      schedulerStopped = true;
      if (schedulerTimer) {
        clearInterval(schedulerTimer);
        schedulerTimer = null;
      }
      selfMonitor.stop();

      const waitWithTimeout = async (promise: Promise<unknown>, timeoutMs: number) => {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            promise,
            new Promise<void>((resolveTimeout) => {
              timer = setTimeout(resolveTimeout, timeoutMs);
              timer.unref();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };

      const closeServerPromise = new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        if ('closeIdleConnections' in server && typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }
      });

      let timedOut = false;
      await waitWithTimeout(
        Promise.allSettled([
          closeServerPromise,
          schedulerInFlight ?? Promise.resolve(),
        ]),
        5_000,
      ).then(() => {
        if (schedulerInFlight) timedOut = true;
      });
      if (timedOut) {
        console.warn('[fly-monitor] Graceful shutdown timed out while waiting for active scheduler tick; closing resources.');
      }

      transport.destroy();
      await db.close();
    })();
    return shutdownPromise;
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
