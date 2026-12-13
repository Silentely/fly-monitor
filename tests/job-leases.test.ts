import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AccountService,
  BillingService,
  PersistentJobEngine,
  ResourceBudgetManager,
  ResourceSyncEngine,
} from '../packages/core/src/index.js';
import { runMigrations } from '../packages/database/src/index.js';
import { BoundedMemoryCache, NodeSqliteProvider, createNodeCapabilities } from '../packages/runtime/node/src/index.js';
import { DOCKER_DEFAULT_BUDGET, type RuntimeContext } from '../packages/shared/src/index.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('persistent job lease ownership', () => {
  let db: NodeSqliteProvider;
  let jobs: PersistentJobEngine;
  let sync: ResourceSyncEngine;

  beforeEach(async () => {
    db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    const runtime: RuntimeContext = {
      db,
      cache: new BoundedMemoryCache(10, 1024),
      transport: { supportedProtocols: ['direct'], request: async () => { throw new Error('Unexpected upstream request'); } },
      budget: DOCKER_DEFAULT_BUDGET,
      capabilities: createNodeCapabilities({ version: 'test', gitCommit: 'test', buildTime: '', flyctlVersion: null }),
      masterEncryptionKey: 'job-lease-regression-master-key',
      sessionSecret: 'job-lease-regression-session-key',
      getDiagnostics: async () => { throw new Error('Unexpected diagnostics'); },
    };
    const budget = new ResourceBudgetManager(runtime.budget, { db, runtimeMode: 'docker' });
    const accounts = new AccountService(runtime);
    sync = new ResourceSyncEngine(runtime, accounts, budget);
    jobs = new PersistentJobEngine(runtime, sync, new BillingService(runtime, accounts, budget), budget, undefined, undefined, {
      leaseRenewIntervalMs: 0,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
  });

  function result(accountId: string, appsSynced: number) {
    return { accountId, orgsSynced: 1, appsSynced, machinesSynced: 0, volumesSynced: 0, dbWritesSkipped: 0, errors: [], partial: false };
  }

  it('gives waiting maintenance a turn and coalesces periodic work across buckets', async () => {
    const earlier = new Date(Date.now() - 900_000).toISOString();
    const maintenance = await jobs.enqueue({
      jobType: 'retention_cleanup', scopeKey: 'system:retention', priority: 90,
      runAfter: earlier, idempotencyKey: 'previous-day', coalesce: true,
    });
    expect(await jobs.scheduleDueRetentionCleanup()).toBe(0);
    await jobs.enqueue({ jobType: 'account_sync', priority: 50 });
    expect((await jobs.getStats()).oldestReadyAgeSec).toBeGreaterThanOrEqual(899);
    await jobs.processBatch(1);
    expect(await db.queryOne('SELECT status FROM jobs WHERE id = ?', [maintenance.id])).toEqual({ status: 'succeeded' });
  });

  it('allows only one concurrent claim for different jobs in the same scope', async () => {
    const first = await jobs.enqueue({ jobType: 'account_sync', scopeKey: 'account:acc', payload: { accountId: 'first' } });
    const firstClaimReached = deferred();
    const resumeFirstClaim = deferred();
    const secondStarted = deferred();
    const finishSecond = deferred();
    const execute = db.execute.bind(db);
    vi.spyOn(db, 'execute').mockImplementation(async (sql, params) => {
      if (sql.includes("UPDATE jobs SET status = 'running'") && params?.includes(first.id)) {
        firstClaimReached.resolve();
        await resumeFirstClaim.promise;
      }
      return execute(sql, params);
    });
    vi.spyOn(sync, 'syncAccount').mockImplementation(async (accountId) => {
      if (accountId === 'second') {
        secondStarted.resolve();
        await finishSecond.promise;
      }
      return result(accountId, 1);
    });

    const firstBatch = jobs.processBatch(1);
    let secondBatch: ReturnType<typeof jobs.processBatch> | undefined;
    try {
      await firstClaimReached.promise;
      const second = await jobs.enqueue({
        jobType: 'account_sync', scopeKey: 'account:acc', priority: 1, payload: { accountId: 'second' },
      });
      secondBatch = jobs.processBatch(1);
      await secondStarted.promise;
      resumeFirstClaim.resolve();

      await expect(firstBatch).resolves.toMatchObject({ processed: 0 });
      await expect(db.queryOne('SELECT status FROM jobs WHERE id = ?', [first.id])).resolves.toEqual({ status: 'pending' });
      await expect(db.queryOne('SELECT status FROM jobs WHERE id = ?', [second.id])).resolves.toEqual({ status: 'running' });
    } finally {
      resumeFirstClaim.resolve();
      finishSecond.resolve();
      await Promise.all([firstBatch, secondBatch]);
    }
    await expect(jobs.processBatch(1)).resolves.toMatchObject({ processed: 1 });
  });

  it.each(['succeeds', 'fails'] as const)('ignores a recovered execution that later %s', async (outcome) => {
    const { id } = await jobs.enqueue({ jobType: 'account_sync', scopeKey: 'account:acc', payload: { accountId: 'acc' } });
    const firstStarted = deferred();
    const secondStarted = deferred();
    const finishFirst = deferred();
    const finishSecond = deferred();
    vi.spyOn(sync, 'syncAccount')
      .mockImplementationOnce(async (accountId) => {
        firstStarted.resolve();
        await finishFirst.promise;
        if (outcome === 'fails') throw new Error('Stale execution');
        return result(accountId, 1);
      })
      .mockImplementationOnce(async (accountId) => {
        secondStarted.resolve();
        await finishSecond.promise;
        return result(accountId, 2);
      });

    const firstBatch = jobs.processBatch(1);
    let secondBatch: ReturnType<typeof jobs.processBatch> | undefined;
    try {
      await firstStarted.promise;
      const original = await db.queryOne<{ lease_owner: string }>('SELECT lease_owner FROM jobs WHERE id = ?', [id]);
      await db.execute("UPDATE jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", [id]);
      secondBatch = jobs.processBatch(1);
      await secondStarted.promise;
      finishFirst.resolve();
      await firstBatch;

      const current = await db.queryOne<{ status: string; lease_owner: string; result_json: string | null }>(
        'SELECT status, lease_owner, result_json FROM jobs WHERE id = ?', [id],
      );
      expect(current).toMatchObject({ status: 'running', result_json: null });
      expect(current?.lease_owner).toBeTruthy();
      expect(current?.lease_owner).not.toBe(original?.lease_owner);
    } finally {
      finishFirst.resolve();
      finishSecond.resolve();
      await Promise.all([firstBatch, secondBatch]);
    }

    const completed = await db.queryOne<{ status: string; result_json: string }>('SELECT status, result_json FROM jobs WHERE id = ?', [id]);
    expect(completed?.status).toBe('succeeded');
    expect(JSON.parse(completed!.result_json)).toMatchObject({ appsSynced: 2 });
  });

  it('leaves an expired execution for recovery even before another worker claims it', async () => {
    const { id } = await jobs.enqueue({ jobType: 'account_sync', scopeKey: 'account:acc', payload: { accountId: 'acc' } });
    vi.spyOn(sync, 'syncAccount').mockImplementation(async (accountId) => {
      await db.execute("UPDATE jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", [id]);
      return result(accountId, 1);
    });

    await jobs.processBatch(1);
    await expect(jobs.recoverExpiredLeases()).resolves.toBe(1);
    await expect(db.queryOne('SELECT status, result_json FROM jobs WHERE id = ?', [id]))
      .resolves.toEqual({ status: 'retry_scheduled', result_json: null });
  });
});
