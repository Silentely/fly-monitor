import type {
  CacheProvider,
  ResourceBudgetConfig,
  RuntimeCapabilities,
  SelfDiagnostics,
} from '@fly-monitor/shared';
import { LATEST_SCHEMA_VERSION } from '@fly-monitor/database';

export function createCloudflareCapabilities(meta: {
  version: string;
  gitCommit: string;
  buildTime: string;
  hasKV: boolean;
  hasR2: boolean;
}): RuntimeCapabilities {
  return {
    runtime: 'cloudflare',
    version: meta.version,
    gitCommit: meta.gitCommit,
    buildTime: meta.buildTime,
    apiCoverageVersion: '2026.12',
    schemaVersion: LATEST_SCHEMA_VERSION,
    flyctlVersion: null,
    features: {
      machinesApi: { status: 'supported' },
      deploymentsApi: { status: 'supported' },
      billingRestApi: { status: 'supported' },
      billingCliAdapter: { status: 'docker_only', reason: 'Cloudflare Workers cannot spawn flyctl subprocesses' },
      prometheusMetrics: { status: 'supported' },
      logsHttpPolling: { status: 'supported' },
      logsNatsStreaming: { status: 'docker_only', reason: 'Requires persistent WireGuard/NATS TCP connection' },
      proxyDirect: { status: 'supported' },
      proxyHttpHttps: { status: 'docker_only', reason: 'HTTP/HTTPS proxy tunneling requires Docker Standalone' },
      proxySocks5: { status: 'docker_only', reason: 'SOCKS5 proxy tunneling requires Docker Standalone' },
      kvCache: meta.hasKV
        ? { status: 'supported' }
        : { status: 'requires_configuration', reason: 'Optional KV namespace binding not configured' },
      r2Archive: {
        status: 'unsupported',
        reason: 'Backup export/restore currently uses direct/chunked HTTP API; R2 archival is not wired',
      },
      persistentJobs: { status: 'supported', reason: 'Cron Triggers + D1 persistent job queue' },
      managedPostgres: { status: 'supported' },
      sprites: { status: 'supported' },
      ociImageCopy: { status: 'docker_only', reason: 'Large OCI layer copy exceeds Workers CPU/memory limits; use GitHub Actions' },
    },
  };
}

export async function collectCloudflareDiagnostics(
  cache: CacheProvider,
  budget: ResourceBudgetConfig,
  jobStats: { pending: number; running: number; failed24h: number },
  budgetStats: { dbWritesToday: number; degradedMode: boolean },
): Promise<SelfDiagnostics> {
  return {
    runtime: 'cloudflare',
    status: budgetStats.degradedMode ? 'degraded' : 'healthy',
    uptimeSec: 0,
    memory: {
      rssBytes: null,
      heapUsedBytes: null,
      heapTotalBytes: null,
      externalBytes: null,
      arrayBuffersBytes: null,
      cgroupUsageBytes: null,
      cgroupLimitBytes: 128 * 1024 * 1024, // Cloudflare Workers isolate limit (128 MB)
      note: 'Workers isolate runtime memory is not exposed inside JS; inspect Cloudflare Workers Analytics for actual CPU/memory metrics.',
    },
    eventLoopLagMs: null,
    cache: cache.getStats(),
    database: {
      provider: 'Cloudflare D1',
      schemaVersion: LATEST_SCHEMA_VERSION,
      sizeBytes: null,
      walBytes: null,
    },
    jobs: jobStats,
    budget: {
      dbWritesToday: budgetStats.dbWritesToday,
      dailyDbWriteBudget: budget.dailyDbWriteBudget,
      writeQuotaMode: 'd1_daily_limit',
      degradedMode: budgetStats.degradedMode,
    },
  };
}
