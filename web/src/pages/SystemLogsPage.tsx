import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, LayoutGroup, motion } from 'motion/react';
import { Download, RefreshCw, Trash2, Search, ChevronRight } from 'lucide-react';
import { apiRequest, formatRelativeTime, getCachedResponse } from '../lib/api';
import { useVisibilityPolling } from '../lib/useVisibilityPolling';
import { t, type Locale } from '../lib/i18n';
import { CURVES, DURATIONS, SPRING_INDICATOR } from '../lib/motion';
import { getSearchParam, updateSearchParams } from '../lib/router';
import {
  CopyButton,
  SpringSwitch,
  StatusBadge,
  TableSkeletonRows,
  useConfirm,
  useToast,
} from '../components/ui';
import { MetricNumber } from '../components/ui/MetricNumber';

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
  filteredCountsByLevel?: { debug: number; info: number; warn: number; error: number };
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

function levelTone(level: string): 'err' | 'warn' | 'info' | 'neutral' {
  if (level === 'error') return 'err';
  if (level === 'warn') return 'warn';
  if (level === 'info') return 'info';
  return 'neutral';
}

export function SystemLogsPage({ locale }: { locale: Locale }) {
  const initialCached = getCachedResponse<SystemLogsResponse>('/api/v1/system/logs?limit=100');
  const [items, setItems] = useState<SystemLogItem[]>(() => initialCached?.items ?? []);
  const [total, setTotal] = useState(() => initialCached?.total ?? 0);
  const [counts, setCounts] = useState(
    () => initialCached?.filteredCountsByLevel ?? initialCached?.countsByLevel ?? { debug: 0, info: 0, warn: 0, error: 0 },
  );
  const [level, setLevel] = useState(() => getSearchParam('level') ?? 'all');
  const [category, setCategory] = useState(() => getSearchParam('category') ?? 'all');
  const [searchInput, setSearchInput] = useState(() => getSearchParam('q') ?? '');
  const [query, setQuery] = useState(() => getSearchParam('q') ?? '');
  const [limit, setLimit] = useState(100);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [loading, setLoading] = useState(() => !initialCached);
  const [clearing, setClearing] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());

  const toast = useToast();
  const confirm = useConfirm();
  const activeControllerRef = useRef<AbortController | null>(null);

  const load = useCallback(
    async (externalSignal?: AbortSignal, silent = false) => {
      activeControllerRef.current?.abort();
      const controller = new AbortController();
      activeControllerRef.current = controller;

      const onExternalAbort = () => controller.abort();
      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort();
          return;
        }
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }

      if (!silent) setLoading(true);
      try {
        const params = new URLSearchParams();
        params.set('limit', String(limit));
        if (level !== 'all') params.set('level', level);
        if (category !== 'all') params.set('category', category);
        if (query.trim()) params.set('q', query.trim());
        const res = await apiRequest<SystemLogsResponse>(`/api/v1/system/logs?${params.toString()}`, {
          signal: controller.signal,
        });
        if (activeControllerRef.current !== controller || controller.signal.aborted) return;
        setItems(res.items);
        setTotal(res.total);
        setCounts(res.filteredCountsByLevel ?? res.countsByLevel);
      } catch (err) {
        if (activeControllerRef.current !== controller || controller.signal.aborted || isAbortError(err)) return;
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        externalSignal?.removeEventListener('abort', onExternalAbort);
        if (activeControllerRef.current === controller) {
          activeControllerRef.current = null;
          setLoading(false);
        }
      }
    },
    [level, category, query, limit, toast],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const onRefresh = () => void load(undefined, false);
    window.addEventListener('flymonitor:refresh', onRefresh);
    return () => {
      window.removeEventListener('flymonitor:refresh', onRefresh);
      controller.abort();
      activeControllerRef.current?.abort();
      activeControllerRef.current = null;
    };
  }, [load]);

  useVisibilityPolling(
    (signal) => load(signal, true),
    5000,
    autoRefresh,
  );

  const applyLevel = (next: string) => {
    setLevel(next);
    setLimit(100);
    updateSearchParams({ level: next === 'all' ? null : next }, true);
  };

  const applyCategory = (next: string) => {
    setCategory(next);
    setLimit(100);
    updateSearchParams({ category: next === 'all' ? null : next }, true);
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setQuery(searchInput);
    setLimit(100);
    updateSearchParams({ q: searchInput.trim() || null }, true);
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleClear = async () => {
    if (clearing) return;
    await confirm({
      tone: 'danger',
      title: t(locale, 'logsClearBtn'),
      description: t(locale, 'logsClearConfirm'),
      details: [{ label: t(locale, 'logsTitle'), value: String(total), mono: true }],
      confirmText: t(locale, 'logsClearBtn'),
      cancelText: t(locale, 'cancel'),
      onConfirm: async () => {
        setClearing(true);
        try {
          const res = await apiRequest<{ deleted: number }>('/api/v1/system/logs', { method: 'DELETE' });
          toast.success(t(locale, 'logsClearedMsg', { count: res.deleted }));
          await load();
        } finally {
          setClearing(false);
        }
      },
    });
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
        <h1 className="page-title">{t(locale, 'logsTitle')}</h1>
        <div className="page-actions">
          <SpringSwitch
            size="sm"
            checked={autoRefresh}
            onChange={setAutoRefresh}
            label={t(locale, 'logsAutoRefresh')}
          />
          <button type="button" className="btn" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'icon-spin' : ''} /> {t(locale, 'refresh')}
          </button>
          <button type="button" className="btn" onClick={handleExport} disabled={items.length === 0}>
            <Download size={14} /> {t(locale, 'logsExportBtn')}
          </button>
          <button type="button" className="btn btn-danger" onClick={() => void handleClear()} disabled={clearing || total === 0}>
            <Trash2 size={14} /> {t(locale, 'logsClearBtn')}
          </button>
        </div>
      </div>

      <form className="card" style={{ marginBottom: 16, padding: '12px 14px' }} onSubmit={handleSearchSubmit}>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <LayoutGroup id="log-level-filter">
            <div className="segmented-filters" role="group" aria-label={t(locale, 'logsColLevel')}>
              {(
                [
                  { key: 'all', label: t(locale, 'logsLevelAll'), count: counts.error + counts.warn + counts.info + counts.debug, dotColor: undefined },
                  { key: 'error', label: t(locale, 'logsLevelError'), count: counts.error, dotColor: counts.error > 0 ? 'var(--status-err)' : undefined },
                  { key: 'warn', label: t(locale, 'logsLevelWarn'), count: counts.warn, dotColor: counts.warn > 0 ? 'var(--status-warn)' : undefined },
                  { key: 'info', label: t(locale, 'logsLevelInfo'), count: counts.info, dotColor: undefined },
                  { key: 'debug', label: t(locale, 'logsLevelDebug'), count: counts.debug, dotColor: undefined },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`segmented-btn ${level === opt.key ? 'active' : ''}`}
                  aria-pressed={level === opt.key}
                  onClick={() => applyLevel(opt.key)}
                >
                  {level === opt.key && (
                    <motion.span
                      layoutId="log-level-pill"
                      className="segmented-active-pill"
                      transition={SPRING_INDICATOR}
                      aria-hidden="true"
                    />
                  )}
                  {opt.dotColor && <span className="status-dot" style={{ color: opt.dotColor }} aria-hidden="true" />}
                  <span>{opt.label}</span>
                  <span className="segmented-count mono">
                    <MetricNumber value={opt.count} />
                  </span>
                </button>
              ))}
            </div>
          </LayoutGroup>

          <select
            className="select"
            style={{ width: 'auto', minWidth: 140 }}
            value={category}
            onChange={(e) => applyCategory(e.target.value)}
            aria-label={t(locale, 'logsColCategory')}
          >
            <option value="all">{t(locale, 'logsCategoryAll')}</option>
            <option value="sync">{t(locale, 'logsCategorySync')}</option>
            <option value="billing">{t(locale, 'logsCategoryBilling')}</option>
            <option value="account">{t(locale, 'logsCategoryAccount')}</option>
            <option value="jobs">{t(locale, 'logsCategoryJobs')}</option>
            <option value="api">{t(locale, 'logsCategoryApi')}</option>
            <option value="deploy">{t(locale, 'logsCategoryDeploy')}</option>
            <option value="system">{t(locale, 'logsCategorySystem')}</option>
          </select>

          <div style={{ display: 'flex', gap: 6, flex: 1, minWidth: 200 }}>
            <input
              className="input"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={t(locale, 'logsSearchPlaceholder')}
            />
            <button className="btn btn-primary" type="submit" style={{ whiteSpace: 'nowrap' }} aria-label={t(locale, 'logsSearchPlaceholder')}>
              <Search size={14} />
            </button>
          </div>

          <span
            className="mono"
            style={{ fontSize: 12, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}
            title={t(locale, 'logsTotalMeta', { shown: items.length, total })}
            aria-label={t(locale, 'logsTotalMeta', { shown: items.length, total })}
          >
            {items.length} / {total}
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
            {loading && items.length === 0 ? (
              <TableSkeletonRows cols={6} rows={5} />
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={6} className="empty-state">
                  {t(locale, 'logsEmpty')}
                </td>
              </tr>
            ) : (
              items.map((log) => {
                const hasDetails = log.details && Object.keys(log.details).length > 0;
                const isExpanded = expandedIds.has(log.id);
                const targetParts = [log.orgSlug, log.appName, log.accountId].filter(Boolean);
                const detailsText = hasDetails ? JSON.stringify(log.details, null, 2) : '';
                return (
                  <React.Fragment key={log.id}>
                    <tr
                      style={{ cursor: hasDetails ? 'pointer' : undefined }}
                      onClick={() => hasDetails && toggleExpand(log.id)}
                    >
                      <td style={{ color: 'var(--text-muted)' }}>
                        {hasDetails ? (
                          <motion.span
                            animate={{ rotate: isExpanded ? 90 : 0 }}
                            transition={{ duration: 0.16, ease: CURVES.outQuart }}
                            style={{ display: 'inline-flex', alignItems: 'center' }}
                          >
                            <ChevronRight size={14} />
                          </motion.span>
                        ) : null}
                      </td>
                      <td style={{ whiteSpace: 'nowrap', fontSize: 12 }} title={log.createdAt}>
                        <div>{formatRelativeTime(log.createdAt, locale)}</div>
                        <div className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                          {log.createdAt.replace('T', ' ').slice(0, 19)}
                        </div>
                      </td>
                      <td>
                        <StatusBadge tone={levelTone(log.level)} mono>
                          {log.level.toUpperCase()}
                        </StatusBadge>
                      </td>
                      <td>
                        <span className="badge badge-neutral mono">{log.category}</span>
                      </td>
                      <td className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                        {targetParts.length > 0 ? targetParts.join(' / ') : '—'}
                      </td>
                      <td style={{ fontSize: 13, wordBreak: 'break-word' }}>{log.message}</td>
                    </tr>
                    <AnimatePresence initial={false}>
                      {isExpanded && hasDetails && (
                        <tr>
                          <td colSpan={6} style={{ background: 'var(--bg-elevated)', padding: 0 }}>
                            <motion.div
                              initial={{ opacity: 0, height: 0 }}
                              animate={{ opacity: 1, height: 'auto' }}
                              exit={{ opacity: 0, height: 0 }}
                              transition={{ duration: DURATIONS.enter, ease: CURVES.outQuart }}
                              style={{ overflow: 'hidden' }}
                            >
                              <div style={{ padding: '10px 14px' }}>
                                <div
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    marginBottom: 6,
                                  }}
                                >
                                  <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)' }}>
                                    {t(locale, 'logsDetailsLabel')}
                                  </span>
                                  <CopyButton
                                    value={detailsText}
                                    label={t(locale, 'copy')}
                                    copiedLabel={t(locale, 'copied')}
                                    toastMessage={t(locale, 'copyDone')}
                                  />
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
                                  {detailsText}
                                </pre>
                              </div>
                            </motion.div>
                          </td>
                        </tr>
                      )}
                    </AnimatePresence>
                  </React.Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {items.length < total && (
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: 14 }}>
          <button
            type="button"
            className="btn"
            onClick={() => setLimit((prev) => Math.min(500, prev + 100))}
            disabled={loading}
          >
            {t(locale, 'logsLoadMoreBtn')}
          </button>
        </div>
      )}
    </div>
  );
}
