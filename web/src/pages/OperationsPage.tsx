import React, { useEffect, useMemo, useState } from 'react';
import { Play, Plus, Bell, Trash2, RefreshCw, Power, Send } from 'lucide-react';
import { apiRequest, formatRelativeTime, getCachedResponse } from '../lib/api';
import { t, translateChannelType, translateRuleType, translateStatus, type Locale } from '../lib/i18n';

interface ImageCheckItemSummary {
  appName: string;
  accountId: string;
  image: string | null;
  currentDigest: string | null;
  latestDigest: string | null;
  updateAvailable: boolean;
  status: string;
  message?: string;
}

interface ImageCheckLastSummary {
  ruleId?: string;
  ruleName?: string;
  checkedAt?: string;
  checkedCount?: number;
  updatesFound?: number;
  updatedCount?: number;
  notifiedCount?: number;
  suppressedCount?: number;
  unsupportedCount?: number;
  failedCount?: number;
  notificationFailedCount?: number;
  status?: string;
  items?: ImageCheckItemSummary[];
}

interface ImageCheckConfigView {
  scopeType: 'all' | 'app';
  appNames: string[];
  intervalSec: number;
  mode: 'notify_only' | 'auto_update';
  channelIds: string[];
  cooldownSec: number;
}

function shortDigest(d: string | null | undefined): string {
  if (!d) return '—';
  if (d.startsWith('sha256:') && d.length > 19) return `${d.slice(0, 19)}…`;
  return d;
}

function outcomeLabel(locale: Locale, status: string): { text: string; badge: string } {
  switch (status) {
    case 'up_to_date':
      return { text: t(locale, 'opsImgOutcomeUpToDate'), badge: 'badge-ok' };
    case 'notified':
      return { text: t(locale, 'opsImgOutcomeNotified'), badge: 'badge-info' };
    case 'notified_suppressed':
      return { text: t(locale, 'opsImgOutcomeSuppressed'), badge: 'badge-neutral' };
    case 'notification_failed':
      return { text: t(locale, 'opsImgOutcomeNotifyFailed'), badge: 'badge-err' };
    case 'updated':
      return { text: t(locale, 'opsImgOutcomeUpdated'), badge: 'badge-ok' };
    case 'skipped_stopped':
      return { text: t(locale, 'opsImgOutcomeSkippedStopped'), badge: 'badge-warn' };
    case 'skipped_conflict':
      return { text: t(locale, 'opsImgOutcomeSkippedConflict'), badge: 'badge-warn' };
    case 'skipped_no_image':
      return { text: t(locale, 'opsImgOutcomeSkippedNoImage'), badge: 'badge-neutral' };
    case 'unsupported':
      return { text: t(locale, 'opsImgOutcomeUnsupported'), badge: 'badge-warn' };
    case 'update_failed':
      return { text: t(locale, 'opsImgOutcomeUpdateFailed'), badge: 'badge-err' };
    default:
      return { text: t(locale, 'opsImgOutcomeError'), badge: 'badge-err' };
  }
}

