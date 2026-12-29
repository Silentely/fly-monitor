import { readFile, realpath, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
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

const STATIC_SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const target = etag.replace(/^W\//, '');
  return header
    .split(',')
    .map((part) => part.trim())
    .some((part) => part === '*' || part.replace(/^W\//, '') === target);
}

function parseIpv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return null;
    const octet = Number(p);
    if (octet < 0 || octet > 255) return null;
    num = ((num << 8) | octet) >>> 0;
  }
  return num;
}

function normalizeRemoteIp(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^\[|\]$/g, '');
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    const mapped = trimmed.slice(7);
    if (isIP(mapped) === 4) return mapped;
  }
  return isIP(trimmed) ? trimmed : null;
}

function parseIpv6ToBigInt(ip: string): bigint | null {
  if (!ip.includes(':')) return null;
  const parts = ip.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':').filter(Boolean) : [];
  const right = parts[1] ? parts[1].split(':').filter(Boolean) : [];
  const missing = parts.length === 2 ? 8 - left.length - right.length : 0;
  if (parts.length === 2 && missing < 1) return null;
  const groups = parts.length === 2 ? [...left, ...new Array<string>(missing).fill('0'), ...right] : left;
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    value = (value << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return value;
}

export function matchesCidr(ip: string, entry: string): boolean {
  const normalizedIp = normalizeRemoteIp(ip);
  if (!normalizedIp) return false;
  const slashIdx = entry.indexOf('/');
  const target = normalizeRemoteIp(slashIdx >= 0 ? entry.slice(0, slashIdx) : entry);
  if (!target) return false;
  const ipFamily = isIP(normalizedIp);
  const targetFamily = isIP(target);
  if (ipFamily !== targetFamily) return false;
  if (slashIdx < 0) {
    if (ipFamily === 4) {
      const ipInt = parseIpv4ToInt(normalizedIp);
      const targetInt = parseIpv4ToInt(target);
      return ipInt !== null && targetInt !== null && ipInt === targetInt;
    }
    const ipVal = parseIpv6ToBigInt(normalizedIp);
    const targetVal = parseIpv6ToBigInt(target);
    return ipVal !== null && targetVal !== null && ipVal === targetVal;
  }

  const prefixStr = entry.slice(slashIdx + 1).trim();
  if (!/^\d{1,3}$/.test(prefixStr)) return false;
  const prefixLen = Number(prefixStr);
  if (!Number.isInteger(prefixLen)) return false;
  if (ipFamily === 4) {
    if (prefixLen < 0 || prefixLen > 32) return false;
    const ipInt = parseIpv4ToInt(normalizedIp);
    const targetInt = parseIpv4ToInt(target);
    if (ipInt === null || targetInt === null) return false;
    const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
    return (ipInt & mask) === (targetInt & mask);
  }
  if (prefixLen < 0 || prefixLen > 128) return false;
  const ipVal = parseIpv6ToBigInt(normalizedIp);
  const targetVal = parseIpv6ToBigInt(target);
  if (ipVal === null || targetVal === null) return false;
  const shift = BigInt(128 - prefixLen);
  return prefixLen === 0 || (ipVal >> shift) === (targetVal >> shift);
}

// Boolean TRUST_PROXY=true trusts loopback only; specify explicit CIDRs for private/bridge reverse proxies.
const DEFAULT_TRUSTED_PROXIES = ['127.0.0.0/8', '::1/128'];

export function createProxyMatcher(trustProxy: boolean | string | undefined): ((ip: string | undefined) => boolean) | null {
  if (!trustProxy) return null;
  if (trustProxy === true) {
    return (ip) => Boolean(ip && DEFAULT_TRUSTED_PROXIES.some((cidr) => matchesCidr(ip, cidr)));
  }
  const normalized = trustProxy.trim().toLowerCase();
  if (!normalized || normalized === 'false' || normalized === '0') return null;
  if (normalized === 'true' || normalized === '1') {
    return (ip) => Boolean(ip && DEFAULT_TRUSTED_PROXIES.some((cidr) => matchesCidr(ip, cidr)));
  }
  const entries = trustProxy
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (entries.length === 0) return null;
  return (ip) => Boolean(ip && entries.some((entry) => matchesCidr(ip, entry)));
}

function resolveRequestMeta(
  request: Request,
  remoteAddress: string | undefined,
  isTrustedProxy: ((ip: string | undefined) => boolean) | null,
): { clientAddress?: string; isSecure: boolean } {
  const peerIp = normalizeRemoteIp(remoteAddress) ?? remoteAddress;
  const directSecure = request.url.startsWith('https://');
  if (!isTrustedProxy || !isTrustedProxy(peerIp)) {
    return { clientAddress: peerIp, isSecure: directSecure };
  }

  const forwardedFor = request.headers.get('x-forwarded-for');
  let clientAddress = peerIp;
  if (forwardedFor) {
    const chain = forwardedFor
      .split(',')
      .map((s) => normalizeRemoteIp(s))
      .filter((ip): ip is string => Boolean(ip));
    for (let i = chain.length - 1; i >= 0; i--) {
      const candidate = chain[i]!;
      if (!isTrustedProxy(candidate)) {
        clientAddress = candidate;
        break;
      }
      clientAddress = candidate;
    }
  }

  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return {
    clientAddress,
    isSecure: directSecure || forwardedProto === 'https',
  };
}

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
  trustProxy?: boolean | string;
  enableFlyctl?: boolean;
  flyctlBinaryPath?: string;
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
    enabled: opts.enableFlyctl ?? process.env.ENABLE_FLYCTL !== 'false',
    binaryPath: opts.flyctlBinaryPath ?? process.env.FLYCTL_PATH,
    maxConcurrency: budget.maxCliConcurrency,
  });
  const flyctlVersion = await flyctl.getVersion(1_500);
  const selfMonitor = new NodeSelfMonitor();
  const isTrustedProxy = createProxyMatcher(opts.trustProxy ?? process.env.TRUST_PROXY);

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

  // Serve built frontend static assets + SPA fallback (async I/O + realpath symlink guard + ETag/304 + CSP)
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
            const etag = `W/"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
            const headers: Record<string, string> = {
              ...STATIC_SECURITY_HEADERS,
              'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
              'Cache-Control': reqPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
              ETag: etag,
            };
            const ifNoneMatch = c.req.header('if-none-match');
            if (matchesIfNoneMatch(ifNoneMatch, etag)) {
              return c.body(null, 304, headers);
            }
            const body = await readFile(realFilePath);
            return c.body(body, 200, headers);
          }
        }
      } catch {
        // Fall through to SPA index.html
      }
    }
    const indexPath = join(resolvedStaticDir, 'index.html');
    try {
      const st = await stat(indexPath);
      const etag = `W/"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
      const headers: Record<string, string> = {
        ...STATIC_SECURITY_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        ETag: etag,
      };
      const ifNoneMatch = c.req.header('if-none-match');
      if (matchesIfNoneMatch(ifNoneMatch, etag)) {
        return c.body(null, 304, headers);
      }
      const html = await readFile(indexPath);
      return c.body(html, 200, headers);
    } catch {
      return c.text('Fly Monitor API is running. Build frontend with `pnpm build:web` to serve UI.', 200, STATIC_SECURITY_HEADERS);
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
    fetch: (request, env) =>
      app.fetch(request, resolveRequestMeta(request, env.incoming.socket.remoteAddress, isTrustedProxy)),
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
