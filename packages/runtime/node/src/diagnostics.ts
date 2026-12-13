import { readFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type {
  CacheProvider,
  DatabaseProvider,
  ResourceBudgetConfig,
  RuntimeCapabilities,
  SelfDiagnostics,
} from '@fly-monitor/shared';
import { LATEST_SCHEMA_VERSION } from '@fly-monitor/database';

function readNumericFile(path: string): number | null {
  try {
    const raw = readFileSync(path, 'utf8').trim();
    if (!raw || raw === 'max') return null;
    const val = Number(raw);
    return Number.isFinite(val) ? val : null;
  } catch {
    return null;
  }
}

export function readCgroupMemory(): { usageBytes: number | null; limitBytes: number | null } {
  // cgroup v2
  const v2Usage = readNumericFile('/sys/fs/cgroup/memory.current');
  const v2Limit = readNumericFile('/sys/fs/cgroup/memory.max');
  if (v2Usage !== null) {
    return { usageBytes: v2Usage, limitBytes: v2Limit };
  }
  // cgroup v1
  const v1Usage = readNumericFile('/sys/fs/cgroup/memory/memory.usage_in_bytes');
  const v1Limit = readNumericFile('/sys/fs/cgroup/memory/memory.limit_in_bytes');
  if (v1Usage !== null) {
    const reasonableLimit = v1Limit !== null && v1Limit < 1e15 ? v1Limit : null;
    return { usageBytes: v1Usage, limitBytes: reasonableLimit };
  }
  return { usageBytes: null, limitBytes: null };
}

export class NodeSelfMonitor {
  private readonly startedAt = Date.now();
  private readonly eld = monitorEventLoopDelay({ resolution: 20 });

  constructor() {
    this.eld.enable();
  }

  async collect(
    db: DatabaseProvider,
    cache: CacheProvider,
    budget: ResourceBudgetConfig,
    jobStats: { pending: number; running: number; failed24h: number },
    budgetStats: { dbWritesToday: number; degradedMode: boolean },
  ): Promise<SelfDiagnostics> {
    const mem = process.memoryUsage();
    const cg = readCgroupMemory();
    const dbStats = await db.getStats();
    const lagMs = Number((this.eld.mean / 1e6).toFixed(2));

    return {
      runtime: 'docker',
      status: budgetStats.degradedMode ? 'degraded' : 'healthy',
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      memory: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        externalBytes: mem.external,
        arrayBuffersBytes: mem.arrayBuffers,
        cgroupUsageBytes: cg.usageBytes,
        cgroupLimitBytes: cg.limitBytes,
      },
      eventLoopLagMs: Number.isFinite(lagMs) ? lagMs : 0,
      cache: cache.getStats(),
      database: {
        provider: 'node:sqlite (WAL)',
        schemaVersion: LATEST_SCHEMA_VERSION,
        sizeBytes: dbStats.sizeBytes,
        walBytes: dbStats.walBytes,
      },
      jobs: jobStats,
      budget: {
        dbWritesToday: budgetStats.dbWritesToday,
        dailyDbWriteBudget: budget.dailyDbWriteBudget,
        degradedMode: budgetStats.degradedMode,
      },
    };
  }

  stop(): void {
    this.eld.disable();
  }
}

export function createNodeCapabilities(meta: {
  version: string;
  gitCommit: string;
  buildTime: string;
  flyctlVersion: string | null;
}): RuntimeCapabilities {
  return {
    runtime: 'docker',
    version: meta.version,
    gitCommit: meta.gitCommit,
    buildTime: meta.buildTime,
    apiCoverageVersion: '2026.12',
    schemaVersion: LATEST_SCHEMA_VERSION,
    flyctlVersion: meta.flyctlVersion,
    features: {
      machinesApi: { status: 'supported' },
      deploymentsApi: { status: 'supported' },
      billingRestApi: { status: 'supported' },
      billingCliAdapter: meta.flyctlVersion
        ? { status: 'supported' }
        : { status: 'requires_configuration', reason: 'Install flyctl in container to enable CLI fallback' },
      prometheusMetrics: { status: 'supported' },
      logsHttpPolling: { status: 'supported' },
      logsNatsStreaming: { status: 'requires_configuration', reason: 'Requires WireGuard private network peering' },
      proxyDirect: { status: 'supported' },
      proxyHttpHttps: { status: 'supported' },
      proxySocks5: { status: 'supported' },
      kvCache: { status: 'supported', reason: 'Uses bounded in-memory LRU cache' },
      r2Archive: { status: 'unsupported', reason: 'Docker standalone stores backups on /data volume' },
      persistentJobs: { status: 'supported' },
      managedPostgres: { status: 'supported' },
      sprites: { status: 'supported' },
      ociImageCopy: { status: 'requires_configuration', reason: 'Optional OCI registry credentials required' },
    },
  };
}
