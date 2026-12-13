import React, { useEffect, useState } from 'react';
import { RefreshCw, Play, AlertTriangle, CheckCircle2, Server, CreditCard, Layers, Cpu } from 'lucide-react';
import { apiRequest, formatRelativeTime, formatUsd, getCachedResponse, setCachedResponse } from '../lib/api';
import { t, type Locale } from '../lib/i18n';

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

export function OverviewPage({ locale, onNavigate }: { locale: Locale; onNavigate: (tab: string) => void }) {
  const [data, setData] = useState<OverviewData | null>(() => getCachedResponse<OverviewData>('/api/v1/overview'));
  const [loading, setLoading] = useState(() => !getCachedResponse<OverviewData>('/api/v1/overview'));
  const [error, setError] = useState<string | null>(null);
  const [runningJobs, setRunningJobs] = useState(false);

  const load = async (forceRefresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const res = forceRefresh
        ? await apiRequest<OverviewData>('/api/v1/overview?refresh=1', { skipCache: true })
        : await apiRequest<OverviewData>('/api/v1/overview');
      if (forceRefresh) {
        setCachedResponse('/api/v1/overview', res);
      }
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load(false);
  }, []);

  const triggerSyncBatch = async () => {
    setRunningJobs(true);
    setError(null);
    try {
      await apiRequest('/api/v1/jobs/run', { method: 'POST' });
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningJobs(false);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(locale, 'overviewTitle')}</h1>
          <p className="page-subtitle">
            {t(locale, 'overviewSubtitle')}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={() => void load(true)} disabled={loading}>
            <RefreshCw size={14} /> {t(locale, 'refresh')}
          </button>
          <button className="btn btn-primary" onClick={triggerSyncBatch} disabled={runningJobs}>
            <Play size={14} /> {runningJobs ? t(locale, 'overviewSyncing') : t(locale, 'overviewRunDueSync')}
          </button>
        </div>
      </div>

      {error && <div className="alert-banner alert-err">{error}</div>}

      <div className="kpi-grid">
        <div className="card" style={{ cursor: 'pointer' }} onClick={() => onNavigate('accounts')}>
          <div className="kpi-label">
            <span>{t(locale, 'overviewManagedAccounts')}</span>
            <Layers size={15} color="var(--accent)" />
          </div>
          <div className="kpi-value num">{data?.accounts.total ?? '—'}</div>
          <div className="kpi-meta">
            {data ? t(locale, 'overviewAccountsMeta', { active: data.accounts.active, error: data.accounts.error }) : t(locale, 'loading')}
          </div>
        </div>

        <div className="card" style={{ cursor: 'pointer' }} onClick={() => onNavigate('apps')}>
          <div className="kpi-label">
            <span>{t(locale, 'overviewApplications')}</span>
            <Server size={15} color="var(--status-ok)" />
          </div>
          <div className="kpi-value num">{data?.apps.total ?? '—'}</div>
          <div className="kpi-meta">
            {data ? t(locale, 'overviewAppsMeta', { running: data.apps.running, volumes: data.volumes.total, gb: data.volumes.totalGb }) : t(locale, 'loading')}
          </div>
        </div>

        <div className="card" style={{ cursor: 'pointer' }} onClick={() => onNavigate('apps')}>
          <div className="kpi-label">
            <span>{t(locale, 'overviewMachines')}</span>
            <Cpu size={15} color="var(--status-info)" />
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
        </div>

        <div className="card" style={{ cursor: 'pointer' }} onClick={() => onNavigate('billing')}>
          <div className="kpi-label">
            <span>{t(locale, 'overviewMtdUsage')}</span>
            <CreditCard size={15} color="var(--status-warn)" />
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
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">{t(locale, 'overviewFleetHealth')}</h2>
            {data?.cached && <span className="badge badge-neutral">{t(locale, 'overviewCachedSnapshot')}</span>}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12 }}>
            <div style={{ padding: 12, borderRadius: 6, background: 'var(--bg-elevated)' }}>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'overviewUnhealthyMachines')}</div>
              <div className="num" style={{ fontSize: 20, fontWeight: 600, marginTop: 4, color: (data?.machines.unhealthy ?? 0) > 0 ? 'var(--status-err)' : 'var(--status-ok)' }}>
                {data?.machines.unhealthy ?? 0}
              </div>
            </div>
            <div style={{ padding: 12, borderRadius: 6, background: 'var(--bg-elevated)' }}>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'overviewPendingJobs')}</div>
              <div className="num" style={{ fontSize: 20, fontWeight: 600, marginTop: 4 }}>
                {data?.jobs.pending ?? 0}
              </div>
            </div>
            <div style={{ padding: 12, borderRadius: 6, background: 'var(--bg-elevated)' }}>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'overviewFailedJobs24h')}</div>
              <div className="num" style={{ fontSize: 20, fontWeight: 600, marginTop: 4, color: (data?.jobs.failed24h ?? 0) > 0 ? 'var(--status-warn)' : 'var(--text-primary)' }}>
                {data?.jobs.failed24h ?? 0}
              </div>
            </div>
          </div>
          {data && data.accounts.total === 0 && (
            <div className="alert-banner alert-info" style={{ marginTop: 14, marginBottom: 0 }}>
              <span>{t(locale, 'overviewNoAccountsHint')}</span>
              <button className="btn btn-sm btn-primary" onClick={() => onNavigate('accounts')}>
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
                  <div>
                    <div style={{ fontWeight: 500, fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
                      <AlertTriangle size={13} color={a.severity === 'critical' ? 'var(--status-err)' : 'var(--status-warn)'} />
                      {a.title}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>{a.body}</div>
                  </div>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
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