export function OperationsPage({ locale }: { locale: Locale }) {
  const [jobs, setJobs] = useState<Array<Record<string, unknown>>>(() => getCachedResponse<{ items: Array<Record<string, unknown>> }>('/api/v1/jobs')?.items ?? []);
  const [rules, setRules] = useState<Array<Record<string, unknown>>>(() => getCachedResponse<{ items: Array<Record<string, unknown>> }>('/api/v1/automation/rules')?.items ?? []);
  const [channels, setChannels] = useState<Array<Record<string, unknown>>>(() => getCachedResponse<{ items: Array<Record<string, unknown>> }>('/api/v1/notifications/channels')?.items ?? []);
  const [apps, setApps] = useState<Array<{ app_name: string; current_image?: string | null }>>(() => getCachedResponse<{ items: Array<{ app_name: string; current_image?: string | null }> }>('/api/v1/apps')?.items ?? []);
  const [tab, setTab] = useState<'jobs' | 'rules' | 'notifications'>('rules');
  const [runningBatch, setRunningBatch] = useState(false);

  // Rule creation form state
  const [ruleName, setRuleName] = useState('');
  const [ruleType, setRuleType] = useState('auto_image_update');
  const [cronExpr, setCronExpr] = useState('0 * * * *');
  const [imgMode, setImgMode] = useState<'notify_only' | 'auto_update'>('notify_only');
  const [imgScopeType, setImgScopeType] = useState<'all' | 'app'>('all');
  const [imgTargetApps, setImgTargetApps] = useState('');
  const [imgIntervalSec, setImgIntervalSec] = useState(3600);
  const [imgCooldownSec, setImgCooldownSec] = useState(3600);
  const [imgChannelIds, setImgChannelIds] = useState<string[]>([]);
  const [runningRuleId, setRunningRuleId] = useState<string | null>(null);

  // Notification channel form state (defaults to Telegram)
  const [chName, setChName] = useState('');
  const [chType, setChType] = useState<'webhook' | 'telegram' | 'discord' | 'wecom' | 'in_app'>('telegram');
  const [chUrl, setChUrl] = useState('');
  const [tgBotToken, setTgBotToken] = useState('');
  const [tgChatId, setTgChatId] = useState('');

  // Quick inline Telegram setup inside Rules tab
  const [quickTgName, setQuickTgName] = useState('Telegram Alerts');
  const [quickTgToken, setQuickTgToken] = useState('');
  const [quickTgChatId, setQuickTgChatId] = useState('');

  const [msg, setMsg] = useState<{ type: 'info' | 'err'; text: string } | null>(null);

  const load = async () => {
    try {
      const [j, r, c, a] = await Promise.all([
        apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/jobs'),
        apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/automation/rules'),
        apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/notifications/channels'),
        apiRequest<{ items: Array<{ app_name: string; current_image?: string | null }> }>('/api/v1/apps').catch(() => ({ items: [] })),
      ]);
      setJobs(j.items);
      setRules(r.items);
      setChannels(c.items);
      setApps(a.items ?? []);
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const telegramChannels = useMemo(
    () => channels.filter((c) => String(c.channel_type) === 'telegram' && Boolean(c.enabled)),
    [channels],
  );

  // Collect latest check details across all auto_image_update rules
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
    if (runningBatch) return;
    setMsg(null);
    setRunningBatch(true);
    try {
      const res = await apiRequest<Record<string, unknown>>('/api/v1/jobs/run', { method: 'POST' });
      setMsg({ type: 'info', text: t(locale, 'opsJobBatchResult', { detail: JSON.stringify(res) }) });
      await load();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunningBatch(false);
    }
  };

  const handleModeChange = (nextMode: 'notify_only' | 'auto_update') => {
    setImgMode(nextMode);
    if (nextMode === 'auto_update' && imgScopeType !== 'app') {
      setImgScopeType('app');
    }
  };

  const toggleTargetAppChip = (appName: string) => {
    const parts = imgTargetApps
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const exists = parts.includes(appName);
    const next = exists ? parts.filter((p) => p !== appName) : [...parts, appName];
    setImgTargetApps(next.join(', '));
  };

  const toggleChannelId = (id: string) => {
    setImgChannelIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const addRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    try {
      if (ruleType === 'auto_image_update') {
        const appNames = imgTargetApps
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        await apiRequest('/api/v1/automation/rules', {
          method: 'POST',
          body: {
            name: ruleName,
            ruleType: 'auto_image_update',
            enabled: true,
            scopeType: imgScopeType,
            scopeId: imgScopeType === 'app' ? appNames[0] ?? null : null,
            cooldownSec: Number(imgCooldownSec) || 3600,
            dryRun: false,
            condition: {
              intervalSec: Number(imgIntervalSec) || 3600,
              appNames: imgScopeType === 'app' ? appNames : [],
            },
            action: {
              mode: imgMode,
              channelIds: imgChannelIds,
              notifyOnUpdate: true,
            },
          },
        });
      } else {
        await apiRequest('/api/v1/automation/rules', {
          method: 'POST',
          body: { name: ruleName, ruleType, cronExpr, dryRun: true },
        });
      }
      setRuleName('');
      setImgTargetApps('');
      await load();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const toggleRuleEnabled = async (id: string, currentlyEnabled: boolean) => {
    setMsg(null);
    try {
      await apiRequest(`/api/v1/automation/rules/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { enabled: !currentlyEnabled },
      });
      await load();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const runRuleNow = async (id: string) => {
    setMsg(null);
    setRunningRuleId(id);
    try {
      const res = await apiRequest<ImageCheckLastSummary & { skipped?: boolean; reason?: string }>(
        `/api/v1/automation/rules/${encodeURIComponent(id)}/run`,
        { method: 'POST' },
      );
      if (res.skipped) {
        setMsg({ type: 'err', text: String(res.reason ?? 'Skipped') });
      } else {
        setMsg({
          type: (res.failedCount ?? 0) + (res.notificationFailedCount ?? 0) > 0 ? 'err' : 'info',
          text: t(locale, 'opsImgRunResult', {
            checked: res.checkedCount ?? 0,
            updates: res.updatesFound ?? 0,
            updated: res.updatedCount ?? 0,
            notified: res.notifiedCount ?? 0,
            failed: (res.failedCount ?? 0) + (res.notificationFailedCount ?? 0),
          }),
        });
      }
      await load();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunningRuleId(null);
    }
  };

  const deleteRule = async (id: string, name: string) => {
    if (!window.confirm(t(locale, 'opsDeleteRuleConfirm', { name }))) return;
    setMsg(null);
    try {
      await apiRequest(`/api/v1/automation/rules/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const addChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    try {
      const config =
        chType === 'telegram'
          ? { botToken: tgBotToken.trim(), chatId: tgChatId.trim() }
          : chType === 'in_app'
            ? {}
            : { webhookUrl: chUrl.trim() };
      await apiRequest('/api/v1/notifications/channels', {
        method: 'POST',
        body: { name: chName, channelType: chType, config },
      });
      setChName('');
      setChUrl('');
      setTgBotToken('');
      setTgChatId('');
      await load();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const saveQuickTelegram = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    try {
      const created = await apiRequest<{ id: string }>('/api/v1/notifications/channels', {
        method: 'POST',
        body: {
          name: quickTgName.trim() || 'Telegram Alerts',
          channelType: 'telegram',
          config: { botToken: quickTgToken.trim(), chatId: quickTgChatId.trim() },
        },
      });
      setQuickTgToken('');
      setQuickTgChatId('');
      if (created?.id) {
        setImgChannelIds((prev) => (prev.includes(created.id) ? prev : [...prev, created.id]));
      }
      await load();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const deleteChannel = async (id: string, name: string) => {
    if (!window.confirm(t(locale, 'opsDeleteChannelConfirm', { name }))) return;
    setMsg(null);
    try {
      await apiRequest(`/api/v1/notifications/channels/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const testNotify = async (channelId?: string) => {
    setMsg(null);
    try {
      const res = await apiRequest<{ sent: number; failed: number; errors?: Array<{ message: string }> }>(
        '/api/v1/notifications/test',
        {
          method: 'POST',
          body: channelId ? { channelId } : {},
        },
      );
      setMsg({
        type: res.failed > 0 ? 'err' : 'info',
        text: t(locale, 'opsTestNotifyResult', { detail: JSON.stringify(res) }),
      });
      await load();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(locale, 'opsTitle')}</h1>
          <p className="page-subtitle">{t(locale, 'opsSubtitle')}</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={() => void testNotify()}><Bell size={14} /> {t(locale, 'opsTestNotifyBtn')}</button>
          <button className="btn btn-primary" onClick={runBatch} disabled={runningBatch}><Play size={14} /> {t(locale, 'opsRunBatchBtn')}</button>
        </div>
      </div>

      {msg && <div className={`alert-banner ${msg.type === 'err' ? 'alert-err' : 'alert-info'}`}>{msg.text}</div>}

      <div className="tabs">
        <button className={`tab-btn ${tab === 'jobs' ? 'active' : ''}`} onClick={() => setTab('jobs')}>{t(locale, 'opsTabJobs', { count: jobs.length })}</button>
        <button className={`tab-btn ${tab === 'rules' ? 'active' : ''}`} onClick={() => setTab('rules')}>{t(locale, 'opsTabRules', { count: rules.length })}</button>
        <button className={`tab-btn ${tab === 'notifications' ? 'active' : ''}`} onClick={() => setTab('notifications')}>{t(locale, 'opsTabChannels', { count: channels.length })}</button>
      </div>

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
              {jobs.length === 0 ? (
                <tr><td colSpan={6} className="empty-state">{t(locale, 'opsJobsEmpty')}</td></tr>
              ) : jobs.map((j) => (
                <tr key={String(j.id)}>
                  <td className="mono">{String(j.id)}</td>
                  <td className="mono">{String(j.job_type)}</td>
                  <td className="mono">{String(j.scope_key ?? '—')}</td>
                  <td>
                    <span className={`badge ${j.status === 'succeeded' ? 'badge-ok' : j.status === 'failed' || j.status === 'expired' ? 'badge-err' : 'badge-info'}`}>
                      {translateStatus(locale, String(j.status))}
                    </span>
                  </td>
                  <td className="num">{String(j.attempts)} / {String(j.max_attempts)}</td>
                  <td>{formatRelativeTime(String(j.updated_at), locale)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'rules' && (
        <div>
          <div className="alert-banner alert-info" style={{ marginBottom: 14 }}>
            <span>{t(locale, 'opsRulesEngineNote')}</span>
          </div>

          {telegramChannels.length === 0 && (
            <form className="card" style={{ marginBottom: 16 }} onSubmit={saveQuickTelegram}>
              <div style={{ marginBottom: 10 }}>
                <div style={{ fontWeight: 600 }}>{t(locale, 'opsQuickTgTitle')}</div>
                <div style={{ fontSize: 12, opacity: 0.8 }}>{t(locale, 'opsQuickTgDesc')}</div>
              </div>
              <div className="form-grid" style={{ alignItems: 'end' }}>
                <div className="field">
                  <label>{t(locale, 'opsChannelName')}</label>
                  <input className="input" value={quickTgName} onChange={(e) => setQuickTgName(e.target.value)} required />
                </div>
                <div className="field">
                  <label>{t(locale, 'opsTelegramBotToken')}</label>
                  <input className="input mono" type="password" value={quickTgToken} onChange={(e) => setQuickTgToken(e.target.value)} placeholder="123456:ABC-DEF..." required />
                </div>
                <div className="field">
                  <label>{t(locale, 'opsTelegramChatId')}</label>
                  <input className="input mono" value={quickTgChatId} onChange={(e) => setQuickTgChatId(e.target.value)} placeholder="-1001234567890" required />
                </div>
                <div>
                  <button className="btn btn-primary" type="submit"><Plus size={14} /> {t(locale, 'opsQuickTgSaveBtn')}</button>
                </div>
              </div>
            </form>
          )}

          <form className="card" style={{ marginBottom: 16 }} onSubmit={addRule}>
            <div className="form-grid" style={{ alignItems: 'end' }}>
              <div className="field">
                <label>{t(locale, 'opsRuleName')}</label>
                <input className="input" value={ruleName} onChange={(e) => setRuleName(e.target.value)} placeholder={t(locale, 'opsRuleNamePlaceholder')} required />
              </div>
              <div className="field">
                <label>{t(locale, 'opsRuleType')}</label>
                <select className="select" value={ruleType} onChange={(e) => setRuleType(e.target.value)}>
                  <option value="auto_image_update">{t(locale, 'rule_auto_image_update')}</option>
                  <option value="auto_recover">{t(locale, 'rule_auto_recover')}</option>
                  <option value="schedule_start">{t(locale, 'rule_schedule_start')}</option>
                  <option value="schedule_stop">{t(locale, 'rule_schedule_stop')}</option>
                  <option value="budget_alert">{t(locale, 'rule_budget_alert')}</option>
                  <option value="token_expiry">{t(locale, 'rule_token_expiry')}</option>
                </select>
              </div>

              {ruleType === 'auto_image_update' ? (
                <>
                  <div className="field">
                    <label>{t(locale, 'opsImgModeLabel')}</label>
                    <select className="select" value={imgMode} onChange={(e) => handleModeChange(e.target.value as 'notify_only' | 'auto_update')}>
                      <option value="notify_only">{t(locale, 'opsImgModeNotifyOnly')}</option>
                      <option value="auto_update">{t(locale, 'opsImgModeAutoUpdate')}</option>
                    </select>
                  </div>
                  <div className="field">
                    <label>{t(locale, 'opsImgScopeLabel')}</label>
                    <select
                      className="select"
                      value={imgScopeType}
                      onChange={(e) => setImgScopeType(e.target.value as 'all' | 'app')}
                      disabled={imgMode === 'auto_update'}
                    >
                      <option value="all">{t(locale, 'opsImgScopeAll')}</option>
                      <option value="app">{t(locale, 'opsImgScopeApp')}</option>
                    </select>
                  </div>
                  <div className="field">
                    <label>{t(locale, 'opsImgIntervalLabel')}</label>
                    <select className="select" value={imgIntervalSec} onChange={(e) => setImgIntervalSec(Number(e.target.value))}>
                      <option value={900}>{t(locale, 'opsInterval15m')}</option>
                      <option value={1800}>{t(locale, 'opsInterval30m')}</option>
                      <option value={3600}>{t(locale, 'opsInterval1h')}</option>
                      <option value={21600}>{t(locale, 'opsInterval6h')}</option>
                      <option value={86400}>{t(locale, 'opsInterval24h')}</option>
                    </select>
                  </div>
                  <div className="field">
                    <label>{t(locale, 'opsImgCooldownLabel')}</label>
                    <input className="input num" type="number" min={60} max={604800} value={imgCooldownSec} onChange={(e) => setImgCooldownSec(Number(e.target.value))} />
                  </div>
                </>
              ) : (
                <div className="field">
                  <label>{t(locale, 'opsCronExpr')}</label>
                  <input className="input mono" value={cronExpr} onChange={(e) => setCronExpr(e.target.value)} />
                </div>
              )}

              <div>
                <button className="btn btn-primary" type="submit"><Plus size={14} /> {t(locale, 'opsAddRuleBtn')}</button>
              </div>
            </div>

            {ruleType === 'auto_image_update' && (
              <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
                {imgMode === 'auto_update' && (
                  <div className="alert-banner alert-warn" style={{ marginBottom: 0 }}>
                    <span>{t(locale, 'opsImgAutoUpdateWarn')}</span>
                  </div>
                )}

                {imgScopeType === 'app' && (
                  <div className="field">
                    <label>{t(locale, 'opsImgTargetAppsLabel')}</label>
                    <input
                      className="input mono"
                      value={imgTargetApps}
                      onChange={(e) => setImgTargetApps(e.target.value)}
                      placeholder={t(locale, 'opsImgTargetAppsPlaceholder')}
                      required
                    />
                    {apps.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                        {apps.map((a) => {
                          const selected = imgTargetApps.split(',').map((s) => s.trim()).includes(a.app_name);
                          return (
                            <button
                              key={a.app_name}
                              type="button"
                              className={`btn btn-sm ${selected ? 'btn-primary' : ''}`}
                              onClick={() => toggleTargetAppChip(a.app_name)}
                            >
                              {a.app_name}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                <div className="field">
                  <label>{t(locale, 'opsImgChannelsLabel')}</label>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                    {channels.length === 0 ? (
                      <span style={{ fontSize: 12, opacity: 0.75 }}>{t(locale, 'opsImgChannelsAutoHint')}</span>
                    ) : (
                      <>
                        {channels.map((ch) => {
                          const id = String(ch.id);
                          const checked = imgChannelIds.includes(id);
                          return (
                            <label key={id} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13, cursor: 'pointer' }}>
                              <input type="checkbox" checked={checked} onChange={() => toggleChannelId(id)} />
                              <span>{String(ch.name)} ({translateChannelType(locale, String(ch.channel_type))})</span>
                            </label>
                          );
                        })}
                        {imgChannelIds.length === 0 && (
                          <span style={{ fontSize: 12, opacity: 0.75 }}>· {t(locale, 'opsImgChannelsAutoHint')}</span>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </div>
            )}
          </form>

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
                {rules.length === 0 ? (
                  <tr><td colSpan={6} className="empty-state">{t(locale, 'opsRulesEmpty')}</td></tr>
                ) : rules.map((r) => {
                  const isImageCheck = String(r.rule_type) === 'auto_image_update';
                  const cfg = r.imageCheckConfig as ImageCheckConfigView | undefined;
                  const summary = r.lastResultSummary as ImageCheckLastSummary | null | undefined;
                  const enabled = Boolean(r.enabled);
                  return (
                    <tr key={String(r.id)}>
                      <td style={{ fontWeight: 500 }}>
                        <div>{String(r.name)}</div>
                        <span className={`badge ${enabled ? 'badge-ok' : 'badge-neutral'}`} style={{ marginTop: 4 }}>
                          {enabled ? t(locale, 'opsImgStatusEnabled') : t(locale, 'opsImgStatusDisabled')}
                        </span>
                      </td>
                      <td>{translateRuleType(locale, String(r.rule_type))}</td>
                      <td>
                        {isImageCheck && cfg ? (
                          <span className={`badge ${cfg.mode === 'auto_update' ? 'badge-warn' : 'badge-info'}`}>
                            {cfg.mode === 'auto_update' ? t(locale, 'opsImgModeAutoUpdate') : t(locale, 'opsImgModeNotifyOnly')}
                          </span>
                        ) : (
                          <span className="badge badge-neutral">{r.dry_run ? t(locale, 'opsModeDryRun') : t(locale, 'opsModeActive')}</span>
                        )}
                      </td>
                      <td style={{ fontSize: 12 }}>
                        {isImageCheck && cfg ? (
                          <div>
                            <div className="mono">
                              {cfg.scopeType === 'all' ? t(locale, 'opsImgScopeAll') : cfg.appNames.join(', ')}
                            </div>
                            <div style={{ opacity: 0.75 }}>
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
                              <div style={{ opacity: 0.85 }}>
                                {t(locale, 'opsLastCheckSummary', {
                                  checked: summary.checkedCount ?? 0,
                                  updates: summary.updatesFound ?? 0,
                                  updated: summary.updatedCount ?? 0,
                                })}
                              </div>
                            )}
                            {summary && (summary.notificationFailedCount ?? 0) > 0 && (
                              <div style={{ color: 'var(--danger, #e11d48)' }}>
                                {t(locale, 'opsLastCheckNotifyErr', { count: summary.notificationFailedCount ?? 0 })}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span style={{ opacity: 0.65 }}>{t(locale, 'opsLastCheckNever')}</span>
                        )}
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', gap: 6 }}>
                          <button
                            className="btn btn-sm"
                            onClick={() => void toggleRuleEnabled(String(r.id), enabled)}
                            title={enabled ? t(locale, 'opsImgDisableBtn') : t(locale, 'opsImgEnableBtn')}
                          >
                            <Power size={12} /> {enabled ? t(locale, 'opsImgDisableBtn') : t(locale, 'opsImgEnableBtn')}
                          </button>
                          {isImageCheck && (
                            <button
                              className="btn btn-sm btn-primary"
                              disabled={!enabled || runningRuleId === String(r.id)}
                              onClick={() => void runRuleNow(String(r.id))}
                            >
                              <RefreshCw size={12} /> {t(locale, 'opsImgRunNowBtn')}
                            </button>
                          )}
                          <button
                            className="btn btn-sm btn-danger"
                            onClick={() => void deleteRule(String(r.id), String(r.name))}
                            title={t(locale, 'delete')}
                            aria-label={t(locale, 'delete')}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0, marginBottom: 10, fontSize: 15 }}>{t(locale, 'opsImgHistoryTitle')}</h3>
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
                    <tr><td colSpan={6} className="empty-state">{t(locale, 'opsImgHistoryEmpty')}</td></tr>
                  ) : recentImageChecks.map((entry, idx) => {
                    const o = outcomeLabel(locale, entry.item.status);
                    return (
                      <tr key={`${entry.ruleName}-${entry.item.appName}-${idx}`}>
                        <td>{entry.ruleName}</td>
                        <td className="mono">{entry.item.appName}</td>
                        <td className="mono">{shortDigest(entry.item.currentDigest)}</td>
                        <td className="mono">{shortDigest(entry.item.latestDigest)}</td>
                        <td>
                          <span className={`badge ${o.badge}`}>{o.text}</span>
                          {entry.item.message && (
                            <div style={{ fontSize: 11, opacity: 0.78, marginTop: 2 }}>{entry.item.message}</div>
                          )}
                        </td>
                        <td>{formatRelativeTime(entry.checkedAt, locale)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {tab === 'notifications' && (
        <div>
          <form className="card" style={{ marginBottom: 16 }} onSubmit={addChannel}>
            <div className="form-grid" style={{ alignItems: 'end' }}>
              <div className="field">
                <label>{t(locale, 'opsChannelName')}</label>
                <input className="input" value={chName} onChange={(e) => setChName(e.target.value)} placeholder={t(locale, 'opsChannelNamePlaceholder')} required />
              </div>
              <div className="field">
                <label>{t(locale, 'opsChannelType')}</label>
                <select className="select" value={chType} onChange={(e) => setChType(e.target.value as typeof chType)}>
                  <option value="telegram">{t(locale, 'channel_telegram')}</option>
                  <option value="in_app">{t(locale, 'channel_in_app')}</option>
                  <option value="webhook">{t(locale, 'channel_webhook')}</option>
                  <option value="discord">{t(locale, 'channel_discord')}</option>
                  <option value="wecom">{t(locale, 'channel_wecom')}</option>
                </select>
              </div>
              {chType === 'telegram' ? (
                <>
                  <div className="field">
                    <label>{t(locale, 'opsTelegramBotToken')}</label>
                    <input className="input mono" type="password" value={tgBotToken} onChange={(e) => setTgBotToken(e.target.value)} placeholder="123456:ABC-DEF..." required />
                  </div>
                  <div className="field">
                    <label>{t(locale, 'opsTelegramChatId')}</label>
                    <input className="input mono" value={tgChatId} onChange={(e) => setTgChatId(e.target.value)} placeholder="-1001234567890" required />
                  </div>
                </>
              ) : chType !== 'in_app' ? (
                <div className="field">
                  <label>{t(locale, 'opsWebhookUrl')}</label>
                  <input className="input mono" value={chUrl} onChange={(e) => setChUrl(e.target.value)} placeholder={t(locale, 'opsWebhookUrlPlaceholder')} required />
                </div>
              ) : null}
              <div>
                <button className="btn btn-primary" type="submit"><Plus size={14} /> {t(locale, 'opsAddChannelBtn')}</button>
              </div>
            </div>
          </form>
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
                {channels.length === 0 ? (
                  <tr><td colSpan={6} className="empty-state">{t(locale, 'opsChannelsEmpty')}</td></tr>
                ) : channels.map((c) => (
                  <tr key={String(c.id)}>
                    <td style={{ fontWeight: 500 }}>{String(c.name)}</td>
                    <td>{translateChannelType(locale, String(c.channel_type))}</td>
                    <td className="num">{String(c.cooldown_sec)}s</td>
                    <td>{formatRelativeTime(c.last_sent_at as string | null, locale)}</td>
                    <td style={{ fontSize: 12, color: c.last_error ? 'var(--danger, #e11d48)' : undefined }}>
                      {c.last_error ? String(c.last_error) : '—'}
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', gap: 6 }}>
                        <button
                          className="btn btn-sm"
                          onClick={() => void testNotify(String(c.id))}
                        >
                          <Send size={12} /> {t(locale, 'opsTestChannelBtn')}
                        </button>
                        <button
                          className="btn btn-sm btn-danger"
                          onClick={() => void deleteChannel(String(c.id), String(c.name))}
                          title={t(locale, 'delete')}
                          aria-label={t(locale, 'delete')}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
