import {
  AppError,
  generateId,
  nowIso,
  safeJsonParse,
  sha256Hex,
  type BatchStatement,
  type DatabaseProvider,
  type UserRole,
} from '@fly-monitor/shared';
import {
  generateScopedApiToken,
  hashPassword,
  signHmacToken,
  timingSafeEqual,
  verifyHmacToken,
  verifyPassword,
} from '@fly-monitor/security';

const BOOTSTRAP_COMPLETED = 'auth.bootstrap_completed';
const PLACEHOLDER_SECRETS = new Set([
  'dev-insecure-master-key-change-in-production-32bytes',
  'dev-insecure-session-secret-change-in-production-32bytes',
  'replace-with-at-least-32-random-characters',
]);
const encoder = new TextEncoder();

export function requireRuntimeSecret(name: 'MASTER_ENCRYPTION_KEY' | 'SESSION_SECRET', value: string | undefined): string {
  if (!value || value.trim().length < 16 || PLACEHOLDER_SECRETS.has(value.trim().toLowerCase())) {
    throw new AppError('INTERNAL_ERROR', `${name} must be configured with a random secret of at least 16 characters`, 500);
  }
  return value;
}

export interface AuthUser {
  id: string;
  username: string;
  email: string | null;
  role: UserRole;
  authType: 'session' | 'api_token';
  scopes: string[];
}

export class AuthService {
  private readonly db: DatabaseProvider;
  private readonly sessionSecret: string;
  private readonly bootstrapToken?: string;

  constructor(db: DatabaseProvider, sessionSecret: string, bootstrapToken?: string) {
    this.db = db;
    this.sessionSecret = sessionSecret;
    this.bootstrapToken = bootstrapToken;
  }

  async checkSetupRateLimit(source: string | undefined): Promise<void> {
    const minute = Math.floor(Date.now() / 60_000);
    const key = `setup:${source ?? 'global'}`;
    const hit = await this.db.queryOne<{ hits: number }>(
      `INSERT INTO login_rate_limits (key, minute, hits) VALUES (?, ?, 1)
       ON CONFLICT(key) DO UPDATE SET hits = CASE WHEN minute = excluded.minute THEN hits + 1 ELSE 1 END,
         minute = excluded.minute RETURNING hits`,
      [await sha256Hex(key), minute],
    );
    if (Number(hit?.hits ?? 0) > 15) {
      throw new AppError('RATE_LIMITED', 'Too many requests, please retry later', 429);
    }
  }

  async checkLoginRateLimit(username: string, source: string | undefined): Promise<void> {
    const minute = Math.floor(Date.now() / 60_000);
    const keys = [`user:${username.trim().toLowerCase()}`];
    if (source) keys.unshift(`source:${source}`);
    for (const key of keys) {
      const hit = await this.db.queryOne<{ hits: number }>(
        `INSERT INTO login_rate_limits (key, minute, hits) VALUES (?, ?, 1)
         ON CONFLICT(key) DO UPDATE SET hits = CASE WHEN minute = excluded.minute THEN hits + 1 ELSE 1 END,
           minute = excluded.minute RETURNING hits`,
        [await sha256Hex(key), minute],
      );
      if (Number(hit?.hits ?? 0) <= 15) continue;
      throw new AppError('RATE_LIMITED', 'Too many requests, please retry later', 429);
    }
  }

  async isInitialized(): Promise<boolean> {
    const row = await this.db.queryOne<{ initialized: number }>(
      'SELECT EXISTS (SELECT 1 FROM users) OR EXISTS (SELECT 1 FROM system_settings WHERE key = ?) AS initialized',
      [BOOTSTRAP_COMPLETED],
    );
    return Boolean(row?.initialized);
  }

