import React, { useEffect, useState } from 'react';
import { Play, Plus, Bell } from 'lucide-react';
import { apiRequest, formatRelativeTime } from '../lib/api';
import { t, translateChannelType, translateRuleType, translateStatus, type Locale } from '../lib/i18n';

export function OperationsPage({ locale }: { locale: Locale }) {
  const [jobs, setJobs] = useState<Array<Record<string, unknown>>>([]);
  const [rules, setRules] = useState<Array<Record<string, unknown>>>([]);
  const [channels, setChannels] = useState<Array<Record<string, unknown>>>([]);
  const [tab, setTab] = useState<'jobs' | 'rules' | 'notifications'>('jobs');
  const [ruleName, setRuleName] = useState('');
  const [ruleType, setRuleType] = useState('auto_recover');
  const [cronExpr, setCronExpr] = useState('*/15 * * * *');
  const [chName, setChName] = useState('');
  const [chType, setChType] = useState<'webhook' | 'telegram' | 'discord' | 'wecom' | 'in_app'>('in_app');
  const [chUrl, setChUrl] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  const load = async () => {
    const [j, r, c] = await Promise.all([
      apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/jobs'),
      apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/automation/rules'),
      apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/notifications/channels'),
    ]);
    setJobs(j.items);
    setRules(r.items);
    setChannels(c.items);
  };

  useEffect(() => {
    void load();
  }, []);

  const runBatch = async () => {
    const res = await apiRequest<Record<string, unknown>>('/api/v1/jobs/run', { method: 'POST' });
    setMsg(t(locale, 'opsJobBatchResult', { detail: JSON.stringify(res) }));
    await load();
  };

  const addRule = async (e: React.FormEvent) => {
    e.preventDefault();
    await apiRequest('/api/v1/automation/rules', {
      method: 'POST',
      body: { name: ruleName, ruleType, cronExpr, dryRun: true },
    });
    setRuleName('');
    await load();
  };

  const addChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    await apiRequest('/api/v1/notifications/channels', {
      method: 'POST',
      body: { name: chName, channelType: chType, config: chUrl ? { webhookUrl: chUrl } : {} },
    });
    setChName('');
    setChUrl('');
    await load();
  };

  const testNotify = async () => {
    const res = await apiRequest<Record<string, unknown>>('/api/v1/notifications/test', { method: 'POST' });
    setMsg(t(locale, 'opsTestNotifyResult', { detail: JSON.stringify(res) }));
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(locale, 'opsTitle')}</h1>
          <p className="page-subtitle">{t(locale, 'opsSubtitle')}</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={testNotify}><Bell size={14} /> {t(locale, 'opsTestNotifyBtn')}</button>
          <button className="btn btn-primary" onClick={runBatch}><Play size={14} /> {t(locale, 'opsRunBatchBtn')}</button>
        </div>
      </div>

      {msg && <div className="alert-banner alert-info">{msg}</div>}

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
          <form className="card" style={{ marginBottom: 16 }} onSubmit={addRule}>
            <div className="form-grid" style={{ alignItems: 'end' }}>
              <div className="field">
                <label>{t(locale, 'opsRuleName')}</label>
                <input className="input" value={ruleName} onChange={(e) => setRuleName(e.target.value)} placeholder={t(locale, 'opsRuleNamePlaceholder')} required />
              </div>
              <div className="field">
                <label>{t(locale, 'opsRuleType')}</label>
                <select className="select" value={ruleType} onChange={(e) => setRuleType(e.target.value)}>
                  <option value="auto_recover">{t(locale, 'rule_auto_recover')}</option>
                  <option value="schedule_start">{t(locale, 'rule_schedule_start')}</option>
                  <option value="schedule_stop">{t(locale, 'rule_schedule_stop')}</option>
                  <option value="auto_image_update">{t(locale, 'rule_auto_image_update')}</option>
                  <option value="budget_alert">{t(locale, 'rule_budget_alert')}</option>
                  <option value="token_expiry">{t(locale, 'rule_token_expiry')}</option>
                </select>
              </div>
              <div className="field">
                <label>{t(locale, 'opsCronExpr')}</label>
                <input className="input mono" value={cronExpr} onChange={(e) => setCronExpr(e.target.value)} />
              </div>
              <div>
                <button className="btn btn-primary" type="submit"><Plus size={14} /> {t(locale, 'opsAddRuleBtn')}</button>
              </div>
            </div>
          </form>
          <div className="table-wrap">
            <table>
              <thead><tr><th>{t(locale, 'name')}</th><th>{t(locale, 'type')}</th><th>{t(locale, 'opsColCron')}</th><th>{t(locale, 'opsColMode')}</th></tr></thead>
              <tbody>
                {rules.length === 0 ? (
                  <tr><td colSpan={4} className="empty-state">{t(locale, 'opsRulesEmpty')}</td></tr>
                ) : rules.map((r) => (
                  <tr key={String(r.id)}>
                    <td style={{ fontWeight: 500 }}>{String(r.name)}</td>
                    <td>{translateRuleType(locale, String(r.rule_type))}</td>
                    <td className="mono">{String(r.cron_expr)}</td>
                    <td><span className="badge badge-neutral">{r.dry_run ? t(locale, 'opsModeDryRun') : t(locale, 'opsModeActive')}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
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
                  <option value="in_app">{t(locale, 'channel_in_app')}</option>
                  <option value="webhook">{t(locale, 'channel_webhook')}</option>
                  <option value="discord">{t(locale, 'channel_discord')}</option>
                  <option value="telegram">{t(locale, 'channel_telegram')}</option>
                  <option value="wecom">{t(locale, 'channel_wecom')}</option>
                </select>
              </div>
              {chType !== 'in_app' && (
                <div className="field">
                  <label>{t(locale, 'opsWebhookUrl')}</label>
                  <input className="input mono" value={chUrl} onChange={(e) => setChUrl(e.target.value)} placeholder={t(locale, 'opsWebhookUrlPlaceholder')} required />
                </div>
              )}
              <div>
                <button className="btn btn-primary" type="submit"><Plus size={14} /> {t(locale, 'opsAddChannelBtn')}</button>
              </div>
            </div>
          </form>
          <div className="table-wrap">
            <table>
              <thead><tr><th>{t(locale, 'name')}</th><th>{t(locale, 'type')}</th><th>{t(locale, 'opsColCooldown')}</th><th>{t(locale, 'opsColLastSent')}</th></tr></thead>
              <tbody>
                {channels.length === 0 ? (
                  <tr><td colSpan={4} className="empty-state">{t(locale, 'opsChannelsEmpty')}</td></tr>
                ) : channels.map((c) => (
                  <tr key={String(c.id)}>
                    <td style={{ fontWeight: 500 }}>{String(c.name)}</td>
                    <td>{translateChannelType(locale, String(c.channel_type))}</td>
                    <td className="num">{String(c.cooldown_sec)}s</td>
                    <td>{formatRelativeTime(c.last_sent_at as string | null, locale)}</td>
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
