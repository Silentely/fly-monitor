import { AppError, generateId, nowIso, type RuntimeContext } from '@fly-monitor/shared';
import { redactSensitiveText } from '@fly-monitor/security';
import type { AccountService } from './accounts.js';
import type { ResourceBudgetManager } from './budget.js';

export type MetricWindow = '1h' | '24h' | '7d' | '30d';

const WINDOW_CONFIG: Record<MetricWindow, { durationSec: number; stepSec: number }> = {
  '1h': { durationSec: 3600, stepSec: 60 }, // 60 points
  '24h': { durationSec: 86_400, stepSec: 900 }, // 96 points
  '7d': { durationSec: 7 * 86_400, stepSec: 3600 }, // 168 points
  '30d': { durationSec: 30 * 86_400, stepSec: 14_400 }, // 180 points
};

const MAX_SERIES = 20;
const MAX_APPS_PER_METRICS_SYNC = 50;
const APP_AGGREGATE_MACHINE_KEY = '*';
const PROM_APP_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/i;

function validatePromAppName(appName: string): string {
  const trimmed = appName.trim();
  if (!PROM_APP_NAME_RE.test(trimmed)) {
    throw new AppError('BAD_REQUEST', 'Invalid appName for metrics query', 400);
  }
  return trimmed;
}

export interface MetricsSyncResult {
  accountId: string;
  orgSlug: string;
  bucketStart: string;
  bucketMinutes: number;
  appsSynced: number;
  errors: string[];
}

export class MonitoringService {
  private readonly runtime: RuntimeContext;
  private readonly accounts: AccountService;
  private readonly budget?: ResourceBudgetManager;

  constructor(runtime: RuntimeContext, accounts: AccountService, budget?: ResourceBudgetManager) {
    this.runtime = runtime;
    this.accounts = accounts;
    this.budget = budget;
  }

  async queryAppMetrics(input: {
    accountId: string;
    orgSlug: string;
    appName: string;
    window: MetricWindow;
    metric: 'cpu' | 'memory' | 'net_rx' | 'net_tx' | 'http_requests';
  }) {
    if (!input.accountId?.trim() || !input.orgSlug?.trim() || !input.appName?.trim()) {
      throw new AppError('BAD_REQUEST', 'accountId, orgSlug, and appName are required', 400);
    }
    const cfg = WINDOW_CONFIG[input.window] ?? WINDOW_CONFIG['1h'];
    const endSec = Math.floor(Date.now() / 1000);
    const startSec = endSec - cfg.durationSec;

    const safeAppName = validatePromAppName(input.appName);
    const appFilter = `app="${safeAppName}"`;
    // fly_instance_cpu is measured in centiseconds (0.01s ticks), so rate / active_cores yields 0-100% directly.
    const promqlMap: Record<typeof input.metric, string> = {
      cpu: `avg by (region) (sum by (instance, region) (rate(fly_instance_cpu{${appFilter},mode!="idle"}[5m])) / on (instance, region) clamp_min(count by (instance, region) (fly_instance_cpu{${appFilter},mode="idle"}), 1))`,
      memory: `avg by (region) (fly_instance_memory_mem_total{${appFilter}} - fly_instance_memory_mem_available{${appFilter}}) / 1048576`,
      net_rx: `sum by (region) (rate(fly_instance_net_recv_bytes{${appFilter}}[5m]))`,
      net_tx: `sum by (region) (rate(fly_instance_net_sent_bytes{${appFilter}}[5m]))`,
      http_requests: `sum by (status) (rate(fly_edge_http_responses_count{${appFilter}}[5m]))`,
    };

    const promql = promqlMap[input.metric];
    if (!promql) {
      throw new AppError('BAD_REQUEST', `Unsupported metric "${String(input.metric)}"`, 400);
    }

    const cacheKey = `prom:${JSON.stringify([input.orgSlug, safeAppName, input.metric, input.window])}`;
    const cached = await this.runtime.cache.get<Record<string, unknown>>(cacheKey);
    if (cached) return { ...cached, cached: true };

    const { client } = await this.accounts.createFlyClient(input.accountId);
    const res = await client.queryPrometheusRange(
      input.orgSlug,
      promql,
      startSec,
      endSec,
      cfg.stepSec,
    );

    const series = (res.data.data?.result ?? []).slice(0, MAX_SERIES).map((s) => ({
      labels: s.metric,
      points: (s.values ?? []).map(([ts, val]) => ({
        t: ts * 1000,
        v: Number.isFinite(Number(val)) ? Number(Number(val).toFixed(3)) : 0,
      })),
    }));

    const payload = {
      metric: input.metric,
      window: input.window,
      stepSec: cfg.stepSec,
      series,
      note:
        input.metric === 'net_rx' || input.metric === 'net_tx'
          ? 'Network interface telemetry from Prometheus; may differ from official billable outbound data transfer.'
          : undefined,
      cached: false,
    };

    await this.runtime.cache.set(cacheKey, payload, 60);
    return payload;
  }

