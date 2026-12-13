import React, { useCallback, useEffect, useState } from 'react';
import { Download, RefreshCw, Trash2, Search, ChevronDown, ChevronRight } from 'lucide-react';
import { apiRequest, formatRelativeTime, getCachedResponse } from '../lib/api';
import { t, type Locale } from '../lib/i18n';

interface SystemLogItem {
  id: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  category: string;
  message: string;
  accountId: string | null;
  orgSlug: string | null;
  appName: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

interface SystemLogsResponse {
  items: SystemLogItem[];
  total: number;
  limit: number;
  offset: number;
  countsByLevel: { debug: number; info: number; warn: number; error: number };
}

function levelBadgeClass(level: string): string {
  if (level === 'error') return 'badge-err';
  if (level === 'warn') return 'badge-warn';
  if (level === 'info') return 'badge-info';
  return 'badge-neutral';
}

export function SystemLogsPage({ locale }: { locale: Locale }) {
  const initialCached = getCachedResponse<SystemLogsResponse>('/api/v1/system/logs?limit=100');
  const [items, setItems] = useState<SystemLogItem[]>(() => initialCached?.items ?? []);
  const [total, setTotal] = useState(() => initialCached?.total ?? 0);
  const [counts, setCounts] = useState(() => initialCached?.countsByLevel ?? { debug: 0, info: 0, warn: 0, error: 0 });
  const [level, setLevel] = useState('all');
  const [category, setCategory] = useState('all');
  const [searchInput, setSearchInput] = useState('');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(100);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [loading, setLoading] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'info' | 'err'; text: string } | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      params.set('limit', String(limit));
      if (level !== 'all') params.set('level', level);
      if (category !== 'all') params.set('category', category);
      if (query.trim()) params.set('q', query.trim());
      const res = await apiRequest<SystemLogsResponse>(`/api/v1/system/logs?${params.toString()}`, { signal });
      setItems(res.items);
      setTotal(res.total);
      setCounts(res.countsByLevel);
    } catch (err) {
      if ((err instanceof DOMException || err instanceof Error) && err.name === 'AbortError') return;
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  }, [level, category, query, limit]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      void load();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, load]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setQuery(searchInput);
  };

  const handleClear = async () => {
    if (!window.confirm(t(locale, 'logsClearConfirm'))) return;
    setFeedback(null);
    try {
      const res = await apiRequest<{ deleted: number }>('/api/v1/system/logs', { method: 'DELETE' });
      setFeedback({ type: 'info', text: t(locale, 'logsClearedMsg', { count: res.deleted }) });
      await load();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleExport = () => {
    const blob = new Blob([JSON.stringify(items, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `fly-monitor-system-logs-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(locale, 'logsTitle')}</h1>
          <p className="page-subtitle">{t(locale, 'logsSubtitle')}</p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
            {t(locale, 'logsAutoRefresh')}
          </label>
          <button className="btn" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} /> {t(locale, 'refresh')}
          </button>
          <button className="btn" onClick={handleExport} disabled={items.length === 0}>
            <Download size={14} /> {t(locale, 'logsExportBtn')}
          </button>
          <button className="btn btn-danger" onClick={handleClear}>
            <Trash2 size={14} /> {t(locale, 'logsClearBtn')}
          </button>
        </div>
      </div>

      {feedback && (
        <div className={`alert-banner ${feedback.type === 'err' ? 'alert-err' : 'alert-info'}`}>
          <span>{feedback.text}</span>
        </div>
      )}

      <div className="kpi-grid" style={{ marginBottom: 16 }}>
        <button
          type="button"
          className="card"
          style={{ textAlign: 'left', cursor: 'pointer', borderColor: level === 'error' ? 'var(--status-err)' : undefined }}
          onClick={() => setLevel((v) => (v === 'error' ? 'all' : 'error'))}
        >
          <div className="kpi-label">{t(locale, 'logsLevelError')}</div>
          <div className="kpi-value mono" style={{ color: counts.error > 0 ? 'var(--status-err)' : undefined }}>
            {counts.error}
          </div>
        </button>
        <button
          type="button"
          className="card"
          style={{ textAlign: 'left', cursor: 'pointer', borderColor: level === 'warn' ? 'var(--status-warn)' : undefined }}
          onClick={() => setLevel((v) => (v === 'warn' ? 'all' : 'warn'))}
        >
          <div className="kpi-label">{t(locale, 'logsLevelWarn')}</div>
          <div className="kpi-value mono" style={{ color: counts.warn > 0 ? 'var(--status-warn)' : undefined }}>
            {counts.warn}
          </div>
        </button>
        <button
          type="button"
          className="card"
          style={{ textAlign: 'left', cursor: 'pointer', borderColor: level === 'info' ? 'var(--accent)' : undefined }}
          onClick={() => setLevel((v) => (v === 'info' ? 'all' : 'info'))}
        >
          <div className="kpi-label">{t(locale, 'logsLevelInfo')}</div>
          <div className="kpi-value mono">{counts.info}</div>
        </button>
        <button
          type="button"
          className="card"
          style={{ textAlign: 'left', cursor: 'pointer', borderColor: level === 'debug' ? 'var(--accent)' : undefined }}
          onClick={() => setLevel((v) => (v === 'debug' ? 'all' : 'debug'))}
        >
          <div className="kpi-label">{t(locale, 'logsLevelDebug')}</div>
          <div className="kpi-value mono">{counts.debug}</div>
        </button>
      </div>

      <form className="card" style={{ marginBottom: 16 }} onSubmit={handleSearchSubmit}>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <select className="select" style={{ width: 'auto', minWidth: 140 }} value={level} onChange={(e) => setLevel(e.target.value)}>
            <option value="all">{t(locale, 'logsLevelAll')}</option>
            <option value="error">{t(locale, 'logsLevelError')}</option>
            <option value="warn">{t(locale, 'logsLevelWarn')}</option>
            <option value="info">{t(locale, 'logsLevelInfo')}</option>
            <option value="debug">{t(locale, 'logsLevelDebug')}</option>
          </select>

          <select className="select" style={{ width: 'auto', minWidth: 150 }} value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="all">{t(locale, 'logsCategoryAll')}</option>
            <option value="sync">{t(locale, 'logsCategorySync')}</option>
            <option value="billing">{t(locale, 'logsCategoryBilling')}</option>
            <option value="account">{t(locale, 'logsCategoryAccount')}</option>
            <option value="jobs">{t(locale, 'logsCategoryJobs')}</option>
            <option value="api">{t(locale, 'logsCategoryApi')}</option>
            <option value="deploy">{t(locale, 'logsCategoryDeploy')}</option>
            <option value="system">{t(locale, 'logsCategorySystem')}</option>
          </select>

          <div style={{ display: 'flex', gap: 6, flex: 1, minWidth: 220 }}>
            <input
              className="input"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={t(locale, 'logsSearchPlaceholder')}
            />
            <button className="btn btn-primary" type="submit" style={{ whiteSpace: 'nowrap' }}>
              <Search size={14} />
            </button>
          </div>

          <span style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
            {t(locale, 'logsTotalMeta', { shown: items.length, total })}
          </span>
        </div>
      </form>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th style={{ width: 28 }} />
              <th>{t(locale, 'logsColTime')}</th>
              <th>{t(locale, 'logsColLevel')}</th>
              <th>{t(locale, 'logsColCategory')}</th>
              <th>{t(locale, 'logsColTarget')}</th>
              <th>{t(locale, 'logsColMessage')}</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr>
                <td colSpan={6} className="empty-state">
                  {t(locale, 'logsEmpty')}
                </td>
              </tr>
            ) : (
              items.map((log) => {
                const hasDetails = log.details && Object.keys(log.details).length > 0;
                const isExpanded = expandedId === log.id;
                const targetParts = [log.orgSlug, log.appName, log.accountId].filter(Boolean);
                return (
                  <React.Fragment key={log.id}>
                    <tr
                      style={{ cursor: hasDetails ? 'pointer' : undefined }}
                      onClick={() => hasDetails && setExpandedId((prev) => (prev === log.id ? null : log.id))}
                    >
                      <td style={{ color: 'var(--text-muted)' }}>
                        {hasDetails ? (isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />) : null}
                      </td>
                      <td style={{ whiteSpace: 'nowrap', fontSize: 12 }} title={log.createdAt}>
                        <div>{formatRelativeTime(log.createdAt, locale)}</div>
                        <div className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                          {log.createdAt.replace('T', ' ').slice(0, 19)}
                        </div>
                      </td>
                      <td>
                        <span className={`badge ${levelBadgeClass(log.level)} mono`}>
                          {log.level.toUpperCase()}
                        </span>
                      </td>
                      <td>
                        <span className="badge badge-neutral mono">{log.category}</span>
                      </td>
                      <td className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                        {targetParts.length > 0 ? targetParts.join(' / ') : '—'}
                      </td>
                      <td style={{ fontSize: 13, wordBreak: 'break-word' }}>{log.message}</td>
                    </tr>
                    {isExpanded && hasDetails && (
                      <tr>
                        <td colSpan={6} style={{ background: 'var(--bg-subtle, rgba(127,127,127,0.06))', padding: '10px 14px' }}>
                          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 6 }}>
                            {t(locale, 'logsDetailsLabel')}
                          </div>
                          <pre
                            className="mono"
                            style={{
                              margin: 0,
                              fontSize: 12,
                              whiteSpace: 'pre-wrap',
                              wordBreak: 'break-all',
                              maxHeight: 260,
                              overflow: 'auto',
                            }}
                          >
                            {JSON.stringify(log.details, null, 2)}
                          </pre>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {items.length < total && (
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: 14 }}>
          <button className="btn" onClick={() => setLimit((prev) => Math.min(500, prev + 100))}>
            {t(locale, 'logsLoadMoreBtn')}
          </button>
        </div>
      )}
    </div>
  );
}
