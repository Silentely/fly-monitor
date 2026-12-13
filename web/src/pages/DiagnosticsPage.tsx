import React, { useEffect, useState } from 'react';
import { Download, Key, RefreshCw } from 'lucide-react';
import { apiRequest, formatBytes, formatRelativeTime } from '../lib/api';

interface Diagnostics {
  runtime: string;
  status: string;
  uptimeSec: number;
  memory: {
    rssBytes: number | null;
    heapUsedBytes: number | null;
    heapTotalBytes: number | null;
    cgroupUsageBytes: number | null;
    cgroupLimitBytes: number | null;
    note?: string;
  };
  eventLoopLagMs: number | null;
  cache: { provider: string; entries: number | null; bytes: number | null; hits: number; misses: number };
  database: { provider: string; schemaVersion: string; sizeBytes: number | null; walBytes: number | null };
  budget: { dbWritesToday: number; dailyDbWriteBudget: number; degradedMode: boolean };
}

export function DiagnosticsPage({ capabilities }: { capabilities: Record<string, unknown> | null }) {
  const [diag, setDiag] = useState<Diagnostics | null>(null);
  const [audits, setAudits] = useState<Array<Record<string, unknown>>>([]);
  const [tokens, setTokens] = useState<Array<Record<string, unknown>>>([]);
  const [tokenName, setTokenName] = useState('');
  const [newToken, setNewToken] = useState<string | null>(null);

  const load = async () => {
    const [d, a, t] = await Promise.all([
      apiRequest<Diagnostics>('/api/v1/system/diagnostics'),
      apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/audit'),
      apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/auth/tokens'),
    ]);
    setDiag(d);
    setAudits(a.items);
    setTokens(t.items);
  };

  useEffect(() => {
    void load();
  }, []);

  const exportBackup = async () => {
    const env = await apiRequest<Record<string, unknown>>('/api/v1/system/backup/export', { method: 'POST' });
    const blob = new Blob([JSON.stringify(env, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `fly-monitor-encrypted-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const createToken = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await apiRequest<{ rawToken: string }>('/api/v1/auth/tokens', {
      method: 'POST',
      body: { name: tokenName, scopes: ['read', 'write'] },
    });
    setNewToken(res.rawToken);
    setTokenName('');
    await load();
  };

  const features = (capabilities?.features ?? {}) as Record<string, { status: string; reason?: string }>;

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Runtime Diagnostics & Settings</h1>
          <p className="page-subtitle">Self-monitoring telemetry, runtime capability matrix, encrypted backup, API tokens, and audit trail.</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={load}><RefreshCw size={14} /> Refresh</button>
          <button className="btn btn-primary" onClick={exportBackup}><Download size={14} /> Export Encrypted Backup</button>
        </div>
      </div>

      <div className="kpi-grid">
        <div className="card">
          <div className="kpi-label">Process RSS / Cgroup</div>
          <div className="kpi-value mono">{formatBytes(diag?.memory.rssBytes)}</div>
          <div className="kpi-meta">
            {diag?.memory.note ?? `Heap: ${formatBytes(diag?.memory.heapUsedBytes)} · Limit: ${formatBytes(diag?.memory.cgroupLimitBytes)}`}
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">Database ({diag?.database.provider ?? '—'})</div>
          <div className="kpi-value mono">v{diag?.database.schemaVersion ?? '—'}</div>
          <div className="kpi-meta">
            Size: {formatBytes(diag?.database.sizeBytes)} · WAL: {formatBytes(diag?.database.walBytes)}
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">Cache ({diag?.cache.provider ?? '—'})</div>
          <div className="kpi-value mono">{diag ? `${diag.cache.hits} / ${diag.cache.hits + diag.cache.misses}` : '—'}</div>
          <div className="kpi-meta">
            Entries: {diag?.cache.entries ?? 'N/A'} · Bytes: {formatBytes(diag?.cache.bytes)}
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">Daily DB Write Budget</div>
          <div className="kpi-value mono">
            {diag ? `${diag.budget.dbWritesToday} / ${diag.budget.dailyDbWriteBudget}` : '—'}
          </div>
          <div className="kpi-meta">
            Event Loop Lag: {diag?.eventLoopLagMs !== null && diag?.eventLoopLagMs !== undefined ? `${diag.eventLoopLagMs} ms` : 'N/A'}
          </div>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <h2 className="card-title" style={{ marginBottom: 10 }}>Runtime Capability Matrix</h2>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Feature</th><th>Status</th><th>Notes</th></tr></thead>
              <tbody>
                {Object.entries(features).map(([k, v]) => (
                  <tr key={k}>
                    <td className="mono">{k}</td>
                    <td>
                      <span className={`badge ${v.status === 'supported' ? 'badge-ok' : v.status === 'docker_only' ? 'badge-warn' : 'badge-neutral'}`}>
                        {v.status}
                      </span>
                    </td>
                    <td style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{v.reason ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="card">
            <h2 className="card-title" style={{ marginBottom: 10 }}>Scoped Management API Tokens</h2>
            <form onSubmit={createToken} style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
              <input className="input" value={tokenName} onChange={(e) => setTokenName(e.target.value)} placeholder="CI / Grafana Read Token" required />
              <button className="btn btn-primary" type="submit"><Key size={13} /> Issue</button>
            </form>
            {newToken && (
              <div className="alert-banner alert-warn mono" style={{ wordBreak: 'break-all' }}>
                Copy now (shown once): {newToken}
              </div>
            )}
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              Active tokens: {tokens.length} · OpenAPI spec available at <a href="/api/v1/openapi.json" target="_blank" rel="noreferrer" style={{ color: 'var(--accent)' }}>/api/v1/openapi.json</a>
            </div>
          </div>

          <div className="card">
            <h2 className="card-title" style={{ marginBottom: 10 }}>Recent Audit Log</h2>
            <div className="table-wrap">
              <table>
                <thead><tr><th>Action</th><th>Actor</th><th>Resource</th><th>Time</th></tr></thead>
                <tbody>
                  {audits.slice(0, 12).map((a) => (
                    <tr key={String(a.id)}>
                      <td className="mono">{String(a.action)}</td>
                      <td>{String(a.actor_username ?? 'system')}</td>
                      <td className="mono">{String(a.resource_id ?? a.resource_type)}</td>
                      <td>{formatRelativeTime(String(a.created_at))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
