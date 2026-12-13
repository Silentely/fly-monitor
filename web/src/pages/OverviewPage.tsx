import React, { useEffect, useState } from 'react';
import { RefreshCw, Play, AlertTriangle, CheckCircle2, Server, CreditCard, Layers, Cpu } from 'lucide-react';
import { apiRequest, formatRelativeTime, formatUsd } from '../lib/api';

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

export function OverviewPage({ onNavigate }: { onNavigate: (tab: string) => void }) {
  const [data, setData] = useState<OverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [runningJobs, setRunningJobs] = useState(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await apiRequest<OverviewData>('/api/v1/overview'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const triggerSyncBatch = async () => {
    setRunningJobs(true);
    try {
      await apiRequest('/api/v1/jobs/run', { method: 'POST' });
      await load();
    } finally {
      setRunningJobs(false);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Overview</h1>
          <p className="page-subtitle">
            Multi-account Fly.io fleet health, billing totals, and persistent job status.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={load} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
          <button className="btn btn-primary" onClick={triggerSyncBatch} disabled={runningJobs}>
            <Play size={14} /> {runningJobs ? 'Syncing...' : 'Run Due Sync'}
          </button>
        </div>
      </div>

      {error && <div className="alert-banner alert-err">{error}</div>}

      <div className="kpi-grid">
        <div className="card" style={{ cursor: 'pointer' }} onClick={() => onNavigate('accounts')}>
          <div className="kpi-label">
            <span>Managed Accounts</span>
            <Layers size={15} color="var(--accent)" />
          </div>
          <div className="kpi-value num">{data?.accounts.total ?? '—'}</div>
          <div className="kpi-meta">
            {data ? `${data.accounts.active} active · ${data.accounts.error} error` : 'Loading...'}
          </div>
        </div>

        <div className="card" style={{ cursor: 'pointer' }} onClick={() => onNavigate('apps')}>
          <div className="kpi-label">
            <span>Applications</span>
            <Server size={15} color="var(--status-ok)" />
          </div>
          <div className="kpi-value num">{data?.apps.total ?? '—'}</div>
          <div className="kpi-meta">
            {data ? `${data.apps.running} running · ${data.volumes.total} volumes (${data.volumes.totalGb} GB)` : 'Loading...'}
          </div>
        </div>

        <div className="card" style={{ cursor: 'pointer' }} onClick={() => onNavigate('apps')}>
          <div className="kpi-label">
            <span>Machines</span>
            <Cpu size={15} color="var(--status-info)" />
          </div>
          <div className="kpi-value num">{data?.machines.total ?? '—'}</div>
          <div className="kpi-meta">
            {data
              ? `${data.machines.started} started · ${data.machines.stopped} stopped · ${data.machines.suspended} suspended`
              : 'Loading...'}
          </div>
        </div>

        <div className="card" style={{ cursor: 'pointer' }} onClick={() => onNavigate('billing')}>
          <div className="kpi-label">
            <span>Month-to-Date Usage</span>
            <CreditCard size={15} color="var(--status-warn)" />
          </div>
          <div className="kpi-value mono">{data ? formatUsd(data.billing.usageCents) : '—'}</div>
          <div className="kpi-meta">
            {data
              ? `Due: ${formatUsd(data.billing.dueCents)} · Credits: ${formatUsd(data.billing.creditBalanceCents)}`
              : 'Loading...'}
          </div>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">Fleet Health & Job Queue</h2>
            {data?.cached && <span className="badge badge-neutral">Cached Snapshot</span>}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12 }}>
            <div style={{ padding: 12, borderRadius: 6, background: 'var(--bg-elevated)' }}>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>UNHEALTHY MACHINES</div>
              <div className="num" style={{ fontSize: 20, fontWeight: 600, marginTop: 4, color: (data?.machines.unhealthy ?? 0) > 0 ? 'var(--status-err)' : 'var(--status-ok)' }}>
                {data?.machines.unhealthy ?? 0}
              </div>
            </div>
            <div style={{ padding: 12, borderRadius: 6, background: 'var(--bg-elevated)' }}>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>PENDING JOBS</div>
              <div className="num" style={{ fontSize: 20, fontWeight: 600, marginTop: 4 }}>
                {data?.jobs.pending ?? 0}
              </div>
            </div>
            <div style={{ padding: 12, borderRadius: 6, background: 'var(--bg-elevated)' }}>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>FAILED JOBS (24H)</div>
              <div className="num" style={{ fontSize: 20, fontWeight: 600, marginTop: 4, color: (data?.jobs.failed24h ?? 0) > 0 ? 'var(--status-warn)' : 'var(--text-primary)' }}>
                {data?.jobs.failed24h ?? 0}
              </div>
            </div>
          </div>
          {data && data.accounts.total === 0 && (
            <div className="alert-banner alert-info" style={{ marginTop: 14, marginBottom: 0 }}>
              <span>No Fly.io accounts configured yet. Add an API token to start monitoring.</span>
              <button className="btn btn-sm btn-primary" onClick={() => onNavigate('accounts')}>
                Add Account
              </button>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h2 className="card-title">Recent Alerts & Events</h2>
            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Updated {formatRelativeTime(data?.generatedAt)}
            </span>
          </div>
          {!data || data.recentAlerts.length === 0 ? (
            <div className="empty-state" style={{ padding: '22px 12px' }}>
              <CheckCircle2 size={20} color="var(--status-ok)" style={{ marginBottom: 6 }} />
              <div>No active alerts or anomalies detected.</div>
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
                    {formatRelativeTime(a.created_at)}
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
