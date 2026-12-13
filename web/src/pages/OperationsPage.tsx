import React, { useEffect, useState } from 'react';
import { Play, Plus, Bell } from 'lucide-react';
import { apiRequest, formatRelativeTime } from '../lib/api';

export function OperationsPage() {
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
    setMsg(`Job batch executed: ${JSON.stringify(res)}`);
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
    setMsg(`Test notification dispatched: ${JSON.stringify(res)}`);
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Jobs, Automation & Notifications</h1>
          <p className="page-subtitle">Lease-backed persistent job queue, cron automation rules, and alert channels.</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={testNotify}><Bell size={14} /> Test Notify</button>
          <button className="btn btn-primary" onClick={runBatch}><Play size={14} /> Process Job Batch</button>
        </div>
      </div>

      {msg && <div className="alert-banner alert-info">{msg}</div>}

      <div className="tabs">
        <button className={`tab-btn ${tab === 'jobs' ? 'active' : ''}`} onClick={() => setTab('jobs')}>Persistent Jobs ({jobs.length})</button>
        <button className={`tab-btn ${tab === 'rules' ? 'active' : ''}`} onClick={() => setTab('rules')}>Automation Rules ({rules.length})</button>
        <button className={`tab-btn ${tab === 'notifications' ? 'active' : ''}`} onClick={() => setTab('notifications')}>Notification Channels ({channels.length})</button>
      </div>

      {tab === 'jobs' && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Job ID</th><th>Type</th><th>Scope</th><th>Status</th><th>Attempts</th><th>Updated</th></tr>
            </thead>
            <tbody>
              {jobs.length === 0 ? (
                <tr><td colSpan={6} className="empty-state">No jobs in queue.</td></tr>
              ) : jobs.map((j) => (
                <tr key={String(j.id)}>
                  <td className="mono">{String(j.id)}</td>
                  <td className="mono">{String(j.job_type)}</td>
                  <td className="mono">{String(j.scope_key ?? '—')}</td>
                  <td>
                    <span className={`badge ${j.status === 'succeeded' ? 'badge-ok' : j.status === 'failed' || j.status === 'expired' ? 'badge-err' : 'badge-info'}`}>
                      {String(j.status)}
                    </span>
                  </td>
                  <td className="num">{String(j.attempts)} / {String(j.max_attempts)}</td>
                  <td>{formatRelativeTime(String(j.updated_at))}</td>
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
                <label>Rule Name</label>
                <input className="input" value={ruleName} onChange={(e) => setRuleName(e.target.value)} placeholder="Auto-recover unhealthy machines" required />
              </div>
              <div className="field">
                <label>Type</label>
                <select className="select" value={ruleType} onChange={(e) => setRuleType(e.target.value)}>
                  <option value="auto_recover">Auto Recover (Respects Auto-Stop)</option>
                  <option value="schedule_start">Scheduled Start</option>
                  <option value="schedule_stop">Scheduled Stop</option>
                  <option value="auto_image_update">Image Digest Check</option>
                  <option value="budget_alert">Budget Threshold Alert</option>
                  <option value="token_expiry">Token Expiry Reminder</option>
                </select>
              </div>
              <div className="field">
                <label>Cron Expression</label>
                <input className="input mono" value={cronExpr} onChange={(e) => setCronExpr(e.target.value)} />
              </div>
              <div>
                <button className="btn btn-primary" type="submit"><Plus size={14} /> Add Rule</button>
              </div>
            </div>
          </form>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Name</th><th>Type</th><th>Cron</th><th>Mode</th></tr></thead>
              <tbody>
                {rules.length === 0 ? (
                  <tr><td colSpan={4} className="empty-state">No automation rules configured.</td></tr>
                ) : rules.map((r) => (
                  <tr key={String(r.id)}>
                    <td style={{ fontWeight: 500 }}>{String(r.name)}</td>
                    <td className="mono">{String(r.rule_type)}</td>
                    <td className="mono">{String(r.cron_expr)}</td>
                    <td><span className="badge badge-neutral">{r.dry_run ? 'Dry Run' : 'Active'}</span></td>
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
                <label>Channel Name</label>
                <input className="input" value={chName} onChange={(e) => setChName(e.target.value)} placeholder="Ops Discord / In-App" required />
              </div>
              <div className="field">
                <label>Channel Type</label>
                <select className="select" value={chType} onChange={(e) => setChType(e.target.value as typeof chType)}>
                  <option value="in_app">In-App Inbox</option>
                  <option value="webhook">Generic Webhook (SSRF Protected)</option>
                  <option value="discord">Discord Webhook</option>
                  <option value="telegram">Telegram Bot</option>
                  <option value="wecom">WeCom (企业微信)</option>
                </select>
              </div>
              {chType !== 'in_app' && (
                <div className="field">
                  <label>Webhook URL</label>
                  <input className="input mono" value={chUrl} onChange={(e) => setChUrl(e.target.value)} placeholder="https://..." required />
                </div>
              )}
              <div>
                <button className="btn btn-primary" type="submit"><Plus size={14} /> Add Channel</button>
              </div>
            </div>
          </form>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Name</th><th>Type</th><th>Cooldown</th><th>Last Sent</th></tr></thead>
              <tbody>
                {channels.length === 0 ? (
                  <tr><td colSpan={4} className="empty-state">No notification channels yet (in-app fallback is active).</td></tr>
                ) : channels.map((c) => (
                  <tr key={String(c.id)}>
                    <td style={{ fontWeight: 500 }}>{String(c.name)}</td>
                    <td className="mono">{String(c.channel_type)}</td>
                    <td className="num">{String(c.cooldown_sec)}s</td>
                    <td>{formatRelativeTime(c.last_sent_at as string | null)}</td>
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
