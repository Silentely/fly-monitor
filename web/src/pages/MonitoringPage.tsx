import React, { useEffect, useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import { apiRequest, formatBytes } from '../lib/api';
import { MiniChart } from '../components/MiniChart';

interface AppOpt {
  app_name: string;
  account_id: string;
  org_slug: string;
}

export function MonitoringPage() {
  const [apps, setApps] = useState<AppOpt[]>([]);
  const [selected, setSelected] = useState('');
  const [metric, setMetric] = useState<'cpu' | 'memory' | 'net_rx' | 'net_tx' | 'http_requests'>('cpu');
  const [windowRange, setWindowRange] = useState<'1h' | '24h' | '7d' | '30d'>('1h');
  const [series, setSeries] = useState<Array<{ labels: Record<string, string>; points: Array<{ t: number; v: number }> }>>([]);
  const [note, setNote] = useState<string | null>(null);
  const [traffic, setTraffic] = useState<{ totalRxBytes: number; totalTxBytes: number; disclaimer: string; apps: Array<{ app_name: string; org_slug: string; rx_bytes: number; tx_bytes: number }> } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void apiRequest<{ items: AppOpt[] }>('/api/v1/apps').then((r) => {
      setApps(r.items);
      if (r.items[0]) setSelected(r.items[0].app_name);
    });
    void apiRequest<typeof traffic>('/api/v1/monitoring/traffic?days=30').then(setTraffic);
  }, []);

  const runQuery = async () => {
    const app = apps.find((a) => a.app_name === selected);
    if (!app) return;
    setError(null);
    try {
      const res = await apiRequest<{ series: typeof series; note?: string }>(
        `/api/v1/monitoring/query?accountId=${encodeURIComponent(app.account_id)}&orgSlug=${encodeURIComponent(app.org_slug)}&appName=${encodeURIComponent(app.app_name)}&metric=${metric}&window=${windowRange}`,
      );
      setSeries(res.series);
      setNote(res.note ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Monitoring & Network Traffic</h1>
          <p className="page-subtitle">On-demand Prometheus MetricsQL queries with adaptive step sizing and traffic telemetry.</p>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 18 }}>
        <div className="form-grid" style={{ alignItems: 'end' }}>
          <div className="field">
            <label>Application</label>
            <select className="select" value={selected} onChange={(e) => setSelected(e.target.value)}>
              {apps.length === 0 && <option value="">No synced apps</option>}
              {apps.map((a) => (
                <option key={a.app_name} value={a.app_name}>{a.app_name} ({a.org_slug})</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Metric</label>
            <select className="select" value={metric} onChange={(e) => setMetric(e.target.value as typeof metric)}>
              <option value="cpu">CPU Utilization (%)</option>
              <option value="memory">Memory Used (MB)</option>
              <option value="net_rx">Network RX (B/s)</option>
              <option value="net_tx">Network TX (B/s)</option>
              <option value="http_requests">HTTP Requests (req/s)</option>
            </select>
          </div>
          <div className="field">
            <label>Window</label>
            <select className="select" value={windowRange} onChange={(e) => setWindowRange(e.target.value as typeof windowRange)}>
              <option value="1h">1 Hour (60s step)</option>
              <option value="24h">24 Hours (15m step)</option>
              <option value="7d">7 Days (1h step)</option>
              <option value="30d">30 Days (4h step)</option>
            </select>
          </div>
          <div>
            <button className="btn btn-primary" onClick={runQuery} disabled={!selected}>
              <RefreshCw size={14} /> Query Prometheus
            </button>
          </div>
        </div>

        {error && <div className="alert-banner alert-err" style={{ marginTop: 12 }}>{error}</div>}
        {note && <div className="alert-banner alert-warn" style={{ marginTop: 12 }}>{note}</div>}

        <div style={{ marginTop: 16 }}>
          <MiniChart
            points={series[0]?.points ?? []}
            unit={metric === 'cpu' ? '%' : metric === 'memory' ? 'MB' : metric === 'http_requests' ? 'req/s' : 'B/s'}
          />
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <h2 className="card-title"><Activity size={14} style={{ marginRight: 6 }} /> 30-Day Aggregated Traffic Telemetry</h2>
          <span className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            RX: {formatBytes(traffic?.totalRxBytes ?? 0)} · TX: {formatBytes(traffic?.totalTxBytes ?? 0)}
          </span>
        </div>
        {traffic?.disclaimer && <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 0 }}>{traffic.disclaimer}</p>}
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Application</th><th>Org</th><th>Inbound (RX)</th><th>Outbound (TX)</th></tr>
            </thead>
            <tbody>
              {!traffic || traffic.apps.length === 0 ? (
                <tr><td colSpan={4} className="empty-state">No aggregated traffic buckets recorded yet.</td></tr>
              ) : traffic.apps.map((a) => (
                <tr key={`${a.org_slug}:${a.app_name}`}>
                  <td className="mono">{a.app_name}</td>
                  <td className="mono">{a.org_slug}</td>
                  <td className="mono">{formatBytes(a.rx_bytes)}</td>
                  <td className="mono">{formatBytes(a.tx_bytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
