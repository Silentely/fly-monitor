import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import {
  AppError,
  generateId,
  nowIso,
  safeJsonParse,
  type RuntimeContext,
  type UserRole,
} from '@fly-monitor/shared';
import { redactSensitiveText } from '@fly-monitor/security';
import { exportEncryptedBackup, restoreEncryptedBackup, type EncryptedBackupEnvelope } from '@fly-monitor/database';
import { FLY_API_CATALOG, FLY_BASE_URLS } from '@fly-monitor/provider-fly';
import { ResourceBudgetManager } from './budget.js';
import { AuthService, type AuthUser } from './auth.js';
import { AccountService } from './accounts.js';
import { BackupUpload } from './backup-upload.js';
import { SystemLogService } from './system-logs.js';
import { ResourceSyncEngine } from './sync.js';
import { BillingService, BILLING_POLICIES_2026_12 } from './billing.js';
import { MonitoringService, type MetricWindow } from './monitoring.js';
import { NotificationService, PersistentJobEngine } from './jobs.js';
import {
  ImageUpdateService,
  parseImageCheckRule,
  validateAndNormalizeImageCheckRuleInput,
  type ImageCheckRuleRow,
} from './image-update.js';
import { isValidImageTag, parseImageReference, type RegistryCredentials } from './registry.js';
import {
  assertMachineSettledState,
  assertNoActiveDeployment,
  createBudgetedTransport,
  reconcileSourceDeployments,
  remoteDeploymentFields,
  selectEligibleMachines,
  type LocalSourceDeployment,
} from './deployment-state.js';

const SESSION_COOKIE = 'fm_session';

function safeMachineFields(value: unknown, keys: readonly string[]): Record<string, string | number | boolean> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  const fields: Record<string, string | number | boolean> = {};
  for (const key of keys) {
    const field = source[key];
    if (typeof field === 'string') fields[key] = redactSensitiveText(field);
    else if (typeof field === 'number' || typeof field === 'boolean') fields[key] = field;
  }
  return fields;
}

function projectMachineForExplorer(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { config, image_ref: imageRef } = value as Record<string, unknown>;
  const safe: Record<string, unknown> = {
    ...safeMachineFields(value, ['id', 'name', 'state', 'region', 'instance_id', 'private_ip', 'created_at', 'updated_at']),
  };
  if (imageRef && typeof imageRef === 'object') {
    safe.image_ref = safeMachineFields(imageRef, ['registry', 'repository', 'tag', 'digest']);
  }
  if (config && typeof config === 'object') {
    safe.config = {
      ...safeMachineFields(config, ['image', 'auto_destroy', 'standby_for']),
      guest: safeMachineFields((config as Record<string, unknown>).guest, ['cpu_kind', 'cpus', 'memory_mb', 'gpu_kind', 'gpus']),
    };
  }
  return safe;
}

type CoreEnv = { Bindings: { clientAddress?: string; isSecure?: boolean }; Variables: { user?: AuthUser } };

function assertSameOriginForCookieMutation(c: {
  req: { url: string; header(name: string): string | undefined };
}): void {
  const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    throw new AppError('FORBIDDEN', 'Cross-origin state-changing request rejected', 403);
  }
  let expectedHost = c.req.header('host')?.trim() ?? '';
  if (!expectedHost) {
    try {
      const reqUrl = new URL(c.req.url);
      if (reqUrl.protocol === 'https:' || reqUrl.protocol === 'http:') {
        expectedHost = reqUrl.host;
      }
    } catch {
      expectedHost = '';
    }
  }
  const origin = c.req.header('origin');
  if (origin !== undefined) {
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      throw new AppError('FORBIDDEN', 'Cross-origin state-changing request rejected', 403);
    }
    if (
      !expectedHost ||
      (parsedOrigin.protocol !== 'https:' && parsedOrigin.protocol !== 'http:') ||
      parsedOrigin.host !== expectedHost
    ) {
      throw new AppError('FORBIDDEN', 'Cross-origin state-changing request rejected', 403);
    }
    return;
  }
  const referer = c.req.header('referer');
  if (referer !== undefined) {
    let parsedReferer: URL;
    try {
      parsedReferer = new URL(referer);
    } catch {
      throw new AppError('FORBIDDEN', 'Cross-origin state-changing request rejected', 403);
    }
    if (
      !expectedHost ||
      (parsedReferer.protocol !== 'https:' && parsedReferer.protocol !== 'http:') ||
      parsedReferer.host !== expectedHost
    ) {
      throw new AppError('FORBIDDEN', 'Cross-origin state-changing request rejected', 403);
    }
  }
}

export interface CoreAppBundle {
  app: Hono<CoreEnv>;
  jobs: PersistentJobEngine;
  sync: ResourceSyncEngine;
  billing: BillingService;
  monitoring: MonitoringService;
  notifications: NotificationService;
  imageUpdate: ImageUpdateService;
  budget: ResourceBudgetManager;
  systemLogs: SystemLogService;
}

