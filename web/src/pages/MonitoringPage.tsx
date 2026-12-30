import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import { apiRequest, fetchAllApps, formatBytes, getCachedAppsList, getCachedResponse } from '../lib/api';
import { t, translateKnownBackendText, type Locale } from '../lib/i18n';
import { MiniChart } from '../components/MiniChart';
import { StatefulButton, useToast } from '../components/ui';

interface AppOpt {
  app_name: string;
  account_id: string;
  org_slug: string;
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

type TrafficSummary = {
  totalRxBytes: number;
  totalTxBytes: number;
  disclaimer: string;
  apps: Array<{ app_name: string; org_slug: string; rx_bytes: number; tx_bytes: number }>;
};

type MetricSeries = {
  labels: Record<string, string>;
  points: Array<{ t: number; v: number }>;
};

function formatSeriesLabel(labels: Record<string, string>, idx: number): string {
  return labels.instance || labels.machine || labels.region || labels.device || `#${idx + 1}`;
}

export function MonitoringPage({ locale }: { locale: Locale }) {
  const cachedApps = getCachedAppsList<AppOpt>();
  const [apps, setApps] = useState<AppOpt[]>(() => cachedApps);
  const [appsTruncation, setAppsTruncation] = useState<{ loaded: number; total: number } | null>(null);
  const [selected, setSelected] = useState(() => cachedApps[0]?.app_name ?? '');
  const [metric, setMetric] = useState<'cpu' | 'memory' | 'net_rx' | 'net_tx' | 'http_requests'>('cpu');
  const [windowRange, setWindowRange] = useState<'1h' | '24h' | '7d' | '30d'>('1h');
  const [series, setSeries] = useState<MetricSeries[]>([]);
  const [seriesIndex, setSeriesIndex] = useState(0);
  const [note, setNote] = useState<string | null>(null);
  const [traffic, setTraffic] = useState<TrafficSummary | null>(() =>
    getCachedResponse<TrafficSummary>('/api/v1/monitoring/traffic?days=30'),
  );
  const [querying, setQuerying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const queryAbortRef = useRef<AbortController | null>(null);
  const toast = useToast();

  useEffect(() => {
    const controller = new AbortController();
    void fetchAllApps<AppOpt>({ signal: controller.signal })
      .then((r) => {
        setApps(r.items);
        setAppsTruncation(r.truncated ? { loaded: r.items.length, total: r.total } : null);
        if (r.items[0]) setSelected((prev) => prev || r.items[0]!.app_name);
      })
      .catch((err) => {
        if (!isAbortError(err)) {
          const msg = err instanceof Error ? err.message : String(err);
          setError(msg);
          toast.error(msg);
        }
      });
    void apiRequest<TrafficSummary>('/api/v1/monitoring/traffic?days=30', { signal: controller.signal })
      .then(setTraffic)
      .catch((err) => {
        if (!isAbortError(err)) {
          const msg = err instanceof Error ? err.message : String(err);
          setError(msg);
        }
      });
    return () => {
      controller.abort();
      queryAbortRef.current?.abort();
    };
  }, [toast]);

  const runQuery = useCallback(async () => {
    const app = apps.find((a) => a.app_name === selected);
    if (!app) return;
    queryAbortRef.current?.abort();
    const controller = new AbortController();
    queryAbortRef.current = controller;
    setError(null);
    setQuerying(true);
    try {
      const res = await apiRequest<{ series: MetricSeries[]; note?: string }>(
        `/api/v1/monitoring/query?accountId=${encodeURIComponent(app.account_id)}&orgSlug=${encodeURIComponent(app.org_slug)}&appName=${encodeURIComponent(app.app_name)}&metric=${metric}&window=${windowRange}`,
        { signal: controller.signal },
      );
      setSeries(res.series ?? []);
      setSeriesIndex(0);
      setNote(res.note ?? null);
    } catch (err) {
      if (!isAbortError(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
      }
    } finally {
      if (queryAbortRef.current === controller) {
        queryAbortRef.current = null;
        setQuerying(false);
      }
    }
  }, [apps, selected, metric, windowRange]);

  // Auto-query whenever selected app, metric, or window changes
  useEffect(() => {
    if (!selected || apps.length === 0) return;
    void runQuery();
  }, [selected, metric, windowRange, apps.length, runQuery]);

  useEffect(() => {
    const onRefresh = () => {
      if (selected) void runQuery();
    };
    window.addEventListener('flymonitor:refresh', onRefresh);
    return () => window.removeEventListener('flymonitor:refresh', onRefresh);
  }, [selected, runQuery]);

  const activeSeries = series[seriesIndex] ?? series[0];

  return (
    <div>
      <div className="page-header">
        <h1 className="page-title">{t(locale, 'monitoringTitle')}</h1>
      </div>

      <div className="card" style={{ marginBottom: 18 }}>
        <div className="form-grid" style={{ alignItems: 'end' }}>
          <div className="field">
            <label>{t(locale, 'monitoringAppLabel')}</label>
            <select className="select" value={selected} onChange={(e) => setSelected(e.target.value)}>
              {apps.length === 0 && <option value="">{t(locale, 'monitoringNoSyncedApps')}</option>}
              {apps.map((a) => (
                <option key={a.app_name} value={a.app_name}>
                  {a.app_name} ({a.org_slug})
                </option>
              ))}
            </select>
            {appsTruncation && (
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
                {t(locale, 'appsListTruncatedNotice', appsTruncation)}
              </div>
            )}
          </div>
          <div className="field">
            <label>{t(locale, 'monitoringMetricLabel')}</label>
            <select className="select" value={metric} onChange={(e) => setMetric(e.target.value as typeof metric)}>
              <option value="cpu">{t(locale, 'monitoringMetricCpu')}</option>
              <option value="memory">{t(locale, 'monitoringMetricMemory')}</option>
              <option value="net_rx">{t(locale, 'monitoringMetricNetRx')}</option>
              <option value="net_tx">{t(locale, 'monitoringMetricNetTx')}</option>
              <option value="http_requests">{t(locale, 'monitoringMetricHttp')}</option>
            </select>
          </div>
          <div className="field">
            <label>{t(locale, 'monitoringWindowLabel')}</label>
            <select
              className="select"
              value={windowRange}
              onChange={(e) => setWindowRange(e.target.value as typeof windowRange)}
            >
              <option value="1h">{t(locale, 'monitoringWindow1h')}</option>
              <option value="24h">{t(locale, 'monitoringWindow24h')}</option>
              <option value="7d">{t(locale, 'monitoringWindow7d')}</option>
              <option value="30d">{t(locale, 'monitoringWindow30d')}</option>
            </select>
          </div>
          <div>
            <StatefulButton
              className="btn btn-primary"
              onClick={() => void runQuery()}
              disabled={!selected}
              loading={querying}
              idleIcon={<RefreshCw size={14} />}
              loadingIcon={<RefreshCw size={14} className="icon-spin" />}
            >
              {t(locale, 'monitoringQueryBtn')}
            </StatefulButton>
          </div>
        </div>

        {series.length > 1 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 12 }}>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{t(locale, 'monitoringSeriesLabel')}:</span>
            {series.map((s, idx) => (
              <button
                key={idx}
                type="button"
                className={`btn btn-sm ${idx === seriesIndex ? 'btn-primary' : ''}`}
                onClick={() => setSeriesIndex(idx)}
              >
                {formatSeriesLabel(s.labels ?? {}, idx)}
              </button>
            ))}
          </div>
        )}

        {error && (
          <div className="alert-banner alert-err" style={{ marginTop: 12, marginBottom: 0 }}>
            <span>{error}</span>
          </div>
        )}
        {note && (
          <div className="alert-banner alert-warn" style={{ marginTop: 12, marginBottom: 0 }}>
            <span>{translateKnownBackendText(locale, note)}</span>
          </div>
        )}

        <div style={{ marginTop: 16 }}>
          <MiniChart
            locale={locale}
            points={activeSeries?.points ?? []}
            unit={metric === 'cpu' ? '%' : metric === 'memory' ? 'MB' : metric === 'http_requests' ? 'req/s' : 'B/s'}
          />
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <h2 className="card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Activity size={14} /> {t(locale, 'monitoringTrafficTitle')}
          </h2>
          <span className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            {t(locale, 'monitoringTrafficSummary', {
              rx: formatBytes(traffic?.totalRxBytes ?? 0, locale),
              tx: formatBytes(traffic?.totalTxBytes ?? 0, locale),
            })}
          </span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t(locale, 'appsColApp')}</th>
                <th>{t(locale, 'appsColOrg')}</th>
                <th>{t(locale, 'monitoringColInbound')}</th>
                <th>{t(locale, 'monitoringColOutbound')}</th>
              </tr>
            </thead>
            <tbody>
              {!traffic || traffic.apps.length === 0 ? (
                <tr>
                  <td colSpan={4} className="empty-state">
                    {t(locale, 'monitoringTrafficEmpty')}
                  </td>
                </tr>
              ) : (
                traffic.apps.map((a) => (
                  <tr key={`${a.org_slug}:${a.app_name}`}>
                    <td className="mono">{a.app_name}</td>
                    <td className="mono">{a.org_slug}</td>
                    <td className="mono">{formatBytes(a.rx_bytes, locale)}</td>
                    <td className="mono">{formatBytes(a.tx_bytes, locale)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {traffic?.disclaimer && (
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 10 }}>
            {translateKnownBackendText(locale, traffic.disclaimer)}
          </div>
        )}
      </div>
    </div>
  );
}
