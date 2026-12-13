import {
  AppError,
  nowIso,
  safeJsonParse,
  type CacheProvider,
  type DatabaseProvider,
  type ResourceBudgetConfig,
  type RuntimeMode,
} from '@fly-monitor/shared';

export interface BudgetPersistenceOptions {
  db?: DatabaseProvider;
  cache?: CacheProvider;
  runtimeMode?: RuntimeMode;
}

interface PersistedDailyWrites {
  day: string;
  count: number;
}

const DB_SETTINGS_KEY = 'budget:db_writes';
const KV_TTL_SECONDS = 172_800; // 48 hours

export class ResourceBudgetManager {
  private readonly config: ResourceBudgetConfig;
  private readonly persistence?: BudgetPersistenceOptions;
  private dbWritesToday = 0;
  private pendingDelta = 0;
  private dayKey = new Date().toISOString().slice(0, 10);
  private activeGlobal = 0;
  private readonly activeByKey = new Map<string, number>();
  private activeFlush: Promise<number> | null = null;
  private activeStaleFlush: Promise<void> | null = null;
  private readonly staleDayPending = new Map<string, { snapshotTotal: number; delta: number }>();

  constructor(config: ResourceBudgetConfig, persistence?: BudgetPersistenceOptions) {
    this.config = config;
    this.persistence = persistence;
  }

