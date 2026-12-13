import React, { useEffect, useState } from 'react';
import { Play, Square, RotateCw, Pause, Terminal, Rocket, Search, ExternalLink } from 'lucide-react';
import { apiRequest, formatRelativeTime } from '../lib/api';
import { t, translateAutoStop, translateStatus, type Locale } from '../lib/i18n';

interface AppRow {
  id: string;
  account_id: string;
  org_slug: string;
  app_name: string;
  status: string;
  hostname: string;
  machine_count: number;
  running_machine_count: number;
  current_image: string | null;
  regions: string[];
  last_synced_at: string;
}

interface MachineRow {
  machine_id: string;
  name: string;
  state: string;
  region: string;
  cpus: number | null;
  memory_mb: number | null;
  auto_stop: string;
  health_status: string;
  image_ref: string | null;
}

export function AppsPage({ locale }: { locale: Locale }) {
  const [apps, setApps] = useState<AppRow[]>([]);
  const [search, setSearch] = useState('');
  const [selectedApp, setSelectedApp] = useState<string | null>(null);
  const [detail, setDetail] = useState<{
    app: AppRow & { officialConsoleUrl?: string };
    machines: MachineRow[];
    volumes: Array<{ volume_id: string; name: string; size_gb: number; region: string; state: string }>;
    deployments: Array<{ id: string; deploy_type: string; status: string; image_ref: string | null; source_ref: string | null; started_at: string }>;
  } | null>(null);
  const [subTab, setSubTab] = useState<'machines' | 'volumes' | 'logs' | 'deploy' | 'secrets'>('machines');
  const [logs, setLogs] = useState<Array<{ id: string; timestamp: string; level: string; region: string; message: string }>>([]);
  const [secrets, setSecrets] = useState<Array<{ name: string; digest?: string; created_at?: string }>>([]);
  const [deployImage, setDeployImage] = useState('');
  const [deployRef, setDeployRef] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  const loadApps = async () => {
    const res = await apiRequest<{ items: AppRow[] }>(`/api/v1/apps?q=${encodeURIComponent(search)}`);
    setApps(res.items);
  };

  useEffect(() => {
    void loadApps();
  }, [search]);

  const openApp = async (appName: string) => {
    setSelectedApp(appName);
    setSubTab('machines');
    setMsg(null);
    const res = await apiRequest<typeof detail>(`/api/v1/apps/${encodeURIComponent(appName)}`);
    setDetail(res);
  };

  const machineAction = async (machineId: string, action: 'start' | 'stop' | 'restart' | 'suspend') => {
    if (!detail) return;
    const actionLabelMap = {
      start: t(locale, 'appsActionStart'),
      stop: t(locale, 'appsActionStop'),
      restart: t(locale, 'appsActionRestart'),
      suspend: t(locale, 'appsActionSuspend'),
    };
    const actionLabel = actionLabelMap[action];
    if ((action === 'stop' || action === 'restart') && !window.confirm(t(locale, 'appsConfirmMachineAction', { action: actionLabel, id: machineId }))) return;
    setMsg(null);
    try {
      await apiRequest(`/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/machines/${machineId}/action`, {
        method: 'POST',
        body: { accountId: detail.app.account_id, action },
      });
      setMsg(t(locale, 'appsMachineActionSent', { action: actionLabel, id: machineId }));
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const loadLogs = async () => {
    if (!detail) return;
    const res = await apiRequest<{ entries: typeof logs }>(
      `/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/logs?accountId=${encodeURIComponent(detail.app.account_id)}`,
    );
    setLogs(res.entries);
  };

  const loadSecrets = async () => {
    if (!detail) return;
    const res = await apiRequest<{ secrets: typeof secrets }>(
      `/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/secrets?accountId=${encodeURIComponent(detail.app.account_id)}`,
    );
    setSecrets(res.secrets);
  };

  const triggerDeploy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    if (!window.confirm(t(locale, 'appsDeployConfirm', { app: detail.app.app_name }))) return;
    try {
      await apiRequest(`/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/deployments`, {
        method: 'POST',
        body: {
          accountId: detail.app.account_id,
          deployType: deployImage ? 'image' : 'source',
          image: deployImage || undefined,
          ref: deployRef || undefined,
        },
      });
      setMsg(t(locale, 'appsDeploySubmitted'));
      await openApp(detail.app.app_name);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(locale, 'appsTitle')}</h1>
          <p className="page-subtitle">{t(locale, 'appsSubtitle')}</p>
        </div>
        <div style={{ position: 'relative', width: 260 }}>
          <Search size={14} style={{ position: 'absolute', left: 10, top: 10, color: 'var(--text-muted)' }} />
          <input
            className="input"
            style={{ paddingLeft: 32 }}
            placeholder={t(locale, 'appsFilterPlaceholder')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      <div className="table-wrap" style={{ marginBottom: 20 }}>
        <table>
          <thead>
            <tr>
              <th>{t(locale, 'appsColApp')}</th>
              <th>{t(locale, 'appsColOrg')}</th>
              <th>{t(locale, 'appsColMachines')}</th>
              <th>{t(locale, 'appsColRegions')}</th>
              <th>{t(locale, 'appsColStatus')}</th>
              <th>{t(locale, 'appsColSynced')}</th>
            </tr>
          </thead>
          <tbody>
            {apps.length === 0 ? (
              <tr>
                <td colSpan={6} className="empty-state">
                  {t(locale, 'appsEmpty')}
                </td>
              </tr>
            ) : (
              apps.map((a) => (
                <tr
                  key={a.id}
                  style={{ cursor: 'pointer', background: selectedApp === a.app_name ? 'var(--accent-soft)' : undefined }}
                  onClick={() => openApp(a.app_name)}
                >
                  <td>
                    <div style={{ fontWeight: 600 }}>{a.app_name}</div>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>{a.hostname}</div>
                  </td>
                  <td className="mono">{a.org_slug}</td>
                  <td className="num">
                    {a.running_machine_count} / {a.machine_count}
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      {a.regions.map((r) => (
                        <span key={r} className="badge badge-neutral mono">{r}</span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <span className={`badge ${a.status === 'running' ? 'badge-ok' : a.status === 'stopped' || a.status === 'suspended' ? 'badge-warn' : 'badge-neutral'}`}>
                      {translateStatus(locale, a.status)}
                    </span>
                  </td>
                  <td style={{ color: 'var(--text-secondary)' }}>{formatRelativeTime(a.last_synced_at, locale)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {detail && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title" style={{ fontSize: 16 }}>{detail.app.app_name}</h2>
              <div className="mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {detail.app.org_slug} · {detail.app.current_image || t(locale, 'appsNoImage')}
              </div>
            </div>
            {detail.app.officialConsoleUrl && (
              <a className="btn btn-sm" href={detail.app.officialConsoleUrl} target="_blank" rel="noreferrer">
                {t(locale, 'appsFlyDashboard')} <ExternalLink size={12} />
              </a>
            )}
          </div>

          {msg && <div className="alert-banner alert-info">{msg}</div>}

          <div className="tabs">
            <button className={`tab-btn ${subTab === 'machines' ? 'active' : ''}`} onClick={() => setSubTab('machines')}>
              {t(locale, 'appsTabMachines', { count: detail.machines.length })}
            </button>
            <button className={`tab-btn ${subTab === 'volumes' ? 'active' : ''}`} onClick={() => setSubTab('volumes')}>
              {t(locale, 'appsTabVolumes', { count: detail.volumes.length })}
            </button>
            <button className={`tab-btn ${subTab === 'secrets' ? 'active' : ''}`} onClick={() => { setSubTab('secrets'); void loadSecrets(); }}>
              {t(locale, 'appsTabSecrets')}
            </button>
            <button className={`tab-btn ${subTab === 'logs' ? 'active' : ''}`} onClick={() => { setSubTab('logs'); void loadLogs(); }}>
              <Terminal size={12} style={{ marginRight: 4 }} /> {t(locale, 'appsTabLogs')}
            </button>
            <button className={`tab-btn ${subTab === 'deploy' ? 'active' : ''}`} onClick={() => setSubTab('deploy')}>
              <Rocket size={12} style={{ marginRight: 4 }} /> {t(locale, 'appsTabDeployments', { count: detail.deployments.length })}
            </button>
          </div>

          {subTab === 'machines' && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t(locale, 'appsColMachineId')}</th>
                    <th>{t(locale, 'appsColRegion')}</th>
                    <th>{t(locale, 'appsColStateAutoStop')}</th>
                    <th>{t(locale, 'appsColResources')}</th>
                    <th style={{ textAlign: 'right' }}>{t(locale, 'appsColControls')}</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.machines.map((m) => (
                    <tr key={m.machine_id}>
                      <td>
                        <div className="mono" style={{ fontWeight: 600 }}>{m.machine_id}</div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{m.name}</div>
                      </td>
                      <td className="mono">{m.region}</td>
                      <td>
                        <span className={`badge ${m.state === 'started' ? 'badge-ok' : m.state === 'suspended' ? 'badge-info' : m.state === 'failed' ? 'badge-err' : 'badge-warn'}`}>
                          {translateStatus(locale, m.state)}
                        </span>{' '}
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {t(locale, 'appsAutoStopPrefix', { value: translateAutoStop(locale, m.auto_stop) })}
                        </span>
                      </td>
                      <td className="mono">{m.cpus ?? '?'} vCPU · {m.memory_mb ?? '?'} MB</td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', gap: 4 }}>
                          <button className="btn btn-sm" onClick={() => machineAction(m.machine_id, 'start')} title={t(locale, 'appsActionStart')} aria-label={t(locale, 'appsActionStart')}><Play size={12} /></button>
                          <button className="btn btn-sm" onClick={() => machineAction(m.machine_id, 'restart')} title={t(locale, 'appsActionRestart')} aria-label={t(locale, 'appsActionRestart')}><RotateCw size={12} /></button>
                          <button className="btn btn-sm" onClick={() => machineAction(m.machine_id, 'suspend')} title={t(locale, 'appsActionSuspend')} aria-label={t(locale, 'appsActionSuspend')}><Pause size={12} /></button>
                          <button className="btn btn-sm btn-danger" onClick={() => machineAction(m.machine_id, 'stop')} title={t(locale, 'appsActionStop')} aria-label={t(locale, 'appsActionStop')}><Square size={12} /></button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {subTab === 'volumes' && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>{t(locale, 'appsColVolume')}</th><th>{t(locale, 'appsColRegion')}</th><th>{t(locale, 'appsColSize')}</th><th>{t(locale, 'appsColState')}</th></tr>
                </thead>
                <tbody>
                  {detail.volumes.length === 0 ? (
                    <tr><td colSpan={4} className="empty-state">{t(locale, 'appsVolumesEmpty')}</td></tr>
                  ) : detail.volumes.map((v) => (
                    <tr key={v.volume_id}>
                      <td className="mono">{v.name} ({v.volume_id})</td>
                      <td className="mono">{v.region}</td>
                      <td className="num">{v.size_gb} GB</td>
                      <td><span className="badge badge-neutral">{translateStatus(locale, v.state)}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {subTab === 'secrets' && (
            <div>
              <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 0 }}>
                {t(locale, 'appsSecretsHint')}
              </p>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>{t(locale, 'appsColSecretName')}</th><th>{t(locale, 'appsColSecretDigest')}</th><th>{t(locale, 'appsColSecretCreated')}</th></tr></thead>
                  <tbody>
                    {secrets.length === 0 ? (
                      <tr><td colSpan={3} className="empty-state">{t(locale, 'appsSecretsEmpty')}</td></tr>
                    ) : secrets.map((s) => (
                      <tr key={s.name}>
                        <td className="mono">{s.name}</td>
                        <td className="mono" style={{ fontSize: 11 }}>{s.digest ?? '—'}</td>
                        <td>{formatRelativeTime(s.created_at, locale)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {subTab === 'logs' && (
            <div>
              <div style={{ marginBottom: 10 }}>
                <button className="btn btn-sm" onClick={loadLogs}>{t(locale, 'appsPollLogsBtn')}</button>
              </div>
              <pre className="code-block mono">
                {logs.length === 0
                  ? t(locale, 'appsLogsEmpty')
                  : logs.map((l) => `${l.timestamp} [${l.region}] [${l.level}] ${l.message}`).join('\n')}
              </pre>
            </div>
          )}

          {subTab === 'deploy' && (
            <form onSubmit={triggerDeploy} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="form-grid">
                <div className="field">
                  <label>{t(locale, 'appsDeployImageLabel')}</label>
                  <input className="input mono" value={deployImage} onChange={(e) => setDeployImage(e.target.value)} placeholder={t(locale, 'appsDeployImagePlaceholder')} />
                </div>
                <div className="field">
                  <label>{t(locale, 'appsDeployRefLabel')}</label>
                  <input className="input mono" value={deployRef} onChange={(e) => setDeployRef(e.target.value)} placeholder={t(locale, 'appsDeployRefPlaceholder')} />
                </div>
              </div>
              <div>
                <button className="btn btn-primary" type="submit">{t(locale, 'appsDeployTriggerBtn')}</button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
