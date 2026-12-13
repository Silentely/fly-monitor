import React, { useEffect, useState } from 'react';
import { Plus, Wifi, Trash2 } from 'lucide-react';
import { apiRequest, getCachedResponse } from '../lib/api';
import { t, translateStatus, type Locale } from '../lib/i18n';

export function ProxiesPage({ locale, runtime }: { locale: Locale; runtime: string }) {
  const [items, setItems] = useState<Array<Record<string, unknown>>>(
    () => getCachedResponse<{ items: Array<Record<string, unknown>> }>('/api/v1/proxies')?.items ?? [],
  );
  const [name, setName] = useState('');
  const [protocol, setProtocol] = useState<'direct' | 'http' | 'https' | 'socks5'>('direct');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('1080');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  const load = async () => {
    try {
      const res = await apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/proxies');
      setItems(res.items);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    try {
      await apiRequest('/api/v1/proxies', {
        method: 'POST',
        body: {
          name,
          protocol,
          host: protocol === 'direct' ? undefined : host,
          port: protocol === 'direct' ? undefined : Number(port),
          username: username || undefined,
          password: password || undefined,
        },
      });
      setName('');
      setHost('');
      setUsername('');
      setPassword('');
      await load();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const testProxy = async (id: string) => {
    setMsg(null);
    try {
      const res = await apiRequest<{ ok: boolean; latencyMs: number; error?: string }>(`/api/v1/proxies/${id}/test`, { method: 'POST' });
      setMsg(res.ok ? t(locale, 'proxiesTestOk', { latency: res.latencyMs }) : t(locale, 'proxiesTestFail', { error: res.error ?? '' }));
      await load();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const remove = async (id: string, name: string) => {
    if (!window.confirm(t(locale, 'proxiesDeleteConfirm', { name }))) return;
    setMsg(null);
    try {
      await apiRequest(`/api/v1/proxies/${id}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(locale, 'proxiesTitle')}</h1>
          <p className="page-subtitle">{t(locale, 'proxiesSubtitle')}</p>
        </div>
      </div>

      {runtime === 'cloudflare' && (
        <div className="alert-banner alert-warn">
          <span>
            {t(locale, 'proxiesCfNoticePrefix')}<strong>{t(locale, 'proxiesCfNoticeDirect')}</strong>
            {t(locale, 'proxiesCfNoticeMid')}<strong>{t(locale, 'proxiesCfNoticeDockerOnly')}</strong>
            {t(locale, 'proxiesCfNoticeSuffix')}
          </span>
        </div>
      )}

      {msg && <div className="alert-banner alert-info">{msg}</div>}

      <form className="card" style={{ marginBottom: 18 }} onSubmit={create}>
        <h2 className="card-title" style={{ marginBottom: 12 }}>{t(locale, 'proxiesAddTitle')}</h2>
        <div className="form-grid">
          <div className="field">
            <label>{t(locale, 'name')}</label>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={t(locale, 'proxiesNamePlaceholder')} required />
          </div>
          <div className="field">
            <label>{t(locale, 'proxiesProtocolLabel')}</label>
            <select className="select" value={protocol} onChange={(e) => setProtocol(e.target.value as typeof protocol)}>
              <option value="direct">{t(locale, 'proxiesProtocolDirect')}</option>
              <option value="http" disabled={runtime === 'cloudflare'}>{t(locale, 'proxiesProtocolHttp')}</option>
              <option value="https" disabled={runtime === 'cloudflare'}>{t(locale, 'proxiesProtocolHttps')}</option>
              <option value="socks5" disabled={runtime === 'cloudflare'}>{t(locale, 'proxiesProtocolSocks5')}</option>
            </select>
          </div>
          {protocol !== 'direct' && (
            <>
              <div className="field">
                <label>{t(locale, 'proxiesHostLabel')}</label>
                <input className="input mono" value={host} onChange={(e) => setHost(e.target.value)} placeholder={t(locale, 'proxiesHostPlaceholder')} required />
              </div>
              <div className="field">
                <label>{t(locale, 'proxiesPortLabel')}</label>
                <input className="input mono" type="number" value={port} onChange={(e) => setPort(e.target.value)} required />
              </div>
              <div className="field">
                <label>{t(locale, 'proxiesUsernameLabel')}</label>
                <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} />
              </div>
              <div className="field">
                <label>{t(locale, 'proxiesPasswordLabel')}</label>
                <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </div>
            </>
          )}
        </div>
        <button className="btn btn-primary" type="submit" style={{ marginTop: 12 }}><Plus size={14} /> {t(locale, 'proxiesSaveBtn')}</button>
      </form>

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
            {items.length === 0 ? (
              <tr><td colSpan={6} className="empty-state">{t(locale, 'proxiesEmpty')}</td></tr>
            ) : items.map((p) => (
              <tr key={String(p.id)}>
                <td style={{ fontWeight: 600 }}>{String(p.name)}</td>
                <td className="mono">{String(p.protocol).toUpperCase()}</td>
                <td className="mono">{p.host ? `${String(p.host)}:${String(p.port)}` : t(locale, 'direct')}</td>
                <td>
                  <span className={`badge ${p.status === 'healthy' ? 'badge-ok' : p.status === 'unhealthy' ? 'badge-err' : 'badge-neutral'}`}>
                    {translateStatus(locale, String(p.status))}
                  </span>
                </td>
                <td className="mono">{p.last_latency_ms ? `${String(p.last_latency_ms)} ms` : '—'}</td>
                <td style={{ textAlign: 'right' }}>
                  <div style={{ display: 'inline-flex', gap: 6 }}>
                    <button className="btn btn-sm" onClick={() => testProxy(String(p.id))}><Wifi size={12} /> {t(locale, 'proxiesTestBtn')}</button>
                    <button className="btn btn-sm btn-danger" onClick={() => remove(String(p.id), String(p.name))} title={t(locale, 'proxiesDeleteTitle')} aria-label={t(locale, 'proxiesDeleteTitle')}><Trash2 size={12} /></button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