  async setupAdmin(input: { username: string; password: string; email?: string; bootstrapToken?: string }): Promise<{ user: AuthUser; cookieToken: string }> {
    if (await this.isInitialized()) {
      throw new AppError('CONFLICT', 'Administrator is already initialized', 409);
    }
    if (!this.bootstrapToken || this.bootstrapToken.trim().length < 32 ||
        PLACEHOLDER_SECRETS.has(this.bootstrapToken.trim().toLowerCase()) ||
        typeof input?.bootstrapToken !== 'string' ||
        !timingSafeEqual(encoder.encode(input.bootstrapToken), encoder.encode(this.bootstrapToken))) {
      throw new AppError('FORBIDDEN', 'Administrator bootstrap requires the configured setup token', 403);
    }
    if (typeof input.username !== 'string' || typeof input.password !== 'string' ||
        (input.email !== undefined && typeof input.email !== 'string')) {
      throw new AppError('BAD_REQUEST', 'Invalid administrator credentials', 400);
    }
    const username = input.username.trim();
    if (username.length < 3 || username.length > 64) {
      throw new AppError('BAD_REQUEST', 'Username must be between 3 and 64 characters', 400);
    }
    if (input.password.length < 8) {
      throw new AppError('BAD_REQUEST', 'Password must be at least 8 characters', 400);
    }

    const id = generateId('usr');
    const email = input.email?.trim() || null;
    const passwordHash = await hashPassword(input.password);
    const { cookieToken, statement } = await this.prepareSession(id);
    const now = nowIso();
    await this.db.batch([
      {
        sql: `INSERT INTO users (id, username, email, password_hash, role, is_active, last_login_at, created_at, updated_at)
              SELECT ?, ?, ?, ?, 'admin', 1, ?, ?, ?
              WHERE NOT EXISTS (SELECT 1 FROM users) AND NOT EXISTS (SELECT 1 FROM system_settings WHERE key = ?)`,
        params: [id, username, email, passwordHash, now, now, now, BOOTSTRAP_COMPLETED],
      },
      statement,
      {
        sql: "INSERT INTO system_settings (key, value_json) SELECT ?, 'true' WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)",
        params: [BOOTSTRAP_COMPLETED, id],
      },
    ]);
    if (!await this.db.queryOne('SELECT id FROM users WHERE id = ?', [id])) {
      throw new AppError('CONFLICT', 'Administrator is already initialized', 409);
    }

    return {
      user: { id, username, email, role: 'admin', authType: 'session', scopes: ['*'] },
      cookieToken,
    };
  }

  async login(
    username: string,
    password: string,
    meta?: { ip?: string; userAgent?: string },
  ): Promise<{ user: AuthUser; cookieToken: string }> {
    const row = await this.db.queryOne<{
      id: string;
      username: string;
      email: string | null;
      password_hash: string;
      role: UserRole;
      is_active: number;
    }>('SELECT id, username, email, password_hash, role, is_active FROM users WHERE username = ?', [username.trim()]);

    if (!row || !row.is_active) {
      throw new AppError('UNAUTHORIZED', 'Invalid username or password', 401);
    }
    const ok = await verifyPassword(password, row.password_hash);
    if (!ok) {
      throw new AppError('UNAUTHORIZED', 'Invalid username or password', 401);
    }

    await this.db.execute('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?', [
      nowIso(),
      nowIso(),
      row.id,
    ]);
    const { cookieToken, statement } = await this.prepareSession(row.id, meta);
    await this.db.execute(statement.sql, statement.params);

    return {
      user: {
        id: row.id,
        username: row.username,
        email: row.email,
        role: row.role,
        authType: 'session',
        scopes: ['*'],
      },
      cookieToken,
    };
  }

  private async prepareSession(userId: string, meta?: { ip?: string; userAgent?: string }): Promise<{ cookieToken: string; statement: BatchStatement }> {
    const sessionId = generateId('ses');
    const signed = await signHmacToken(sessionId, this.sessionSecret);
    const tokenHash = await sha256Hex(signed);
    const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();

    return {
      cookieToken: signed,
      statement: {
        sql: `INSERT INTO sessions (id, user_id, token_hash, ip_address, user_agent, expires_at)
              SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)`,
        params: [sessionId, userId, tokenHash, meta?.ip ?? null, meta?.userAgent?.slice(0, 256) ?? null, expiresAt, userId],
      },
    };
  }

  async logout(cookieToken: string): Promise<void> {
    const tokenHash = await sha256Hex(cookieToken);
    await this.db.execute('DELETE FROM sessions WHERE token_hash = ?', [tokenHash]);
  }

