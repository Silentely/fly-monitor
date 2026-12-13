import React, { useEffect, useState } from 'react';
import { Plus, RefreshCw, CheckCircle, Trash2, Shield } from 'lucide-react';
import { apiRequest, formatRelativeTime, getCachedResponse } from '../lib/api';
import { t, translateStatus, translateTokenType, type Locale } from '../lib/i18n';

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

export function AccountsPage({ locale }: { locale: Locale }) {
  const [items, setItems] = useState<AccountItem[]>(() => getCachedResponse<{ items: AccountItem[] }>('/api/v1/accounts')?.items ?? []);
  const [proxies, setProxies] = useState<ProxyItem[]>(() => getCachedResponse<{ items: ProxyItem[] }>('/api/v1/proxies')?.items ?? []);
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState('');
  const [token, setToken] = useState('');
  const [orgSlug, setOrgSlug] = useState('');
  const [groupName, setGroupName] = useState('');
  const [proxyId, setProxyId] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'info' | 'err'; text: string } | null>(null);

  const load = async () => {
    try {
      const [accRes, prxRes] = await Promise.all([
        apiRequest<{ items: AccountItem[] }>('/api/v1/accounts'),
        apiRequest<{ items: ProxyItem[] }>('/api/v1/proxies'),
      ]);
      setItems(accRes.items);
      setProxies(prxRes.items);
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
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
      setFeedback({ type: 'info', text: t(locale, 'accountsSavedMsg') });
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
      const detail = JSON.stringify(res).slice(0, 180);
      const message = action === 'verify' ? 'accountsVerifyDone'
        : res.partial === true ? 'accountsSyncPartial' : 'accountsSyncDone';
      setFeedback({
        type: 'info',
        text: t(locale, message, { detail }),
      });
      await load();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (acc: AccountItem) => {
    if (!window.confirm(t(locale, 'accountsDeleteConfirm', { name: acc.name }))) {
      return;
    }
    setFeedback(null);
    try {
      await apiRequest(`/api/v1/accounts/${acc.id}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(locale, 'accountsTitle')}</h1>
          <p className="page-subtitle">
            {t(locale, 'accountsSubtitle')}
          </p>
        </div>
        <button className="btn btn-primary" onClick={() => setShowAdd((v) => !v)}>
          <Plus size={14} /> {t(locale, 'accountsAddBtn')}
        </button>
      </div>

      {feedback && (
        <div className={`alert-banner ${feedback.type === 'err' ? 'alert-err' : 'alert-info'}`}>
          <span>{feedback.text}</span>
        </div>
      )}

      {showAdd && (
        <form className="card" style={{ marginBottom: 18 }} onSubmit={handleAdd}>
          <h2 className="card-title" style={{ marginBottom: 12 }}>{t(locale, 'accountsAddCardTitle')}</h2>
          <div className="form-grid">
            <div className="field">
              <label>{t(locale, 'accountsLabelField')}</label>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={t(locale, 'accountsLabelPlaceholder')} required />
            </div>
            <div className="field">
              <label>{t(locale, 'accountsTokenField')}</label>
              <input className="input mono" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={t(locale, 'accountsTokenPlaceholder')} required />
            </div>
            <div className="field">
              <label>{t(locale, 'accountsOrgField')}</label>
              <input className="input" value={orgSlug} onChange={(e) => setOrgSlug(e.target.value)} placeholder={t(locale, 'accountsOrgPlaceholder')} />
            </div>
            <div className="field">
              <label>{t(locale, 'accountsGroupField')}</label>
              <input className="input" value={groupName} onChange={(e) => setGroupName(e.target.value)} placeholder={t(locale, 'accountsGroupPlaceholder')} />
            </div>
            <div className="field">
              <label>{t(locale, 'accountsProxyField')}</label>
              <select className="select" value={proxyId} onChange={(e) => setProxyId(e.target.value)}>
                <option value="">{t(locale, 'accountsProxyDirect')}</option>
                {proxies.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.protocol.toUpperCase()})
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
            <button className="btn btn-primary" type="submit">{t(locale, 'accountsSaveBtn')}</button>
            <button className="btn" type="button" onClick={() => setShowAdd(false)}>{t(locale, 'cancel')}</button>
          </div>
        </form>
      )}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t(locale, 'accountsColAccount')}</th>
              <th>{t(locale, 'accountsColOrgs')}</th>
              <th>{t(locale, 'accountsColTokenScope')}</th>
              <th>{t(locale, 'accountsColStatus')}</th>
              <th>{t(locale, 'accountsColLastSynced')}</th>
              <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr>
                <td colSpan={6} className="empty-state">
                  {t(locale, 'accountsEmpty')}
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
                      <Shield size={11} /> {translateTokenType(locale, acc.tokenType)}
                    </span>
                  </td>
                  <td>
                    <span className={`badge ${acc.status === 'active' ? 'badge-ok' : acc.status === 'disabled' ? 'badge-neutral' : acc.status === 'pending' ? 'badge-info' : 'badge-err'}`}>
                      {translateStatus(locale, acc.status)}
                    </span>
                    {acc.lastError && (
                      <div style={{ fontSize: 11, color: 'var(--status-err)', marginTop: 3, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={acc.lastError}>
                        {acc.lastError}
                      </div>
                    )}
                  </td>
                  <td style={{ color: 'var(--text-secondary)' }}>{formatRelativeTime(acc.lastSyncedAt, locale)}</td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'inline-flex', gap: 6 }}>
                      <button className="btn btn-sm" disabled={busyId === acc.id} onClick={() => runAction(acc.id, 'verify')}>
                        <CheckCircle size={12} /> {t(locale, 'accountsVerifyBtn')}
                      </button>
                      <button className="btn btn-sm" disabled={busyId === acc.id} onClick={() => runAction(acc.id, 'sync')}>
                        <RefreshCw size={12} /> {t(locale, 'accountsSyncBtn')}
                      </button>
                      <button className="btn btn-sm btn-danger" onClick={() => handleDelete(acc)} title={t(locale, 'accountsDeleteTitle')} aria-label={t(locale, 'accountsDeleteTitle')}>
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
