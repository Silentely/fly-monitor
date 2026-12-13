import {
  AppError,
  generateId,
  nowIso,
  safeJsonParse,
  sha256Hex,
  type DatabaseProvider,
  type UserRole,
} from '@fly-monitor/shared';
import {
  generateScopedApiToken,
  hashPassword,
  signHmacToken,
  verifyHmacToken,
  verifyPassword,
} from '@fly-monitor/security';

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
  private readonly rateLimitHits = new Map<string, { count: number; resetAt: number }>();

  constructor(db: DatabaseProvider, sessionSecret: string) {
    this.db = db;
    this.sessionSecret = sessionSecret;
  }

  checkRateLimit(key: string, maxRequests = 30, windowMs = 60_000): void {
    const now = Date.now();
    // Keep rate-limit map strictly bounded (max 1000 keys)
    if (this.rateLimitHits.size > 1000) {
      for (const [k, v] of this.rateLimitHits) {
        if (now > v.resetAt) this.rateLimitHits.delete(k);
      }
      if (this.rateLimitHits.size > 1000) this.rateLimitHits.clear();
    }

    const entry = this.rateLimitHits.get(key);
    if (!entry || now > entry.resetAt) {
      this.rateLimitHits.set(key, { count: 1, resetAt: now + windowMs });
      return;
    }
    entry.count++;
    if (entry.count > maxRequests) {
      throw new AppError('RATE_LIMITED', 'Too many requests, please retry later', 429);
    }
  }

  async hasAdminUser(): Promise<boolean> {
    const row = await this.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users');
    return Number(row?.cnt ?? 0) > 0;
  }

  async setupAdmin(input: { username: string; password: string; email?: string }): Promise<{ user: AuthUser; cookieToken: string }> {
    const exists = await this.hasAdminUser();
    if (exists) {
      throw new AppError('CONFLICT', 'Administrator is already initialized', 409);
    }
    const username = input.username.trim();
    if (username.length < 3 || username.length > 64) {
      throw new AppError('BAD_REQUEST', 'Username must be between 3 and 64 characters', 400);
    }
    if (input.password.length < 8) {
      throw new AppError('BAD_REQUEST', 'Password must be at least 8 characters', 400);
    }

    const id = generateId('usr');
    const passwordHash = await hashPassword(input.password);
    const now = nowIso();
    await this.db.execute(
      `INSERT INTO users (id, username, email, password_hash, role, is_active, last_login_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'admin', 1, ?, ?, ?)`,
      [id, username, input.email?.trim() || null, passwordHash, now, now, now],
    );

    const cookieToken = await this.createSession(id);
    return {
      user: { id, username, email: input.email?.trim() || null, role: 'admin', authType: 'session', scopes: ['*'] },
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
    const cookieToken = await this.createSession(row.id, meta);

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

  private async createSession(userId: string, meta?: { ip?: string; userAgent?: string }): Promise<string> {
    const sessionId = generateId('ses');
    const signed = await signHmacToken(sessionId, this.sessionSecret);
    const tokenHash = await sha256Hex(signed);
    const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();

    await this.db.execute(
      `INSERT INTO sessions (id, user_id, token_hash, ip_address, user_agent, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [sessionId, userId, tokenHash, meta?.ip ?? null, meta?.userAgent?.slice(0, 256) ?? null, expiresAt],
    );
    return signed;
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
      revoked_at: string | null;
      username: string;
      email: string | null;
      role: UserRole;
      is_active: number;
    }>(
      `SELECT t.id, t.user_id, t.scopes, t.expires_at, t.revoked_at, u.username, u.email, u.role, u.is_active
       FROM api_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?`,
      [tokenHash],
    );
    if (!row || !row.is_active || row.revoked_at) return null;
    if (row.expires_at && row.expires_at < nowIso()) return null;

    await this.db.execute('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', [nowIso(), row.id]);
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
