#!/usr/bin/env node
/**
 * Performance & Memory Validation Script for Fly Monitor (Docker Standalone Runtime)
 * Simulates Small (3/10/10), Normal (10/30/50), and Stress (30/100/200) workloads.
 */
import { performance } from 'node:perf_hooks';
import { DOCKER_DEFAULT_BUDGET } from '../packages/shared/dist/index.js';
import { runMigrations } from '../packages/database/dist/index.js';
import {
  NodeSqliteProvider,
  BoundedMemoryCache,
  NodeSelfMonitor,
  createNodeCapabilities,
} from '../packages/runtime/node/dist/index.js';
import { createCoreApp } from '../packages/core/dist/index.js';

const SCENARIOS = [
  { name: 'Small', accounts: 3, apps: 10, machines: 10 },
  { name: 'Normal', accounts: 10, apps: 30, machines: 50 },
  { name: 'Stress', accounts: 30, apps: 100, machines: 200 },
];

function mb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function runScenario(sc) {
  const db = new NodeSqliteProvider(':memory:');
  await runMigrations(db);
  const cache = new BoundedMemoryCache(DOCKER_DEFAULT_BUDGET.maxCacheEntries, DOCKER_DEFAULT_BUDGET.maxCacheBytes);
  const monitor = new NodeSelfMonitor();

  const runtime = {
    db,
    cache,
    transport: { supportedProtocols: ['direct'], async request() { throw new Error('unused'); }, async testProxy() { return { ok: true, latencyMs: 1 }; } },
    capabilities: createNodeCapabilities({ version: '1.0.0', gitCommit: 'bench', buildTime: 'now', flyctlVersion: null }),
    budget: DOCKER_DEFAULT_BUDGET,
    masterEncryptionKey: 'benchmark-master-key-32-characters!!',
    sessionSecret: 'benchmark-session-secret-32-chars!!',
    bootstrapToken: 'test-bootstrap-token-use-only-in-tests',
    getDiagnostics: (j, b) => monitor.collect(db, cache, DOCKER_DEFAULT_BUDGET, j, b),
  };

  const { app } = createCoreApp(runtime);
  const setupRes = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'BenchPassword123!', bootstrapToken: runtime.bootstrapToken }),
  });
  const cookie = setupRes.headers.get('set-cookie').split(';')[0];

  const idleMem = process.memoryUsage();

  // Seed accounts, orgs, apps, machines
  const now = new Date().toISOString();
  for (let a = 0; a < sc.accounts; a++) {
    await db.execute(
      `INSERT INTO accounts (id, name, token_enc, enabled, status, created_at, updated_at) VALUES (?, ?, 'v1:mock:mock', 1, 'active', ?, ?)`,
      [`acc_${a}`, `Account ${a}`, now, now],
    );
    await db.execute(
      `INSERT INTO organizations (id, fly_org_slug, name, plan_name, primary_account_id) VALUES (?, ?, ?, 'Free', ?)`,
      [`org_${a}`, `org-${a}`, `Org ${a}`, `acc_${a}`],
    );
    await db.execute(
      `INSERT INTO billing_snapshots (id, organization_id, account_id, org_slug, period_start, period_end, plan_name, usage_cents, credit_balance_cents, data_source)
       VALUES (?, ?, ?, ?, '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', 'Free', ?, 500, 'official')`,
      [`bil_${a}`, `org_${a}`, `acc_${a}`, `org-${a}`, (a + 1) * 45],
    );
  }
  for (let i = 0; i < sc.apps; i++) {
    const a = i % sc.accounts;
    await db.execute(
      `INSERT INTO apps_snapshot (id, account_id, organization_id, org_slug, app_name, status, machine_count, running_machine_count, last_synced_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'running', 2, 2, ?, ?)`,
      [`app_${i}`, `acc_${a}`, `org_${a}`, `org-${a}`, `app-${i}`, now, now],
    );
  }
  for (let m = 0; m < sc.machines; m++) {
    const i = m % sc.apps;
    const a = i % sc.accounts;
    await db.execute(
      `INSERT INTO machines_snapshot (id, app_snapshot_id, account_id, app_name, machine_id, name, state, region, cpus, memory_mb, last_synced_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'started', 'sin', 1, 256, ?, ?)`,
      [`mch_${m}`, `app_${i}`, `acc_${a}`, `app-${i}`, `vm_${m}`, `vm-${m}`, now, now],
    );
  }

  // Concurrent dashboard reads (50 requests)
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: 50 }, (_, idx) =>
      app.request(idx % 2 === 0 ? '/api/v1/overview' : '/api/v1/apps?page=1&pageSize=50', { headers: { Cookie: cookie } }),
    ),
  );
  const elapsedMs = performance.now() - t0;
  const peakMem = process.memoryUsage();

  monitor.stop();
  await db.close();

  return {
    scenario: sc.name,
    scale: `${sc.accounts} acc / ${sc.apps} apps / ${sc.machines} mch`,
    idleRss: mb(idleMem.rss),
    peakRss: mb(peakMem.rss),
    heapUsed: mb(peakMem.heapUsed),
    avgLatencyMs: `${(elapsedMs / 50).toFixed(2)} ms`,
    cacheHits: cache.getStats().hits,
  };
}

async function main() {
  const results = [];
  for (const sc of SCENARIOS) {
    results.push(await runScenario(sc));
  }
  console.table(results);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
