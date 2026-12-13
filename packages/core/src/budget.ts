import { AppError, type ResourceBudgetConfig } from '@fly-monitor/shared';

export class ResourceBudgetManager {
  private readonly config: ResourceBudgetConfig;
  private dbWritesToday = 0;
  private dayKey = new Date().toISOString().slice(0, 10);
  private activeGlobal = 0;
  private readonly activeByKey = new Map<string, number>();

  constructor(config: ResourceBudgetConfig) {
    this.config = config;
  }

  private rollDayIfNeeded(): void {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.dayKey) {
      this.dayKey = today;
      this.dbWritesToday = 0;
    }
  }

  recordDbWrite(count = 1): void {
    this.rollDayIfNeeded();
    this.dbWritesToday += count;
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
