import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { statSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BatchStatement, DatabaseProvider } from '@fly-monitor/shared';

export class NodeSqliteProvider implements DatabaseProvider {
  readonly dialect = 'sqlite' as const;
  private readonly db: DatabaseSync;
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    if (filePath !== ':memory:') {
      mkdirSync(dirname(filePath), { recursive: true });
    }
    this.db = new DatabaseSync(filePath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA cache_size = -8000;
      PRAGMA journal_size_limit = 16777216;
      PRAGMA temp_store = MEMORY;
    `);
  }

  private toParams(params?: unknown[]): SQLInputValue[] {
    if (!params) return [];
    return params.map((v) => {
      if (v === undefined) return null;
      if (typeof v === 'boolean') return v ? 1 : 0;
      return v as SQLInputValue;
    });
  }

  async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    return stmt.all(...this.toParams(params)) as T[];
  }

  async queryOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...this.toParams(params));
    return (row as T | undefined) ?? null;
  }

  async execute(sql: string, params?: unknown[]): Promise<{ changes: number }> {
    const stmt = this.db.prepare(sql);
    const res = stmt.run(...this.toParams(params));
    return { changes: Number(res.changes ?? 0) };
  }

  async batch(statements: BatchStatement[]): Promise<void> {
    if (statements.length === 0) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const s of statements) {
        const stmt = this.db.prepare(s.sql);
        stmt.run(...this.toParams(s.params));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async execRaw(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async healthCheck(): Promise<boolean> {
    try {
      const row = await this.queryOne<{ ok: number }>('SELECT 1 AS ok');
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  async getStats(): Promise<{ sizeBytes: number | null; walBytes: number | null }> {
    if (this.filePath === ':memory:') {
      return { sizeBytes: null, walBytes: null };
    }
    const safeSize = (p: string): number | null => {
      try {
        return statSync(p).size;
      } catch {
        return null;
      }
    };
    return {
      sizeBytes: safeSize(this.filePath),
      walBytes: safeSize(`${this.filePath}-wal`),
    };
  }

  checkpoint(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Ignore transient busy during checkpoint
    }
  }

  async close(): Promise<void> {
    this.checkpoint();
    this.db.close();
  }
}