  async authenticateSession(cookieToken: string): Promise<AuthUser | null> {
    const sessionId = await verifyHmacToken(cookieToken, this.sessionSecret);
    if (!sessionId) return null;
    const tokenHash = await sha256Hex(cookieToken);

    const row = await this.db.queryOne<{
      user_id: string;
      username: string;
      email: string | null;
      role: UserRole;
      is_active: number;
      expires_at: string;
    }>(
      `SELECT s.user_id, s.expires_at, u.username, u.email, u.role, u.is_active
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
      [tokenHash],
    );
    if (!row || !row.is_active || row.expires_at < nowIso()) {
      return null;
    }
    return {
      id: row.user_id,
      username: row.username,
      email: row.email,
      role: row.role,
      authType: 'session',
      scopes: ['*'],
    };
  }

  async authenticateApiToken(rawToken: string): Promise<AuthUser | null> {
    if (!rawToken.startsWith('fm_')) return null;
    const tokenHash = await sha256Hex(rawToken);
    const row = await this.db.queryOne<{
      id: string;
      user_id: string;
      scopes: string;
      expires_at: string | null;
      last_used_at: string | null;
      revoked_at: string | null;
      username: string;
      email: string | null;
      role: UserRole;
      is_active: number;
    }>(
      `SELECT t.id, t.user_id, t.scopes, t.expires_at, t.last_used_at, t.revoked_at, u.username, u.email, u.role, u.is_active
       FROM api_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?`,
      [tokenHash],
    );
    if (!row || !row.is_active || row.revoked_at) return null;
    if (row.expires_at && row.expires_at < nowIso()) return null;

    const nowMs = Date.now();
    const lastUsedMs = row.last_used_at ? Date.parse(row.last_used_at) : Number.NaN;
    if (!Number.isFinite(lastUsedMs) || nowMs - lastUsedMs >= 300_000) {
      const now = new Date(nowMs).toISOString();
      const threshold = new Date(nowMs - 300_000).toISOString();
      await this.db.execute(
        'UPDATE api_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)',
        [now, row.id, threshold],
      );
    }
    const parsedScopes = safeJsonParse<unknown>(row.scopes, ['read']);
    const scopes = Array.isArray(parsedScopes)
      ? parsedScopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : ['read'];
    return {
      id: row.user_id,
      username: row.username,
      email: row.email,
      role: row.role,
      authType: 'api_token',
      scopes,
    };
  }

  async createApiToken(userId: string, name: string, scopes: string[], expiresInDays?: number) {
    const { rawToken, prefix, tokenHash } = await generateScopedApiToken();
    const id = generateId('tok');
    const expiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 86_400_000).toISOString() : null;
    await this.db.execute(
      `INSERT INTO api_tokens (id, user_id, name, token_prefix, token_hash, scopes, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, userId, name.trim(), prefix, tokenHash, JSON.stringify(scopes), expiresAt],
    );
    return { id, name: name.trim(), prefix, rawToken, scopes, expiresAt };
  }

  async listApiTokens(userId: string) {
    return this.db.query(
      `SELECT id, name, token_prefix, scopes, expires_at, last_used_at, revoked_at, created_at
       FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC`,
      [userId],
    );
  }

  async revokeApiToken(userId: string, tokenId: string) {
    await this.db.execute('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ?', [
      nowIso(),
      tokenId,
      userId,
    ]);
  }

  async writeAudit(entry: {
    actor?: AuthUser | null;
    action: string;
    resourceType: string;
    resourceId?: string | null;
    accountId?: string | null;
    status?: 'success' | 'failure' | 'denied';
    ipAddress?: string | null;
    details?: Record<string, unknown>;
  }): Promise<void> {
    await this.db.execute(
      `INSERT INTO audit_logs (id, actor_user_id, actor_username, action, resource_type, resource_id, account_id, status, ip_address, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        generateId('aud'),
        entry.actor?.id ?? null,
        entry.actor?.username ?? 'system',
        entry.action,
        entry.resourceType,
        entry.resourceId ?? null,
        entry.accountId ?? null,
        entry.status ?? 'success',
        entry.ipAddress ?? null,
        JSON.stringify(entry.details ?? {}),
      ],
    );
  }
}
