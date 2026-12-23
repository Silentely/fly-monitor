import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Plus, RefreshCw, CheckCircle, Trash2, Shield, Pencil, Eye, EyeOff } from 'lucide-react';
import { apiRequest, formatRelativeTime, getCachedResponse } from '../lib/api';
import { t, translateStatus, translateTokenType, type Locale } from '../lib/i18n';
import { Modal, StatusBadge, TableSkeletonRows, useConfirm, useToast } from '../components/ui';

interface AccountItem {
  id: string;
  name: string;
  email: string | null;
  tokenType: string;
  enabled: boolean;
  groupName: string | null;
  notes?: string | null;
  proxyId: string | null;
  syncIntervalSec?: number;
  billingIntervalSec?: number;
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

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

export function AccountsPage({ locale }: { locale: Locale }) {
  const [items, setItems] = useState<AccountItem[]>(
    () => getCachedResponse<{ items: AccountItem[] }>('/api/v1/accounts')?.items ?? [],
  );
  const [proxies, setProxies] = useState<ProxyItem[]>(
    () => getCachedResponse<{ items: ProxyItem[] }>('/api/v1/proxies')?.items ?? [],
  );
  const [initialLoading, setInitialLoading] = useState(
    () => !getCachedResponse<{ items: AccountItem[] }>('/api/v1/accounts'),
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Add account modal state
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState('');
  const [token, setToken] = useState('');
  const [showAddToken, setShowAddToken] = useState(false);
  const [orgSlug, setOrgSlug] = useState('');
  const [groupName, setGroupName] = useState('');
  const [proxyId, setProxyId] = useState('');

  // Edit account modal state
  const [editing, setEditing] = useState<AccountItem | null>(null);
  const [editName, setEditName] = useState('');
  const [editToken, setEditToken] = useState('');
  const [showEditToken, setShowEditToken] = useState(false);
  const [editEnabled, setEditEnabled] = useState(true);
  const [editGroupName, setEditGroupName] = useState('');
  const [editProxyId, setEditProxyId] = useState('');
  const [editSyncSec, setEditSyncSec] = useState(300);
  const [editBillingSec, setEditBillingSec] = useState(3600);
  const [editNotes, setEditNotes] = useState('');

  const addFormId = useId();
  const editFormId = useId();
  const abortRef = useRef<AbortController | null>(null);
  const toast = useToast();
  const confirm = useConfirm();

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const [accRes, prxRes] = await Promise.all([
        apiRequest<{ items: AccountItem[] }>('/api/v1/accounts', { signal: controller.signal }),
        apiRequest<{ items: ProxyItem[] }>('/api/v1/proxies', { signal: controller.signal }),
      ]);
      setItems(accRes.items);
      setProxies(prxRes.items);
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

  const resetAddForm = () => {
    setName('');
    setToken('');
    setShowAddToken(false);
    setOrgSlug('');
    setGroupName('');
    setProxyId('');
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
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
      resetAddForm();
      setShowAdd(false);
      toast.success(t(locale, 'accountsSavedMsg'));
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const openEdit = (acc: AccountItem) => {
    setEditing(acc);
    setEditName(acc.name);
    setEditToken('');
    setShowEditToken(false);
    setEditEnabled(acc.enabled);
    setEditGroupName(acc.groupName ?? '');
    setEditProxyId(acc.proxyId ?? '');
    setEditSyncSec(acc.syncIntervalSec ?? 300);
    setEditBillingSec(acc.billingIntervalSec ?? 3600);
    setEditNotes(acc.notes ?? '');
  };

  const handleEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing || submitting) return;
    setSubmitting(true);
    try {
      await apiRequest(`/api/v1/accounts/${encodeURIComponent(editing.id)}`, {
        method: 'PATCH',
        body: {
          name: editName.trim(),
          token: editToken.trim() || undefined,
          enabled: editEnabled,
          groupName: editGroupName.trim() || null,
          proxyId: editProxyId || null,
          syncIntervalSec: Number(editSyncSec) || 300,
          billingIntervalSec: Number(editBillingSec) || 3600,
          notes: editNotes.trim() || null,
        },
      });
      toast.success(t(locale, 'accountsUpdatedMsg', { name: editName.trim() }));
      setEditing(null);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const runAction = async (acc: AccountItem, action: 'verify' | 'sync') => {
    if (busyId) return;
    setBusyId(acc.id);
    try {
      if (action === 'verify') {
        const res = await apiRequest<{
          tokenType?: string;
          organizations?: Array<{ slug: string }>;
        }>(`/api/v1/accounts/${acc.id}/verify`, { method: 'POST' });
        toast.success(
          t(locale, 'accountsVerifyDone', {
            name: acc.name,
            type: translateTokenType(locale, res.tokenType),
            orgs: res.organizations?.length ?? 0,
          }),
        );
      } else {
        const res = await apiRequest<{
          appsSynced?: number;
          machinesSynced?: number;
          volumesSynced?: number;
          partial?: boolean;
          errors?: string[];
        }>(`/api/v1/accounts/${acc.id}/sync`, { method: 'POST' });
        if (res.partial || (res.errors && res.errors.length > 0)) {
          toast.warn(
            t(locale, 'accountsSyncPartial', {
              name: acc.name,
              apps: res.appsSynced ?? 0,
              machines: res.machinesSynced ?? 0,
            }),
          );
        } else {
          toast.success(
            t(locale, 'accountsSyncDone', {
              name: acc.name,
              apps: res.appsSynced ?? 0,
              machines: res.machinesSynced ?? 0,
              volumes: res.volumesSynced ?? 0,
            }),
          );
        }
      }
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (acc: AccountItem) => {
    if (busyId) return;
    await confirm({
      tone: 'danger',
      title: t(locale, 'accountsDeleteTitle'),
      description: t(locale, 'accountsDeleteConfirm', { name: acc.name }),
      warningNote: t(locale, 'accountsDeleteWarning'),
      details: [
        { label: t(locale, 'accountsColAccount'), value: acc.name },
        {
          label: t(locale, 'accountsColOrgs'),
          value: acc.organizations.map((o) => o.fly_org_slug).join(', ') || '—',
          mono: true,
        },
      ],
      confirmText: t(locale, 'delete'),
      cancelText: t(locale, 'cancel'),
      onConfirm: async () => {
        setBusyId(acc.id);
        try {
          await apiRequest(`/api/v1/accounts/${acc.id}`, { method: 'DELETE' });
          toast.success(t(locale, 'accountsDeleteTitle'));
          await load();
        } finally {
          setBusyId(null);
        }
      },
    });
  };

  const addDirty = Boolean(name.trim() || token.trim() || orgSlug.trim() || groupName.trim() || proxyId);
  const editDirty = Boolean(
    editing &&
      (editName !== editing.name ||
        editToken.trim() !== '' ||
        editEnabled !== editing.enabled ||
        editGroupName !== (editing.groupName ?? '') ||
        editProxyId !== (editing.proxyId ?? '') ||
        editSyncSec !== (editing.syncIntervalSec ?? 300) ||
        editBillingSec !== (editing.billingIntervalSec ?? 3600) ||
        editNotes !== (editing.notes ?? '')),
  );

  return (
    <div>
      <div className="page-header">
        <h1 className="page-title">{t(locale, 'accountsTitle')}</h1>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              resetAddForm();
              setShowAdd(true);
            }}
          >
            <Plus size={14} /> {t(locale, 'accountsAddBtn')}
          </button>
        </div>
      </div>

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
            {initialLoading && items.length === 0 ? (
              <TableSkeletonRows cols={6} rows={4} />
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={6} className="empty-state">
                  {t(locale, 'accountsEmpty')}
                </td>
              </tr>
            ) : (
              items.map((acc) => {
                const statusTone =
                  acc.status === 'active'
                    ? 'ok'
                    : acc.status === 'disabled'
                      ? 'neutral'
                      : acc.status === 'pending'
                        ? 'info'
                        : 'err';
                const rowBusy = busyId === acc.id;
                return (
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
                      <StatusBadge tone={statusTone}>{translateStatus(locale, acc.status)}</StatusBadge>
                      {acc.lastError && (
                        <div
                          style={{
                            fontSize: 11,
                            color: 'var(--status-err)',
                            marginTop: 3,
                            maxWidth: 220,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={acc.lastError}
                        >
                          {acc.lastError}
                        </div>
                      )}
                    </td>
                    <td style={{ color: 'var(--text-secondary)' }}>{formatRelativeTime(acc.lastSyncedAt, locale)}</td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', gap: 6 }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={rowBusy}
                          onClick={() => void runAction(acc, 'verify')}
                        >
                          <CheckCircle size={12} /> {t(locale, 'accountsVerifyBtn')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={rowBusy || !acc.enabled}
                          onClick={() => void runAction(acc, 'sync')}
                        >
                          <RefreshCw size={12} className={rowBusy ? 'icon-spin' : ''} /> {t(locale, 'accountsSyncBtn')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={rowBusy}
                          onClick={() => openEdit(acc)}
                          title={t(locale, 'accountsEditBtn')}
                          aria-label={t(locale, 'accountsEditBtn')}
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={rowBusy}
                          onClick={() => void handleDelete(acc)}
                          title={t(locale, 'accountsDeleteTitle')}
                          aria-label={t(locale, 'accountsDeleteTitle')}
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

      {/* Add Account Modal */}
      <Modal
        open={showAdd}
        onClose={() => setShowAdd(false)}
        title={t(locale, 'accountsAddCardTitle')}
        size="md"
        busy={submitting}
        dirty={addDirty}
        dirtyHint={t(locale, 'discardChangesHint')}
        discardLabel={t(locale, 'discardBtn')}
        keepEditingLabel={t(locale, 'keepEditingBtn')}
        closeLabel={t(locale, 'close')}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setShowAdd(false)} disabled={submitting}>
              {t(locale, 'cancel')}
            </button>
            <button className="btn btn-primary" type="submit" form={addFormId} disabled={submitting}>
              {submitting ? t(locale, 'submitting') : t(locale, 'accountsSaveBtn')}
            </button>
          </>
        }
      >
        <form id={addFormId} onSubmit={handleAdd} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="form-grid">
            <div className="field">
              <label>{t(locale, 'accountsLabelField')}</label>
              <input
                className="input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t(locale, 'accountsLabelPlaceholder')}
                required
              />
            </div>
            <div className="field">
              <label>{t(locale, 'accountsGroupField')}</label>
              <input
                className="input"
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
                placeholder={t(locale, 'accountsGroupPlaceholder')}
              />
            </div>
          </div>

          <div className="field">
            <label>{t(locale, 'accountsTokenField')}</label>
            <div className="input-with-addon">
              <input
                className="input mono"
                type={showAddToken ? 'text' : 'password'}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder={t(locale, 'accountsTokenPlaceholder')}
                required
              />
              <button
                type="button"
                className="input-addon-btn"
                onClick={() => setShowAddToken((v) => !v)}
                aria-label={showAddToken ? t(locale, 'hidePassword') : t(locale, 'showPassword')}
              >
                {showAddToken ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </div>

          <div className="form-grid">
            <div className="field">
              <label>{t(locale, 'accountsOrgField')}</label>
              <input
                className="input"
                value={orgSlug}
                onChange={(e) => setOrgSlug(e.target.value)}
                placeholder={t(locale, 'accountsOrgPlaceholder')}
              />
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
        </form>
      </Modal>

      {/* Edit Account Modal */}
      <Modal
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        title={t(locale, 'accountsEditTitle')}
        description={editing?.email || editing?.id}
        size="md"
        busy={submitting}
        dirty={editDirty}
        dirtyHint={t(locale, 'discardChangesHint')}
        discardLabel={t(locale, 'discardBtn')}
        keepEditingLabel={t(locale, 'keepEditingBtn')}
        closeLabel={t(locale, 'close')}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setEditing(null)} disabled={submitting}>
              {t(locale, 'cancel')}
            </button>
            <button className="btn btn-primary" type="submit" form={editFormId} disabled={submitting}>
              {submitting ? t(locale, 'submitting') : t(locale, 'save')}
            </button>
          </>
        }
      >
        <form id={editFormId} onSubmit={handleEdit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="form-grid">
            <div className="field">
              <label>{t(locale, 'accountsLabelFieldRequired')}</label>
              <input className="input" value={editName} onChange={(e) => setEditName(e.target.value)} required />
            </div>
            <div className="field">
              <label>{t(locale, 'accountsGroupField')}</label>
              <input
                className="input"
                value={editGroupName}
                onChange={(e) => setEditGroupName(e.target.value)}
                placeholder={t(locale, 'accountsGroupPlaceholder')}
              />
            </div>
          </div>

          <div className="field">
            <label htmlFor={`${editFormId}-token`}>{t(locale, 'accountsTokenRotateLabel')}</label>
            <div className="input-with-addon">
              <input
                id={`${editFormId}-token`}
                className="input mono"
                type={showEditToken ? 'text' : 'password'}
                value={editToken}
                onChange={(e) => setEditToken(e.target.value)}
                placeholder={t(locale, 'accountsTokenPlaceholder')}
                aria-describedby={`${editFormId}-token-hint`}
              />
              <button
                type="button"
                className="input-addon-btn"
                onClick={() => setShowEditToken((v) => !v)}
                aria-label={showEditToken ? t(locale, 'hidePassword') : t(locale, 'showPassword')}
              >
                {showEditToken ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
            <span id={`${editFormId}-token-hint`} className="field-hint">
              {t(locale, 'accountsTokenRotateHint')}
            </span>
          </div>

          <div className="form-grid">
            <div className="field">
              <label>{t(locale, 'accountsProxyField')}</label>
              <select className="select" value={editProxyId} onChange={(e) => setEditProxyId(e.target.value)}>
                <option value="">{t(locale, 'accountsProxyDirect')}</option>
                {proxies.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.protocol.toUpperCase()})
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>{t(locale, 'accountsSyncIntervalLabel')}</label>
              <input
                className="input num"
                type="number"
                min={60}
                value={editSyncSec}
                onChange={(e) => setEditSyncSec(Number(e.target.value))}
              />
            </div>
            <div className="field">
              <label>{t(locale, 'accountsBillingIntervalLabel')}</label>
              <input
                className="input num"
                type="number"
                min={300}
                value={editBillingSec}
                onChange={(e) => setEditBillingSec(Number(e.target.value))}
              />
            </div>
          </div>

          <div className="field">
            <label>{t(locale, 'accountsNotesLabel')}</label>
            <textarea
              className="textarea"
              rows={2}
              value={editNotes}
              onChange={(e) => setEditNotes(e.target.value)}
              placeholder={t(locale, 'accountsNotesPlaceholder')}
            />
          </div>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' }}>
            <input type="checkbox" checked={editEnabled} onChange={(e) => setEditEnabled(e.target.checked)} />
            <span>{t(locale, 'accountsEnabledLabel')}</span>
          </label>
        </form>
      </Modal>
    </div>
  );
}
