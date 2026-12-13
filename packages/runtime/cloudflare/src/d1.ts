import type { BatchStatement, DatabaseProvider } from '@fly-monitor/shared';
import { LATEST_SCHEMA_VERSION } from '@fly-monitor/database';

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ meta?: { changes?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<T[]>;
  exec(query: string): Promise<unknown>;
}

export class CloudflareD1Provider implements DatabaseProvider {
  readonly dialect = 'd1' as const;
  private readonly db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  private normalizeParams(params?: unknown[]): unknown[] {
    if (!params) return [];
    return params.map((v) => {
      if (v === undefined) return null;
      if (typeof v === 'boolean') return v ? 1 : 0;
      return v;
    });
  }

  async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    const bound = params && params.length > 0 ? stmt.bind(...this.normalizeParams(params)) : stmt;
    const res = await bound.all<T>();
    return res.results ?? [];
  }

  async queryOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
    const stmt = this.db.prepare(sql);
    const bound = params && params.length > 0 ? stmt.bind(...this.normalizeParams(params)) : stmt;
    const res = await bound.first<T>();
    return res ?? null;
  }

  async execute(sql: string, params?: unknown[]): Promise<{ changes: number }> {
    const stmt = this.db.prepare(sql);
    const bound = params && params.length > 0 ? stmt.bind(...this.normalizeParams(params)) : stmt;
    const res = await bound.run();
    return { changes: Number(res.meta?.changes ?? 0) };
  }

  async batch(statements: BatchStatement[]): Promise<void> {
    if (statements.length === 0) return;
    const prepared = statements.map((s) => {
      const stmt = this.db.prepare(s.sql);
      return s.params && s.params.length > 0 ? stmt.bind(...this.normalizeParams(s.params)) : stmt;
    });
    await this.db.batch(prepared);
  }

  async execRaw(sql: string): Promise<void> {
    await this.db.exec(sql);
  }

  async healthCheck(): Promise<boolean> {
    try {
      const row = await this.queryOne<{ ok: number }>(
        'SELECT EXISTS(SELECT 1 FROM d1_migrations WHERE substr(name, 1, 4) = ?) AS ok',
        [LATEST_SCHEMA_VERSION],
      );
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  async getStats(): Promise<{ sizeBytes: number | null; walBytes: number | null }> {
    return { sizeBytes: null, walBytes: null };
  }
}
