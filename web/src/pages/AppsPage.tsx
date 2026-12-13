import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Square,
  RotateCw,
  Pause,
  Terminal,
  Rocket,
  Search,
  ExternalLink,
  Plus,
  Trash2,
  Copy,
  ShieldOff,
  ShieldCheck,
  Globe,
  RotateCcw,
  RefreshCw,
} from 'lucide-react';
import { apiRequest, formatRelativeTime, getCachedResponse } from '../lib/api';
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

interface AccountOpt {
  id: string;
  name: string;
  organizations: Array<{ fly_org_slug: string; name: string }>;
}

interface DeploymentRow {
  id: string;
  remote_deployment_id?: string | null;
  deploy_type: string;
  status: string;
  image_ref: string | null;
  previous_image_ref?: string | null;
  source_ref: string | null;
  started_at: string;
}

function getAppBadgeClass(status: string): string {
  if (status === 'running') return 'badge-ok';
  if (status === 'unhealthy' || status === 'failed') return 'badge-err';
  if (status === 'deploying' || status === 'suspended') return 'badge-info';
  return 'badge-neutral';
}

function getMachineBadgeClass(m: MachineRow): string {
  if (m.state === 'failed') return 'badge-err';
  if (m.state === 'started') return m.health_status === 'critical' ? 'badge-err' : 'badge-ok';
  if (['starting', 'replacing', 'created'].includes(m.state)) return 'badge-info';
  if (m.state === 'suspended') return 'badge-info';
  if (m.state === 'stopped' && m.auto_stop && m.auto_stop !== 'off') return 'badge-neutral';
  return 'badge-warn';
}

