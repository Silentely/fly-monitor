import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  CacheProvider,
  DatabaseProvider,
  ResourceBudgetConfig,
  RuntimeCapabilities,
  SelfDiagnostics,
} from '@fly-monitor/shared';
import { LATEST_SCHEMA_VERSION } from '@fly-monitor/database';

const CGROUP_V1_UNLIMITED_THRESHOLD = 1e15;

function readNumericFile(path: string): number | null {
  try {
    const raw = readFileSync(path, 'utf8').trim();
    if (!raw || raw === 'max') return null;
    const val = Number(raw);
    return Number.isFinite(val) && val > 0 ? val : null;
  } catch {
    return null;
  }
}

function readProcSelfCgroupPaths(): { v2Path: string | null; v1MemPath: string | null } {
  try {
    const raw = readFileSync('/proc/self/cgroup', 'utf8');
    let v2Path: string | null = null;
    let v1MemPath: string | null = null;
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const firstColon = trimmed.indexOf(':');
      const secondColon = trimmed.indexOf(':', firstColon + 1);
      if (firstColon === -1 || secondColon === -1) continue;
      const controllers = trimmed.slice(firstColon + 1, secondColon);
      const relPath = trimmed.slice(secondColon + 1);
      if (controllers === '') {
        v2Path = relPath;
      } else if (controllers.split(',').includes('memory')) {
        v1MemPath = relPath;
      }
    }
    return { v2Path, v1MemPath };
  } catch {
    return { v2Path: null, v1MemPath: null };
  }
}

function findEffectiveCgroupV2Limit(startDir: string, rootDir: string): number | null {
  let dir = startDir;
  let effectiveLimit: number | null = null;
  for (let depth = 0; depth < 16; depth++) {
    const val = readNumericFile(join(dir, 'memory.max'));
    if (val !== null) {
      effectiveLimit = effectiveLimit === null ? val : Math.min(effectiveLimit, val);
    }
    if (dir === rootDir) break;
    const parent = dirname(dir);
    if (parent === dir || !parent.startsWith(rootDir)) break;
    dir = parent;
  }
  return effectiveLimit;
}

export function readCgroupMemory(): { usageBytes: number | null; limitBytes: number | null } {
  const { v2Path, v1MemPath } = readProcSelfCgroupPaths();
  const cgroupRoot = '/sys/fs/cgroup';

  // cgroup v2: prefer process's own cgroup directory, then fall back to root
  const v2Dirs = [
    ...(v2Path && v2Path !== '/' ? [join(cgroupRoot, v2Path.replace(/^\/+/, ''))] : []),
    cgroupRoot,
  ];
  for (const dir of v2Dirs) {
    const usage = readNumericFile(join(dir, 'memory.current'));
    if (usage !== null) {
      const limit = findEffectiveCgroupV2Limit(dir, cgroupRoot);
      return { usageBytes: usage, limitBytes: limit };
    }
  }

  // cgroup v1: prefer process's own memory cgroup directory, then fall back to root
  const v1Root = '/sys/fs/cgroup/memory';
  const v1Dirs = [
    ...(v1MemPath && v1MemPath !== '/' ? [join(v1Root, v1MemPath.replace(/^\/+/, ''))] : []),
    v1Root,
  ];
  for (const dir of v1Dirs) {
    const usage = readNumericFile(join(dir, 'memory.usage_in_bytes'));
    if (usage !== null) {
      const rawLimit = readNumericFile(join(dir, 'memory.limit_in_bytes'));
      const reasonableLimit = rawLimit !== null && rawLimit < CGROUP_V1_UNLIMITED_THRESHOLD ? rawLimit : null;
      return { usageBytes: usage, limitBytes: reasonableLimit };
    }
  }

  return { usageBytes: null, limitBytes: null };
}

export class NodeSelfMonitor {
  private readonly startedAt = Date.now();
  private readonly sampleIntervalMs = 200;
  private readonly maxSamples = 15;
  private readonly samples: number[] = [];
  private timer: NodeJS.Timeout | null = null;
  private expectedNextNs: bigint;

  constructor() {
    this.expectedNextNs = process.hrtime.bigint() + BigInt(this.sampleIntervalMs) * 1_000_000n;
    this.timer = setInterval(() => {
      const nowNs = process.hrtime.bigint();
      const lagMs = Math.max(0, Number(nowNs - this.expectedNextNs) / 1e6);
      this.expectedNextNs = nowNs + BigInt(this.sampleIntervalMs) * 1_000_000n;
      this.samples.push(lagMs);
      if (this.samples.length > this.maxSamples) {
        this.samples.shift();
      }
    }, this.sampleIntervalMs);
    this.timer.unref();
  }

  private sampleEventLoopLagMs(): number {
    if (this.samples.length === 0) return 0;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted[mid] ?? 0;
    return Number(median.toFixed(2));
  }

  async collect(
    db: DatabaseProvider,
    cache: CacheProvider,
    _budget: ResourceBudgetConfig,
    jobStats: { pending: number; running: number; failed24h: number },
    budgetStats: { dbWritesToday: number; degradedMode: boolean },
  ): Promise<SelfDiagnostics> {
    const mem = process.memoryUsage();
    const cg = readCgroupMemory();
    const dbStats = await db.getStats();
    const lagMs = this.sampleEventLoopLagMs();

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
      eventLoopLagMs: lagMs,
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
        dailyDbWriteBudget: null,
        writeQuotaMode: 'unlimited_local',
        degradedMode: budgetStats.degradedMode,
      },
    };
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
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