  private rollDayIfNeeded(): void {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.dayKey) {
      if (this.pendingDelta > 0 && (this.persistence?.cache || this.persistence?.db)) {
        const prev = this.staleDayPending.get(this.dayKey);
        this.staleDayPending.set(this.dayKey, {
          snapshotTotal: Math.max(prev?.snapshotTotal ?? 0, this.dbWritesToday),
          delta: (prev?.delta ?? 0) + this.pendingDelta,
        });
        void this.flushStaleDays().catch(() => {});
      }
      this.dayKey = today;
      this.dbWritesToday = 0;
      this.pendingDelta = 0;
    }
  }

  private async flushStaleDays(): Promise<void> {
    if (this.activeStaleFlush) {
      await this.activeStaleFlush;
    }
    if (this.staleDayPending.size === 0 || (!this.persistence?.cache && !this.persistence?.db)) {
      return;
    }

    const run = (async () => {
      const entries = Array.from(this.staleDayPending.entries());
      this.staleDayPending.clear();
      const dbWriteOverhead = this.useKvStorage() ? 0 : this.persistence?.db ? 1 : 0;

      for (const [staleDay, { snapshotTotal, delta }] of entries) {
        try {
          if (!this.useKvStorage() && this.persistence?.db) {
            // In single-row DB mode, avoid overwriting a newer day already persisted
            const row = await this.persistence.db.queryOne<{ value_json: string }>(
              'SELECT value_json FROM system_settings WHERE key = ?',
              [DB_SETTINGS_KEY],
            );
            const parsed = row?.value_json
              ? safeJsonParse<PersistedDailyWrites | null>(row.value_json, null)
              : null;
            if (parsed && parsed.day > staleDay) {
              continue;
            }
          }
          const persisted = await this.readPersistedCount(staleDay);
          const nextCount = Math.max(snapshotTotal, persisted + delta) + dbWriteOverhead;
          await this.writePersistedCount(staleDay, nextCount);
        } catch {
          const existing = this.staleDayPending.get(staleDay);
          this.staleDayPending.set(staleDay, {
            snapshotTotal: Math.max(existing?.snapshotTotal ?? 0, snapshotTotal),
            delta: (existing?.delta ?? 0) + delta,
          });
        }
      }
    })();

    this.activeStaleFlush = run;
    try {
      await run;
    } finally {
      if (this.activeStaleFlush === run) {
        this.activeStaleFlush = null;
      }
    }
  }

  private useKvStorage(): boolean {
    if (!this.persistence?.cache) return false;
    if (this.persistence.runtimeMode !== 'cloudflare') return false;
    const provider = this.persistence.cache.getStats().provider;
    return provider === 'cloudflare-kv';
  }

  private kvKey(day: string): string {
    return `budget:db_writes:${day}`;
  }

  private async readPersistedCount(day: string): Promise<number> {
    if (this.useKvStorage()) {
      const stored = await this.persistence!.cache!.get<PersistedDailyWrites | number>(this.kvKey(day));
      if (typeof stored === 'number' && Number.isFinite(stored) && stored >= 0) return stored;
      if (stored && typeof stored === 'object' && stored.day === day && Number.isFinite(stored.count)) {
        return Math.max(0, stored.count);
      }
      return 0;
    }

    if (this.persistence?.db) {
      const row = await this.persistence.db.queryOne<{ value_json: string }>(
        'SELECT value_json FROM system_settings WHERE key = ?',
        [DB_SETTINGS_KEY],
      );
      if (!row?.value_json) return 0;
      const parsed = safeJsonParse<PersistedDailyWrites | null>(row.value_json, null);
      if (parsed && parsed.day === day && Number.isFinite(parsed.count)) {
        return Math.max(0, parsed.count);
      }
    }

    return 0;
  }

  private async writePersistedCount(day: string, count: number): Promise<void> {
    const payload: PersistedDailyWrites = { day, count };
    if (this.useKvStorage()) {
      await this.persistence!.cache!.set(this.kvKey(day), payload, KV_TTL_SECONDS);
      return;
    }

    if (this.persistence?.db) {
      await this.persistence.db.execute(
        `INSERT INTO system_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
        [DB_SETTINGS_KEY, JSON.stringify(payload), nowIso()],
      );
    }
  }

  async loadPersistedDbWrites(): Promise<number> {
    this.rollDayIfNeeded();
    if (!this.persistence?.cache && !this.persistence?.db) {
      return this.dbWritesToday;
    }
    try {
      const persisted = await this.readPersistedCount(this.dayKey);
      this.dbWritesToday = Math.max(this.dbWritesToday, persisted + this.pendingDelta);
    } catch {
      // Never break requests or background jobs if persistence read transiently fails
    }
    return this.dbWritesToday;
  }

  async flushDbWrites(): Promise<number> {
    this.rollDayIfNeeded();
    await this.flushStaleDays();
    if ((!this.persistence?.cache && !this.persistence?.db) || this.pendingDelta <= 0) {
      return this.dbWritesToday;
    }

    if (this.activeFlush) {
      await this.activeFlush;
      if (this.pendingDelta <= 0) return this.dbWritesToday;
    }

    const run = (async (): Promise<number> => {
      const targetDay = this.dayKey;
      const snapshotTotal = this.dbWritesToday;
      const delta = this.pendingDelta;
      this.pendingDelta = 0;
      // Persisting budget stats to SQLite/D1 consumes 1 real DB write (KV does not)
      const dbWriteOverhead = this.useKvStorage() ? 0 : this.persistence?.db ? 1 : 0;
      try {
        const persisted = await this.readPersistedCount(targetDay);
        const nextCount = Math.max(snapshotTotal, persisted + delta) + dbWriteOverhead;
        await this.writePersistedCount(targetDay, nextCount);
        if (this.dayKey === targetDay) {
          // Only add writes recorded after the snapshot (current this.pendingDelta) to avoid double-counting
          this.dbWritesToday = Math.max(this.dbWritesToday + dbWriteOverhead, nextCount + this.pendingDelta);
        }
        return this.dbWritesToday;
      } catch {
        // Restore pending delta on transient storage error so count is not lost
        if (this.dayKey === targetDay) {
          this.pendingDelta += delta;
        }
        return this.dbWritesToday;
      } finally {
        this.activeFlush = null;
      }
    })();

    this.activeFlush = run;
    return run;
  }

  recordDbWrite(count = 1): void {
    if (!Number.isFinite(count) || count <= 0) return;
    this.rollDayIfNeeded();
    this.dbWritesToday += count;
    this.pendingDelta += count;
  }

  isDegraded(): boolean {
    this.rollDayIfNeeded();
    return this.dbWritesToday >= this.config.dailyDbWriteBudget * 0.9;
  }

  canRunBackgroundSync(): boolean {
    this.rollDayIfNeeded();
    return this.dbWritesToday < this.config.dailyDbWriteBudget * 0.85;
  }

  getStats(): { dbWritesToday: number; degradedMode: boolean } {
    this.rollDayIfNeeded();
    return {
      dbWritesToday: this.dbWritesToday,
      degradedMode: this.isDegraded(),
    };
  }

  async withConcurrency<T>(
    scopeKey: string,
    maxForScope: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.activeGlobal >= this.config.maxGlobalConcurrency) {
      throw new AppError('BUDGET_EXCEEDED', 'Global concurrency budget reached; retry shortly', 429);
    }
    const currentScope = this.activeByKey.get(scopeKey) ?? 0;
    if (currentScope >= maxForScope) {
      throw new AppError('BUDGET_EXCEEDED', `Concurrency budget reached for ${scopeKey}`, 429);
    }

    this.activeGlobal++;
    this.activeByKey.set(scopeKey, currentScope + 1);
    try {
      return await fn();
    } finally {
      this.activeGlobal = Math.max(0, this.activeGlobal - 1);
      const next = (this.activeByKey.get(scopeKey) ?? 1) - 1;
      if (next <= 0) this.activeByKey.delete(scopeKey);
      else this.activeByKey.set(scopeKey, next);
    }
  }
}
