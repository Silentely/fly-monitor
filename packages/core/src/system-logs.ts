import { generateId, nowIso, safeJsonParse, type DatabaseProvider } from '@fly-monitor/shared';
import { redactSensitiveText } from '@fly-monitor/security';

export type SystemLogLevel = 'debug' | 'info' | 'warn' | 'error';
export type SystemLogCategory = 'sync' | 'billing' | 'account' | 'jobs' | 'api' | 'deploy' | 'system';

export interface WriteSystemLogInput {
  level: SystemLogLevel;
  category: SystemLogCategory;
  message: string;
  accountId?: string | null;
  orgSlug?: string | null;
  appName?: string | null;
  details?: Record<string, unknown>;
}

export interface SystemLogEntry {
  id: string;
  level: SystemLogLevel;
  category: string;
  message: string;
  accountId: string | null;
  orgSlug: string | null;
  appName: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface ListSystemLogsOptions {
  level?: string;
  category?: string;
  accountId?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

const VALID_LEVELS = new Set<SystemLogLevel>(['debug', 'info', 'warn', 'error']);
const MAX_DETAILS_JSON_LEN = 4096;

function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactSensitiveText(value).slice(0, 1000);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveText(value.message).slice(0, 1000),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 40) break;
      if (/(?:pass|pwd|secret|token|authorization|cookie|private_key)/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeLogValue(v, depth + 1);
      }
      count++;
    }
    return out;
  }
  return redactSensitiveText(String(value)).slice(0, 500);
}

function serializeDetails(details?: Record<string, unknown>): string {
  if (!details) return '{}';
  try {
    const sanitized = sanitizeLogValue(details);
    const json = JSON.stringify(sanitized);
    if (json.length <= MAX_DETAILS_JSON_LEN) return json;
    return JSON.stringify({
      truncated: true,
      preview: json.slice(0, MAX_DETAILS_JSON_LEN - 64),
    });
  } catch {
    return '{}';
  }
}

export class SystemLogService {
  private readonly db: DatabaseProvider;

  constructor(db: DatabaseProvider) {
    this.db = db;
  }

  async write(input: WriteSystemLogInput): Promise<void> {
    const level: SystemLogLevel = VALID_LEVELS.has(input.level) ? input.level : 'info';
    const message = redactSensitiveText(String(input.message ?? '')).slice(0, 1000);
    const detailsJson = serializeDetails(input.details);
    try {
      await this.db.execute(
        `INSERT INTO system_logs (id, level, category, message, account_id, org_slug, app_name, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          generateId('log'),
          level,
          input.category || 'system',
          message,
          input.accountId ?? null,
          input.orgSlug ?? null,
          input.appName ?? null,
          detailsJson,
          nowIso(),
        ],
      );
    } catch {
      // Never allow logging failures to disrupt core application flows
    }
  }

  debug(category: SystemLogCategory, message: string, meta?: Omit<WriteSystemLogInput, 'level' | 'category' | 'message'>): Promise<void> {
    return this.write({ level: 'debug', category, message, ...meta });
  }

  info(category: SystemLogCategory, message: string, meta?: Omit<WriteSystemLogInput, 'level' | 'category' | 'message'>): Promise<void> {
    return this.write({ level: 'info', category, message, ...meta });
  }

  warn(category: SystemLogCategory, message: string, meta?: Omit<WriteSystemLogInput, 'level' | 'category' | 'message'>): Promise<void> {
    return this.write({ level: 'warn', category, message, ...meta });
  }

  error(category: SystemLogCategory, message: string, meta?: Omit<WriteSystemLogInput, 'level' | 'category' | 'message'>): Promise<void> {
    return this.write({ level: 'error', category, message, ...meta });
  }

  async list(options?: ListSystemLogsOptions): Promise<{
    items: SystemLogEntry[];
    total: number;
    limit: number;
    offset: number;
    countsByLevel: Record<SystemLogLevel, number>;
  }> {
    const limit = Math.max(1, Math.min(500, Math.trunc(options?.limit ?? 100)));
    const offset = Math.max(0, Math.trunc(options?.offset ?? 0));

    const where: string[] = [];
    const params: unknown[] = [];

    const level = options?.level?.trim().toLowerCase();
    if (level && level !== 'all' && VALID_LEVELS.has(level as SystemLogLevel)) {
      where.push('level = ?');
      params.push(level);
    }

    const category = options?.category?.trim().toLowerCase();
    if (category && category !== 'all') {
      where.push('category = ?');
      params.push(category);
    }

    const accountId = options?.accountId?.trim();
    if (accountId) {
      where.push('account_id = ?');
      params.push(accountId);
    }

    const q = options?.q?.trim().toLowerCase();
    if (q) {
      where.push(
        '(LOWER(message) LIKE ? OR LOWER(details_json) LIKE ? OR LOWER(COALESCE(org_slug, \'\')) LIKE ? OR LOWER(COALESCE(app_name, \'\')) LIKE ?)',
      );
      const pattern = `%${q}%`;
      params.push(pattern, pattern, pattern, pattern);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

    const [rows, countRow, levelRows] = await Promise.all([
      this.db.query<{
        id: string;
        level: SystemLogLevel;
        category: string;
        message: string;
        account_id: string | null;
        org_slug: string | null;
        app_name: string | null;
        details_json: string;
        created_at: string;
      }>(
        `SELECT id, level, category, message, account_id, org_slug, app_name, details_json, created_at
         FROM system_logs ${whereClause}
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      ),
      this.db.queryOne<{ total: number }>(
        `SELECT COUNT(*) AS total FROM system_logs ${whereClause}`,
        params,
      ),
      this.db.query<{ level: SystemLogLevel; cnt: number }>(
        `SELECT level, COUNT(*) AS cnt FROM system_logs GROUP BY level`,
      ),
    ]);

    const countsByLevel: Record<SystemLogLevel, number> = {
      debug: 0,
      info: 0,
      warn: 0,
      error: 0,
    };
    for (const r of levelRows) {
      if (VALID_LEVELS.has(r.level)) {
        countsByLevel[r.level] = Number(r.cnt ?? 0);
      }
    }

    return {
      items: rows.map((r) => ({
        id: r.id,
        level: r.level,
        category: r.category,
        message: r.message,
        accountId: r.account_id,
        orgSlug: r.org_slug,
        appName: r.app_name,
        details: safeJsonParse<Record<string, unknown>>(r.details_json, {}),
        createdAt: r.created_at,
      })),
      total: Number(countRow?.total ?? 0),
      limit,
      offset,
      countsByLevel,
    };
  }

  async clear(before?: string): Promise<{ deleted: number }> {
    const trimmed = before?.trim();
    const res = trimmed
      ? await this.db.execute('DELETE FROM system_logs WHERE created_at < ?', [trimmed])
      : await this.db.execute('DELETE FROM system_logs');
    return { deleted: res.changes };
  }
}
