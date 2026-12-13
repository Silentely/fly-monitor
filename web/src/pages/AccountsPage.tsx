import React, { useEffect, useState } from 'react';
import { Plus, RefreshCw, CheckCircle, Trash2, Shield } from 'lucide-react';
import { apiRequest, formatRelativeTime } from '../lib/api';

interface AccountItem {
  id: string;
  name: string;
  email: string | null;
  tokenType: string;
  enabled: boolean;
  groupName: string | null;
  proxyId: string | null;
  status: string;
  lastSyncedAt: string | null;
  lastError: string | null;
  organizations: Array<{ fly_org_slug: string; name: string; plan_name: string | null }>;
}

interface ProxyItem {
  id: string;
  name: string;
  protocol: string;
}

export function AccountsPage() {
  const [items, setItems] = useState<AccountItem[]>([]);
  const [proxies, setProxies] = useState<ProxyItem[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState('');
  const [token, setToken] = useState('');
  const [orgSlug, setOrgSlug] = useState('');
  const [groupName, setGroupName] = useState('');
  const [proxyId, setProxyId] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'info' | 'err'; text: string } | null>(null);

  const load = async () => {
    const [accRes, prxRes] = await Promise.all([
      apiRequest<{ items: AccountItem[] }>('/api/v1/accounts'),
      apiRequest<{ items: ProxyItem[] }>('/api/v1/proxies'),
    ]);
    setItems(accRes.items);
    setProxies(prxRes.items);
  };

  useEffect(() => {
    void load();
  }, []);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    try {
      await apiRequest('/api/v1/accounts', {
        method: 'POST',
        body: {
          name,
          token,
          orgSlug: orgSlug || undefined,
          groupName: groupName || undefined,
          proxyId: proxyId || null,
        },
      });
      setName('');
      setToken('');
      setOrgSlug('');
      setGroupName('');
      setProxyId('');
      setShowAdd(false);
      setFeedback({ type: 'info', text: 'Account saved with AES-256-GCM encryption. Click Verify or Sync to connect.' });
      await load();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const runAction = async (id: string, action: 'verify' | 'sync') => {
    setBusyId(id);
    setFeedback(null);
    try {
      const res = await apiRequest<Record<string, unknown>>(`/api/v1/accounts/${id}/${action}`, { method: 'POST' });
      setFeedback({ type: 'info', text: `${action.toUpperCase()} completed: ${JSON.stringify(res).slice(0, 180)}` });
      await load();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (acc: AccountItem) => {
    if (!window.confirm(`Remove "${acc.name}" from Fly Monitor? (Only deletes local config; remote Fly.io resources remain untouched)`)) {
      return;
    }
    await apiRequest(`/api/v1/accounts/${acc.id}`, { method: 'DELETE' });
    await load();
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Accounts & Organizations</h1>
          <p className="page-subtitle">
            Encrypted Fly.io tokens, automatic organization deduplication, and per-account transport isolation.
          </p>
        </div>
        <button className="btn btn-primary" onClick={() => setShowAdd((v) => !v)}>
          <Plus size={14} /> Add Account
        </button>
      </div>

      {feedback && (
        <div className={`alert-banner ${feedback.type === 'err' ? 'alert-err' : 'alert-info'}`}>
          <span>{feedback.text}</span>
        </div>
      )}

      {showAdd && (
        <form className="card" style={{ marginBottom: 18 }} onSubmit={handleAdd}>
          <h2 className="card-title" style={{ marginBottom: 12 }}>Add Fly.io Account</h2>
          <div className="form-grid">
            <div className="field">
              <label>Account Label *</label>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Prod Personal" required />
            </div>
            <div className="field">
              <label>Fly.io API Token *</label>
              <input className="input mono" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="FlyV1 / fo1_... / fm2_..." required />
            </div>
            <div className="field">
              <label>Organization Slug (Optional)</label>
              <input className="input" value={orgSlug} onChange={(e) => setOrgSlug(e.target.value)} placeholder="personal (auto-discovered if omitted)" />
            </div>
            <div className="field">
              <label>Group</label>
              <input className="input" value={groupName} onChange={(e) => setGroupName(e.target.value)} placeholder="production / staging" />
            </div>
            <div className="field">
              <label>Network Transport / Proxy</label>
              <select className="select" value={proxyId} onChange={(e) => setProxyId(e.target.value)}>
                <option value="">Direct (Default)</option>
                {proxies.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.protocol.toUpperCase()})
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
            <button className="btn btn-primary" type="submit">Save Encrypted Token</button>
            <button className="btn" type="button" onClick={() => setShowAdd(false)}>Cancel</button>
          </div>
        </form>
      )}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Account</th>
              <th>Organizations</th>
              <th>Token Scope</th>
              <th>Status</th>
              <th>Last Synced</th>
              <th style={{ textAlign: 'right' }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr>
                <td colSpan={6} className="empty-state">
                  No accounts added yet. Tokens are encrypted with AES-256-GCM before storage.
                </td>
              </tr>
            ) : (
              items.map((acc) => (
                <tr key={acc.id}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{acc.name}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      {acc.email || acc.groupName || acc.id}
                    </div>
                  </td>
                  <td>
                    {acc.organizations.length === 0 ? (
                      <span style={{ color: 'var(--text-muted)' }}>—</span>
                    ) : (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        {acc.organizations.map((o) => (
                          <span key={o.fly_org_slug} className="badge badge-neutral mono">
                            {o.fly_org_slug}
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                  <td>
                    <span className="badge badge-neutral">
                      <Shield size={11} /> {acc.tokenType}
                    </span>
                  </td>
                  <td>
                    <span className={`badge ${acc.status === 'active' ? 'badge-ok' : acc.status === 'disabled' ? 'badge-neutral' : acc.status === 'pending' ? 'badge-info' : 'badge-err'}`}>
                      {acc.status}
                    </span>
                    {acc.lastError && (
                      <div style={{ fontSize: 11, color: 'var(--status-err)', marginTop: 3, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={acc.lastError}>
                        {acc.lastError}
                      </div>
                    )}
                  </td>
                  <td style={{ color: 'var(--text-secondary)' }}>{formatRelativeTime(acc.lastSyncedAt)}</td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'inline-flex', gap: 6 }}>
                      <button className="btn btn-sm" disabled={busyId === acc.id} onClick={() => runAction(acc.id, 'verify')}>
                        <CheckCircle size={12} /> Verify
                      </button>
                      <button className="btn btn-sm" disabled={busyId === acc.id} onClick={() => runAction(acc.id, 'sync')}>
                        <RefreshCw size={12} /> Sync
                      </button>
                      <button className="btn btn-sm btn-danger" onClick={() => handleDelete(acc)} title="Delete local config">
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
