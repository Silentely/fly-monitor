import { useCallback, useEffect, useRef, useState } from 'react';
import {
  RefreshCw,
  Play,
  AlertTriangle,
  CheckCircle2,
  Server,
  CreditCard,
  Layers,
  Cpu,
  ArrowUpRight,
} from 'lucide-react';
import { apiRequest, formatRelativeTime, formatUsd, getCachedResponse, setCachedResponse } from '../lib/api';
import { t, type Locale } from '../lib/i18n';
import { shortenDigestsInText } from '../components/apps/types';
import { KpiSkeleton, StatusBadge, useToast } from '../components/ui';

interface OverviewData {
  accounts: { total: number; active: number; error: number };
  apps: { total: number; running: number };
  machines: { total: number; started: number; stopped: number; suspended: number; unhealthy: number };
  volumes: { total: number; totalGb: number };
  billing: { usageCents: number; dueCents: number; creditBalanceCents: number };
  jobs: { pending: number; running: number; failed24h: number };
  recentAlerts: Array<{ id: string; severity: string; title: string; body: string; created_at: string }>;
  runtime: string;
  generatedAt: string;
  cached?: boolean;
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

export function OverviewPage({
  locale,
  onNavigate,
}: {
  locale: Locale;
  onNavigate: (tab: string, params?: Record<string, string>) => void;
}) {
  const [data, setData] = useState<OverviewData | null>(() => getCachedResponse<OverviewData>('/api/v1/overview'));
  const [loading, setLoading] = useState(() => !getCachedResponse<OverviewData>('/api/v1/overview'));
  const [error, setError] = useState<string | null>(null);
  const [runningJobs, setRunningJobs] = useState(false);
  const loadAbortRef = useRef<AbortController | null>(null);
  const toast = useToast();

  const load = useCallback(async (forceRefresh = false) => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const res = forceRefresh
        ? await apiRequest<OverviewData>('/api/v1/overview?refresh=1', { skipCache: true, signal: controller.signal })
        : await apiRequest<OverviewData>('/api/v1/overview', { signal: controller.signal });
      if (forceRefresh) {
        setCachedResponse('/api/v1/overview', res);
      }
      setData(res);
    } catch (err) {
      if (isAbortError(err)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void load(false);
    const onRefresh = () => void load(true);
    window.addEventListener('flymonitor:refresh', onRefresh);
    return () => {
      window.removeEventListener('flymonitor:refresh', onRefresh);
      loadAbortRef.current?.abort();
    };
  }, [load]);

  const triggerSyncBatch = async () => {
    if (runningJobs) return;
    setRunningJobs(true);
    setError(null);
    try {
      const res = await apiRequest<{ processed?: number; enqueued?: number; recovered?: number }>('/api/v1/jobs/run', {
        method: 'POST',
      });
      toast.success(
        t(locale, 'overviewSyncDone', {
          processed: res.processed ?? 0,
          enqueued: res.enqueued ?? 0,
          recovered: res.recovered ?? 0,
        }),
      );
      await load(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      toast.error(message);
    } finally {
      setRunningJobs(false);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(locale, 'overviewTitle')}</h1>
          <p className="page-subtitle">{t(locale, 'overviewSubtitle')}</p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn" onClick={() => void load(true)} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'icon-spin' : ''} /> {t(locale, 'refresh')}
          </button>
          <button type="button" className="btn btn-primary" onClick={triggerSyncBatch} disabled={runningJobs}>
            <Play size={14} className={runningJobs ? 'icon-spin' : ''} />{' '}
            {runningJobs ? t(locale, 'overviewSyncing') : t(locale, 'overviewRunDueSync')}
          </button>
        </div>
      </div>

      {error && (
        <div className="alert-banner alert-err" role="alert">
          <span>{error}</span>
        </div>
      )}

      {!data && loading ? (
        <KpiSkeleton count={4} />
      ) : (
        <div className="kpi-grid">
          <button type="button" className="card card-interactive" onClick={() => onNavigate('accounts')}>
            <div className="kpi-label">
              <span>{t(locale, 'overviewManagedAccounts')}</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Layers size={15} color="var(--accent)" />
                <ArrowUpRight size={13} color="var(--text-muted)" />
              </span>
            </div>
            <div className="kpi-value num">{data?.accounts.total ?? '—'}</div>
            <div className="kpi-meta">
              {data ? t(locale, 'overviewAccountsMeta', { active: data.accounts.active, error: data.accounts.error }) : t(locale, 'loading')}
            </div>
          </button>

          <button type="button" className="card card-interactive" onClick={() => onNavigate('apps')}>
            <div className="kpi-label">
              <span>{t(locale, 'overviewApplications')}</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Server size={15} color="var(--status-ok)" />
                <ArrowUpRight size={13} color="var(--text-muted)" />
              </span>
            </div>
            <div className="kpi-value num">{data?.apps.total ?? '—'}</div>
            <div className="kpi-meta">
              {data ? t(locale, 'overviewAppsMeta', { running: data.apps.running, volumes: data.volumes.total, gb: data.volumes.totalGb }) : t(locale, 'loading')}
            </div>
          </button>

          <button type="button" className="card card-interactive" onClick={() => onNavigate('apps')}>
            <div className="kpi-label">
              <span>{t(locale, 'overviewMachines')}</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Cpu size={15} color="var(--status-info)" />
                <ArrowUpRight size={13} color="var(--text-muted)" />
              </span>
            </div>
            <div className="kpi-value num">{data?.machines.total ?? '—'}</div>
            <div className="kpi-meta">
              {data
                ? t(locale, 'overviewMachinesMeta', {
                    started: data.machines.started,
                    stopped: data.machines.stopped,
                    suspended: data.machines.suspended,
                  })
                : t(locale, 'loading')}
            </div>
          </button>

          <button type="button" className="card card-interactive" onClick={() => onNavigate('billing')}>
            <div className="kpi-label">
              <span>{t(locale, 'overviewMtdUsage')}</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <CreditCard size={15} color="var(--status-warn)" />
                <ArrowUpRight size={13} color="var(--text-muted)" />
              </span>
            </div>
            <div className="kpi-value mono">{data ? formatUsd(data.billing.usageCents) : '—'}</div>
            <div className="kpi-meta">
              {data
                ? t(locale, 'overviewBillingMeta', {
                    due: formatUsd(data.billing.dueCents),
                    credits: formatUsd(data.billing.creditBalanceCents),
                  })
                : t(locale, 'loading')}
            </div>
          </button>
        </div>
      )}

      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">{t(locale, 'overviewFleetHealth')}</h2>
            {data?.cached && <StatusBadge tone="neutral" dot={false}>{t(locale, 'overviewCachedSnapshot')}</StatusBadge>}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 12 }}>
            <button
              type="button"
              className="card-interactive"
              style={{ padding: 12, borderRadius: 6, background: 'var(--bg-elevated)', border: '1px solid transparent' }}
              onClick={() => onNavigate('apps', (data?.machines.unhealthy ?? 0) > 0 ? { status: 'unhealthy' } : undefined)}
            >
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'overviewUnhealthyMachines')}</div>
              <div
                className="num"
                style={{
                  fontSize: 20,
                  fontWeight: 600,
                  marginTop: 4,
                  color: (data?.machines.unhealthy ?? 0) > 0 ? 'var(--status-err)' : 'var(--status-ok)',
                }}
              >
                {data?.machines.unhealthy ?? 0}
              </div>
            </button>
            <button
              type="button"
              className="card-interactive"
              style={{ padding: 12, borderRadius: 6, background: 'var(--bg-elevated)', border: '1px solid transparent' }}
              onClick={() => onNavigate('operations', { tab: 'jobs' })}
            >
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'overviewPendingJobs')}</div>
              <div className="num" style={{ fontSize: 20, fontWeight: 600, marginTop: 4 }}>
                {data?.jobs.pending ?? 0}
              </div>
            </button>
            <button
              type="button"
              className="card-interactive"
              style={{ padding: 12, borderRadius: 6, background: 'var(--bg-elevated)', border: '1px solid transparent' }}
              onClick={() => onNavigate('operations', { tab: 'jobs' })}
            >
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'overviewFailedJobs24h')}</div>
              <div
                className="num"
                style={{
                  fontSize: 20,
                  fontWeight: 600,
                  marginTop: 4,
                  color: (data?.jobs.failed24h ?? 0) > 0 ? 'var(--status-warn)' : 'var(--text-primary)',
                }}
              >
                {data?.jobs.failed24h ?? 0}
              </div>
            </button>
          </div>
          {data && data.accounts.total === 0 && (
            <div className="alert-banner alert-info" style={{ marginTop: 14, marginBottom: 0 }}>
              <span>{t(locale, 'overviewNoAccountsHint')}</span>
              <button type="button" className="btn btn-sm btn-primary" onClick={() => onNavigate('accounts')}>
                {t(locale, 'overviewAddAccount')}
              </button>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h2 className="card-title">{t(locale, 'overviewRecentAlerts')}</h2>
            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              {t(locale, 'overviewUpdated', { time: formatRelativeTime(data?.generatedAt, locale) })}
            </span>
          </div>
          {!data || data.recentAlerts.length === 0 ? (
            <div className="empty-state" style={{ padding: '22px 12px' }}>
              <CheckCircle2 size={20} color="var(--status-ok)" style={{ marginBottom: 6 }} />
              <div>{t(locale, 'overviewNoAlerts')}</div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {data.recentAlerts.map((a) => (
                <div
                  key={a.id}
                  style={{
                    padding: '8px 10px',
                    borderRadius: 6,
                    background: 'var(--bg-elevated)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontWeight: 500,
                        fontSize: 13,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        overflowWrap: 'anywhere',
                      }}
                    >
                      <AlertTriangle
                        size={13}
                        color={a.severity === 'critical' ? 'var(--status-err)' : 'var(--status-warn)'}
                        style={{ flexShrink: 0 }}
                      />
                      <span>{shortenDigestsInText(a.title)}</span>
                    </div>
                    <div
                      title={a.body}
                      style={{
                        fontSize: 12,
                        color: 'var(--text-secondary)',
                        marginTop: 2,
                        overflowWrap: 'anywhere',
                        wordBreak: 'break-word',
                      }}
                    >
                      {shortenDigestsInText(a.body)}
                    </div>
                  </div>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap', flexShrink: 0 }}>
                    {formatRelativeTime(a.created_at, locale)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
