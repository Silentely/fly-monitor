import type { RuntimeContext } from '@fly-monitor/shared';
import type { AccountService } from './accounts.js';

export type MetricWindow = '1h' | '24h' | '7d' | '30d';

const WINDOW_CONFIG: Record<MetricWindow, { durationSec: number; stepSec: number }> = {
  '1h': { durationSec: 3600, stepSec: 60 }, // 60 points
  '24h': { durationSec: 86_400, stepSec: 900 }, // 96 points
  '7d': { durationSec: 7 * 86_400, stepSec: 3600 }, // 168 points
  '30d': { durationSec: 30 * 86_400, stepSec: 14_400 }, // 180 points
};

const MAX_SERIES = 20;

export class MonitoringService {
  private readonly runtime: RuntimeContext;
  private readonly accounts: AccountService;

  constructor(runtime: RuntimeContext, accounts: AccountService) {
    this.runtime = runtime;
    this.accounts = accounts;
  }

  async queryAppMetrics(input: {
    accountId: string;
    orgSlug: string;
    appName: string;
    window: MetricWindow;
    metric: 'cpu' | 'memory' | 'net_rx' | 'net_tx' | 'http_requests';
  }) {
    const cfg = WINDOW_CONFIG[input.window] ?? WINDOW_CONFIG['1h'];
    const endSec = Math.floor(Date.now() / 1000);
    const startSec = endSec - cfg.durationSec;

    const appFilter = `app="${input.appName.replace(/"/g, '')}"`;
    const promqlMap: Record<typeof input.metric, string> = {
      cpu: `avg by (region) (rate(fly_instance_cpu{${appFilter},mode!="idle"}[5m])) * 100`,
      memory: `avg by (region) (fly_instance_memory_mem_total{${appFilter}} - fly_instance_memory_mem_available{${appFilter}}) / 1048576`,
      net_rx: `sum by (region) (rate(fly_instance_net_recv_bytes{${appFilter}}[5m]))`,
      net_tx: `sum by (region) (rate(fly_instance_net_sent_bytes{${appFilter}}[5m]))`,
      http_requests: `sum by (status) (rate(fly_edge_http_responses_count{${appFilter}}[5m]))`,
    };

    const cacheKey = `prom:${input.orgSlug}:${input.appName}:${input.metric}:${input.window}`;
    const cached = await this.runtime.cache.get<Record<string, unknown>>(cacheKey);
    if (cached) return { ...cached, cached: true };

    const { client } = await this.accounts.createFlyClient(input.accountId);
    const res = await client.queryPrometheusRange(
      input.orgSlug,
      promqlMap[input.metric],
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
