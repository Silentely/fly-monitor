import React, { useEffect, useState } from 'react';
import { Plus, Wifi, Trash2 } from 'lucide-react';
import { apiRequest } from '../lib/api';

export function ProxiesPage({ runtime }: { runtime: string }) {
  const [items, setItems] = useState<Array<Record<string, unknown>>>([]);
  const [name, setName] = useState('');
  const [protocol, setProtocol] = useState<'direct' | 'http' | 'https' | 'socks5'>('direct');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('1080');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  const load = async () => {
    const res = await apiRequest<{ items: Array<Record<string, unknown>> }>('/api/v1/proxies');
    setItems(res.items);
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
    const res = await apiRequest<{ ok: boolean; latencyMs: number; error?: string }>(`/api/v1/proxies/${id}/test`, { method: 'POST' });
    setMsg(res.ok ? `Proxy reachable (${res.latencyMs}ms)` : `Proxy check failed: ${res.error}`);
    await load();
  };

  const remove = async (id: string) => {
    await apiRequest(`/api/v1/proxies/${id}`, { method: 'DELETE' });
    await load();
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Network Transport & Proxies</h1>
          <p className="page-subtitle">Per-account isolated egress transport. Failed proxies never silently fall back to direct.</p>
        </div>
      </div>

      {runtime === 'cloudflare' && (
        <div className="alert-banner alert-warn">
          <span>
            Cloudflare Native runtime supports <strong>Direct</strong> transport only. HTTP/HTTPS/SOCKS5 proxy tunneling is marked <strong>Docker Only</strong> and requires Docker Standalone.
          </span>
        </div>
      )}

      {msg && <div className="alert-banner alert-info">{msg}</div>}

      <form className="card" style={{ marginBottom: 18 }} onSubmit={create}>
        <h2 className="card-title" style={{ marginBottom: 12 }}>Add Transport Profile</h2>
        <div className="form-grid">
          <div className="field">
            <label>Name</label>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Corp Egress SG" required />
          </div>
          <div className="field">
            <label>Protocol</label>
            <select className="select" value={protocol} onChange={(e) => setProtocol(e.target.value as typeof protocol)}>
              <option value="direct">Direct (Cloudflare & Docker)</option>
              <option value="http" disabled={runtime === 'cloudflare'}>HTTP Proxy (Docker Only)</option>
              <option value="https" disabled={runtime === 'cloudflare'}>HTTPS Proxy (Docker Only)</option>
              <option value="socks5" disabled={runtime === 'cloudflare'}>SOCKS5 Proxy (Docker Only)</option>
            </select>
          </div>
          {protocol !== 'direct' && (
            <>
              <div className="field">
                <label>Host</label>
                <input className="input mono" value={host} onChange={(e) => setHost(e.target.value)} placeholder="proxy.example.com" required />
              </div>
              <div className="field">
                <label>Port</label>
                <input className="input mono" type="number" value={port} onChange={(e) => setPort(e.target.value)} required />
              </div>
              <div className="field">
                <label>Username (Optional)</label>
                <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} />
              </div>
              <div className="field">
                <label>Password (Encrypted)</label>
                <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </div>
            </>
          )}
        </div>
        <button className="btn btn-primary" type="submit" style={{ marginTop: 12 }}><Plus size={14} /> Save Profile</button>
      </form>

      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Name</th><th>Protocol</th><th>Endpoint</th><th>Status</th><th>Latency</th><th style={{ textAlign: 'right' }}>Actions</th></tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr><td colSpan={6} className="empty-state">No custom transport profiles created.</td></tr>
            ) : items.map((p) => (
              <tr key={String(p.id)}>
                <td style={{ fontWeight: 600 }}>{String(p.name)}</td>
                <td className="mono">{String(p.protocol).toUpperCase()}</td>
                <td className="mono">{p.host ? `${String(p.host)}:${String(p.port)}` : 'Direct'}</td>
                <td><span className={`badge ${p.status === 'healthy' ? 'badge-ok' : p.status === 'unhealthy' ? 'badge-err' : 'badge-neutral'}`}>{String(p.status)}</span></td>
                <td className="mono">{p.last_latency_ms ? `${String(p.last_latency_ms)} ms` : '—'}</td>
                <td style={{ textAlign: 'right' }}>
                  <div style={{ display: 'inline-flex', gap: 6 }}>
                    <button className="btn btn-sm" onClick={() => testProxy(String(p.id))}><Wifi size={12} /> Test</button>
                    <button className="btn btn-sm btn-danger" onClick={() => remove(String(p.id))}><Trash2 size={12} /></button>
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