export function createCoreApp(runtime: RuntimeContext): CoreAppBundle {
  const app = new Hono<CoreEnv>();
  if (runtime.capabilities.runtime === 'docker') {
    app.use('/api/*', compress());
  }
  const systemLogs = new SystemLogService(runtime.db);
  const budget = new ResourceBudgetManager(runtime.budget, {
    db: runtime.db,
    cache: runtime.cache,
    runtimeMode: runtime.capabilities.runtime,
  });
  const auth = new AuthService(runtime.db, runtime.sessionSecret, runtime.bootstrapToken);
  const accounts = new AccountService(runtime, systemLogs);
  const sync = new ResourceSyncEngine(runtime, accounts, budget, systemLogs);
  const notifications = new NotificationService(runtime);
  const billing = new BillingService(runtime, accounts, budget, systemLogs, notifications);
  const monitoring = new MonitoringService(runtime, accounts, budget);
  const imageUpdate = new ImageUpdateService(runtime, accounts, notifications, auth, systemLogs);
  const jobs = new PersistentJobEngine(runtime, sync, billing, budget, monitoring, imageUpdate, { systemLogs });

  // Global error handler
  app.onError(async (err, c) => {
    const method = c.req.method;
    const path = c.req.path;
    if (err instanceof AppError) {
      const safeMessage = redactSensitiveText(err.message);
      if (err.statusCode >= 500) {
        await systemLogs.error('api', `${method} ${path} -> ${err.statusCode} ${err.code}: ${safeMessage}`, {
          details: { statusCode: err.statusCode, code: err.code, details: err.details },
        });
      } else if (
        err.statusCode >= 400 &&
        err.statusCode !== 401 &&
        !(err.statusCode === 400 && err.code === 'BAD_REQUEST')
      ) {
        await systemLogs.warn('api', `${method} ${path} -> ${err.statusCode} ${err.code}: ${safeMessage}`, {
          details: { statusCode: err.statusCode, code: err.code },
        });
      }
      return c.json(
        { error: { code: err.code, message: safeMessage, details: err.details } },
        err.statusCode as 400,
      );
    }
    const msg = err instanceof Error ? redactSensitiveText(err.message) : 'Internal Server Error';
    await systemLogs.error('api', `${method} ${path} -> 500 INTERNAL_ERROR: ${msg}`, {
      details: { statusCode: 500, name: err instanceof Error ? err.name : 'Error' },
    });
    return c.json({ error: { code: 'INTERNAL_ERROR', message: msg } }, 500);
  });

  // Security headers + Request size guard
  app.use('/api/*', async (c, next) => {
    const contentLength = Number(c.req.header('content-length') ?? 0);
    if (contentLength > runtime.budget.maxRequestBodyBytes) {
      throw new AppError('BAD_REQUEST', 'Request body exceeds maximum allowed size', 413);
    }
    if (c.req.raw.body) {
      const reader = c.req.raw.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > runtime.budget.maxRequestBodyBytes) {
            void reader.cancel().catch(() => {});
            throw new AppError('BAD_REQUEST', 'Request body exceeds maximum allowed size', 413);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const body = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
      c.req.raw = new Request(c.req.raw, { body });
    }
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  });

  // ==================== HEALTH ENDPOINTS (No Upstream Calls) ====================

  app.get('/healthz', (c) =>
    c.json({
      status: 'ok',
      runtime: runtime.capabilities.runtime,
      version: runtime.capabilities.version,
      gitCommit: runtime.capabilities.gitCommit,
      buildTime: runtime.capabilities.buildTime,
    }),
  );

  app.get('/readyz', async (c) => {
    const dbOk = await runtime.db.healthCheck();
    return c.json({ status: dbOk ? 'ready' : 'not_ready', db: dbOk }, dbOk ? 200 : 503);
  });

  // ==================== PUBLIC AUTH ROUTES ====================

  app.get('/api/v1/auth/status', async (c) => {
    const cookieToken = getCookie(c, SESSION_COOKIE);
    const user = cookieToken ? await auth.authenticateSession(cookieToken) : null;
    // Skip redundant D1 query when session already proves an admin user exists
    const initialized = user ? true : await auth.isInitialized();
    return c.json({
      initialized,
      authenticated: Boolean(user),
      user,
      runtime: runtime.capabilities.runtime,
      ...(user ? { capabilities: runtime.capabilities } : {}),
    });
  });

  app.post('/api/v1/auth/setup', async (c) => {
    if (await auth.isInitialized()) {
      throw new AppError('CONFLICT', 'Administrator is already initialized', 409);
    }
    await auth.checkSetupRateLimit(c.env?.clientAddress);
    const body = await c.req.json<Parameters<AuthService['setupAdmin']>[0]>();
    const { user, cookieToken } = await auth.setupAdmin(body);
    setCookie(c, SESSION_COOKIE, cookieToken, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: Boolean(c.env?.isSecure) || c.req.url.startsWith('https://'),
      path: '/',
      maxAge: 7 * 86400,
    });
    await auth.writeAudit({ actor: user, action: 'auth.setup', resourceType: 'user', resourceId: user.id });
    return c.json({ user }, 201);
  });

  app.post('/api/v1/auth/login', async (c) => {
    const ip = c.env?.clientAddress;
    const body = await c.req.json<{ username: string; password: string }>();
    if (typeof body?.username !== 'string' || body.username.length > 64 || typeof body.password !== 'string') {
      throw new AppError('BAD_REQUEST', 'Invalid login credentials', 400);
    }
    await auth.checkLoginRateLimit(body.username, ip);
    const { user, cookieToken } = await auth.login(body.username, body.password, {
      ip,
      userAgent: c.req.header('user-agent'),
    });
    setCookie(c, SESSION_COOKIE, cookieToken, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: Boolean(c.env?.isSecure) || c.req.url.startsWith('https://'),
      path: '/',
      maxAge: 7 * 86400,
    });
    await auth.writeAudit({ actor: user, action: 'auth.login', resourceType: 'session', ipAddress: ip });
    return c.json({ user });
  });

  app.post('/api/v1/auth/logout', async (c) => {
    assertSameOriginForCookieMutation(c);
    const cookieToken = getCookie(c, SESSION_COOKIE);
    if (cookieToken) {
      await auth.logout(cookieToken);
    }
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  // ==================== AUTH MIDDLEWARE FOR PROTECTED /api/v1/* ====================

  type RequiredScope = 'read' | 'write' | 'admin';

  const hasScope = (user: AuthUser | undefined, required: RequiredScope): boolean => {
    if (!user) return false;
    const normalized = (Array.isArray(user.scopes) ? user.scopes : [])
      .map((s) => String(s).trim().toLowerCase())
      .filter(Boolean);
    if (normalized.includes('*') || normalized.includes('admin')) return true;
    if (required === 'write') return normalized.includes('write');
    if (required === 'read') return normalized.includes('read') || normalized.includes('write');
    return false;
  };

  const requireScope = (required: RequiredScope) => (user?: AuthUser) => {
    if (!hasScope(user, required)) {
      throw new AppError('FORBIDDEN', `Insufficient token scope: "${required}" permission required`, 403);
    }
    return user!;
  };

  const requireRole = (allowed: UserRole[], requiredScope: RequiredScope = 'write') => (user?: AuthUser) => {
    if (!user || !allowed.includes(user.role)) {
      throw new AppError('FORBIDDEN', 'Insufficient role permissions for this operation', 403);
    }
    requireScope(requiredScope)(user);
    return user;
  };

  app.use('/api/v1/*', async (c, next) => {
    const path = c.req.path;
    if (
      path === '/api/v1/auth/status' ||
      path === '/api/v1/auth/setup' ||
      path === '/api/v1/auth/login' ||
      path === '/api/v1/auth/logout' ||
      path === '/api/v1/openapi.json'
    ) {
      return next();
    }

    let user: AuthUser | null = null;
    const authHeader = c.req.header('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      user = await auth.authenticateApiToken(authHeader.slice(7).trim());
    } else {
      const cookieToken = getCookie(c, SESSION_COOKIE);
      if (cookieToken) user = await auth.authenticateSession(cookieToken);
    }

    if (!user) {
      throw new AppError('UNAUTHORIZED', 'Authentication required', 401);
    }

    const isSafeMethod = ['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);

    // Strict CSRF origin check for cookie-authenticated mutations
    if (user.authType === 'session' && !isSafeMethod) {
      assertSameOriginForCookieMutation(c);
    }

    // Enforce API token scope boundaries globally before dispatching to routes
    requireScope('read')(user);
    if (!isSafeMethod && path !== '/api/v1/explorer/execute') {
      requireScope('write')(user);
    }

    c.set('user', user);
    return next();
  });

  // ==================== SYSTEM, CAPABILITIES & DIAGNOSTICS ====================

  app.get('/api/v1/system/capabilities', (c) => c.json(runtime.capabilities));

  app.get('/api/v1/system/diagnostics', async (c) => {
    const jobStats = await jobs.getStats();
    await budget.loadPersistedDbWrites();
    const diagnostics = await runtime.getDiagnostics(jobStats, budget.getStats());
    return c.json(diagnostics);
  });

  app.get('/api/v1/system/logs', async (c) => {
    const rawLimit = c.req.query('limit');
    const rawOffset = c.req.query('offset');
    const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : undefined;
    const parsedOffset = rawOffset !== undefined ? Number(rawOffset) : undefined;
    if (parsedLimit !== undefined && (!Number.isFinite(parsedLimit) || parsedLimit < 1)) {
      throw new AppError('BAD_REQUEST', 'limit must be a positive integer', 400);
    }
    if (parsedOffset !== undefined && (!Number.isFinite(parsedOffset) || parsedOffset < 0)) {
      throw new AppError('BAD_REQUEST', 'offset must be a non-negative integer', 400);
    }
    return c.json(
      await systemLogs.list({
        level: c.req.query('level') ?? undefined,
        category: c.req.query('category') ?? undefined,
        accountId: c.req.query('accountId') ?? undefined,
        q: c.req.query('q') ?? undefined,
        limit: parsedLimit,
        offset: parsedOffset,
      }),
    );
  });

  app.delete('/api/v1/system/logs', async (c) => {
    const user = requireRole(['admin'])(c.get('user'));
    const before = c.req.query('before') ?? undefined;
    const res = await systemLogs.clear(before);
    await auth.writeAudit({
      actor: user,
      action: 'system.logs_clear',
      resourceType: 'system_logs',
      details: { before: before ?? null, deleted: res.deleted },
    });
    return c.json({ ok: true, ...res });
  });

  app.post('/api/v1/system/backup/export', async (c) => {
    const user = requireRole(['admin'])(c.get('user'));
    const envelope = await exportEncryptedBackup(runtime.db, runtime.masterEncryptionKey);
    c.header('X-Backup-Restore-Limit', String(runtime.budget.maxRequestBodyBytes));
    c.header('X-Backup-Size', String(new TextEncoder().encode(JSON.stringify(envelope)).byteLength));
    await auth.writeAudit({ actor: user, action: 'system.backup_export', resourceType: 'system' });
    return c.json(envelope);
  });

  app.post('/api/v1/system/backup/restore', async (c) => {
    const user = requireRole(['admin'])(c.get('user'));
    const envelope = await c.req.json<EncryptedBackupEnvelope>();
    const res = await restoreEncryptedBackup(runtime.db, envelope, runtime.masterEncryptionKey);
    await auth.writeAudit({ actor: user, action: 'system.backup_restore', resourceType: 'system', details: res });
    return c.json(res);
  });

  const backupUpload = new BackupUpload(runtime.db, runtime.masterEncryptionKey);
  app.put('/api/v1/system/backup/restore/uploads/:id/parts/:index', async (c) => {
    const user = requireRole(['admin'])(c.get('user'));
    const index = c.req.param('index');
    if (!/^(0|[1-9]\d*)$/.test(index)) throw new AppError('BAD_REQUEST', 'Invalid restore part index', 400);
    await backupUpload.put(user.id, c.req.param('id'), Number(index), new Uint8Array(await c.req.arrayBuffer()));
    return c.body(null, 204);
  });

  app.post('/api/v1/system/backup/restore/uploads/:id/commit', async (c) => {
    const user = requireRole(['admin'])(c.get('user'));
    const { replayed, tablesRestored } = await backupUpload.commit(user.id, c.req.param('id'), await c.req.json());
    if (!replayed) {
      await auth.writeAudit({ actor: user, action: 'system.backup_restore', resourceType: 'system', details: { tablesRestored } });
    }
    return c.json({ tablesRestored });
  });

  // ==================== API TOKENS ====================

  app.get('/api/v1/auth/tokens', async (c) => {
    const user = c.get('user')!;
    return c.json({ items: await auth.listApiTokens(user.id) });
  });

  app.post('/api/v1/auth/tokens', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const body = await c.req.json<{ name: string; scopes?: unknown; expiresInDays?: number }>();
    if (body.scopes !== undefined && !Array.isArray(body.scopes)) {
      throw new AppError('BAD_REQUEST', 'scopes must be an array of strings', 400);
    }
    const requestedScopes = (body.scopes && body.scopes.length > 0 ? body.scopes : ['read'])
      .map((s) => String(s).trim().toLowerCase())
      .filter(Boolean);
    if (requestedScopes.length === 0) {
      throw new AppError('BAD_REQUEST', 'At least one token scope is required', 400);
    }
    if (
      user.authType === 'api_token' &&
      requestedScopes.some((s) => s === '*' || s === 'admin') &&
      !hasScope(user, 'admin')
    ) {
      throw new AppError('FORBIDDEN', 'Cannot issue token with higher scopes than current credentials', 403);
    }
    const token = await auth.createApiToken(user.id, body.name, requestedScopes, body.expiresInDays);
    await auth.writeAudit({ actor: user, action: 'token.create', resourceType: 'api_token', resourceId: token.id });
    return c.json(token, 201);
  });

  app.delete('/api/v1/auth/tokens/:id', async (c) => {
    const user = c.get('user')!;
    await auth.revokeApiToken(user.id, c.req.param('id'));
    return c.json({ ok: true });
  });

  // ==================== OVERVIEW DASHBOARD ====================

  app.get('/api/v1/overview', async (c) => {
    const forceRefresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    if (!forceRefresh) {
      const cached = await runtime.cache.get<Record<string, unknown>>('overview:summary');
      if (cached) return c.json({ ...cached, cached: true });
    }

    const since24h = new Date(Date.now() - 86_400_000).toISOString();
    // Single-pass conditional aggregation per table instead of 15 repeated scalar subqueries
    const [accStats, appStats, mchStats, volStats, jobStats, billingTotals, recentAlerts] = await Promise.all([
      runtime.db.queryOne<{ total: number; active: number; error: number }>(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN enabled = 1 AND status = 'active' THEN 1 ELSE 0 END), 0) AS active,
           COALESCE(SUM(CASE WHEN status IN ('error', 'unauthorized') THEN 1 ELSE 0 END), 0) AS error
         FROM accounts`,
      ),
      runtime.db.queryOne<{ total: number; running: number }>(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN running_machine_count > 0 THEN 1 ELSE 0 END), 0) AS running
         FROM apps_snapshot`,
      ),
      runtime.db.queryOne<{ total: number; started: number; stopped: number; suspended: number; unhealthy: number }>(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN state = 'started' THEN 1 ELSE 0 END), 0) AS started,
           COALESCE(SUM(CASE WHEN state = 'stopped' THEN 1 ELSE 0 END), 0) AS stopped,
           COALESCE(SUM(CASE WHEN state = 'suspended' THEN 1 ELSE 0 END), 0) AS suspended,
           COALESCE(SUM(CASE WHEN state = 'failed' OR (state = 'started' AND health_status = 'critical') THEN 1 ELSE 0 END), 0) AS unhealthy
         FROM machines_snapshot
         WHERE EXISTS (SELECT 1 FROM apps_snapshot a WHERE a.id = machines_snapshot.app_snapshot_id)`,
      ),
      runtime.db.queryOne<{ total: number; total_gb: number }>(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(size_gb), 0) AS total_gb
         FROM volumes_snapshot
         WHERE EXISTS (SELECT 1 FROM apps_snapshot a WHERE a.app_name = volumes_snapshot.app_name)`,
      ),
      runtime.db.queryOne<{ pending: number; running: number; failed24h: number }>(
        `SELECT
           COALESCE(SUM(CASE WHEN status IN ('pending', 'retry_scheduled', 'waiting') THEN 1 ELSE 0 END), 0) AS pending,
           COALESCE(SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), 0) AS running,
           COALESCE(SUM(CASE WHEN status = 'failed' AND updated_at >= ? THEN 1 ELSE 0 END), 0) AS failed24h
         FROM jobs`,
        [since24h],
      ),
      billing.getBillingTotals(),
      runtime.db.query(
        `SELECT id, event_type, severity, title, body, status, created_at FROM notification_logs ORDER BY created_at DESC LIMIT 8`,
      ),
    ]);

    const summary = {
      accounts: {
        total: Number(accStats?.total ?? 0),
        active: Number(accStats?.active ?? 0),
        error: Number(accStats?.error ?? 0),
      },
      apps: {
        total: Number(appStats?.total ?? 0),
        running: Number(appStats?.running ?? 0),
      },
      machines: {
        total: Number(mchStats?.total ?? 0),
        started: Number(mchStats?.started ?? 0),
        stopped: Number(mchStats?.stopped ?? 0),
        suspended: Number(mchStats?.suspended ?? 0),
        unhealthy: Number(mchStats?.unhealthy ?? 0),
      },
      volumes: {
        total: Number(volStats?.total ?? 0),
        totalGb: Number(volStats?.total_gb ?? 0),
      },
      billing: billingTotals,
      jobs: {
        pending: Number(jobStats?.pending ?? 0),
        running: Number(jobStats?.running ?? 0),
        failed24h: Number(jobStats?.failed24h ?? 0),
      },
      recentAlerts,
      runtime: runtime.capabilities.runtime,
      generatedAt: nowIso(),
    };

    // Populate KV cache without blocking the HTTP response on Cloudflare Workers
    const cacheWrite = runtime.cache.set('overview:summary', summary, 60).catch(() => {});
    try {
      c.executionCtx.waitUntil(cacheWrite);
    } catch {
      await cacheWrite;
    }
    return c.json({ ...summary, cached: false });
  });

  // ==================== ACCOUNTS & PROXIES ====================

  app.get('/api/v1/accounts', async (c) => {
    const rawLimit = c.req.query('limit');
    const rawOffset = c.req.query('offset');
    const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : undefined;
    const parsedOffset = rawOffset !== undefined ? Number(rawOffset) : undefined;
    if (parsedLimit !== undefined && (!Number.isFinite(parsedLimit) || parsedLimit < 1)) {
      throw new AppError('BAD_REQUEST', 'limit must be a positive integer', 400);
    }
    if (parsedOffset !== undefined && (!Number.isFinite(parsedOffset) || parsedOffset < 0)) {
      throw new AppError('BAD_REQUEST', 'offset must be a non-negative integer', 400);
    }
    return c.json(await accounts.listAccountsPage({ limit: parsedLimit, offset: parsedOffset }));
  });

  app.post('/api/v1/accounts', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const body = await c.req.json<Parameters<AccountService['createAccount']>[0]>();
    const created = await accounts.createAccount(body);
    await runtime.cache.delete('overview:summary');
    await auth.writeAudit({ actor: user, action: 'account.create', resourceType: 'account', resourceId: created.id });
    return c.json(created, 201);
  });

  app.patch('/api/v1/accounts/:id', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const id = c.req.param('id');
    const body = await c.req.json<Parameters<AccountService['updateAccount']>[1]>();
    const updated = await accounts.updateAccount(id, body);
    await runtime.cache.delete('overview:summary');
    await auth.writeAudit({ actor: user, action: 'account.update', resourceType: 'account', resourceId: id });
    return c.json(updated);
  });

  app.delete('/api/v1/accounts/:id', async (c) => {
    const user = requireRole(['admin'])(c.get('user'));
    const id = c.req.param('id');
    await accounts.deleteAccount(id);
    await runtime.cache.delete('overview:summary');
    await auth.writeAudit({ actor: user, action: 'account.delete_local', resourceType: 'account', resourceId: id });
    return c.json({ ok: true, note: 'Deleted local management record only; remote Fly.io resources were untouched.' });
  });

  app.post('/api/v1/accounts/:id/verify', async (c) => {
    const id = c.req.param('id');
    const res = await accounts.verifyAccount(id);
    await runtime.cache.delete('overview:summary');
    return c.json(res);
  });

  app.post('/api/v1/accounts/:id/sync', async (c) => {
    const id = c.req.param('id');
    const res = await sync.syncAccount(id);
    await budget.flushDbWrites();
    return c.json(res);
  });

  app.get('/api/v1/proxies', async (c) => c.json({ items: await accounts.listProxies() }));

  app.post('/api/v1/proxies', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const body = await c.req.json<Parameters<AccountService['createProxy']>[0]>();
    const created = await accounts.createProxy(body);
    await auth.writeAudit({ actor: user, action: 'proxy.create', resourceType: 'proxy', resourceId: created.id });
    return c.json(created, 201);
  });

  app.post('/api/v1/proxies/:id/test', async (c) => c.json(await accounts.testProxy(c.req.param('id'))));

  app.delete('/api/v1/proxies/:id', async (c) => {
    const user = requireRole(['admin'])(c.get('user'));
    await accounts.deleteProxy(c.req.param('id'));
    await auth.writeAudit({ actor: user, action: 'proxy.delete', resourceType: 'proxy', resourceId: c.req.param('id') });
    return c.json({ ok: true });
  });

  // ==================== APPS, MACHINES, VOLUMES, NETWORKING, SECRETS, LOGS ====================

  app.get('/api/v1/apps', async (c) => {
    const accountId = c.req.query('accountId');
    const statusFilter = c.req.query('status')?.trim().toLowerCase();
    const q = c.req.query('q')?.trim().toLowerCase();
    const page = Math.max(1, Number(c.req.query('page') ?? 1));
    const pageSize = Math.min(100, Math.max(1, Number(c.req.query('pageSize') ?? 50)));
    const offset = (page - 1) * pageSize;

    const where: string[] = [];
    const params: unknown[] = [];
    if (accountId) {
      where.push('account_id = ?');
      params.push(accountId);
    }
    if (statusFilter && statusFilter !== 'all') {
      where.push('LOWER(status) = ?');
      params.push(statusFilter);
    }
    if (q) {
      where.push('(LOWER(app_name) LIKE ? OR LOWER(org_slug) LIKE ?)');
      params.push(`%${q}%`, `%${q}%`);
    }
    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const [items, countRow] = await Promise.all([
      runtime.db.query<Record<string, unknown>>(
        `SELECT * FROM apps_snapshot ${whereClause} ORDER BY app_name ASC LIMIT ? OFFSET ?`,
        [...params, pageSize, offset],
      ),
      runtime.db.queryOne<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM apps_snapshot ${whereClause}`, params),
    ]);

    return c.json({
      items: items.map((a) => ({
        ...a,
        regions: safeJsonParse<string[]>(String(a.regions ?? '[]'), []),
        process_groups: safeJsonParse<string[]>(String(a.process_groups ?? '[]'), []),
      })),
      total: Number(countRow?.cnt ?? 0),
      page,
      pageSize,
    });
  });

  app.post('/api/v1/apps', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const body = await c.req.json<{ accountId: string; appName: string; orgSlug: string; network?: string }>();
    const appName = body.appName?.trim();
    const orgSlug = body.orgSlug?.trim();
    if (!body.accountId?.trim() || !appName || !orgSlug) {
      throw new AppError('BAD_REQUEST', 'accountId, appName, and orgSlug are required', 400);
    }
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(appName)) {
      throw new AppError('BAD_REQUEST', 'appName must be lowercase alphanumeric with hyphens (2-63 chars)', 400);
    }
    const { client } = await accounts.createFlyClient(body.accountId);
    const res = await client.createApp({
      app_name: appName,
      org_slug: orgSlug,
      network: body.network?.trim() || undefined,
    });

    // Best-effort local snapshot insert so the newly created app appears immediately
    const orgRow = await runtime.db.queryOne<{ id: string }>(
      'SELECT id FROM organizations WHERE fly_org_slug = ? LIMIT 1',
      [orgSlug],
    );
    if (orgRow?.id) {
      const now = nowIso();
      await runtime.db.execute(
        `INSERT INTO apps_snapshot (
           id, account_id, organization_id, org_slug, app_name, fly_app_id, status, hostname,
           machine_count, running_machine_count, regions, process_groups, sync_state, last_synced_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'deployed', ?, 0, 0, '[]', '[]', 'synced', ?, ?)
         ON CONFLICT(org_slug, app_name) DO UPDATE SET
           status = 'deployed', last_synced_at = excluded.last_synced_at, updated_at = excluded.updated_at`,
        [
          generateId('app'),
          body.accountId,
          orgRow.id,
          orgSlug,
          appName,
          String(res.data.id ?? appName),
          `${appName}.fly.dev`,
          now,
          now,
        ],
      );
    }
    await runtime.cache.delete('overview:summary');
    await auth.writeAudit({
      actor: user,
      action: 'app.create',
      resourceType: 'app',
      resourceId: appName,
      accountId: body.accountId,
      details: { orgSlug, network: body.network },
    });
    return c.json({ ok: true, appName, data: res.data }, 201);
  });

  app.delete('/api/v1/apps/:appName', async (c) => {
    const user = requireRole(['admin'])(c.get('user'));
    const appName = c.req.param('appName');
    const accountId = await resolveAppAccountId(appName, c.req.query('accountId'));
    const force = c.req.query('force') === 'true';
    const { client } = await accounts.createFlyClient(accountId);
    let alreadyDeletedRemotely = false;
    try {
      await client.deleteApp(appName, force);
    } catch (err) {
      if (err instanceof AppError && err.code === 'NOT_FOUND') {
        alreadyDeletedRemotely = true;
      } else {
        throw err;
      }
    }

    await runtime.db.execute('DELETE FROM machines_snapshot WHERE app_name = ?', [appName]);
    await runtime.db.execute('DELETE FROM volumes_snapshot WHERE app_name = ?', [appName]);
    await runtime.db.execute('DELETE FROM apps_snapshot WHERE app_name = ?', [appName]);
    await runtime.cache.delete('overview:summary');

    await systemLogs.info(
      'system',
      alreadyDeletedRemotely
        ? `App "${appName}" was already absent on Fly.io; removed stale local snapshot`
        : `Deleted app "${appName}" and local snapshot`,
      {
        accountId,
        appName,
        details: { force, alreadyDeletedRemotely, actor: user.username },
      },
    );

    await auth.writeAudit({
      actor: user,
      action: 'app.delete',
      resourceType: 'app',
      resourceId: appName,
      accountId,
      details: { force, alreadyDeletedRemotely },
    });
    return c.json({ ok: true, alreadyDeletedRemotely });
  });

  app.get('/api/v1/apps/:appName', async (c) => {
    const appName = c.req.param('appName');
    const accountId = c.req.query('accountId') ?? null;
    const appRow = await runtime.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM apps_snapshot WHERE app_name = ? AND (? IS NULL OR account_id = ?) LIMIT 1',
      [appName, accountId, accountId],
    );
    if (!appRow) throw new AppError('NOT_FOUND', `App "${appName}" not found in local snapshots`, 404);

    const [machines, volumes, deployments] = await Promise.all([
      runtime.db.query('SELECT * FROM machines_snapshot WHERE app_name = ? ORDER BY region, machine_id', [appName]),
      runtime.db.query('SELECT * FROM volumes_snapshot WHERE app_name = ? ORDER BY name', [appName]),
      runtime.db.query('SELECT * FROM deployments WHERE app_name = ? AND account_id = ? ORDER BY started_at DESC LIMIT 20', [appName, appRow.account_id]),
    ]);

    return c.json({
      app: {
        ...appRow,
        regions: safeJsonParse<string[]>(String(appRow.regions ?? '[]'), []),
        process_groups: safeJsonParse<string[]>(String(appRow.process_groups ?? '[]'), []),
        officialConsoleUrl: `https://fly.io/apps/${encodeURIComponent(appName)}`,
      },
      machines,
      volumes,
      deployments,
    });
  });

  app.put('/api/v1/apps/:appName/image-update-tag', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const appName = c.req.param('appName');
    const body = await c.req.json<{ accountId?: unknown; tag?: unknown }>();
    const tag = typeof body?.tag === 'string' ? body.tag.trim() : body?.tag;
    if (tag !== null && (typeof tag !== 'string' || !isValidImageTag(tag))) {
      throw new AppError('BAD_REQUEST', 'Specify a valid image tag, such as latest or dev, or null to clear it.', 400);
    }

    if (body.accountId !== undefined && typeof body.accountId !== 'string') {
      throw new AppError('BAD_REQUEST', 'accountId must be a string.', 400);
    }
    const accountId = await resolveAppAccountId(appName, body.accountId);
    const saved = await runtime.db.execute(
      'UPDATE apps_snapshot SET image_update_tag = ? WHERE account_id = ? AND app_name = ?',
      [tag, accountId, appName],
    );
    if (saved.changes === 0) throw new AppError('NOT_FOUND', `App "${appName}" not found in local snapshots`, 404);

    await auth.writeAudit({
      actor: user, action: 'app.image_update_tag', resourceType: 'app', resourceId: appName, accountId,
      details: { tag },
    });
    return c.json({ imageUpdateTag: tag });
  });

  const ALLOWED_MACHINE_ACTIONS = new Set(['start', 'stop', 'restart', 'suspend', 'cordon', 'uncordon']);

  app.post('/api/v1/apps/:appName/machines/:machineId/action', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const appName = c.req.param('appName');
    const machineId = c.req.param('machineId');
    const body = await c.req.json<{ accountId?: string; action: 'start' | 'stop' | 'restart' | 'suspend' | 'cordon' | 'uncordon' }>();
    if (!ALLOWED_MACHINE_ACTIONS.has(body.action)) {
      throw new AppError('BAD_REQUEST', `Unsupported machine action: ${String(body.action)}`, 400);
    }
    const accountId = await resolveAppAccountId(appName, body.accountId);
    const { client } = await accounts.createFlyClient(accountId);
    const res = await client.machineAction(appName, machineId, body.action);

    // Best-effort snapshot refresh for immediate UI state feedback
    try {
      const latest = await client.getMachine(appName, machineId);
      const nextState = typeof latest.data?.state === 'string' ? latest.data.state : null;
      if (nextState) {
        const now = nowIso();
        await runtime.db.execute(
          'UPDATE machines_snapshot SET state = ?, last_synced_at = ?, updated_at = ? WHERE app_name = ? AND machine_id = ?',
          [nextState, now, now, appName, machineId],
        );
        const machineStates = await runtime.db.query<{ state: string }>(
          'SELECT state FROM machines_snapshot WHERE app_name = ?',
          [appName],
        );
        const totalMachines = machineStates.length;
        const runningCount = machineStates.filter((m) => m.state === 'started').length;
        const failedCount = machineStates.filter((m) => m.state === 'failed').length;
        const deployingCount = machineStates.filter((m) =>
          ['starting', 'replacing', 'created'].includes(String(m.state ?? '')),
        ).length;
        const suspendedCount = machineStates.filter((m) => m.state === 'suspended').length;
        const appStatus =
          runningCount > 0
            ? 'running'
            : failedCount > 0
              ? 'unhealthy'
              : deployingCount > 0
                ? 'deploying'
                : totalMachines > 0 && suspendedCount === totalMachines
                  ? 'suspended'
                  : totalMachines > 0
                    ? 'stopped'
                    : 'deployed';
        await runtime.db.execute(
          'UPDATE apps_snapshot SET machine_count = ?, running_machine_count = ?, status = ?, updated_at = ? WHERE app_name = ?',
          [totalMachines, runningCount, appStatus, now, appName],
        );
        await runtime.cache.delete('overview:summary');
      }
    } catch {
      // Action already succeeded on Fly.io; snapshot will catch up on next sync
    }

    await auth.writeAudit({
      actor: user,
      action: `machine.${body.action}`,
      resourceType: 'machine',
      resourceId: `${appName}/${machineId}`,
      accountId,
    });
    return c.json({ ok: true, data: res.data, latencyMs: res.latencyMs });
  });

  app.post('/api/v1/apps/:appName/machines/:machineId/clone', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const appName = c.req.param('appName');
    const machineId = c.req.param('machineId');
    const body = await c.req.json<{ accountId?: string; region?: string; name?: string }>().catch(() => ({} as { accountId?: string; region?: string; name?: string }));
    const accountId = await resolveAppAccountId(appName, body.accountId);
    const { client } = await accounts.createFlyClient(accountId);
    const source = await client.getMachine(appName, machineId);
    const sourceConfig = (source.data?.config ?? null) as Record<string, unknown> | null;
    if (!sourceConfig) {
      throw new AppError('BAD_REQUEST', 'Source machine has no cloneable config', 400);
    }
    const targetRegion = body.region?.trim() || (typeof source.data?.region === 'string' ? source.data.region : undefined);
    const created = await client.createMachine(appName, {
      name: body.name?.trim() || undefined,
      region: targetRegion,
      config: sourceConfig,
    });
    await runtime.cache.delete('overview:summary');
    await auth.writeAudit({
      actor: user,
      action: 'machine.clone',
      resourceType: 'machine',
      resourceId: `${appName}/${machineId}`,
      accountId,
      details: { clonedId: created.data?.id, region: targetRegion },
    });
    return c.json({ ok: true, data: created.data }, 201);
  });

  app.post('/api/v1/apps/:appName/machines/:machineId/update', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const appName = c.req.param('appName');
    const machineId = c.req.param('machineId');
    const body = await c.req.json<{ accountId: string; config: Record<string, unknown>; region?: string }>();
    const { client } = await accounts.createFlyClient(body.accountId);

    // Acquire lease before update to prevent clobbering concurrent changes!
    let nonce: string | undefined;
    try {
      const lease = await client.acquireLease(appName, machineId, 30);
      nonce = lease.data.data?.nonce;
      const res = await client.updateMachine(appName, machineId, { region: body.region, config: body.config }, nonce);
      await auth.writeAudit({
        actor: user,
        action: 'machine.update',
        resourceType: 'machine',
        resourceId: `${appName}/${machineId}`,
        accountId: body.accountId,
      });
      return c.json({ ok: true, data: res.data });
    } finally {
      if (nonce) {
        await client.releaseLease(appName, machineId, nonce).catch(() => {});
      }
    }
  });

  const resolveAppAccountId = async (appName: string, providedAccountId?: string | null): Promise<string> => {
    const trimmed = providedAccountId?.trim();
    if (trimmed) return trimmed;
    const row = await runtime.db.queryOne<{ account_id: string }>(
      'SELECT account_id FROM apps_snapshot WHERE app_name = ? LIMIT 1',
      [appName],
    );
    if (!row?.account_id) {
      throw new AppError('BAD_REQUEST', `accountId is required for app "${appName}"`, 400);
    }
    return row.account_id;
  };

  app.get('/api/v1/apps/:appName/secrets', async (c) => {
    const appName = c.req.param('appName');
    const accountId = await resolveAppAccountId(appName, c.req.query('accountId'));
    const { client } = await accounts.createFlyClient(accountId);
    const res = await client.listSecrets(appName);
    return c.json({ secrets: res.data.secrets ?? [] });
  });

  app.post('/api/v1/apps/:appName/secrets', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const appName = c.req.param('appName');
    const body = await c.req.json<{ accountId?: string; values: Record<string, string> }>();
    const keys = Object.keys(body.values ?? {}).filter((k) => k.trim().length > 0);
    if (keys.length === 0) {
      throw new AppError('BAD_REQUEST', 'At least one secret key/value pair is required', 400);
    }
    const accountId = await resolveAppAccountId(appName, body.accountId);
    const { client } = await accounts.createFlyClient(accountId);
    await client.setSecrets(appName, body.values);
    await auth.writeAudit({
      actor: user,
      action: 'secrets.set',
      resourceType: 'app',
      resourceId: appName,
      accountId,
      details: { keys }, // NEVER log secret values!
    });
    return c.json({ ok: true, keys });
  });

  app.delete('/api/v1/apps/:appName/secrets/:secretName', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const appName = c.req.param('appName');
    const secretName = c.req.param('secretName');
    const accountId = await resolveAppAccountId(appName, c.req.query('accountId'));
    const { client } = await accounts.createFlyClient(accountId);
    await client.deleteSecret(appName, secretName);
    await auth.writeAudit({
      actor: user,
      action: 'secrets.delete',
      resourceType: 'app',
      resourceId: appName,
      accountId,
      details: { key: secretName },
    });
    return c.json({ ok: true });
  });

  app.get('/api/v1/apps/:appName/networking', async (c) => {
    const appName = c.req.param('appName');
    const accountId = await resolveAppAccountId(appName, c.req.query('accountId'));
    const { client } = await accounts.createFlyClient(accountId);
    const [ips, certs] = await Promise.all([
      client.listIpAssignments(appName).catch(() => ({ data: { ips: [] } })),
      client.listCertificates(appName).catch(() => ({ data: { certificates: [] } })),
    ]);
    return c.json({ ips: ips.data.ips ?? [], certificates: certs.data.certificates ?? [] });
  });

  app.get('/api/v1/apps/:appName/logs', async (c) => {
    const appName = c.req.param('appName');
    const accountId = await resolveAppAccountId(appName, c.req.query('accountId'));
    const { client } = await accounts.createFlyClient(accountId);
    const res = await client.getAppLogs(appName, {
      nextToken: c.req.query('nextToken') ?? undefined,
      region: c.req.query('region') ?? undefined,
      instance: c.req.query('instance') ?? undefined,
    });
    const entries = (res.data.data ?? []).slice(0, runtime.budget.maxLogBufferEntries).map((d) => ({
      id: d.id,
      timestamp: d.attributes.timestamp,
      level: d.attributes.level,
      region: d.attributes.region,
      instance: d.attributes.instance,
      message: redactSensitiveText(d.attributes.message ?? ''),
    }));
    return c.json({ entries, nextToken: res.data.meta?.next_token ?? null });
  });

  // ==================== DEPLOYMENTS ====================

  app.get('/api/v1/deployments', async (c) => {
    const appName = c.req.query('appName');
    type Row = LocalSourceDeployment & { account_id: string; app_name: string; status: string; deploy_type: string };
    const loadRows = () => appName
      ? runtime.db.query<Row>('SELECT * FROM deployments WHERE app_name = ? ORDER BY started_at DESC LIMIT 50', [appName])
      : runtime.db.query<Row>('SELECT * FROM deployments ORDER BY started_at DESC LIMIT 50');
    let rows = await loadRows();
    const active = rows.filter((row) =>
      (row.deploy_type === 'source' || row.deploy_type === 'redeploy') &&
      (row.status === 'pending' || row.status === 'running') &&
      // Missing IDs must be matched against every active local row for the app.
      Boolean(row.remote_deployment_id),
    );
    const appGroups = new Map<string, Row[]>();
    for (const row of active) {
      const key = JSON.stringify([row.account_id, row.app_name]);
      const group = appGroups.get(key);
      if (group) group.push(row);
      else if (appGroups.size < 2) appGroups.set(key, [row]);
    }
    for (const group of appGroups.values()) {
      const { account_id, app_name } = group[0]!;
      const pair = await accounts.createFlyClient(account_id).catch(() => null);
      if (pair) await reconcileSourceDeployments(runtime.db, pair.client, account_id, app_name, undefined, group);
    }
    if (appGroups.size) rows = await loadRows();
    return c.json({ items: rows });
  });

  app.get('/api/v1/apps/:appName/deployments', async (c) => {
    const appName = c.req.param('appName');
    const accountId = await resolveAppAccountId(appName, c.req.query('accountId'));

    let remoteItems: Array<Record<string, unknown>> = [];
    let remoteAvailable = false;
    let remoteNote: string | null = null;
    try {
      const { client } = await accounts.createFlyClient(accountId);
      const res = await client.listDeployments(appName, 20);
      remoteItems = Array.isArray(res.data?.data) ? res.data.data : [];
      await reconcileSourceDeployments(runtime.db, client, accountId, appName, remoteItems);
      remoteAvailable = true;
    } catch (err) {
      remoteNote = err instanceof Error ? err.message : String(err);
    }

    const localItems = await runtime.db.query<Record<string, unknown>>(
      'SELECT * FROM deployments WHERE account_id = ? AND app_name = ? ORDER BY started_at DESC LIMIT 30',
      [accountId, appName],
    );
    return c.json({
      local: localItems,
      remote: remoteItems,
      remoteAvailable,
      remoteNote,
    });
  });

  app.post('/api/v1/apps/:appName/deployments', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const appName = c.req.param('appName');
    const body = await c.req.json<{
      accountId?: string;
      deployType: 'source' | 'image' | 'redeploy' | 'rollback' | 'pull_latest';
      ref?: string;
      image?: string;
      config?: string;
      replace?: boolean;
      waitForSettled?: boolean;
      waitTimeoutSec?: number;
      idempotencyKey?: string;
      registryCredentials?: RegistryCredentials;
      useCache?: boolean;
    }>();

    const accountId = await resolveAppAccountId(appName, body.accountId);
    const deployTransport =
      runtime.capabilities.runtime === 'cloudflare'
        ? createBudgetedTransport(
            runtime.transport,
            42,
            () =>
              new AppError(
                'BUDGET_EXCEEDED',
                'Rolling update exceeded the Cloudflare Worker subrequest budget. Use Docker Standalone or Fly CLI for large rollouts.',
                429,
              ),
          )
        : runtime.transport;

    const isPullLatest =
      body.deployType === 'pull_latest' || (body.deployType === 'image' && !body.image?.trim());

    if (isPullLatest) {
      const result = await imageUpdate.pullLatestForApp({
        appName,
        accountId,
        deployType: body.deployType === 'image' ? 'image' : 'pull_latest',
        triggeredBy: user.username,
        actor: user,
        replace: body.replace,
        waitForSettled: body.waitForSettled,
        waitTimeoutSec: body.waitTimeoutSec,
        idempotencyKey: body.idempotencyKey,
        registryCredentials: body.registryCredentials,
        useCache: body.useCache,
        transport: deployTransport,
        signal: c.req.raw.signal,
        respectStoppedState: false,
      });
      return c.json(result, result.updated ? 201 : 200);
    }

    const idempotencyKey = body.idempotencyKey?.trim() || null;
    const resolveIdempotentReplay = async (key: string) => {
      const existingDep = await runtime.db.queryOne<{
        id: string;
        account_id: string;
        app_name: string;
        deploy_type: string;
        status: string;
        image_ref: string | null;
        image_digest: string | null;
        remote_deployment_id: string | null;
      }>(
        'SELECT id, account_id, app_name, deploy_type, status, image_ref, image_digest, remote_deployment_id FROM deployments WHERE idempotency_key = ? LIMIT 1',
        [key],
      );
      if (!existingDep) return null;
      if (
        existingDep.account_id !== accountId ||
        existingDep.app_name !== appName ||
        existingDep.deploy_type !== body.deployType
      ) {
        throw new AppError('CONFLICT', 'The idempotency key belongs to a different deployment', 409);
      }
      return c.json({
        id: existingDep.id,
        idempotentReplay: true,
        status: existingDep.status,
        mode: existingDep.deploy_type === 'image' || existingDep.deploy_type === 'rollback'
          ? 'machines_rolling_image'
          : 'fly_deployments_api',
        image: existingDep.image_ref,
        digest: existingDep.image_digest,
        remoteDeploymentId: existingDep.remote_deployment_id,
      }, 200);
    };

    if (idempotencyKey) {
      const replay = await resolveIdempotentReplay(idempotencyKey);
      if (replay) return replay;
    }

    const { client } = await accounts.createFlyClient(accountId, deployTransport);
    await assertNoActiveDeployment(runtime.db, client, accountId, appName, body.replace);
    const prevApp = await runtime.db.queryOne<{ current_image: string | null; current_digest: string | null }>(
      'SELECT current_image, current_digest FROM apps_snapshot WHERE account_id = ? AND app_name = ? LIMIT 1',
      [accountId, appName],
    );
    const depId = generateId('dep');
    const now = nowIso();

    if (body.deployType === 'image' || body.deployType === 'rollback') {
      let targetImage = body.image?.trim() || '';
      if (!targetImage && body.deployType === 'rollback') {
        const lastWithPrev = await runtime.db.queryOne<{ previous_image_ref: string | null }>(
          `SELECT previous_image_ref FROM deployments WHERE account_id = ? AND app_name = ? AND previous_image_ref IS NOT NULL AND previous_image_ref != '' ORDER BY started_at DESC LIMIT 1`,
          [accountId, appName],
        );
        targetImage = lastWithPrev?.previous_image_ref?.trim() ?? '';
      }
      if (!targetImage) {
        throw new AppError(
          'BAD_REQUEST',
          body.deployType === 'rollback'
            ? 'No previous image recorded for rollback; specify an explicit image reference.'
            : 'Target container image is required for image deployment.',
          400,
        );
      }

      let explicitDigest: string | null = null;
      try {
        explicitDigest = parseImageReference(targetImage).digest;
      } catch {
        explicitDigest = null;
      }

      const machines = selectEligibleMachines((await client.listMachines(appName)).data ?? []);
      if (machines.length === 0) {
        throw new AppError('BAD_REQUEST', `App "${appName}" has no active machines to roll out image "${targetImage}".`, 400);
      }
      if (runtime.capabilities.runtime === 'cloudflare') {
        const estimatedCalls = 5 + machines.length * (body.waitForSettled ? 5 : 3);
        if (estimatedCalls > 42) {
          throw new AppError(
            'BUDGET_EXCEEDED',
            `Rolling update across ${machines.length} machines exceeds the Cloudflare Worker subrequest budget. Use Docker Standalone or Fly CLI for large rollouts.`,
            429,
          );
        }
      }

      const waitTimeoutSec = Math.max(
        5,
        Math.min(30, Math.round(body.waitTimeoutSec ?? (machines.length > 4 ? 10 : 15))),
      );

      const insertRes = await runtime.db.execute(
        `INSERT INTO deployments (
           id, account_id, app_name, remote_deployment_id, deploy_type, status, source_ref,
           image_ref, image_digest, previous_image_ref, previous_image_digest, triggered_by, idempotency_key, started_at, updated_at
         ) SELECT ?, ?, ?, NULL, ?, 'running', NULL, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE (? = 1 OR NOT EXISTS (
             SELECT 1 FROM deployments WHERE account_id = ? AND app_name = ? AND status IN ('pending', 'running')
           ))
         ON CONFLICT(idempotency_key) DO NOTHING`,
        [
          depId,
          accountId,
          appName,
          body.deployType,
          targetImage,
          explicitDigest,
          prevApp?.current_image ?? null,
          prevApp?.current_digest ?? null,
          user.username,
          idempotencyKey,
          now,
          now,
          body.replace ? 1 : 0,
          accountId,
          appName,
        ],
      );
      if (insertRes.changes === 0) {
        if (idempotencyKey) {
          const replay = await resolveIdempotentReplay(idempotencyKey);
          if (replay) return replay;
        }
        throw new AppError('CONFLICT', `Another deployment is already in progress for ${appName}`, 409);
      }

      const updatedMachines: string[] = [];
      const resolvedMachineDigests = new Map<string, string | null>();
      let appResolvedDigest: string | null = explicitDigest;
      try {
        for (let i = 0; i < machines.length; i++) {
          const m = machines[i]!;
          const mId = String(m.id ?? '');
          const cfg = (m.config ?? {}) as Record<string, unknown>;
          if (!mId) continue;
          let nonce: string | undefined;
          let updatedInstanceId: string | undefined;
          try {
            const lease = await client.acquireLease(appName, mId, 30);
            nonce = lease.data.data?.nonce;
            const updateRes = await client.updateMachine(
              appName,
              mId,
              {
                region: typeof m.region === 'string' ? m.region : undefined,
                config: { ...cfg, image: targetImage },
              },
              nonce,
            );
            updatedInstanceId = typeof updateRes.data?.instance_id === 'string' ? updateRes.data.instance_id : undefined;
            const updatedImgRef = updateRes.data?.image_ref as { digest?: unknown } | undefined;
            const machineDigest =
              typeof updatedImgRef?.digest === 'string' && updatedImgRef.digest.trim().length > 0
                ? updatedImgRef.digest.trim()
                : explicitDigest;
            resolvedMachineDigests.set(mId, machineDigest);
            if (machineDigest && !appResolvedDigest) {
              appResolvedDigest = machineDigest;
            }
            updatedMachines.push(mId);
          } finally {
            if (nonce) {
              await client.releaseLease(appName, mId, nonce).catch(() => {});
            }
          }
          if (body.waitForSettled) {
            const waitRes = await client.waitMachine(appName, mId, 'settled', updatedInstanceId, waitTimeoutSec);
            assertMachineSettledState(mId, waitRes.data, 'any');
          }
        }

        const finishedAt = nowIso();
        await runtime.db.batch([
          {
            sql: `UPDATE deployments SET status = 'succeeded', remote_deployment_id = ?, image_digest = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
            params: [`machines:${updatedMachines.join(',')}`, appResolvedDigest, finishedAt, finishedAt, depId],
          },
          {
            sql: 'UPDATE apps_snapshot SET current_image = ?, current_digest = ?, updated_at = ? WHERE account_id = ? AND app_name = ?',
            params: [targetImage, appResolvedDigest, finishedAt, accountId, appName],
          },
          ...updatedMachines.map((id) => ({
            sql: `UPDATE machines_snapshot SET image_ref = ?, image_digest = ?, updated_at = ?
                  WHERE account_id = ? AND app_name = ? AND machine_id = ?`,
            params: [targetImage, resolvedMachineDigests.get(id) ?? null, finishedAt, accountId, appName, id],
          })),
        ]);
      } catch (err) {
        const errMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
        const failedAt = nowIso();
        await runtime.db.batch([
          {
            sql: `UPDATE deployments SET status = 'failed', remote_deployment_id = ?, error_message = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
            params: [updatedMachines.length > 0 ? `machines:${updatedMachines.join(',')}` : null, errMsg, failedAt, failedAt, depId],
          },
          ...updatedMachines.map((id) => ({
            sql: `UPDATE machines_snapshot SET image_ref = ?, image_digest = ?, updated_at = ?
                  WHERE account_id = ? AND app_name = ? AND machine_id = ?`,
            params: [targetImage, resolvedMachineDigests.get(id) ?? null, failedAt, accountId, appName, id],
          })),
        ]).catch(() => {});
        await auth.writeAudit({
          actor: user,
          action: `deployment.${body.deployType}`,
          resourceType: 'app',
          resourceId: appName,
          accountId,
          status: 'failure',
          details: { depId, image: targetImage, updatedMachines, error: errMsg },
        });
        throw err;
      }

      await runtime.cache.delete('overview:summary');

      await auth.writeAudit({
        actor: user,
        action: `deployment.${body.deployType}`,
        resourceType: 'app',
        resourceId: appName,
        accountId,
        details: { depId, image: targetImage, digest: explicitDigest, updatedMachines },
      });

      return c.json({ id: depId, mode: 'machines_rolling_image', image: targetImage, digest: explicitDigest, updatedMachines }, 201);
    }

    // GitHub / Fly Launch source deployment via api.fly.io Deployments API
    const trimmedRef = body.ref?.trim() || null;
    const sourceClaim = await runtime.db.execute(
      `INSERT INTO deployments (
         id, account_id, app_name, remote_deployment_id, deploy_type, status, source_ref,
         image_ref, previous_image_ref, previous_image_digest, triggered_by, idempotency_key, started_at, updated_at, finished_at
       ) VALUES (?, ?, ?, NULL, ?, 'running', ?, NULL, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(idempotency_key) DO NOTHING`,
      [
        depId,
        accountId,
        appName,
        body.deployType,
        trimmedRef,
        prevApp?.current_image ?? null,
        prevApp?.current_digest ?? null,
        user.username,
        idempotencyKey,
        now,
        now,
      ],
    );
    if (idempotencyKey && sourceClaim.changes === 0) {
      const replay = await resolveIdempotentReplay(idempotencyKey);
      if (replay) return replay;
      throw new AppError('CONFLICT', 'A deployment with this idempotency key already exists', 409);
    }

    let remote: Awaited<ReturnType<typeof client.createDeployment>>;
    try {
      remote = await client.createDeployment(appName, {
        ref: trimmedRef || undefined,
        config: body.config,
        replace: body.replace,
      });
    } catch (err) {
      const errMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
      const failedAt = nowIso();
      await runtime.db.execute(
        `UPDATE deployments SET status = 'failed', error_message = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
        [errMsg, failedAt, failedAt, depId],
      ).catch(() => {});
      throw err;
    }
    const remoteDeployment = remoteDeploymentFields(remote.data);
    const observedAt = nowIso();

    await runtime.db.execute(
      `UPDATE deployments
       SET remote_deployment_id = ?, status = ?, updated_at = ?, finished_at = ?
       WHERE id = ?`,
      [
        remoteDeployment.id || null,
        remoteDeployment.status ?? 'running',
        observedAt,
        remoteDeployment.status ? observedAt : null,
        depId,
      ],
    );

    await auth.writeAudit({
      actor: user,
      action: `deployment.${body.deployType}`,
      resourceType: 'app',
      resourceId: appName,
      accountId,
      details: { depId, ref: body.ref },
    });

    return c.json({ id: depId, mode: 'fly_deployments_api', remote: remote.data }, 201);
  });

  app.post('/api/v1/apps/:appName/deployments/:deploymentId/retry', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const appName = c.req.param('appName');
    const deploymentId = c.req.param('deploymentId');
    const body = await c.req.json<{ accountId?: string }>().catch(() => ({} as { accountId?: string }));
    const accountId = await resolveAppAccountId(appName, body.accountId);
    const { client } = await accounts.createFlyClient(accountId);
    const res = await client.retryDeployment(appName, deploymentId);
    await auth.writeAudit({
      actor: user,
      action: 'deployment.retry',
      resourceType: 'app',
      resourceId: `${appName}/${deploymentId}`,
      accountId,
    });
    return c.json({ ok: true, data: res.data });
  });

  app.post('/api/v1/apps/:appName/deployments/:deploymentId/cancel', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const appName = c.req.param('appName');
    const deploymentId = c.req.param('deploymentId');
    const body = await c.req.json<{ accountId?: string }>().catch(() => ({} as { accountId?: string }));
    const accountId = await resolveAppAccountId(appName, body.accountId);
    const { client } = await accounts.createFlyClient(accountId);
    const res = await client.cancelDeployment(appName, deploymentId);
    await runtime.db.execute(
      `UPDATE deployments SET status = 'cancelled', finished_at = ?, updated_at = ?
       WHERE account_id = ? AND app_name = ? AND remote_deployment_id = ? AND status IN ('pending', 'running')`,
      [nowIso(), nowIso(), accountId, appName, deploymentId],
    );
    await auth.writeAudit({
      actor: user,
      action: 'deployment.cancel',
      resourceType: 'app',
      resourceId: `${appName}/${deploymentId}`,
      accountId,
    });
    return c.json({ ok: true, data: res.data });
  });

  // ==================== BILLING & BUDGETS ====================

  app.get('/api/v1/billing/overview', async (c) => c.json(await billing.getBillingOverview()));

  app.get('/api/v1/billing/policies', (c) => c.json({ version: '2026-12', policies: BILLING_POLICIES_2026_12 }));

  app.post('/api/v1/billing/sync', async (c) => {
    const body = await c.req.json<{ accountId: string; orgSlug: string }>();
    const res = await billing.syncOrganizationBilling(body.accountId, body.orgSlug);
    await budget.flushDbWrites();
    if (!res.ok) throw new AppError('UPSTREAM_ERROR', res.error ?? 'Billing sync failed', 502);
    return c.json(res);
  });

  app.post('/api/v1/billing/sync-all', async (c) => {
    requireRole(['admin', 'operator'])(c.get('user'));
    const res = await billing.syncAllOrganizationsBilling();
    await budget.flushDbWrites();
    return c.json(res);
  });

  app.post('/api/v1/billing/budgets', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const body = await c.req.json<{
      scopeType: 'organization' | 'app' | 'traffic';
      scopeId: string;
      name: string;
      monthlyLimitCents?: number;
      monthlyTrafficGb?: number;
      alertThresholds?: number[];
      protectionMode?: 'notify_only' | 'pause_auto_deploy' | 'stop_app';
    }>();
    const protectionMode = body.protectionMode ?? 'notify_only';
    if (protectionMode !== 'notify_only') {
      throw new AppError(
        'UNSUPPORTED_CAPABILITY',
        'Only "notify_only" budget protection mode is currently supported.',
        422,
      );
    }
    let alertThresholds = [60, 70, 80, 90];
    if (body.alertThresholds !== undefined) {
      if (
        !Array.isArray(body.alertThresholds) ||
        body.alertThresholds.length === 0 ||
        body.alertThresholds.length > 20 ||
        !body.alertThresholds.every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1000)
      ) {
        throw new AppError(
          'BAD_REQUEST',
          'alertThresholds must be an array of 1 to 20 positive numbers (<= 1000).',
          400,
        );
      }
      alertThresholds = Array.from(new Set(body.alertThresholds)).sort((a, b) => a - b);
    }
    const id = generateId('bdg');
    await runtime.db.execute(
      `INSERT INTO budgets (id, scope_type, scope_id, name, monthly_limit_cents, monthly_traffic_gb, alert_thresholds, protection_mode, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        id,
        body.scopeType,
        body.scopeId,
        body.name.trim(),
        body.monthlyLimitCents ?? null,
        body.monthlyTrafficGb ?? null,
        JSON.stringify(alertThresholds),
        protectionMode,
      ],
    );
    await auth.writeAudit({ actor: user, action: 'budget.create', resourceType: 'budget', resourceId: id });
    return c.json({ id }, 201);
  });

  app.delete('/api/v1/billing/budgets/:id', async (c) => {
    requireRole(['admin', 'operator'])(c.get('user'));
    await runtime.db.execute('DELETE FROM budgets WHERE id = ?', [c.req.param('id')]);
    return c.json({ ok: true });
  });

  // ==================== MONITORING & TRAFFIC ====================

  app.get('/api/v1/monitoring/query', async (c) => {
    const accountId = c.req.query('accountId') ?? '';
    const orgSlug = c.req.query('orgSlug') ?? '';
    const appName = c.req.query('appName') ?? '';
    const window = (c.req.query('window') ?? '1h') as MetricWindow;
    const metric = (c.req.query('metric') ?? 'cpu') as 'cpu' | 'memory' | 'net_rx' | 'net_tx' | 'http_requests';
    return c.json(await monitoring.queryAppMetrics({ accountId, orgSlug, appName, window, metric }));
  });

  app.get('/api/v1/monitoring/traffic', async (c) => {
    const days = Math.min(90, Math.max(1, Number(c.req.query('days') ?? 30)));
    return c.json(await monitoring.getTrafficSummary(days));
  });

  app.post('/api/v1/monitoring/sync', async (c) => {
    requireRole(['admin', 'operator'])(c.get('user'));
    const body = await c.req.json<{ accountId: string; orgSlug: string; bucketMinutes?: number }>();
    const res = await monitoring.syncOrganizationMetrics(body.accountId, body.orgSlug, body.bucketMinutes);
    await budget.flushDbWrites();
    return c.json(res);
  });

  // ==================== EXTENDED RESOURCES (POSTGRES & SPRITES) ====================

  app.get('/api/v1/postgres', async (c) => {
    const accountId = c.req.query('accountId');
    if (!accountId) return c.json({ items: [] });
    let orgSlug = c.req.query('orgSlug')?.trim() || '';
    if (!orgSlug) {
      const firstOrg = await runtime.db.queryOne<{ fly_org_slug: string }>(
        `SELECT o.fly_org_slug FROM account_organizations ao
         JOIN organizations o ON o.id = ao.organization_id
         WHERE ao.account_id = ? LIMIT 1`,
        [accountId],
      );
      orgSlug = firstOrg?.fly_org_slug ?? '';
    }
    if (!orgSlug) return c.json({ items: [] });
    const { client } = await accounts.createFlyClient(accountId);
    const res = await client.listPostgresClusters(orgSlug);
    return c.json({ items: res.data.data ?? [] });
  });

  app.get('/api/v1/sprites', async (c) => {
    const accountId = c.req.query('accountId');
    if (!accountId) return c.json({ items: [] });
    const { client } = await accounts.createFlyClient(accountId);
    const res = await client.listSprites();
    return c.json({ items: res.data.sprites ?? [] });
  });

  // ==================== JOBS, AUTOMATION, NOTIFICATIONS, AUDIT ====================

  app.get('/api/v1/jobs', async (c) => {
    const [items, stats] = await Promise.all([
      runtime.db.query('SELECT * FROM jobs ORDER BY COALESCE(finished_at, updated_at, created_at) DESC LIMIT 100'),
      jobs.getStats(),
    ]);
    return c.json({ items, stats });
  });

  app.post('/api/v1/jobs/run', async (c) => {
    requireRole(['admin', 'operator'])(c.get('user'));
    const pruned = await jobs.pruneDuplicatePendingJobs();
    const scheduled = await jobs.scheduleDueJobs();
    const batchLimit = runtime.capabilities.runtime === 'cloudflare' ? 3 : 5;
    const res = await jobs.processBatch(batchLimit);
    await runtime.cache.delete('overview:summary');
    return c.json({ pruned, enqueued: scheduled.total, scheduled, ...res });
  });

  app.get('/api/v1/automation/rules', async (c) => {
    const rows = await runtime.db.query<ImageCheckRuleRow>('SELECT * FROM automation_rules ORDER BY created_at DESC');
    const items = rows.map((r) => ({
      ...r,
      enabled: Boolean(r.enabled),
      dry_run: Boolean(r.dry_run),
      condition: safeJsonParse<Record<string, unknown>>(r.condition_json, {}),
      action: safeJsonParse<Record<string, unknown>>(r.action_json, {}),
      lastResultSummary: r.last_result ? safeJsonParse<Record<string, unknown> | null>(r.last_result, null) : null,
      ...(r.rule_type === 'auto_image_update' ? { imageCheckConfig: parseImageCheckRule(r) } : {}),
    }));
    return c.json({ items });
  });

  app.post('/api/v1/automation/rules', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const body = await c.req.json<{
      name: string;
      ruleType: string;
      enabled?: boolean;
      scopeType?: string;
      scopeId?: string | null;
      cronExpr?: string;
      timezone?: string;
      cooldownSec?: number;
      dryRun?: boolean;
      condition?: Record<string, unknown>;
      action?: Record<string, unknown>;
    }>();
    if (!body.name?.trim()) {
      throw new AppError('BAD_REQUEST', 'Rule name is required', 400);
    }

    const id = generateId('rul');
    const enabledInt = body.enabled === false ? 0 : 1;

    if (body.ruleType === 'auto_image_update') {
      const normalized = validateAndNormalizeImageCheckRuleInput(body);
      await runtime.db.execute(
        `INSERT INTO automation_rules (id, name, rule_type, enabled, scope_type, scope_id, cron_expr, timezone, condition_json, action_json, cooldown_sec, dry_run)
         VALUES (?, ?, 'auto_image_update', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          body.name.trim(),
          enabledInt,
          normalized.scopeType,
          normalized.scopeId,
          normalized.cronExpr,
          body.timezone ?? 'UTC',
          JSON.stringify(normalized.condition),
          JSON.stringify(normalized.action),
          normalized.cooldownSec,
          normalized.dryRun ? 1 : 0,
        ],
      );
      await auth.writeAudit({
        actor: user,
        action: 'automation.create',
        resourceType: 'automation_rule',
        resourceId: id,
        details: {
          ruleType: 'auto_image_update',
          scopeType: normalized.scopeType,
          mode: normalized.action.mode,
          enabled: Boolean(enabledInt),
        },
      });
      return c.json({ id }, 201);
    }

    throw new AppError(
      'UNSUPPORTED_CAPABILITY',
      `Automation rule type "${String(body.ruleType)}" is not supported yet; only "auto_image_update" rules are active.`,
      422,
    );
  });

  app.patch('/api/v1/automation/rules/:id', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const id = c.req.param('id');
    const existing = await runtime.db.queryOne<ImageCheckRuleRow>(
      'SELECT * FROM automation_rules WHERE id = ? LIMIT 1',
      [id],
    );
    if (!existing) {
      throw new AppError('NOT_FOUND', `Automation rule ${id} not found`, 404);
    }

    const body = await c.req.json<{
      name?: string;
      enabled?: boolean;
      scopeType?: string;
      scopeId?: string | null;
      cronExpr?: string;
      timezone?: string;
      cooldownSec?: number;
      dryRun?: boolean;
      condition?: Record<string, unknown>;
      action?: Record<string, unknown>;
    }>();

    const nextName = body.name !== undefined ? body.name.trim() : existing.name;
    if (!nextName) {
      throw new AppError('BAD_REQUEST', 'Rule name cannot be empty', 400);
    }
    const nextEnabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled;
    const now = nowIso();

    if (existing.rule_type === 'auto_image_update') {
      const prevCond = safeJsonParse<Record<string, unknown>>(existing.condition_json, {});
      const prevAct = safeJsonParse<Record<string, unknown>>(existing.action_json, {});
      const normalized = validateAndNormalizeImageCheckRuleInput({
        scopeType: body.scopeType ?? existing.scope_type,
        scopeId: body.scopeId !== undefined ? body.scopeId : existing.scope_id,
        cronExpr: body.cronExpr ?? existing.cron_expr ?? undefined,
        cooldownSec: body.cooldownSec ?? existing.cooldown_sec,
        dryRun: body.dryRun !== undefined ? body.dryRun : Boolean(existing.dry_run),
        condition: body.condition !== undefined ? { ...prevCond, ...body.condition } : prevCond,
        action: body.action !== undefined ? { ...prevAct, ...body.action } : prevAct,
      });

      await runtime.db.execute(
        `UPDATE automation_rules
         SET name = ?, enabled = ?, scope_type = ?, scope_id = ?, cron_expr = ?, timezone = ?,
             condition_json = ?, action_json = ?, cooldown_sec = ?, dry_run = ?, updated_at = ?
         WHERE id = ?`,
        [
          nextName,
          nextEnabled,
          normalized.scopeType,
          normalized.scopeId,
          normalized.cronExpr,
          body.timezone ?? existing.timezone,
          JSON.stringify(normalized.condition),
          JSON.stringify(normalized.action),
          normalized.cooldownSec,
          normalized.dryRun ? 1 : 0,
          now,
          id,
        ],
      );
      await auth.writeAudit({
        actor: user,
        action: 'automation.update',
        resourceType: 'automation_rule',
        resourceId: id,
        details: { enabled: Boolean(nextEnabled), mode: normalized.action.mode, scopeType: normalized.scopeType },
      });
      return c.json({ ok: true, id });
    }

    await runtime.db.execute(
      `UPDATE automation_rules
       SET name = ?, enabled = ?, scope_type = ?, scope_id = ?, cron_expr = ?, timezone = ?,
           condition_json = ?, action_json = ?, cooldown_sec = ?, dry_run = ?, updated_at = ?
       WHERE id = ?`,
      [
        nextName,
        nextEnabled,
        body.scopeType ?? existing.scope_type,
        body.scopeId !== undefined ? body.scopeId : existing.scope_id,
        body.cronExpr ?? existing.cron_expr,
        body.timezone ?? existing.timezone,
        body.condition !== undefined ? JSON.stringify(body.condition) : existing.condition_json,
        body.action !== undefined ? JSON.stringify(body.action) : existing.action_json,
        body.cooldownSec !== undefined ? Math.max(60, body.cooldownSec) : existing.cooldown_sec,
        body.dryRun !== undefined ? (body.dryRun ? 1 : 0) : existing.dry_run,
        now,
        id,
      ],
    );
    await auth.writeAudit({
      actor: user,
      action: 'automation.update',
      resourceType: 'automation_rule',
      resourceId: id,
      details: { enabled: Boolean(nextEnabled) },
    });
    return c.json({ ok: true, id });
  });

  app.post('/api/v1/automation/rules/:id/run', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const id = c.req.param('id');
    const row = await runtime.db.queryOne<ImageCheckRuleRow>(
      'SELECT * FROM automation_rules WHERE id = ? LIMIT 1',
      [id],
    );
    if (!row) {
      throw new AppError('NOT_FOUND', `Automation rule ${id} not found`, 404);
    }
    if (row.rule_type !== 'auto_image_update') {
      throw new AppError('UNSUPPORTED_CAPABILITY', `Manual run is only supported for auto_image_update rules.`, 422);
    }
    const summary = await imageUpdate.runImageCheckRule(id);
    await auth.writeAudit({
      actor: user,
      action: 'automation.manual_run',
      resourceType: 'automation_rule',
      resourceId: id,
    });
    return c.json(summary);
  });

  app.delete('/api/v1/automation/rules/:id', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const id = c.req.param('id');
    await runtime.db.execute('DELETE FROM automation_rules WHERE id = ?', [id]);
    await auth.writeAudit({ actor: user, action: 'automation.delete', resourceType: 'automation_rule', resourceId: id });
    return c.json({ ok: true });
  });

  app.get('/api/v1/notifications/channels', async (c) => c.json({ items: await notifications.listChannels() }));

  app.post('/api/v1/notifications/channels', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const body = await c.req.json<Parameters<NotificationService['createChannel']>[0]>();
    const created = await notifications.createChannel(body);
    await auth.writeAudit({ actor: user, action: 'notification.create_channel', resourceType: 'notification', resourceId: created.id });
    return c.json(created, 201);
  });

  app.delete('/api/v1/notifications/channels/:id', async (c) => {
    const user = requireRole(['admin', 'operator'])(c.get('user'));
    const id = c.req.param('id');
    await runtime.db.execute('DELETE FROM notification_channels WHERE id = ?', [id]);
    await auth.writeAudit({ actor: user, action: 'notification.delete_channel', resourceType: 'notification', resourceId: id });
    return c.json({ ok: true });
  });

  app.post('/api/v1/notifications/test', async (c) => {
    requireRole(['admin', 'operator'])(c.get('user'));
    const body = await c.req.json<{ channelId?: string }>().catch(() => ({} as { channelId?: string }));
    const sentAt = nowIso();
    const sentAtUtc = `${sentAt.slice(0, 19).replace('T', ' ')} UTC`;
    const res = await notifications.dispatch({
      eventType: 'system.test',
      severity: 'info',
      title: 'Fly Monitor Test Notification',
      body: `Test notification from ${runtime.capabilities.runtime} runtime at ${sentAt}.`,
      telegram: {
        icon: 'ℹ️',
        heading: '测试通知',
        fields: [
          { label: '运行环境', value: runtime.capabilities.runtime, code: true },
          { label: '发送时间', value: sentAtUtc, code: true },
        ],
      },
      channelIds: body.channelId ? [body.channelId] : undefined,
      cooldownOverrideSec: 0,
      bypassQuietHours: true,
    });
    return c.json(res);
  });

  app.get('/api/v1/notifications/logs', async (c) => {
    const items = await runtime.db.query('SELECT * FROM notification_logs ORDER BY created_at DESC LIMIT 100');
    return c.json({ items });
  });

  app.get('/api/v1/audit', async (c) => {
    const items = await runtime.db.query('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 100');
    return c.json({ items });
  });

  // ==================== API EXPLORER (Allowlisted Catalog Only — No Open Proxy!) ====================

  app.get('/api/v1/explorer/catalog', (c) => c.json({ version: '2026.12', items: FLY_API_CATALOG }));

  app.post('/api/v1/explorer/execute', async (c) => {
    const user = c.get('user')!;
    const body = await c.req.json<{
      accountId: string;
      endpointId: string;
      pathParams?: Record<string, string>;
      query?: Record<string, string>;
      body?: unknown;
      allowWrite?: boolean;
    }>();

    const spec = FLY_API_CATALOG.find((e) => e.id === body.endpointId);
    if (!spec) throw new AppError('NOT_FOUND', 'Endpoint is not in the verified Fly.io catalog', 404);

    if (!spec.readOnly) {
      requireRole(['admin'], 'write')(user);
      if (!body.allowWrite) {
        throw new AppError('FORBIDDEN', 'Write endpoints require explicit allowWrite confirmation and admin role', 403);
      }
    } else {
      requireScope('read')(user);
    }

    let resolvedPath = spec.path;
    for (const [k, v] of Object.entries(body.pathParams ?? {})) {
      resolvedPath = resolvedPath.replace(`{${k}}`, encodeURIComponent(v));
    }
    if (/\{[^}]+\}/.test(resolvedPath)) {
      throw new AppError('BAD_REQUEST', `Missing path parameters for ${resolvedPath}`, 400);
    }

    const { client } = await accounts.createFlyClient(body.accountId);
    const res = await client.request({
      baseUrl: spec.baseUrl,
      path: resolvedPath,
      method: spec.method,
      query: body.query,
      body: body.body,
    });

    const redactedCurl = `curl -X ${spec.method} -H "Authorization: Bearer $FLY_API_TOKEN" "${spec.baseUrl}${resolvedPath}"`;
    await auth.writeAudit({
      actor: user,
      action: 'explorer.execute',
      resourceType: 'fly_api',
      resourceId: spec.id,
      accountId: body.accountId,
    });

    const data = spec.id === 'machines-list'
      ? (Array.isArray(res.data) ? res.data.map(projectMachineForExplorer) : [])
      : spec.id === 'machines-get' ? projectMachineForExplorer(res.data) : res.data;
    return c.json({
      endpoint: spec,
      status: res.status,
      latencyMs: res.latencyMs,
      requestId: res.requestId,
      curl: redactedCurl,
      data,
    });
  });

  // ==================== SELF OPENAPI SPEC ====================

  app.get('/api/v1/openapi.json', (c) =>
    c.json({
      openapi: '3.1.0',
      info: {
        title: 'Fly Monitor Management API',
        version: runtime.capabilities.version,
        description: 'Self-hosted Fly.io multi-account monitoring and operations API.',
      },
      servers: [{ url: '/api/v1' }],
      paths: {
        '/overview': { get: { summary: 'Aggregated multi-account dashboard summary' } },
        '/accounts': { get: { summary: 'List managed Fly.io accounts' }, post: { summary: 'Add Fly.io account' } },
        '/apps': { get: { summary: 'List cached Fly.io applications' } },
        '/billing/overview': { get: { summary: 'Organization billing, credits, and month-end forecast' } },
        '/monitoring/query': { get: { summary: 'On-demand Prometheus MetricsQL query' } },
        '/jobs': { get: { summary: 'Inspect persistent background jobs' } },
        '/system/capabilities': { get: { summary: 'Runtime feature capability matrix' } },
        '/system/diagnostics': { get: { summary: 'Self-monitoring runtime diagnostics' } },
        '/system/logs': { get: { summary: 'Query structured system logs for troubleshooting' }, delete: { summary: 'Clear system logs (admin)' } },
      },
      'x-fly-upstreams': FLY_BASE_URLS,
    }),
  );

  return { app, jobs, sync, billing, monitoring, notifications, imageUpdate, budget, systemLogs };
}
