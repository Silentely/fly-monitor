import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, ExternalLink, Key, RefreshCw, Trash2, UploadCloud } from 'lucide-react';
import { apiRequest, formatBytes, formatRelativeTime, getCachedResponse } from '../lib/api';
import { formatBuildTime, resolveDisplayBuildInfo } from '../lib/buildInfo';
import { t, translateCapabilityFeature, translateKnownBackendText, translateStatus, type Locale } from '../lib/i18n';
import { StatusBadge, useConfirm, useToast } from '../components/ui';
import { CircularProgressRing } from '../components/ui/CircularProgressRing';
import { MetricNumber } from '../components/ui/MetricNumber';
import { BackupRestoreModal } from '../components/diagnostics/BackupRestoreModal';
import { IssueTokenModal, TokenRevealModal } from '../components/diagnostics/TokenModals';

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

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

function parseTokenScopes(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      return raw ? [raw] : [];
    }
  }
  return [];
}

export function DiagnosticsPage({ locale, capabilities }: { locale: Locale; capabilities: Record<string, unknown> | null }) {
  const [diag, setDiag] = useState<Diagnostics | null>(() =>
    getCachedResponse<Diagnostics>('/api/v1/system/diagnostics'),
  );
  const [audits, setAudits] = useState<Array<Record<string, unknown>>>(
    () => getCachedResponse<{ items: Array<Record<string, unknown>> }>('/api/v1/audit')?.items ?? [],
  );
  const [tokens, setTokens] = useState<Array<Record<string, unknown>>>(
    () => getCachedResponse<{ items: Array<Record<string, unknown>> }>('/api/v1/auth/tokens')?.items ?? [],
  );
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [issueTokenOpen, setIssueTokenOpen] = useState(false);
  const [newToken, setNewToken] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const toast = useToast();
  const confirm = useConfirm();

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    try {
      const [d, a, tRes] = await Promise.all([
        apiRequest<Diagnostics>('/api/v1/system/diagnostics', { signal: controller.signal }),
        apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/audit', { signal: controller.signal }),
        apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/auth/tokens', { signal: controller.signal }),
      ]);
      setDiag(d);
      setAudits(a.items);
      setTokens(tRes.items);
    } catch (err) {
      if (isAbortError(err)) return;
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void load();
    const onRefresh = () => void load();
    window.addEventListener('flymonitor:refresh', onRefresh);
    return () => {
      window.removeEventListener('flymonitor:refresh', onRefresh);
      abortRef.current?.abort();
    };
  }, [load]);

  const exportBackup = async () => {
    if (busyKey) return;
    setBusyKey('export');
    try {
      const env = await apiRequest<Record<string, unknown>>('/api/v1/system/backup/export', { method: 'POST' });
      const blob = new Blob([JSON.stringify(env, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `fly-monitor-encrypted-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success(t(locale, 'diagExportBackupBtn'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const createToken = async (payload: { name: string; scopes: string[]; expiresInDays?: number }) => {
    if (busyKey) return;
    setBusyKey('issue-token');
    try {
      const res = await apiRequest<{ rawToken: string }>('/api/v1/auth/tokens', {
        method: 'POST',
        body: payload,
      });
      setIssueTokenOpen(false);
      setNewToken(res.rawToken);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const revokeToken = async (id: string, name: string) => {
    if (busyKey) return;
    await confirm({
      tone: 'danger',
      title: t(locale, 'diagTokenRevokeBtn'),
      description: t(locale, 'diagTokenRevokeConfirm', { name }),
      confirmText: t(locale, 'diagTokenRevokeBtn'),
      cancelText: t(locale, 'cancel'),
      onConfirm: async () => {
        setBusyKey(`revoke:${id}`);
        try {
          await apiRequest(`/api/v1/auth/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
          toast.success(t(locale, 'diagTokenRevoked'));
          await load();
        } finally {
          setBusyKey(null);
        }
      },
    });
  };

  const features = (capabilities?.features ?? {}) as Record<string, { status: string; reason?: string }>;
  const buildInfo = resolveDisplayBuildInfo(capabilities);
  const activeTokensCount = tokens.filter((tok) => !tok.revoked_at).length;
  const cacheTotal = diag ? diag.cache.hits + diag.cache.misses : 0;
  const cacheHitRatePct = cacheTotal > 0 && diag ? (diag.cache.hits / cacheTotal) * 100 : 0;

  return (
    <div>
      <div className="page-header">
        <h1 className="page-title">{t(locale, 'diagTitle')}</h1>
        <div className="page-actions">
          <button type="button" className="btn" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'icon-spin' : ''} /> {t(locale, 'refresh')}
          </button>
          <button type="button" className="btn" onClick={() => setRestoreOpen(true)} disabled={Boolean(busyKey)}>
            <UploadCloud size={14} /> {t(locale, 'diagRestoreBackupBtn')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void exportBackup()}
            disabled={busyKey === 'export'}
          >
            <Download size={14} /> {busyKey === 'export' ? t(locale, 'submitting') : t(locale, 'diagExportBackupBtn')}
          </button>
        </div>
      </div>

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
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ minWidth: 0 }}>
              <div className="kpi-label">{t(locale, 'diagCache', { provider: diag?.cache.provider ?? '—' })}</div>
              <div className="kpi-value mono">
                {diag ? (
                  <>
                    <MetricNumber value={diag.cache.hits} /> / <MetricNumber value={cacheTotal} />
                  </>
                ) : (
                  '—'
                )}
              </div>
              <div className="kpi-meta">
                {t(locale, 'diagCacheMeta', {
                  entries: diag?.cache.entries ?? t(locale, 'notAvailable'),
                  bytes: formatBytes(diag?.cache.bytes, locale),
                })}
              </div>
            </div>
            {diag && cacheTotal > 0 && (
              <CircularProgressRing
                value={cacheHitRatePct}
                size={48}
                strokeWidth={5}
                tone="ok"
                ariaLabel={t(locale, 'diagCacheHitRate')}
              />
            )}
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">
            {diag?.budget.writeQuotaMode === 'unlimited_local' || diag?.budget.dailyDbWriteBudget === null
              ? t(locale, 'diagLocalDbWrites')
              : t(locale, 'diagDbWriteBudget')}
          </div>
          <div className="kpi-value mono">
            {!diag
              ? '—'
              : diag.budget.writeQuotaMode === 'unlimited_local' || diag.budget.dailyDbWriteBudget === null
                ? `${diag.budget.dbWritesToday} (${t(locale, 'diagLocalUnlimited')})`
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
            <div className="mono" style={{ fontWeight: 600 }}>
              v{buildInfo.version}
            </div>
          </div>
          <div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'diagBuildCommit')}</div>
            <div className="mono" style={{ fontWeight: 600 }}>
              {buildInfo.gitCommit}
            </div>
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
          <h2 className="card-title" style={{ marginBottom: 10 }}>
            {t(locale, 'diagCapabilityTitle')}
          </h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t(locale, 'diagColFeature')}</th>
                  <th>{t(locale, 'status')}</th>
                  <th>{t(locale, 'notes')}</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(features).map(([k, v]) => (
                  <tr key={k}>
                    <td style={{ fontWeight: 500 }} title={k}>
                      {translateCapabilityFeature(locale, k)}
                    </td>
                    <td>
                      <StatusBadge
                        tone={
                          v.status === 'supported' ? 'ok' : v.status === 'docker_only' ? 'warn' : 'neutral'
                        }
                      >
                        {translateStatus(locale, v.status)}
                      </StatusBadge>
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
            <div className="card-header" style={tokens.length === 0 ? { marginBottom: 0 } : undefined}>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <h2 className="card-title">{t(locale, 'diagTokensTitle')}</h2>
                <span
                  className="badge badge-neutral mono"
                  title={t(locale, 'diagActiveTokensPrefix', { count: activeTokensCount }).replace(/[·\s]+$/, '')}
                  aria-label={t(locale, 'diagActiveTokensPrefix', { count: activeTokensCount }).replace(/[·\s]+$/, '')}
                >
                  {tokens.length > activeTokensCount ? (
                    <>
                      <MetricNumber value={activeTokensCount} />/<MetricNumber value={tokens.length} />
                    </>
                  ) : (
                    <MetricNumber value={activeTokensCount} />
                  )}
                </span>
              </div>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <a
                  className="btn btn-sm"
                  href="/api/v1/openapi.json"
                  target="_blank"
                  rel="noreferrer"
                  aria-label="OpenAPI JSON"
                >
                  OpenAPI <ExternalLink size={12} aria-hidden="true" />
                </a>
                <button type="button" className="btn btn-sm btn-primary" onClick={() => setIssueTokenOpen(true)}>
                  <Key size={12} /> {t(locale, 'diagIssueTokenBtn')}
                </button>
              </div>
            </div>
            {tokens.length > 0 && (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>{t(locale, 'name')}</th>
                      <th>{t(locale, 'diagTokenColPrefix')}</th>
                      <th>{t(locale, 'diagTokenColScopes')}</th>
                      <th>{t(locale, 'diagTokenColExpires')}</th>
                      <th>{t(locale, 'diagTokenColLastUsed')}</th>
                      <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tokens.map((tok) => {
                      const id = String(tok.id);
                      const revoked = Boolean(tok.revoked_at);
                      const scopes = parseTokenScopes(tok.scopes);
                      return (
                        <tr key={id} style={{ opacity: revoked ? 0.65 : 1 }}>
                          <td>
                            <div style={{ fontWeight: 500 }}>{String(tok.name)}</div>
                            {revoked && (
                              <StatusBadge tone="err" dot={false}>
                                {translateStatus(locale, 'revoked')}
                              </StatusBadge>
                            )}
                          </td>
                          <td className="mono" style={{ fontSize: 12 }}>
                            {String(tok.token_prefix ?? '—')}
                          </td>
                          <td>
                            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                              {scopes.map((s) => (
                                <span key={s} className="badge badge-neutral mono">
                                  {s}
                                </span>
                              ))}
                            </div>
                          </td>
                          <td style={{ fontSize: 12 }}>
                            {tok.expires_at
                              ? String(tok.expires_at).slice(0, 10)
                              : t(locale, 'diagTokenNeverExpires')}
                          </td>
                          <td style={{ fontSize: 12 }}>
                            {tok.last_used_at ? formatRelativeTime(String(tok.last_used_at), locale) : '—'}
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={revoked || busyKey === `revoke:${id}`}
                              onClick={() => void revokeToken(id, String(tok.name))}
                              title={t(locale, 'diagTokenRevokeBtn')}
                              aria-label={t(locale, 'diagTokenRevokeBtn')}
                            >
                              <Trash2 size={12} />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card">
            <h2 className="card-title" style={{ marginBottom: 10 }}>
              {t(locale, 'diagAuditTitle')}
            </h2>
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
                    <tr>
                      <td colSpan={4} className="empty-state">
                        {t(locale, 'diagAuditEmpty')}
                      </td>
                    </tr>
                  ) : (
                    audits.slice(0, 12).map((a) => (
                      <tr key={String(a.id)}>
                        <td className="mono">{String(a.action)}</td>
                        <td>{String(a.actor_username ?? t(locale, 'systemActor'))}</td>
                        <td className="mono">{String(a.resource_id ?? a.resource_type)}</td>
                        <td>{formatRelativeTime(String(a.created_at), locale)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>

      <BackupRestoreModal
        open={restoreOpen}
        onClose={() => setRestoreOpen(false)}
        locale={locale}
        onRestored={load}
      />

      <IssueTokenModal
        open={issueTokenOpen}
        onClose={() => setIssueTokenOpen(false)}
        locale={locale}
        submitting={busyKey === 'issue-token'}
        onSubmit={createToken}
      />

      <TokenRevealModal
        rawToken={newToken}
        onClose={() => setNewToken(null)}
        locale={locale}
      />
    </div>
  );
}