export function AppsPage({ locale }: { locale: Locale }) {
  const [apps, setApps] = useState<AppRow[]>(() => getCachedResponse<{ items: AppRow[] }>('/api/v1/apps?pageSize=100')?.items ?? []);
  const [accounts, setAccounts] = useState<AccountOpt[]>(() => getCachedResponse<{ items: AccountOpt[] }>('/api/v1/accounts')?.items ?? []);
  const [search, setSearch] = useState('');
  const [selectedApp, setSelectedApp] = useState<string | null>(null);
  const selection = useRef<{ name: string; accountId: string; controller: AbortController } | null>(null);
  useEffect(() => () => selection.current?.controller.abort(), []);
  const [detail, setDetail] = useState<{
    app: AppRow & { officialConsoleUrl?: string };
    machines: MachineRow[];
    volumes: Array<{ volume_id: string; name: string; size_gb: number; region: string; state: string }>;
    deployments: DeploymentRow[];
  } | null>(null);
  const [subTab, setSubTab] = useState<'machines' | 'volumes' | 'networking' | 'logs' | 'deploy' | 'secrets'>('machines');
  const [logs, setLogs] = useState<Array<{ id: string; timestamp: string; level: string; region: string; message: string }>>([]);
  const [logsNextToken, setLogsNextToken] = useState<string | null>(null);
  const [secrets, setSecrets] = useState<Array<{ name: string; digest?: string; created_at?: string }>>([]);
  const [secretKey, setSecretKey] = useState('');
  const [secretVal, setSecretVal] = useState('');
  const [networking, setNetworking] = useState<{
    ips: Array<Record<string, unknown>>;
    certificates: Array<Record<string, unknown>>;
  }>({ ips: [], certificates: [] });
  const [remoteDeployments, setRemoteDeployments] = useState<{
    remote: Array<Record<string, unknown>>;
    remoteAvailable: boolean;
    remoteNote: string | null;
  } | null>(null);
  const [deployImage, setDeployImage] = useState('');
  const [deployRef, setDeployRef] = useState('');
  const [pullingLatest, setPullingLatest] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [newAppAccountId, setNewAppAccountId] = useState('');
  const [newAppOrgSlug, setNewAppOrgSlug] = useState('');
  const [newAppName, setNewAppName] = useState('');
  const [msg, setMsg] = useState<{ type: 'info' | 'err'; text: string } | null>(null);

  const loadApps = async (signal?: AbortSignal) => {
    try {
      const res = await apiRequest<{ items: AppRow[] }>(`/api/v1/apps?q=${encodeURIComponent(search)}`, { signal });
      setApps(res.items);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void loadApps(controller.signal);
    return () => controller.abort();
  }, [search]);

  useEffect(() => {
    const controller = new AbortController();
    void apiRequest<{ items: AccountOpt[] }>('/api/v1/accounts', { signal: controller.signal })
      .then((res) => {
        setAccounts(res.items);
        if (res.items[0]) {
          setNewAppAccountId(res.items[0].id);
          if (res.items[0].organizations[0]) {
            setNewAppOrgSlug(res.items[0].organizations[0].fly_org_slug);
          }
        }
      })
      .catch((err) => {
        if ((err instanceof DOMException || err instanceof Error) && err.name === 'AbortError') return;
        setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
      });
    return () => controller.abort();
  }, []);

  const openApp = async (appName: string, accountId: string, keepSubTab = false) => {
    if (keepSubTab && (selection.current?.name !== appName || selection.current.accountId !== accountId)) return;
    selection.current?.controller.abort();
    const current = { name: appName, accountId, controller: new AbortController() };
    selection.current = current;
    setSelectedApp(appName);
    if (!keepSubTab) {
      setDetail(null);
      setSubTab('machines');
      setLogs([]);
      setLogsNextToken(null);
      setRemoteDeployments(null);
    }
    try {
      const res = await apiRequest<typeof detail>(`/api/v1/apps/${encodeURIComponent(appName)}?accountId=${encodeURIComponent(accountId)}`, { signal: current.controller.signal });
      if (selection.current === current) setDetail(res);
    } catch (err) {
      if (selection.current !== current || current.controller.signal.aborted) return;
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleCreateApp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyAction === 'create-app') return;
    setMsg(null);
    setBusyAction('create-app');
    try {
      await apiRequest('/api/v1/apps', {
        method: 'POST',
        body: { accountId: newAppAccountId, orgSlug: newAppOrgSlug, appName: newAppName.trim() },
      });
      setMsg({ type: 'info', text: t(locale, 'appsCreatedMsg', { app: newAppName.trim() }) });
      setNewAppName('');
      setShowCreate(false);
      await loadApps();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyAction((prev) => (prev === 'create-app' ? null : prev));
    }
  };

  const handleDeleteApp = async () => {
    if (!detail || busyAction === 'delete-app') return;
    const current = selection.current;
    const appName = detail.app.app_name;
    const typed = window.prompt(t(locale, 'appsDeletePrompt', { app: appName }));
    if (typed !== appName) return;
    setMsg(null);
    setBusyAction('delete-app');
    try {
      await apiRequest(`/api/v1/apps/${encodeURIComponent(appName)}?accountId=${encodeURIComponent(detail.app.account_id)}`, {
        method: 'DELETE',
      });
      if (selection.current === current) {
        current?.controller.abort();
        selection.current = null;
        setDetail(null);
        setSelectedApp(null);
      }
      setMsg({ type: 'info', text: t(locale, 'appsDeletedMsg', { app: appName }) });
      await loadApps();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyAction((prev) => (prev === 'delete-app' ? null : prev));
    }
  };

  const machineAction = async (
    machineId: string,
    action: 'start' | 'stop' | 'restart' | 'suspend' | 'cordon' | 'uncordon',
  ) => {
    const key = `machine:${machineId}`;
    if (!detail || busyAction === key) return;
    const actionLabelMap = {
      start: t(locale, 'appsActionStart'),
      stop: t(locale, 'appsActionStop'),
      restart: t(locale, 'appsActionRestart'),
      suspend: t(locale, 'appsActionSuspend'),
      cordon: t(locale, 'appsActionCordon'),
      uncordon: t(locale, 'appsActionUncordon'),
    };
    const actionLabel = actionLabelMap[action];
    if (
      (action === 'stop' || action === 'restart' || action === 'cordon') &&
      !window.confirm(t(locale, 'appsConfirmMachineAction', { action: actionLabel, id: machineId }))
    ) {
      return;
    }
    setMsg(null);
    setBusyAction(key);
    try {
      await apiRequest(`/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/machines/${machineId}/action`, {
        method: 'POST',
        body: { accountId: detail.app.account_id, action },
      });
      setMsg({ type: 'info', text: t(locale, 'appsMachineActionSent', { action: actionLabel, id: machineId }) });
      await openApp(detail.app.app_name, detail.app.account_id, true);
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyAction((prev) => (prev === key ? null : prev));
    }
  };

  const cloneMachine = async (machineId: string) => {
    const key = `machine:${machineId}`;
    if (!detail || busyAction === key) return;
    if (!window.confirm(t(locale, 'appsConfirmClone', { id: machineId, app: detail.app.app_name }))) return;
    setMsg(null);
    setBusyAction(key);
    try {
      await apiRequest(`/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/machines/${machineId}/clone`, {
        method: 'POST',
        body: { accountId: detail.app.account_id },
      });
      setMsg({ type: 'info', text: t(locale, 'appsMachineCloned', { id: machineId }) });
      await openApp(detail.app.app_name, detail.app.account_id, true);
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyAction((prev) => (prev === key ? null : prev));
    }
  };

  const loadLogs = async (append = false) => {
    if (!detail || busyAction === 'logs') return;
    setMsg(null);
    setBusyAction('logs');
    try {
      const qs = new URLSearchParams({ accountId: detail.app.account_id });
      if (append && logsNextToken) qs.set('nextToken', logsNextToken);
      const res = await apiRequest<{ entries: typeof logs; nextToken: string | null }>(
        `/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/logs?${qs.toString()}`,
      );
      setLogs((prev) => (append ? [...prev, ...res.entries].slice(-200) : res.entries));
      setLogsNextToken(res.nextToken ?? null);
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyAction((prev) => (prev === 'logs' ? null : prev));
    }
  };

  const loadSecrets = async () => {
    if (!detail) return;
    setMsg(null);
    try {
      const res = await apiRequest<{ secrets: typeof secrets }>(
        `/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/secrets?accountId=${encodeURIComponent(detail.app.account_id)}`,
      );
      setSecrets(res.secrets);
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSetSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !secretKey.trim() || busyAction === 'secret:set') return;
    setMsg(null);
    setBusyAction('secret:set');
    try {
      await apiRequest(`/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/secrets`, {
        method: 'POST',
        body: { accountId: detail.app.account_id, values: { [secretKey.trim()]: secretVal } },
      });
      setMsg({ type: 'info', text: t(locale, 'appsSecretSaved', { key: secretKey.trim() }) });
      setSecretKey('');
      setSecretVal('');
      await loadSecrets();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyAction((prev) => (prev === 'secret:set' ? null : prev));
    }
  };

  const handleDeleteSecret = async (key: string) => {
    const actionKey = `secret:delete:${key}`;
    if (!detail || busyAction === actionKey) return;
    if (!window.confirm(t(locale, 'appsSecretDeleteConfirm', { key, app: detail.app.app_name }))) return;
    setMsg(null);
    setBusyAction(actionKey);
    try {
      await apiRequest(
        `/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/secrets/${encodeURIComponent(key)}?accountId=${encodeURIComponent(detail.app.account_id)}`,
        { method: 'DELETE' },
      );
      setMsg({ type: 'info', text: t(locale, 'appsSecretDeleted', { key }) });
      await loadSecrets();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyAction((prev) => (prev === actionKey ? null : prev));
    }
  };

  const loadNetworking = async () => {
    if (!detail) return;
    setMsg(null);
    try {
      const res = await apiRequest<typeof networking>(
        `/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/networking?accountId=${encodeURIComponent(detail.app.account_id)}`,
      );
      setNetworking(res);
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const loadDeployments = async () => {
    const current = selection.current;
    if (!detail || !current || detail.app.app_name !== current.name || detail.app.account_id !== current.accountId) return;
    try {
      const res = await apiRequest<{
        local: DeploymentRow[];
        remote: Array<Record<string, unknown>>;
        remoteAvailable: boolean;
        remoteNote: string | null;
      }>(`/api/v1/apps/${encodeURIComponent(current.name)}/deployments?accountId=${encodeURIComponent(current.accountId)}`, { signal: current.controller.signal });
      if (selection.current !== current) return;
      setRemoteDeployments({
        remote: res.remote,
        remoteAvailable: res.remoteAvailable,
        remoteNote: res.remoteNote,
      });
      setDetail((prev) => (prev ? { ...prev, deployments: res.local } : prev));
    } catch (err) {
      if (selection.current !== current || current.controller.signal.aborted) return;
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const triggerDeploy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || busyAction === 'deploy') return;
    if (!window.confirm(t(locale, 'appsDeployConfirm', { app: detail.app.app_name }))) return;
    setMsg(null);
    setBusyAction('deploy');
    try {
      await apiRequest(`/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/deployments`, {
        method: 'POST',
        body: {
          accountId: detail.app.account_id,
          deployType: deployImage.trim() ? 'image' : 'source',
          image: deployImage.trim() || undefined,
          ref: deployRef.trim() || undefined,
        },
      });
      setMsg({ type: 'info', text: t(locale, 'appsDeploySubmitted') });
      setDeployImage('');
      setDeployRef('');
      await openApp(detail.app.app_name, detail.app.account_id, true);
      await loadDeployments();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyAction((prev) => (prev === 'deploy' ? null : prev));
    }
  };

  const triggerPullLatest = async () => {
    if (!detail || pullingLatest) return;
    const currentImage = detail.app.current_image?.trim();
    if (!currentImage || detail.machines.length === 0) return;
    if (
      !window.confirm(
        t(locale, 'appsPullLatestConfirm', { app: detail.app.app_name, image: currentImage }),
      )
    ) {
      return;
    }
    setMsg(null);
    setPullingLatest(true);
    try {
      const res = await apiRequest<{
        updated: boolean;
        reason?: string;
        digest?: string;
        updatedMachines?: string[];
      }>(`/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/deployments`, {
        method: 'POST',
        body: {
          accountId: detail.app.account_id,
          deployType: 'pull_latest',
        },
      });
      const shortDigest = res.digest ? res.digest.slice(0, 19) : '—';
      if (!res.updated) {
        setMsg({
          type: 'info',
          text: t(locale, 'appsPullLatestAlreadyLatest', {
            app: detail.app.app_name,
            digest: shortDigest,
          }),
        });
      } else {
        setMsg({
          type: 'info',
          text: t(locale, 'appsPullLatestUpdated', {
            app: detail.app.app_name,
            digest: shortDigest,
            count: res.updatedMachines?.length ?? 0,
          }),
        });
        await openApp(detail.app.app_name, detail.app.account_id, true);
        if (subTab === 'deploy') {
          await loadDeployments();
        }
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      setMsg({ type: 'err', text: t(locale, 'appsPullLatestFailed', { reason }) });
    } finally {
      setPullingLatest(false);
    }
  };

  const triggerRollback = async (targetImage: string) => {
    if (!detail || busyAction === 'rollback') return;
    if (!window.confirm(t(locale, 'appsDeployRollbackConfirm', { app: detail.app.app_name, image: targetImage }))) return;
    setMsg(null);
    setBusyAction('rollback');
    try {
      await apiRequest(`/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/deployments`, {
        method: 'POST',
        body: {
          accountId: detail.app.account_id,
          deployType: 'rollback',
          image: targetImage,
        },
      });
      setMsg({ type: 'info', text: t(locale, 'appsDeploySubmitted') });
      await openApp(detail.app.app_name, detail.app.account_id, true);
      await loadDeployments();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyAction((prev) => (prev === 'rollback' ? null : prev));
    }
  };

  const remoteDeployAction = async (deploymentId: string, action: 'retry' | 'cancel') => {
    const key = `remote-deploy:${deploymentId}`;
    if (!detail || busyAction === key) return;
    setMsg(null);
    setBusyAction(key);
    try {
      await apiRequest(`/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/deployments/${encodeURIComponent(deploymentId)}/${action}`, {
        method: 'POST',
        body: { accountId: detail.app.account_id },
      });
      setMsg({ type: 'info', text: t(locale, 'appsDeployActionDone', { action, id: deploymentId }) });
      await loadDeployments();
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyAction((prev) => (prev === key ? null : prev));
    }
  };

  const previousRollbackImage =
    detail?.deployments.find((d) => d.previous_image_ref && d.previous_image_ref !== detail.app.current_image)?.previous_image_ref ?? null;

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(locale, 'appsTitle')}</h1>
          <p className="page-subtitle">{t(locale, 'appsSubtitle')}</p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <div style={{ position: 'relative', width: 240 }}>
            <Search size={14} style={{ position: 'absolute', left: 10, top: 10, color: 'var(--text-muted)' }} />
            <input
              className="input"
              style={{ paddingLeft: 32 }}
              placeholder={t(locale, 'appsFilterPlaceholder')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <button className="btn btn-primary" onClick={() => setShowCreate((v) => !v)} disabled={accounts.length === 0}>
            <Plus size={14} /> {t(locale, 'appsCreateBtn')}
          </button>
        </div>
      </div>

      {msg && <div className={`alert-banner ${msg.type === 'err' ? 'alert-err' : 'alert-info'}`}>{msg.text}</div>}

      {showCreate && (
        <form className="card" style={{ marginBottom: 18 }} onSubmit={handleCreateApp}>
          <h2 className="card-title" style={{ marginBottom: 12 }}>{t(locale, 'appsCreateTitle')}</h2>
          <div className="form-grid">
            <div className="field">
              <label>{t(locale, 'appsCreateAccountLabel')}</label>
              <select
                className="select"
                value={newAppAccountId}
                onChange={(e) => {
                  const id = e.target.value;
                  setNewAppAccountId(id);
                  const acc = accounts.find((a) => a.id === id);
                  if (acc?.organizations[0]) setNewAppOrgSlug(acc.organizations[0].fly_org_slug);
                }}
                required
              >
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>{t(locale, 'appsCreateOrgLabel')}</label>
              <input className="input mono" value={newAppOrgSlug} onChange={(e) => setNewAppOrgSlug(e.target.value)} required />
            </div>
            <div className="field">
              <label>{t(locale, 'appsCreateNameLabel')}</label>
              <input
                className="input mono"
                value={newAppName}
                onChange={(e) => setNewAppName(e.target.value)}
                placeholder={t(locale, 'appsCreateNamePlaceholder')}
                required
              />
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <button className="btn btn-primary" type="submit" disabled={busyAction === 'create-app'}>
              {t(locale, 'appsCreateSubmitBtn')}
            </button>
            <button className="btn" type="button" onClick={() => setShowCreate(false)} disabled={busyAction === 'create-app'}>
              {t(locale, 'cancel')}
            </button>
          </div>
        </form>
      )}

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
                  onClick={() => openApp(a.app_name, a.account_id)}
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
                    <span className={`badge ${getAppBadgeClass(a.status)}`}>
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
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                className="btn btn-sm btn-primary"
                onClick={triggerPullLatest}
                disabled={pullingLatest || !detail.app.current_image || detail.machines.length === 0}
                title={
                  !detail.app.current_image || detail.machines.length === 0
                    ? t(locale, 'appsPullLatestDisabledHint')
                    : t(locale, 'appsPullLatestBtn')
                }
              >
                <RefreshCw size={12} /> {pullingLatest ? t(locale, 'appsPullLatestChecking') : t(locale, 'appsPullLatestBtn')}
              </button>
              {detail.app.officialConsoleUrl && (
                <a className="btn btn-sm" href={detail.app.officialConsoleUrl} target="_blank" rel="noreferrer">
                  {t(locale, 'appsFlyDashboard')} <ExternalLink size={12} />
                </a>
              )}
              <button className="btn btn-sm btn-danger" onClick={handleDeleteApp} disabled={busyAction === 'delete-app'}>
                <Trash2 size={12} /> {t(locale, 'appsDeleteBtn')}
              </button>
            </div>
          </div>

          <div className="tabs">
            <button className={`tab-btn ${subTab === 'machines' ? 'active' : ''}`} onClick={() => setSubTab('machines')}>
              {t(locale, 'appsTabMachines', { count: detail.machines.length })}
            </button>
            <button className={`tab-btn ${subTab === 'volumes' ? 'active' : ''}`} onClick={() => setSubTab('volumes')}>
              {t(locale, 'appsTabVolumes', { count: detail.volumes.length })}
            </button>
            <button className={`tab-btn ${subTab === 'networking' ? 'active' : ''}`} onClick={() => { setSubTab('networking'); void loadNetworking(); }}>
              <Globe size={12} style={{ marginRight: 4 }} /> {t(locale, 'appsTabNetworking')}
            </button>
            <button className={`tab-btn ${subTab === 'secrets' ? 'active' : ''}`} onClick={() => { setSubTab('secrets'); void loadSecrets(); }}>
              {t(locale, 'appsTabSecrets')}
            </button>
            <button className={`tab-btn ${subTab === 'logs' ? 'active' : ''}`} onClick={() => { setSubTab('logs'); void loadLogs(false); }}>
              <Terminal size={12} style={{ marginRight: 4 }} /> {t(locale, 'appsTabLogs')}
            </button>
            <button className={`tab-btn ${subTab === 'deploy' ? 'active' : ''}`} onClick={() => { setSubTab('deploy'); void loadDeployments(); }}>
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
                  {detail.machines.length === 0 ? (
                    <tr><td colSpan={5} className="empty-state">{t(locale, 'appsEmpty')}</td></tr>
                  ) : detail.machines.map((m) => (
                    <tr key={m.machine_id}>
                      <td>
                        <div className="mono" style={{ fontWeight: 600 }}>{m.machine_id}</div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{m.name}</div>
                      </td>
                      <td className="mono">{m.region}</td>
                      <td>
                        <span className={`badge ${getMachineBadgeClass(m)}`}>
                          {translateStatus(locale, m.state)}
                        </span>{' '}
                        {m.state === 'started' && m.health_status && m.health_status !== 'unknown' && (
                          <span className={`badge ${m.health_status === 'passing' ? 'badge-ok' : m.health_status === 'critical' ? 'badge-err' : 'badge-warn'}`}>
                            {translateStatus(locale, m.health_status)}
                          </span>
                        )}{' '}
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {t(locale, 'appsAutoStopPrefix', { value: translateAutoStop(locale, m.auto_stop) })}
                        </span>
                      </td>
                      <td className="mono">{m.cpus ?? '?'} vCPU · {m.memory_mb ?? '?'} MB</td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', gap: 4 }}>
                          <button className="btn btn-sm" onClick={() => machineAction(m.machine_id, 'start')} disabled={busyAction === `machine:${m.machine_id}`} title={t(locale, 'appsActionStart')} aria-label={t(locale, 'appsActionStart')}><Play size={12} /></button>
                          <button className="btn btn-sm" onClick={() => machineAction(m.machine_id, 'restart')} disabled={busyAction === `machine:${m.machine_id}`} title={t(locale, 'appsActionRestart')} aria-label={t(locale, 'appsActionRestart')}><RotateCw size={12} /></button>
                          <button className="btn btn-sm" onClick={() => machineAction(m.machine_id, 'suspend')} disabled={busyAction === `machine:${m.machine_id}`} title={t(locale, 'appsActionSuspend')} aria-label={t(locale, 'appsActionSuspend')}><Pause size={12} /></button>
                          <button className="btn btn-sm" onClick={() => machineAction(m.machine_id, 'cordon')} disabled={busyAction === `machine:${m.machine_id}`} title={t(locale, 'appsActionCordon')} aria-label={t(locale, 'appsActionCordon')}><ShieldOff size={12} /></button>
                          <button className="btn btn-sm" onClick={() => machineAction(m.machine_id, 'uncordon')} disabled={busyAction === `machine:${m.machine_id}`} title={t(locale, 'appsActionUncordon')} aria-label={t(locale, 'appsActionUncordon')}><ShieldCheck size={12} /></button>
                          <button className="btn btn-sm" onClick={() => cloneMachine(m.machine_id)} disabled={busyAction === `machine:${m.machine_id}`} title={t(locale, 'appsActionClone')} aria-label={t(locale, 'appsActionClone')}><Copy size={12} /></button>
                          <button className="btn btn-sm btn-danger" onClick={() => machineAction(m.machine_id, 'stop')} disabled={busyAction === `machine:${m.machine_id}`} title={t(locale, 'appsActionStop')} aria-label={t(locale, 'appsActionStop')}><Square size={12} /></button>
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

          {subTab === 'networking' && (
            <div className="grid-2">
              <div>
                <h3 style={{ fontSize: 13, marginTop: 0 }}>{t(locale, 'appsNetIpsTitle')}</h3>
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>IP</th><th>{t(locale, 'type')}</th><th>{t(locale, 'appsColRegion')}</th></tr></thead>
                    <tbody>
                      {networking.ips.length === 0 ? (
                        <tr><td colSpan={3} className="empty-state">{t(locale, 'appsNetIpsEmpty')}</td></tr>
                      ) : networking.ips.map((ip, idx) => (
                        <tr key={String(ip.ip ?? ip.address ?? idx)}>
                          <td className="mono">{String(ip.ip ?? ip.address ?? '—')}</td>
                          <td className="mono">{String(ip.type ?? '—')}</td>
                          <td className="mono">{String(ip.region ?? 'global')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              <div>
                <h3 style={{ fontSize: 13, marginTop: 0 }}>{t(locale, 'appsNetCertsTitle')}</h3>
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>Hostname</th><th>{t(locale, 'status')}</th></tr></thead>
                    <tbody>
                      {networking.certificates.length === 0 ? (
                        <tr><td colSpan={2} className="empty-state">{t(locale, 'appsNetCertsEmpty')}</td></tr>
                      ) : networking.certificates.map((cert, idx) => (
                        <tr key={String(cert.hostname ?? idx)}>
                          <td className="mono">{String(cert.hostname ?? '—')}</td>
                          <td><span className="badge badge-neutral">{String(cert.client_status ?? cert.status ?? 'configured')}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {subTab === 'secrets' && (
            <div>
              <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 0 }}>
                {t(locale, 'appsSecretsHint')}
              </p>
              <form onSubmit={handleSetSecret} style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
                <input
                  className="input mono"
                  style={{ flex: '1 1 180px' }}
                  value={secretKey}
                  onChange={(e) => setSecretKey(e.target.value)}
                  placeholder={t(locale, 'appsSecretKeyLabel')}
                  required
                />
                <input
                  className="input mono"
                  type="password"
                  style={{ flex: '2 1 240px' }}
                  value={secretVal}
                  onChange={(e) => setSecretVal(e.target.value)}
                  placeholder={t(locale, 'appsSecretValueLabel')}
                  required
                />
                <button className="btn btn-primary" type="submit" disabled={busyAction === 'secret:set'}>
                  {t(locale, 'appsSecretSetBtn')}
                </button>
              </form>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>{t(locale, 'appsColSecretName')}</th>
                      <th>{t(locale, 'appsColSecretDigest')}</th>
                      <th>{t(locale, 'appsColSecretCreated')}</th>
                      <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {secrets.length === 0 ? (
                      <tr><td colSpan={4} className="empty-state">{t(locale, 'appsSecretsEmpty')}</td></tr>
                    ) : secrets.map((s) => (
                      <tr key={s.name}>
                        <td className="mono">{s.name}</td>
                        <td className="mono" style={{ fontSize: 11 }}>{s.digest ?? '—'}</td>
                        <td>{formatRelativeTime(s.created_at, locale)}</td>
                        <td style={{ textAlign: 'right' }}>
                          <button className="btn btn-sm btn-danger" onClick={() => handleDeleteSecret(s.name)} disabled={busyAction === `secret:delete:${s.name}`} title={t(locale, 'delete')} aria-label={t(locale, 'delete')}>
                            <Trash2 size={12} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {subTab === 'logs' && (
            <div>
              <div style={{ marginBottom: 10, display: 'flex', gap: 8 }}>
                <button className="btn btn-sm" onClick={() => loadLogs(false)} disabled={busyAction === 'logs'}>{t(locale, 'appsPollLogsBtn')}</button>
                {logsNextToken && (
                  <button className="btn btn-sm" onClick={() => loadLogs(true)} disabled={busyAction === 'logs'}>{t(locale, 'appsLogsLoadMoreBtn')}</button>
                )}
              </div>
              <pre className="code-block mono">
                {logs.length === 0
                  ? t(locale, 'appsLogsEmpty')
                  : logs.map((l) => `${l.timestamp} [${l.region}] [${l.level}] ${l.message}`).join('\n')}
              </pre>
            </div>
          )}

          {subTab === 'deploy' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: 0 }}>{t(locale, 'appsDeployModeHint')}</p>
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
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button className="btn btn-primary" type="submit" disabled={busyAction === 'deploy'}>
                    {t(locale, 'appsDeployTriggerBtn')}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={triggerPullLatest}
                    disabled={pullingLatest || !detail.app.current_image || detail.machines.length === 0}
                    title={
                      !detail.app.current_image || detail.machines.length === 0
                        ? t(locale, 'appsPullLatestDisabledHint')
                        : t(locale, 'appsPullLatestBtn')
                    }
                  >
                    <RefreshCw size={13} /> {pullingLatest ? t(locale, 'appsPullLatestChecking') : t(locale, 'appsPullLatestBtn')}
                  </button>
                  {previousRollbackImage && (
                    <button type="button" className="btn" onClick={() => triggerRollback(previousRollbackImage)} disabled={busyAction === 'rollback'}>
                      <RotateCcw size={13} /> {t(locale, 'appsDeployRollbackBtn')} ({previousRollbackImage})
                    </button>
                  )}
                </div>
              </form>

              <div>
                <h3 style={{ fontSize: 13, margin: '0 0 8px' }}>{t(locale, 'appsDeployHistoryTitle')}</h3>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>ID</th>
                        <th>{t(locale, 'type')}</th>
                        <th>Ref / Image</th>
                        <th>{t(locale, 'status')}</th>
                        <th>{t(locale, 'diagColTime')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.deployments.length === 0 ? (
                        <tr><td colSpan={5} className="empty-state">{t(locale, 'appsDeployHistoryEmpty')}</td></tr>
                      ) : detail.deployments.map((d) => (
                        <tr key={d.id}>
                          <td className="mono">{d.id}</td>
                          <td className="mono">{d.deploy_type}</td>
                          <td className="mono" style={{ fontSize: 11 }}>{d.image_ref ?? d.source_ref ?? '—'}</td>
                          <td><span className={`badge ${d.status === 'succeeded' ? 'badge-ok' : d.status === 'failed' ? 'badge-err' : 'badge-info'}`}>{translateStatus(locale, d.status)}</span></td>
                          <td>{formatRelativeTime(d.started_at, locale)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {remoteDeployments && (
                <div>
                  <h3 style={{ fontSize: 13, margin: '0 0 8px' }}>{t(locale, 'appsDeployRemoteTitle')}</h3>
                  {!remoteDeployments.remoteAvailable ? (
                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      {t(locale, 'appsDeployRemoteUnavailable', { note: remoteDeployments.remoteNote ?? '—' })}
                    </div>
                  ) : (
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>ID</th>
                            <th>Ref</th>
                            <th>{t(locale, 'status')}</th>
                            <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {remoteDeployments.remote.length === 0 ? (
                            <tr><td colSpan={4} className="empty-state">{t(locale, 'appsDeployHistoryEmpty')}</td></tr>
                          ) : remoteDeployments.remote.map((rd, idx) => {
                            const rId = String(rd.id ?? idx);
                            const rStatus = String(rd.status ?? 'unknown');
                            return (
                              <tr key={rId}>
                                <td className="mono">{rId}</td>
                                <td className="mono">{String(rd.ref ?? rd.git_sha ?? '—')}</td>
                                <td><span className="badge badge-neutral">{translateStatus(locale, rStatus)}</span></td>
                                <td style={{ textAlign: 'right' }}>
                                  <div style={{ display: 'inline-flex', gap: 6 }}>
                                    <button className="btn btn-sm" onClick={() => remoteDeployAction(rId, 'retry')} disabled={busyAction === `remote-deploy:${rId}`}>{t(locale, 'appsDeployRetryBtn')}</button>
                                    {['running', 'pending', 'queued'].includes(rStatus.toLowerCase()) && (
                                      <button className="btn btn-sm btn-danger" onClick={() => remoteDeployAction(rId, 'cancel')} disabled={busyAction === `remote-deploy:${rId}`}>{t(locale, 'appsDeployCancelBtn')}</button>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