  /**
   * Memory-bounded org-level Prometheus aggregation: runs compact instant MetricsQL
   * queries grouped `by (app)` instead of fetching raw time-series matrices, then
   * upserts one rolled-up bucket row per app into `metrics_aggregates`.
   */
  async syncOrganizationMetrics(
    accountId: string,
    orgSlug: string,
    bucketMinutes = 15,
  ): Promise<MetricsSyncResult> {
    if (!accountId?.trim() || !orgSlug?.trim()) {
      throw new AppError('BAD_REQUEST', 'accountId and orgSlug are required for metrics sync', 400);
    }

    const run = async (): Promise<MetricsSyncResult> => {
      const clampedMinutes = Math.max(5, Math.min(60, Math.round(bucketMinutes)));
      const bucketMs = clampedMinutes * 60_000;
      const bucketStart = new Date(Math.floor(Date.now() / bucketMs) * bucketMs).toISOString();
      const range = `${clampedMinutes}m`;

      const { client } = await this.accounts.createFlyClient(accountId);
      const errors: string[] = [];

      const querySpec: Array<{
        key: 'cpuAvg' | 'cpuMax' | 'memAvg' | 'memMax' | 'netRx' | 'netTx' | 'httpReq' | 'httpErr';
        promql: string;
      }> = [
        { key: 'cpuAvg', promql: `avg by (app) (sum by (app, instance) (rate(fly_instance_cpu{mode!="idle"}[${range}])) / on (app, instance) clamp_min(count by (app, instance) (fly_instance_cpu{mode="idle"}), 1))` },
        { key: 'cpuMax', promql: `max by (app) (sum by (app, instance) (rate(fly_instance_cpu{mode!="idle"}[5m])) / on (app, instance) clamp_min(count by (app, instance) (fly_instance_cpu{mode="idle"}), 1))` },
        { key: 'memAvg', promql: `avg by (app) (fly_instance_memory_mem_total - fly_instance_memory_mem_available) / 1048576` },
        { key: 'memMax', promql: `max by (app) (fly_instance_memory_mem_total - fly_instance_memory_mem_available) / 1048576` },
        { key: 'netRx', promql: `sum by (app) (increase(fly_instance_net_recv_bytes[${range}]))` },
        { key: 'netTx', promql: `sum by (app) (increase(fly_instance_net_sent_bytes[${range}]))` },
        { key: 'httpReq', promql: `sum by (app) (increase(fly_edge_http_responses_count[${range}]))` },
        { key: 'httpErr', promql: `sum by (app) (increase(fly_edge_http_responses_count{status=~"5.."}[${range}]))` },
      ];

      interface AppBucket {
        cpuAvg: number | null;
        cpuMax: number | null;
        memAvg: number | null;
        memMax: number | null;
        netRx: number;
        netTx: number;
        httpReq: number;
        httpErr: number;
      }

      const byApp = new Map<string, AppBucket>();
      const getOrCreate = (appName: string): AppBucket | null => {
        const existing = byApp.get(appName);
        if (existing) return existing;
        if (byApp.size >= MAX_APPS_PER_METRICS_SYNC) return null;
        const fresh: AppBucket = {
          cpuAvg: null,
          cpuMax: null,
          memAvg: null,
          memMax: null,
          netRx: 0,
          netTx: 0,
          httpReq: 0,
          httpErr: 0,
        };
        byApp.set(appName, fresh);
        return fresh;
      };

      // Execute with bounded concurrency (2 at a time) to stay within Workers & container limits
      for (let i = 0; i < querySpec.length; i += 2) {
        const slice = querySpec.slice(i, i + 2);
        const results = await Promise.all(
          slice.map(async (item) => {
            try {
              const res = await client.queryPrometheus(orgSlug, item.promql);
              return { key: item.key, result: res.data.data?.result ?? [], rateLimited: false };
            } catch (err) {
              const rawMsg = err instanceof Error ? err.message : String(err);
              errors.push(`${item.key}: ${redactSensitiveText(rawMsg)}`);
              const rateLimited = err instanceof AppError && err.code === 'RATE_LIMITED';
              return { key: item.key, result: [], rateLimited };
            }
          }),
        );

        let hitRateLimit = false;
        for (const { key, result, rateLimited } of results) {
          if (rateLimited) hitRateLimit = true;
          for (const sample of result) {
            const appName = sample.metric?.app?.trim();
            if (!appName) continue;
            const rawVal = Number(sample.value?.[1]);
            if (!Number.isFinite(rawVal)) continue;
            const bucket = getOrCreate(appName);
            if (!bucket) continue;

            if (key === 'cpuAvg') bucket.cpuAvg = Number(Math.max(0, rawVal).toFixed(2));
            else if (key === 'cpuMax') bucket.cpuMax = Number(Math.max(0, rawVal).toFixed(2));
            else if (key === 'memAvg') bucket.memAvg = Number(Math.max(0, rawVal).toFixed(2));
            else if (key === 'memMax') bucket.memMax = Number(Math.max(0, rawVal).toFixed(2));
            else if (key === 'netRx') bucket.netRx = Math.max(0, Math.round(rawVal));
            else if (key === 'netTx') bucket.netTx = Math.max(0, Math.round(rawVal));
            else if (key === 'httpReq') bucket.httpReq = Math.max(0, Math.round(rawVal));
            else if (key === 'httpErr') bucket.httpErr = Math.max(0, Math.round(rawVal));
          }
        }

        // Stop remaining batches immediately when upstream rate-limits Prometheus queries
        if (hitRateLimit) {
          break;
        }
      }

      const now = nowIso();
      const statements = Array.from(byApp.entries()).map(([appName, b]) => ({
        sql: `INSERT INTO metrics_aggregates (
                id, account_id, org_slug, app_name, machine_id, bucket_start, bucket_minutes,
                cpu_avg_pct, cpu_max_pct, memory_avg_mb, memory_max_mb,
                net_rx_bytes, net_tx_bytes, http_requests, http_errors, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(app_name, machine_id, bucket_start, bucket_minutes) DO UPDATE SET
                cpu_avg_pct = excluded.cpu_avg_pct,
                cpu_max_pct = excluded.cpu_max_pct,
                memory_avg_mb = excluded.memory_avg_mb,
                memory_max_mb = excluded.memory_max_mb,
                net_rx_bytes = excluded.net_rx_bytes,
                net_tx_bytes = excluded.net_tx_bytes,
                http_requests = excluded.http_requests,
                http_errors = excluded.http_errors,
                created_at = excluded.created_at`,
        params: [
          generateId('met'),
          accountId,
          orgSlug,
          appName,
          APP_AGGREGATE_MACHINE_KEY,
          bucketStart,
          clampedMinutes,
          b.cpuAvg,
          b.cpuMax,
          b.memAvg,
          b.memMax ?? b.memAvg,
          b.netRx,
          b.netTx,
          b.httpReq,
          b.httpErr,
          now,
        ],
      }));

      if (statements.length > 0) {
        await this.runtime.db.batch(statements);
        this.budget?.recordDbWrite(statements.length);
      }

      return {
        accountId,
        orgSlug,
        bucketStart,
        bucketMinutes: clampedMinutes,
        appsSynced: statements.length,
        errors,
      };
    };

    if (this.budget) {
      return this.budget.withConcurrency(`metrics:${orgSlug}`, 1, run);
    }
    return run();
  }

  async getTrafficSummary(days = 30) {
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = await this.runtime.db.query<{
      app_name: string;
      org_slug: string;
      rx_bytes: number;
      tx_bytes: number;
      http_requests: number;
    }>(
      `SELECT app_name, org_slug,
         COALESCE(SUM(net_rx_bytes), 0) AS rx_bytes,
         COALESCE(SUM(net_tx_bytes), 0) AS tx_bytes,
         COALESCE(SUM(http_requests), 0) AS http_requests
       FROM metrics_aggregates
       WHERE bucket_start >= ?
       GROUP BY app_name, org_slug
       ORDER BY tx_bytes DESC
       LIMIT 50`,
      [since],
    );

    const totalRx = rows.reduce((s, r) => s + Number(r.rx_bytes ?? 0), 0);
    const totalTx = rows.reduce((s, r) => s + Number(r.tx_bytes ?? 0), 0);

    return {
      days,
      totalRxBytes: totalRx,
      totalTxBytes: totalTx,
      disclaimer: 'Observed instance network counters (not official billable egress). Verify exact transfer charges in Billing.',
      apps: rows,
    };
  }
}
