import React, { useEffect, useState } from 'react';
import { Download, Key, RefreshCw, Trash2 } from 'lucide-react';
import { apiRequest, formatBytes, formatRelativeTime, getCachedResponse } from '../lib/api';
import { formatBuildTime, resolveDisplayBuildInfo } from '../lib/buildInfo';
import { t, translateCapabilityFeature, translateKnownBackendText, translateStatus, type Locale } from '../lib/i18n';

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
  budget: {
    dbWritesToday: number;
    dailyDbWriteBudget: number | null;
    writeQuotaMode?: 'd1_daily_limit' | 'unlimited_local';
    degradedMode: boolean;
  };
}

export function DiagnosticsPage({ locale, capabilities }: { locale: Locale; capabilities: Record<string, unknown> | null }) {
  const [diag, setDiag] = useState<Diagnostics | null>(() => getCachedResponse<Diagnostics>('/api/v1/system/diagnostics'));
  const [audits, setAudits] = useState<Array<Record<string, unknown>>>(() => getCachedResponse<{ items: Array<Record<string, unknown>> }>('/api/v1/audit')?.items ?? []);
  const [tokens, setTokens] = useState<Array<Record<string, unknown>>>(() => getCachedResponse<{ items: Array<Record<string, unknown>> }>('/api/v1/auth/tokens')?.items ?? []);
  const [tokenName, setTokenName] = useState('');
  const [newToken, setNewToken] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'info' | 'err'; text: string } | null>(null);

  const load = async () => {
    try {
      const [d, a, tRes] = await Promise.all([
        apiRequest<Diagnostics>('/api/v1/system/diagnostics'),
        apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/audit'),
        apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/auth/tokens'),
      ]);
      setDiag(d);
      setAudits(a.items);
      setTokens(tRes.items);
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const exportBackup = async () => {
    setFeedback(null);
    try {
      const env = await apiRequest<Record<string, unknown>>('/api/v1/system/backup/export', { method: 'POST' });
      const blob = new Blob([JSON.stringify(env, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `fly-monitor-encrypted-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const createToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    try {
      const res = await apiRequest<{ rawToken: string }>('/api/v1/auth/tokens', {
        method: 'POST',
        body: { name: tokenName, scopes: ['read', 'write'] },
      });
      setNewToken(res.rawToken);
      setTokenName('');
      await load();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const revokeToken = async (id: string, name: string) => {
    if (!window.confirm(t(locale, 'diagTokenRevokeConfirm', { name }))) return;
    setFeedback(null);
    try {
      await apiRequest(`/api/v1/auth/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setFeedback({ type: 'info', text: t(locale, 'diagTokenRevoked') });
      await load();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const features = (capabilities?.features ?? {}) as Record<string, { status: string; reason?: string }>;
  const buildInfo = resolveDisplayBuildInfo(capabilities);

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(locale, 'diagTitle')}</h1>
          <p className="page-subtitle">{t(locale, 'diagSubtitle')}</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={load}><RefreshCw size={14} /> {t(locale, 'refresh')}</button>
          <button className="btn btn-primary" onClick={exportBackup}><Download size={14} /> {t(locale, 'diagExportBackupBtn')}</button>
        </div>
      </div>

      {feedback && (
        <div className={`alert-banner ${feedback.type === 'err' ? 'alert-err' : 'alert-info'}`}>
          <span>{feedback.text}</span>
        </div>
      )}

      <div className="kpi-grid">
        <div className="card">
          <div className="kpi-label">{t(locale, 'diagProcessRss')}</div>
          <div className="kpi-value mono">{formatBytes(diag?.memory.rssBytes, locale)}</div>
          <div className="kpi-meta">
            {diag?.memory.note
              ? translateKnownBackendText(locale, diag.memory.note)
              : t(locale, 'diagHeapLimit', {
                  heap: formatBytes(diag?.memory.heapUsedBytes, locale),
                  limit: formatBytes(diag?.memory.cgroupLimitBytes, locale),
                })}
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">{t(locale, 'diagDatabase', { provider: diag?.database.provider ?? '—' })}</div>
          <div className="kpi-value mono">v{diag?.database.schemaVersion ?? '—'}</div>
          <div className="kpi-meta">
            {t(locale, 'diagDbMeta', {
              size: formatBytes(diag?.database.sizeBytes, locale),
              wal: formatBytes(diag?.database.walBytes, locale),
            })}
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">{t(locale, 'diagCache', { provider: diag?.cache.provider ?? '—' })}</div>
          <div className="kpi-value mono">{diag ? `${diag.cache.hits} / ${diag.cache.hits + diag.cache.misses}` : '—'}</div>
          <div className="kpi-meta">
            {t(locale, 'diagCacheMeta', {
              entries: diag?.cache.entries ?? t(locale, 'notAvailable'),
              bytes: formatBytes(diag?.cache.bytes, locale),
            })}
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">
            {diag?.budget.writeQuotaMode === 'unlimited_local' || diag?.budget.dailyDbWriteBudget === null
              ? locale === 'zh'
                ? '今日本地数据库写入'
                : 'Local DB Writes (Today)'
              : t(locale, 'diagDbWriteBudget')}
          </div>
          <div className="kpi-value mono">
            {!diag
              ? '—'
              : diag.budget.writeQuotaMode === 'unlimited_local' || diag.budget.dailyDbWriteBudget === null
                ? `${diag.budget.dbWritesToday} (${locale === 'zh' ? '无 D1 限额' : 'Local'})`
                : `${diag.budget.dbWritesToday} / ${diag.budget.dailyDbWriteBudget}`}
          </div>
          <div className="kpi-meta">
            {t(locale, 'diagEventLoopLag', {
              lag:
                diag?.eventLoopLagMs !== null && diag?.eventLoopLagMs !== undefined
                  ? `${diag.eventLoopLagMs} ms`
                  : t(locale, 'notAvailable'),
            })}
          </div>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-header">
          <h2 className="card-title">{t(locale, 'diagBuildInfoTitle')}</h2>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, fontSize: 13 }}>
          <div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'diagBuildVersion')}</div>
            <div className="mono" style={{ fontWeight: 600 }}>v{buildInfo.version}</div>
          </div>
          <div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'diagBuildCommit')}</div>
            <div className="mono" style={{ fontWeight: 600 }}>{buildInfo.gitCommit}</div>
          </div>
          <div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'diagBuildFrontendTime')}</div>
            <div className="mono" title={buildInfo.frontendBuildTime ?? undefined}>
              {formatBuildTime(buildInfo.frontendBuildTime)}
            </div>
          </div>
          <div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'diagBuildBackendTime')}</div>
            <div className="mono" title={buildInfo.backendBuildTime ?? undefined}>
              {formatBuildTime(buildInfo.backendBuildTime)}
            </div>
          </div>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <h2 className="card-title" style={{ marginBottom: 10 }}>{t(locale, 'diagCapabilityTitle')}</h2>
          <div className="table-wrap">
            <table>
              <thead><tr><th>{t(locale, 'diagColFeature')}</th><th>{t(locale, 'status')}</th><th>{t(locale, 'notes')}</th></tr></thead>
              <tbody>
                {Object.entries(features).map(([k, v]) => (
                  <tr key={k}>
                    <td>
                      <div style={{ fontWeight: 500 }}>{translateCapabilityFeature(locale, k)}</div>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>{k}</div>
                    </td>
                    <td>
                      <span className={`badge ${v.status === 'supported' ? 'badge-ok' : v.status === 'docker_only' ? 'badge-warn' : 'badge-neutral'}`}>
                        {translateStatus(locale, v.status)}
                      </span>
                    </td>
                    <td style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      {v.reason ? translateKnownBackendText(locale, v.reason) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="card">
            <h2 className="card-title" style={{ marginBottom: 10 }}>{t(locale, 'diagTokensTitle')}</h2>
            <form onSubmit={createToken} style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
              <input className="input" value={tokenName} onChange={(e) => setTokenName(e.target.value)} placeholder={t(locale, 'diagTokenPlaceholder')} required />
              <button className="btn btn-primary" type="submit" style={{ whiteSpace: 'nowrap', flexShrink: 0 }}><Key size={13} /> {t(locale, 'diagIssueTokenBtn')}</button>
            </form>
            {newToken && (
              <div className="alert-banner alert-warn mono" style={{ wordBreak: 'break-all' }}>
                {t(locale, 'diagCopyTokenOnce', { token: newToken })}
              </div>
            )}
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: tokens.length > 0 ? 10 : 0 }}>
              {t(locale, 'diagActiveTokensPrefix', { count: tokens.length })}
              <a href="/api/v1/openapi.json" target="_blank" rel="noreferrer" style={{ color: 'var(--accent)' }}>/api/v1/openapi.json</a>
            </div>
            {tokens.length > 0 && (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>{t(locale, 'name')}</th>
                      <th>{t(locale, 'diagColTime')}</th>
                      <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tokens.map((tok) => (
                      <tr key={String(tok.id)}>
                        <td style={{ fontWeight: 500 }}>{String(tok.name)}</td>
                        <td>{formatRelativeTime(tok.created_at as string | null, locale)}</td>
                        <td style={{ textAlign: 'right' }}>
                          <button
                            className="btn btn-sm btn-danger"
                            onClick={() => revokeToken(String(tok.id), String(tok.name))}
                            title={t(locale, 'diagTokenRevokeBtn')}
                            aria-label={t(locale, 'diagTokenRevokeBtn')}
                          >
                            <Trash2 size={12} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card">
            <h2 className="card-title" style={{ marginBottom: 10 }}>{t(locale, 'diagAuditTitle')}</h2>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t(locale, 'diagColAction')}</th>
                    <th>{t(locale, 'diagColActor')}</th>
                    <th>{t(locale, 'diagColResource')}</th>
                    <th>{t(locale, 'diagColTime')}</th>
                  </tr>
                </thead>
                <tbody>
                  {audits.length === 0 ? (
                    <tr><td colSpan={4} className="empty-state">{t(locale, 'diagAuditEmpty')}</td></tr>
                  ) : audits.slice(0, 12).map((a) => (
                    <tr key={String(a.id)}>
                      <td className="mono">{String(a.action)}</td>
                      <td>{String(a.actor_username ?? t(locale, 'systemActor'))}</td>
                      <td className="mono">{String(a.resource_id ?? a.resource_type)}</td>
                      <td>{formatRelativeTime(String(a.created_at), locale)}</td>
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
