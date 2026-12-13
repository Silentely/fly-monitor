export type RuntimeMode = 'cloudflare' | 'docker';

export type CapabilityStatus =
  | 'supported'
  | 'experimental'
  | 'requires_configuration'
  | 'requires_permission'
  | 'docker_only'
  | 'cloudflare_only'
  | 'unsupported'
  | 'unverified';

export type DataConfidence = 'official' | 'estimated' | 'forecast' | 'cached' | 'unavailable';

export type UserRole = 'admin' | 'operator' | 'viewer';

export type MachineState =
  | 'started'
  | 'stopped'
  | 'suspended'
  | 'starting'
  | 'stopping'
  | 'destroyed'
  | 'failed'
  | 'unknown';

export type JobStatus =
  | 'pending'
  | 'running'
  | 'waiting'
  | 'retry_scheduled'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'expired';

export type ProxyProtocol = 'direct' | 'http' | 'https' | 'socks5';

export interface ProxyConfig {
  id: string;
  name: string;
  protocol: ProxyProtocol;
  host?: string | null;
  port?: number | null;
  username?: string | null;
  password?: string | null;
  timeoutMs: number;
}

export interface RuntimeCapabilityEntry {
  status: CapabilityStatus;
  reason?: string;
}

export interface RuntimeCapabilities {
  runtime: RuntimeMode;
  version: string;
  gitCommit: string;
  buildTime: string;
  apiCoverageVersion: string;
  schemaVersion: string;
  flyctlVersion: string | null;
  features: {
    machinesApi: RuntimeCapabilityEntry;
    deploymentsApi: RuntimeCapabilityEntry;
    billingRestApi: RuntimeCapabilityEntry;
    billingCliAdapter: RuntimeCapabilityEntry;
    prometheusMetrics: RuntimeCapabilityEntry;
    logsHttpPolling: RuntimeCapabilityEntry;
    logsNatsStreaming: RuntimeCapabilityEntry;
    proxyDirect: RuntimeCapabilityEntry;
    proxyHttpHttps: RuntimeCapabilityEntry;
    proxySocks5: RuntimeCapabilityEntry;
    kvCache: RuntimeCapabilityEntry;
    r2Archive: RuntimeCapabilityEntry;
    persistentJobs: RuntimeCapabilityEntry;
    managedPostgres: RuntimeCapabilityEntry;
    sprites: RuntimeCapabilityEntry;
    ociImageCopy: RuntimeCapabilityEntry;
  };
}

export interface ResourceBudgetConfig {
  maxApiRequestsPerTask: number;
  maxRecordsPerBatch: number;
  maxResponseBytes: number;
  maxRequestBodyBytes: number;
  maxTaskExecutionMs: number;
  maxGlobalConcurrency: number;
  maxAccountConcurrency: number;
  maxBillingConcurrency: number;
  maxCliConcurrency: number;
  maxCacheEntries: number;
  maxCacheBytes: number;
  maxLogBufferEntries: number;
  dailyDbWriteBudget: number;
  dailySyncBudget: number;
}

export const CLOUDFLARE_DEFAULT_BUDGET: ResourceBudgetConfig = {
  maxApiRequestsPerTask: 20, // Reserve budget within 50 subrequest limit
  maxRecordsPerBatch: 50,
  maxResponseBytes: 2 * 1024 * 1024, // 2 MiB
  maxRequestBodyBytes: 512 * 1024, // 512 KiB
  maxTaskExecutionMs: 25_000,
  maxGlobalConcurrency: 4, // Respect 6 simultaneous outbound connections
  maxAccountConcurrency: 2,
  maxBillingConcurrency: 1,
  maxCliConcurrency: 0,
  maxCacheEntries: 200,
  maxCacheBytes: 4 * 1024 * 1024,
  maxLogBufferEntries: 200,
  dailyDbWriteBudget: 80_000, // 80% of 100k D1 Free daily write limit
  dailySyncBudget: 500,
};

export const DOCKER_DEFAULT_BUDGET: ResourceBudgetConfig = {
  maxApiRequestsPerTask: 100,
  maxRecordsPerBatch: 200,
  maxResponseBytes: 8 * 1024 * 1024, // 8 MiB
  maxRequestBodyBytes: 2 * 1024 * 1024, // 2 MiB
  maxTaskExecutionMs: 120_000,
  maxGlobalConcurrency: 8,
  maxAccountConcurrency: 3,
  maxBillingConcurrency: 2,
  maxCliConcurrency: 1,
  maxCacheEntries: 500,
  maxCacheBytes: 16 * 1024 * 1024, // 16 MiB bounded cache
  maxLogBufferEntries: 500,
  dailyDbWriteBudget: 1_000_000,
  dailySyncBudget: 5_000,
};

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface SelfDiagnostics {
  runtime: RuntimeMode;
  status: 'healthy' | 'degraded';
  uptimeSec: number;
  memory: {
    rssBytes: number | null;
    heapUsedBytes: number | null;
    heapTotalBytes: number | null;
    externalBytes: number | null;
    arrayBuffersBytes: number | null;
    cgroupUsageBytes: number | null;
    cgroupLimitBytes: number | null;
    note?: string;
  };
  eventLoopLagMs: number | null;
  cache: {
    provider: string;
    entries: number | null;
    bytes: number | null;
    hits: number;
    misses: number;
  };
  database: {
    provider: string;
    schemaVersion: string;
    sizeBytes: number | null;
    walBytes: number | null;
  };
  jobs: {
    pending: number;
    running: number;
    failed24h: number;
  };
  budget: {
    dbWritesToday: number;
    dailyDbWriteBudget: number | null;
    writeQuotaMode: 'd1_daily_limit' | 'unlimited_local';
    degradedMode: boolean;
  };
}
