import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Eye, EyeOff, Plus, Trash2, Wifi } from 'lucide-react';
import { apiRequest, getCachedResponse } from '../lib/api';
import { t, translateStatus, type Locale } from '../lib/i18n';
import { Modal, StatusBadge, TableSkeletonRows, useConfirm, useToast } from '../components/ui';

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

export function ProxiesPage({ locale, runtime }: { locale: Locale; runtime: string }) {
  const [items, setItems] = useState<Array<Record<string, unknown>>>(
    () => getCachedResponse<{ items: Array<Record<string, unknown>> }>('/api/v1/proxies')?.items ?? [],
  );
  const [initialLoading, setInitialLoading] = useState(
    () => !getCachedResponse<{ items: Array<Record<string, unknown>> }>('/api/v1/proxies'),
  );
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState('');
  const [protocol, setProtocol] = useState<'direct' | 'http' | 'https' | 'socks5'>('direct');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('1080');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const formId = useId();
  const abortRef = useRef<AbortController | null>(null);
  const toast = useToast();
  const confirm = useConfirm();

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/proxies', {
        signal: controller.signal,
      });
      setItems(res.items);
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

  const resetForm = () => {
    setName('');
    setProtocol('direct');
    setHost('');
    setPort('1080');
    setUsername('');
    setPassword('');
    setShowPassword(false);
  };

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      await apiRequest('/api/v1/proxies', {
        method: 'POST',
        body: {
          name: name.trim(),
          protocol,
          host: protocol === 'direct' ? undefined : host.trim(),
          port: protocol === 'direct' ? undefined : Number(port),
          username: username.trim() || undefined,
          password: password || undefined,
        },
      });
      toast.success(t(locale, 'proxiesSaveBtn'));
      resetForm();
      setShowAdd(false);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const testProxy = async (id: string) => {
    if (busyId) return;
    setBusyId(id);
    try {
      const res = await apiRequest<{ ok: boolean; latencyMs: number; error?: string }>(`/api/v1/proxies/${id}/test`, {
        method: 'POST',
      });
      if (res.ok) {
        toast.success(t(locale, 'proxiesTestOk', { latency: res.latencyMs }));
      } else {
        toast.error(t(locale, 'proxiesTestFail', { error: res.error ?? '' }));
      }
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (id: string, itemName: string) => {
    if (busyId) return;
    await confirm({
      tone: 'danger',
      title: t(locale, 'proxiesDeleteTitle'),
      description: t(locale, 'proxiesDeleteConfirm', { name: itemName }),
      confirmText: t(locale, 'delete'),
      cancelText: t(locale, 'cancel'),
      onConfirm: async () => {
        setBusyId(id);
        try {
          await apiRequest(`/api/v1/proxies/${id}`, { method: 'DELETE' });
          toast.success(t(locale, 'delete'));
          await load();
        } finally {
          setBusyId(null);
        }
      },
    });
  };

  const dirty = Boolean(name.trim() || host.trim() || username.trim() || password);

  return (
    <div>
      <div className="page-header">
        <h1 className="page-title">{t(locale, 'proxiesTitle')}</h1>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              resetForm();
              setShowAdd(true);
            }}
          >
            <Plus size={14} /> {t(locale, 'proxiesAddTitle')}
          </button>
        </div>
      </div>

      {runtime === 'cloudflare' && (
        <div className="alert-banner alert-warn">
          <span>
            {t(locale, 'proxiesCfNoticePrefix')}
            <strong>{t(locale, 'proxiesCfNoticeDirect')}</strong>
            {t(locale, 'proxiesCfNoticeMid')}
            <strong>{t(locale, 'proxiesCfNoticeDockerOnly')}</strong>
            {t(locale, 'proxiesCfNoticeSuffix')}
          </span>
        </div>
      )}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t(locale, 'name')}</th>
              <th>{t(locale, 'proxiesColProtocol')}</th>
              <th>{t(locale, 'proxiesColEndpoint')}</th>
              <th>{t(locale, 'status')}</th>
              <th>{t(locale, 'proxiesColLatency')}</th>
              <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
            </tr>
          </thead>
          <tbody>
            {initialLoading && items.length === 0 ? (
              <TableSkeletonRows cols={6} rows={3} />
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={6} className="empty-state">
                  {t(locale, 'proxiesEmpty')}
                </td>
              </tr>
            ) : (
              items.map((p) => {
                const id = String(p.id);
                const status = String(p.status ?? 'unchecked');
                const rowBusy = busyId === id;
                const tone = status === 'healthy' ? 'ok' : status === 'unhealthy' ? 'err' : 'neutral';
                return (
                  <tr key={id}>
                    <td style={{ fontWeight: 600 }}>{String(p.name)}</td>
                    <td className="mono">{String(p.protocol).toUpperCase()}</td>
                    <td className="mono">{p.host ? `${String(p.host)}:${String(p.port)}` : t(locale, 'direct')}</td>
                    <td>
                      <StatusBadge tone={tone}>{translateStatus(locale, status)}</StatusBadge>
                    </td>
                    <td className="mono">{p.last_latency_ms ? `${String(p.last_latency_ms)} ms` : '—'}</td>
                    <td style={{ textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: 6 }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={rowBusy}
                          onClick={() => void testProxy(id)}
                        >
                          <Wifi size={12} /> {t(locale, 'proxiesTestBtn')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={rowBusy}
                          onClick={() => void remove(id, String(p.name))}
                          title={t(locale, 'proxiesDeleteTitle')}
                          aria-label={t(locale, 'proxiesDeleteTitle')}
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
      <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '10px 0 0' }}>
        {t(locale, 'proxiesSubtitle')}
      </p>

      <Modal
        open={showAdd}
        onClose={() => setShowAdd(false)}
        title={t(locale, 'proxiesAddTitle')}
        size="md"
        busy={submitting}
        dirty={dirty}
        dirtyHint={t(locale, 'discardChangesHint')}
        discardLabel={t(locale, 'discardBtn')}
        keepEditingLabel={t(locale, 'keepEditingBtn')}
        closeLabel={t(locale, 'close')}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setShowAdd(false)} disabled={submitting}>
              {t(locale, 'cancel')}
            </button>
            <button type="submit" form={formId} className="btn btn-primary" disabled={submitting}>
              {submitting ? t(locale, 'submitting') : t(locale, 'proxiesSaveBtn')}
            </button>
          </>
        }
      >
        <form id={formId} onSubmit={create} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="form-grid">
            <div className="field">
              <label>{t(locale, 'name')}</label>
              <input
                className="input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t(locale, 'proxiesNamePlaceholder')}
                required
              />
            </div>
            <div className="field">
              <label>{t(locale, 'proxiesProtocolLabel')}</label>
              <select
                className="select"
                value={protocol}
                onChange={(e) => setProtocol(e.target.value as typeof protocol)}
              >
                <option value="direct">{t(locale, 'proxiesProtocolDirect')}</option>
                <option value="http" disabled={runtime === 'cloudflare'}>
                  {t(locale, 'proxiesProtocolHttp')}
                </option>
                <option value="https" disabled={runtime === 'cloudflare'}>
                  {t(locale, 'proxiesProtocolHttps')}
                </option>
                <option value="socks5" disabled={runtime === 'cloudflare'}>
                  {t(locale, 'proxiesProtocolSocks5')}
                </option>
              </select>
            </div>
          </div>

          {protocol !== 'direct' && (
            <>
              <div className="form-grid">
                <div className="field">
                  <label>{t(locale, 'proxiesHostLabel')}</label>
                  <input
                    className="input mono"
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder={t(locale, 'proxiesHostPlaceholder')}
                    required
                  />
                </div>
                <div className="field">
                  <label>{t(locale, 'proxiesPortLabel')}</label>
                  <input
                    className="input mono"
                    type="number"
                    min={1}
                    max={65535}
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                    required
                  />
                </div>
              </div>
              <div className="form-grid">
                <div className="field">
                  <label>{t(locale, 'proxiesUsernameLabel')}</label>
                  <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} />
                </div>
                <div className="field">
                  <label>{t(locale, 'proxiesPasswordLabel')}</label>
                  <div className="input-with-addon">
                    <input
                      className="input"
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <button
                      type="button"
                      className="input-addon-btn"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? t(locale, 'hidePassword') : t(locale, 'showPassword')}
                    >
                      {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}
        </form>
      </Modal>
    </div>
  );
}
