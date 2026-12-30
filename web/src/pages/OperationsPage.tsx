import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LayoutGroup, motion } from 'motion/react';
import { Play, Plus, Bell, Trash2, RefreshCw, Send, Pencil } from 'lucide-react';
import { apiRequest, fetchAllApps, formatRelativeTime, getCachedAppsList, getCachedResponse } from '../lib/api';
import { t, translateChannelType, translateRuleType, translateStatus, type Locale } from '../lib/i18n';
import { SPRING_INDICATOR } from '../lib/motion';
import { shortenDigestsInText } from '../components/apps/types';
import { getSearchParam, updateSearchParams } from '../lib/router';
import {
  SpringSwitch,
  StatefulButton,
  StatusBadge,
  TableSkeletonRows,
  useConfirm,
  useToast,
} from '../components/ui';
import { AddChannelModal, QuickTelegramModal } from '../components/operations/ChannelModals';
import { RuleFormModal, type RuleFormValues } from '../components/operations/RuleFormModal';
import {
  outcomeTone,
  shortDigest,
  type ImageCheckConfigView,
  type ImageCheckItemSummary,
  type ImageCheckLastSummary,
  type NotificationLogItem,
} from '../components/operations/types';

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

export function OperationsPage({ locale }: { locale: Locale }) {
  const [jobs, setJobs] = useState<Array<Record<string, unknown>>>(
    () => getCachedResponse<{ items: Array<Record<string, unknown>> }>('/api/v1/jobs')?.items ?? [],
  );
  const [rules, setRules] = useState<Array<Record<string, unknown>>>(
    () => getCachedResponse<{ items: Array<Record<string, unknown>> }>('/api/v1/automation/rules')?.items ?? [],
  );
  const [channels, setChannels] = useState<Array<Record<string, unknown>>>(
    () => getCachedResponse<{ items: Array<Record<string, unknown>> }>('/api/v1/notifications/channels')?.items ?? [],
  );
  const [notifyLogs, setNotifyLogs] = useState<NotificationLogItem[]>(
    () => getCachedResponse<{ items: NotificationLogItem[] }>('/api/v1/notifications/logs')?.items ?? [],
  );
  const [apps, setApps] = useState<Array<{ app_name: string; current_image?: string | null }>>(
    () => getCachedAppsList<{ app_name: string; current_image?: string | null }>(),
  );
  const [appsTruncation, setAppsTruncation] = useState<{ loaded: number; total: number } | null>(null);
  const [initialLoading, setInitialLoading] = useState(
    () => !getCachedResponse('/api/v1/automation/rules'),
  );
  const initialTab = getSearchParam('tab');
  const [tab, setTab] = useState<'jobs' | 'rules' | 'notifications'>(
    initialTab === 'jobs' || initialTab === 'notifications' ? initialTab : 'rules',
  );

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<Record<string, unknown> | null>(null);
  const [channelModalOpen, setChannelModalOpen] = useState(false);
  const [quickTgOpen, setQuickTgOpen] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const toast = useToast();
  const confirm = useConfirm();

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const [j, r, c, nl, a] = await Promise.all([
        apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/jobs', { signal: controller.signal }),
        apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/automation/rules', { signal: controller.signal }),
        apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/notifications/channels', { signal: controller.signal }),
        apiRequest<{ items: NotificationLogItem[] }>('/api/v1/notifications/logs', { signal: controller.signal }).catch(() => ({ items: [] })),
        fetchAllApps<{ app_name: string; current_image?: string | null }>({ signal: controller.signal }).catch(() => ({ items: [], total: 0, truncated: false })),
      ]);
      setJobs(j.items);
      setRules(r.items);
      setChannels(c.items);
      setNotifyLogs(nl.items ?? []);
      setApps(a.items ?? []);
      setAppsTruncation(a.truncated ? { loaded: a.items.length, total: a.total } : null);
    } catch (err) {
      if (isAbortError(err)) return;
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setInitialLoading(false);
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

  const switchTab = (next: 'jobs' | 'rules' | 'notifications') => {
    setTab(next);
    updateSearchParams({ tab: next }, true);
  };

  const telegramChannels = useMemo(
    () => channels.filter((c) => String(c.channel_type) === 'telegram' && Boolean(c.enabled)),
    [channels],
  );

  const recentImageChecks = useMemo(() => {
    const out: Array<{ ruleName: string; checkedAt: string | null; item: ImageCheckItemSummary }> = [];
    for (const r of rules) {
      if (String(r.rule_type) !== 'auto_image_update') continue;
      const summary = r.lastResultSummary as ImageCheckLastSummary | null | undefined;
      if (!summary?.items || !Array.isArray(summary.items)) continue;
      for (const item of summary.items) {
        out.push({
          ruleName: String(r.name),
          checkedAt: (summary.checkedAt ?? r.last_run_at) as string | null,
          item,
        });
      }
    }
    return out;
  }, [rules]);

  const runBatch = async () => {
    if (busyKey) return;
    setBusyKey('run-batch');
    try {
      const res = await apiRequest<{ processed?: number; enqueued?: number; recovered?: number }>('/api/v1/jobs/run', {
        method: 'POST',
      });
      toast.success(
        t(locale, 'opsJobBatchResult', {
          processed: res.processed ?? 0,
          enqueued: res.enqueued ?? 0,
          recovered: res.recovered ?? 0,
        }),
      );
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const saveRule = async (vals: RuleFormValues) => {
    if (busyKey) return;
    setBusyKey('save-rule');
    try {
      const appNames = vals.imgTargetApps
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const payload =
        vals.ruleType === 'auto_image_update'
          ? {
              name: vals.name.trim(),
              ruleType: 'auto_image_update',
              enabled: true,
              scopeType: vals.imgScopeType,
              scopeId: vals.imgScopeType === 'app' ? appNames[0] ?? null : null,
              cooldownSec: Number(vals.imgCooldownSec) || 3600,
              dryRun: false,
              condition: {
                intervalSec: Number(vals.imgIntervalSec) || 3600,
                appNames: vals.imgScopeType === 'app' ? appNames : [],
              },
              action: {
                mode: vals.imgMode,
                channelIds: vals.imgChannelIds,
                notifyOnUpdate: true,
              },
            }
          : {
              name: vals.name.trim(),
              ruleType: vals.ruleType,
              cronExpr: vals.cronExpr.trim(),
              dryRun: true,
            };

      if (vals.id) {
        await apiRequest(`/api/v1/automation/rules/${encodeURIComponent(vals.id)}`, {
          method: 'PATCH',
          body: payload,
        });
        toast.success(t(locale, 'opsRuleUpdatedMsg', { name: vals.name.trim() }));
      } else {
        await apiRequest('/api/v1/automation/rules', {
          method: 'POST',
          body: payload,
        });
        toast.success(t(locale, 'opsRuleCreatedMsg', { name: vals.name.trim() }));
      }
      setRuleModalOpen(false);
      setEditingRule(null);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const toggleRuleEnabled = async (id: string, currentlyEnabled: boolean) => {
    const key = `toggle:${id}`;
    if (busyKey) return;
    setBusyKey(key);
    try {
      await apiRequest(`/api/v1/automation/rules/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { enabled: !currentlyEnabled },
      });
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const runRuleNow = async (id: string) => {
    if (busyKey) return;
    setBusyKey(`run-rule:${id}`);
    try {
      const res = await apiRequest<ImageCheckLastSummary & { skipped?: boolean; reason?: string }>(
        `/api/v1/automation/rules/${encodeURIComponent(id)}/run`,
        { method: 'POST' },
      );
      if (res.skipped) {
        toast.warn(String(res.reason ?? 'Skipped'));
      } else {
        const failed = (res.failedCount ?? 0) + (res.notificationFailedCount ?? 0);
        const text = t(locale, 'opsImgRunResult', {
          checked: res.checkedCount ?? 0,
          updates: res.updatesFound ?? 0,
          updated: res.updatedCount ?? 0,
          notified: res.notifiedCount ?? 0,
          failed,
        });
        if (failed > 0) toast.error(text);
        else toast.success(text);
      }
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const deleteRule = async (id: string, name: string) => {
    if (busyKey) return;
    await confirm({
      tone: 'danger',
      title: t(locale, 'delete'),
      description: t(locale, 'opsDeleteRuleConfirm', { name }),
      confirmText: t(locale, 'delete'),
      cancelText: t(locale, 'cancel'),
      onConfirm: async () => {
        setBusyKey(`del-rule:${id}`);
        try {
          await apiRequest(`/api/v1/automation/rules/${encodeURIComponent(id)}`, { method: 'DELETE' });
          toast.success(t(locale, 'delete'));
          await load();
        } finally {
          setBusyKey(null);
        }
      },
    });
  };

  const addChannel = async (payload: {
    name: string;
    channelType: 'webhook' | 'telegram' | 'discord' | 'wecom' | 'in_app';
    config: Record<string, string>;
  }) => {
    if (busyKey) return;
    setBusyKey('add-channel');
    try {
      await apiRequest('/api/v1/notifications/channels', {
        method: 'POST',
        body: payload,
      });
      toast.success(t(locale, 'opsChannelCreatedMsg', { name: payload.name }));
      setChannelModalOpen(false);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const saveQuickTelegram = async (payload: { name: string; botToken: string; chatId: string }) => {
    if (busyKey) return;
    setBusyKey('quick-tg');
    try {
      await apiRequest<{ id: string }>('/api/v1/notifications/channels', {
        method: 'POST',
        body: {
          name: payload.name,
          channelType: 'telegram',
          config: { botToken: payload.botToken, chatId: payload.chatId },
        },
      });
      toast.success(t(locale, 'opsChannelCreatedMsg', { name: payload.name }));
      setQuickTgOpen(false);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const deleteChannel = async (id: string, name: string) => {
    if (busyKey) return;
    await confirm({
      tone: 'danger',
      title: t(locale, 'delete'),
      description: t(locale, 'opsDeleteChannelConfirm', { name }),
      confirmText: t(locale, 'delete'),
      cancelText: t(locale, 'cancel'),
      onConfirm: async () => {
        setBusyKey(`del-ch:${id}`);
        try {
          await apiRequest(`/api/v1/notifications/channels/${encodeURIComponent(id)}`, { method: 'DELETE' });
          toast.success(t(locale, 'delete'));
          await load();
        } finally {
          setBusyKey(null);
        }
      },
    });
  };

  const testNotify = async (channelId?: string) => {
    const key = channelId ? `test-ch:${channelId}` : 'test-notify';
    if (busyKey) return;
    setBusyKey(key);
    try {
      const res = await apiRequest<{ sent: number; suppressed: number; failed: number }>(
        '/api/v1/notifications/test',
        {
          method: 'POST',
          body: channelId ? { channelId } : {},
          invalidate: ['/api/v1/notifications'],
        },
      );
      const text = t(locale, 'opsTestNotifyResult', {
        sent: res.sent ?? 0,
        suppressed: res.suppressed ?? 0,
        failed: res.failed ?? 0,
      });
      if (res.failed > 0) toast.error(text);
      else toast.success(text);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div>
      <div className="page-header">
        <h1 className="page-title">{t(locale, 'opsTitle')}</h1>
        <div className="page-actions">
          {tab === 'rules' && telegramChannels.length === 0 && (
            <button type="button" className="btn" onClick={() => setQuickTgOpen(true)}>
              <Plus size={14} /> {t(locale, 'opsQuickTgOpenBtn')}
            </button>
          )}
          <button
            type="button"
            className="btn"
            onClick={() => void testNotify()}
            disabled={busyKey === 'test-notify'}
          >
            <Bell size={14} /> {t(locale, 'opsTestNotifyBtn')}
          </button>
          <StatefulButton
            className="btn"
            onClick={() => void runBatch()}
            loading={busyKey === 'run-batch'}
            idleIcon={<Play size={14} />}
            loadingIcon={<Play size={14} className="icon-spin" />}
          >
            {t(locale, 'opsRunBatchBtn')}
          </StatefulButton>
          {tab === 'rules' && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setEditingRule(null);
                setRuleModalOpen(true);
              }}
            >
              <Plus size={14} /> {t(locale, 'opsAddRuleBtn')}
            </button>
          )}
          {tab === 'notifications' && (
            <button type="button" className="btn btn-primary" onClick={() => setChannelModalOpen(true)}>
              <Plus size={14} /> {t(locale, 'opsAddChannelBtn')}
            </button>
          )}
        </div>
      </div>

      {appsTruncation && tab === 'rules' && (
        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 10 }}>
          {t(locale, 'appsListTruncatedNotice', appsTruncation)}
        </div>
      )}

      <LayoutGroup id="ops-tabs">
        <div className="tabs">
          <button
            type="button"
            className={`tab-btn ${tab === 'jobs' ? 'active' : ''}`}
            aria-pressed={tab === 'jobs'}
            onClick={() => switchTab('jobs')}
          >
            <span>{t(locale, 'opsTabJobs', { count: jobs.length })}</span>
            {tab === 'jobs' && (
              <motion.span
                layoutId="ops-tab-indicator"
                className="tab-active-indicator"
                transition={SPRING_INDICATOR}
                aria-hidden="true"
              />
            )}
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'rules' ? 'active' : ''}`}
            aria-pressed={tab === 'rules'}
            onClick={() => switchTab('rules')}
          >
            <span>{t(locale, 'opsTabRules', { count: rules.length })}</span>
            {tab === 'rules' && (
              <motion.span
                layoutId="ops-tab-indicator"
                className="tab-active-indicator"
                transition={SPRING_INDICATOR}
                aria-hidden="true"
              />
            )}
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'notifications' ? 'active' : ''}`}
            aria-pressed={tab === 'notifications'}
            onClick={() => switchTab('notifications')}
          >
            <span>{t(locale, 'opsTabChannels', { count: channels.length })}</span>
            {tab === 'notifications' && (
              <motion.span
                layoutId="ops-tab-indicator"
                className="tab-active-indicator"
                transition={SPRING_INDICATOR}
                aria-hidden="true"
              />
            )}
          </button>
        </div>
      </LayoutGroup>

      {tab === 'jobs' && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t(locale, 'opsColJobId')}</th>
                <th>{t(locale, 'type')}</th>
                <th>{t(locale, 'opsColScope')}</th>
                <th>{t(locale, 'status')}</th>
                <th>{t(locale, 'opsColAttempts')}</th>
                <th>{t(locale, 'opsColUpdated')}</th>
              </tr>
            </thead>
            <tbody>
              {initialLoading && jobs.length === 0 ? (
                <TableSkeletonRows cols={6} rows={4} />
              ) : jobs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="empty-state">
                    {t(locale, 'opsJobsEmpty')}
                  </td>
                </tr>
              ) : (
                jobs.map((j) => {
                  const st = String(j.status);
                  const tone =
                    st === 'succeeded' ? 'ok' : st === 'failed' || st === 'expired' ? 'err' : 'info';
                  return (
                    <tr key={String(j.id)}>
                      <td className="mono">{String(j.id)}</td>
                      <td className="mono">{String(j.job_type)}</td>
                      <td className="mono">{String(j.scope_key ?? '—')}</td>
                      <td>
                        <StatusBadge tone={tone} pulse={st === 'running'}>
                          {translateStatus(locale, st)}
                        </StatusBadge>
                      </td>
                      <td className="num">
                        {String(j.attempts)} / {String(j.max_attempts)}
                      </td>
                      <td>{formatRelativeTime(String(j.updated_at), locale)}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'rules' && (
        <div>
          <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '0 0 12px' }}>
            {t(locale, 'opsRulesEngineNote')}
          </p>
          <div className="table-wrap" style={{ marginBottom: 16 }}>
            <table>
              <thead>
                <tr>
                  <th>{t(locale, 'name')}</th>
                  <th>{t(locale, 'type')}</th>
                  <th>{t(locale, 'opsColMode')}</th>
                  <th>{t(locale, 'opsColTarget')}</th>
                  <th>{t(locale, 'opsColLastCheck')}</th>
                  <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
                </tr>
              </thead>
              <tbody>
                {initialLoading && rules.length === 0 ? (
                  <TableSkeletonRows cols={6} rows={3} />
                ) : rules.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="empty-state">
                      {t(locale, 'opsRulesEmpty')}
                    </td>
                  </tr>
                ) : (
                  rules.map((r) => {
                    const id = String(r.id);
                    const isImageCheck = String(r.rule_type) === 'auto_image_update';
                    const cfg = r.imageCheckConfig as ImageCheckConfigView | undefined;
                    const summary = r.lastResultSummary as ImageCheckLastSummary | null | undefined;
                    const enabled = Boolean(r.enabled);
                    const runningThis = busyKey === `run-rule:${id}`;
                    return (
                      <tr key={id}>
                        <td style={{ fontWeight: 500 }}>
                          <div>{String(r.name)}</div>
                          <div style={{ marginTop: 4 }}>
                            <StatusBadge tone={enabled ? 'ok' : 'neutral'}>
                              {enabled ? t(locale, 'opsImgStatusEnabled') : t(locale, 'opsImgStatusDisabled')}
                            </StatusBadge>
                          </div>
                        </td>
                        <td>{translateRuleType(locale, String(r.rule_type))}</td>
                        <td>
                          {isImageCheck && cfg ? (
                            <span className={`badge ${cfg.mode === 'auto_update' ? 'badge-warn' : 'badge-info'}`}>
                              {cfg.mode === 'auto_update' ? t(locale, 'opsImgModeAutoUpdate') : t(locale, 'opsImgModeNotifyOnly')}
                            </span>
                          ) : (
                            <span className="badge badge-neutral">
                              {r.dry_run ? t(locale, 'opsModeDryRun') : t(locale, 'opsModeActive')}
                            </span>
                          )}
                        </td>
                        <td style={{ fontSize: 12 }}>
                          {isImageCheck && cfg ? (
                            <div>
                              <div className="mono">
                                {cfg.scopeType === 'all' ? t(locale, 'opsImgScopeAll') : cfg.appNames.join(', ')}
                              </div>
                              <div style={{ color: 'var(--text-muted)' }}>
                                {Math.round(cfg.intervalSec / 60)}m · cooldown {cfg.cooldownSec}s
                              </div>
                            </div>
                          ) : (
                            <span className="mono">{String(r.cron_expr)}</span>
                          )}
                        </td>
                        <td style={{ fontSize: 12 }}>
                          {r.last_run_at ? (
                            <div>
                              <div>{formatRelativeTime(String(r.last_run_at), locale)}</div>
                              {summary && (
                                <div style={{ color: 'var(--text-secondary)' }}>
                                  {t(locale, 'opsLastCheckSummary', {
                                    checked: summary.checkedCount ?? 0,
                                    updates: summary.updatesFound ?? 0,
                                    updated: summary.updatedCount ?? 0,
                                  })}
                                </div>
                              )}
                              {summary && (summary.notificationFailedCount ?? 0) > 0 && (
                                <div style={{ color: 'var(--status-err)' }}>
                                  {t(locale, 'opsLastCheckNotifyErr', { count: summary.notificationFailedCount ?? 0 })}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span style={{ color: 'var(--text-muted)' }}>{t(locale, 'opsLastCheckNever')}</span>
                          )}
                        </td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <div style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
                            <SpringSwitch
                              size="sm"
                              checked={enabled}
                              disabled={busyKey === `toggle:${id}`}
                              onChange={() => void toggleRuleEnabled(id, enabled)}
                              ariaLabel={t(locale, 'opsRuleToggleAria', { name: String(r.name) })}
                              title={enabled ? t(locale, 'opsImgDisableBtn') : t(locale, 'opsImgEnableBtn')}
                            />
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => {
                                setEditingRule(r);
                                setRuleModalOpen(true);
                              }}
                              title={t(locale, 'edit')}
                              aria-label={t(locale, 'edit')}
                            >
                              <Pencil size={12} />
                            </button>
                            {isImageCheck && (
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                disabled={!enabled || runningThis}
                                onClick={() => void runRuleNow(id)}
                              >
                                <RefreshCw size={12} className={runningThis ? 'icon-spin' : ''} /> {t(locale, 'opsImgRunNowBtn')}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={busyKey === `del-rule:${id}`}
                              onClick={() => void deleteRule(id, String(r.name))}
                              title={t(locale, 'delete')}
                              aria-label={t(locale, 'delete')}
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <div className="card">
            <h3 className="card-title" style={{ marginBottom: 10 }}>
              {t(locale, 'opsImgHistoryTitle')}
            </h3>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t(locale, 'opsRuleName')}</th>
                    <th>{t(locale, 'opsImgColApp')}</th>
                    <th>{t(locale, 'opsImgColCurrentDigest')}</th>
                    <th>{t(locale, 'opsImgColLatestDigest')}</th>
                    <th>{t(locale, 'opsImgColOutcome')}</th>
                    <th>{t(locale, 'opsColLastCheck')}</th>
                  </tr>
                </thead>
                <tbody>
                  {recentImageChecks.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="empty-state">
                        {t(locale, 'opsImgHistoryEmpty')}
                      </td>
                    </tr>
                  ) : (
                    recentImageChecks.map((entry, idx) => {
                      const o = outcomeTone(locale, entry.item.status, t);
                      return (
                        <tr key={`${entry.ruleName}-${entry.item.appName}-${idx}`}>
                          <td>{entry.ruleName}</td>
                          <td className="mono">{entry.item.appName}</td>
                          <td className="mono">{shortDigest(entry.item.currentDigest)}</td>
                          <td className="mono">{shortDigest(entry.item.latestDigest)}</td>
                          <td>
                            <StatusBadge tone={o.tone}>{o.text}</StatusBadge>
                            {entry.item.message && (
                              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                                {entry.item.message}
                              </div>
                            )}
                          </td>
                          <td>{formatRelativeTime(entry.checkedAt, locale)}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {tab === 'notifications' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t(locale, 'name')}</th>
                  <th>{t(locale, 'type')}</th>
                  <th>{t(locale, 'opsColCooldown')}</th>
                  <th>{t(locale, 'opsColLastSent')}</th>
                  <th>{t(locale, 'opsColLastError')}</th>
                  <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
                </tr>
              </thead>
              <tbody>
                {initialLoading && channels.length === 0 ? (
                  <TableSkeletonRows cols={6} rows={3} />
                ) : channels.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="empty-state">
                      {t(locale, 'opsChannelsEmpty')}
                    </td>
                  </tr>
                ) : (
                  channels.map((c) => {
                    const id = String(c.id);
                    return (
                      <tr key={id}>
                        <td style={{ fontWeight: 500 }}>{String(c.name)}</td>
                        <td>{translateChannelType(locale, String(c.channel_type))}</td>
                        <td className="num">{String(c.cooldown_sec)}s</td>
                        <td>{formatRelativeTime(c.last_sent_at as string | null, locale)}</td>
                        <td style={{ fontSize: 12, color: c.last_error ? 'var(--status-err)' : undefined }}>
                          {c.last_error ? String(c.last_error) : '—'}
                        </td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <div style={{ display: 'inline-flex', gap: 6 }}>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyKey === `test-ch:${id}`}
                              onClick={() => void testNotify(id)}
                            >
                              <Send size={12} /> {t(locale, 'opsTestChannelBtn')}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={busyKey === `del-ch:${id}`}
                              onClick={() => void deleteChannel(id, String(c.name))}
                              title={t(locale, 'delete')}
                              aria-label={t(locale, 'delete')}
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <div className="card">
            <div className="card-header">
              <h2 className="card-title">{t(locale, 'opsNotifyLogsTitle')}</h2>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t(locale, 'diagColTime')}</th>
                    <th>{t(locale, 'opsColEvent')}</th>
                    <th>{t(locale, 'opsColSeverity')}</th>
                    <th>{t(locale, 'opsColTitleBody')}</th>
                    <th>{t(locale, 'status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {notifyLogs.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="empty-state">
                        {t(locale, 'opsNotifyLogsEmpty')}
                      </td>
                    </tr>
                  ) : (
                    notifyLogs.slice(0, 30).map((nl) => (
                      <tr key={nl.id}>
                        <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                          {formatRelativeTime(nl.created_at, locale)}
                        </td>
                        <td className="mono" style={{ fontSize: 12 }}>
                          {nl.event_type}
                        </td>
                        <td>
                          <StatusBadge
                            tone={
                              nl.severity === 'critical'
                                ? 'err'
                                : nl.severity === 'warning'
                                  ? 'warn'
                                  : nl.severity === 'recovery'
                                    ? 'ok'
                                    : 'info'
                            }
                            dot={false}
                          >
                            {nl.severity}
                          </StatusBadge>
                        </td>
                        <td style={{ maxWidth: 460 }}>
                          <div style={{ fontWeight: 500, fontSize: 13, overflowWrap: 'anywhere' }}>
                            {shortenDigestsInText(nl.title)}
                          </div>
                          <div
                            title={nl.body}
                            style={{
                              fontSize: 12,
                              color: 'var(--text-secondary)',
                              overflowWrap: 'anywhere',
                              wordBreak: 'break-word',
                            }}
                          >
                            {shortenDigestsInText(nl.body)}
                          </div>
                          {nl.error_message && (
                            <div style={{ fontSize: 11, color: 'var(--status-err)', marginTop: 2, overflowWrap: 'anywhere' }}>
                              {nl.error_message}
                            </div>
                          )}
                        </td>
                        <td>
                          <StatusBadge
                            tone={
                              nl.status === 'sent'
                                ? 'ok'
                                : nl.status === 'failed'
                                  ? 'err'
                                  : nl.status === 'suppressed'
                                    ? 'warn'
                                    : 'neutral'
                            }
                          >
                            {translateStatus(locale, nl.status)}
                          </StatusBadge>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      <RuleFormModal
        open={ruleModalOpen}
        onClose={() => {
          setRuleModalOpen(false);
          setEditingRule(null);
        }}
        locale={locale}
        initialRule={editingRule}
        apps={apps}
        channels={channels}
        submitting={busyKey === 'save-rule'}
        onSubmit={saveRule}
      />

      <AddChannelModal
        open={channelModalOpen}
        onClose={() => setChannelModalOpen(false)}
        locale={locale}
        submitting={busyKey === 'add-channel'}
        onSubmit={addChannel}
      />

      <QuickTelegramModal
        open={quickTgOpen}
        onClose={() => setQuickTgOpen(false)}
        locale={locale}
        submitting={busyKey === 'quick-tg'}
        onSubmit={saveQuickTelegram}
      />
    </div>
  );
}
