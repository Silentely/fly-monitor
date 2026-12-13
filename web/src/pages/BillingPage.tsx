import React, { useEffect, useState } from 'react';
import { RefreshCw, Plus, ExternalLink, Trash2 } from 'lucide-react';
import { apiRequest, formatRelativeTime, formatUsd, getCachedResponse } from '../lib/api';
import { t, translateProtectionMode, translateStatus, type Locale } from '../lib/i18n';

interface BillingOverview {
  policyVersion: string;
  totals: { usageCents: number; dueCents: number; creditBalanceCents: number };
  organizations: Array<{
    id: string;
    organizationId?: string;
    accountId: string;
    accountName?: string | null;
    accountNames?: string[];
    orgSlug: string;
    planName: string | null;
    billingStatus?: string | null;
    policy: { displayName: string; monthlyAllowanceCents: number; notes: string };
    billedByParent: boolean;
    usageCents: number;
    creditUsedCents: number;
    totalDueCents: number;
    creditBalanceCents: number;
    credits?: Array<{ kind?: string; name?: string; remaining_cents?: number; granted_cents?: number | null; expires_at?: string | null }>;
    dataSource: string;
    unavailableFields?: string[];
    forecast: {
      dailyAvgCents: number;
      projectedMonthEndCents: number;
      estimatedExhaustionDate: string | null;
      confidence: string;
    };
    syncedAt: string | null;
    lastAttemptAt: string | null;
    officialDashboardUrl: string;
  }>;
  unlinkedAccounts?: Array<{
    id: string;
    name: string;
    email: string | null;
    status: string;
    enabled: boolean;
    lastError: string | null;
  }>;
  budgets: Array<{
    id: string;
    name: string;
    scope_type: string;
    scope_id: string;
    monthly_limit_cents: number | null;
    protection_mode: string;
  }>;
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

export function BillingPage({ locale }: { locale: Locale }) {
  const [data, setData] = useState<BillingOverview | null>(() => getCachedResponse<BillingOverview>('/api/v1/billing/overview'));
  const [budgetName, setBudgetName] = useState('');
  const [scopeId, setScopeId] = useState('');
  const [limitUsd, setLimitUsd] = useState('5');
  const [showBudget, setShowBudget] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'info' | 'err'; text: string } | null>(null);

  const load = async (signal?: AbortSignal) => {
    try {
      setData(await apiRequest<BillingOverview>('/api/v1/billing/overview', { signal }));
    } catch (err) {
      if (isAbortError(err)) return;
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, []);

  const syncOrg = async (accountId: string, orgSlug: string) => {
    const key = `sync:${accountId}:${orgSlug}`;
    if (busyKey === key) return;
    setFeedback(null);
    setBusyKey(key);
    try {
      await apiRequest('/api/v1/billing/sync', { method: 'POST', body: { accountId, orgSlug } });
      setFeedback({ type: 'info', text: t(locale, 'billingSyncDone', { org: orgSlug }) });
      await load();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
      await load();
    } finally {
      setBusyKey((prev) => (prev === key ? null : prev));
    }
  };

  const syncAll = async () => {
    const key = 'sync:all';
    if (busyKey === key) return;
    setFeedback(null);
    setBusyKey(key);
    try {
      const res = await apiRequest<{ synced: number; failed: number }>('/api/v1/billing/sync-all', { method: 'POST' });
      setFeedback({ type: 'info', text: t(locale, 'billingSyncAllDone', { synced: res.synced, failed: res.failed }) });
      await load();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey((prev) => (prev === key ? null : prev));
    }
  };

  const verifyAndSyncAccount = async (accId: string, accName: string) => {
    const key = `verify:${accId}`;
    if (busyKey === key) return;
    setFeedback(null);
    setBusyKey(key);
    try {
      const verifyRes = await apiRequest<{ organizations?: Array<{ slug: string }> }>(`/api/v1/accounts/${accId}/verify`, {
        method: 'POST',
      });
      for (const org of verifyRes.organizations ?? []) {
        await apiRequest('/api/v1/billing/sync', { method: 'POST', body: { accountId: accId, orgSlug: org.slug } });
      }
      setFeedback({ type: 'info', text: t(locale, 'billingVerifySyncDone', { name: accName }) });
      await load();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey((prev) => (prev === key ? null : prev));
    }
  };

  const createBudget = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = 'budget:create';
    if (busyKey === key) return;
    setFeedback(null);
    setBusyKey(key);
    try {
      await apiRequest('/api/v1/billing/budgets', {
        method: 'POST',
        body: {
          name: budgetName,
          scopeType: 'organization',
          scopeId,
          monthlyLimitCents: Math.round(Number(limitUsd) * 100),
          protectionMode: 'notify_only',
        },
      });
      setBudgetName('');
      setScopeId('');
      setShowBudget(false);
      setFeedback({ type: 'info', text: t(locale, 'billingBudgetCreated') });
      await load();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey((prev) => (prev === key ? null : prev));
    }
  };

  const deleteBudget = async (id: string, name: string) => {
    const key = `budget:delete:${id}`;
    if (busyKey === key) return;
    if (!window.confirm(t(locale, 'billingBudgetDeleteConfirm', { name }))) return;
    setFeedback(null);
    setBusyKey(key);
    try {
      await apiRequest(`/api/v1/billing/budgets/${id}`, { method: 'DELETE' });
      setFeedback({ type: 'info', text: t(locale, 'billingBudgetDeleted') });
      await load();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey((prev) => (prev === key ? null : prev));
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(locale, 'billingTitle')}</h1>
          <p className="page-subtitle">
            {t(locale, 'billingSubtitle', { org: '{org}', version: data?.policyVersion ?? '2026-12' })}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={syncAll} disabled={busyKey === 'sync:all'}>
            <RefreshCw size={14} /> {t(locale, 'billingSyncAllBtn')}
          </button>
          <button className="btn btn-primary" onClick={() => setShowBudget((v) => !v)}>
            <Plus size={14} /> {t(locale, 'billingAddBudgetBtn')}
          </button>
        </div>
      </div>

      {feedback && (
        <div className={`alert-banner ${feedback.type === 'err' ? 'alert-err' : 'alert-info'}`}>
          <span>{feedback.text}</span>
        </div>
      )}

      <div className="kpi-grid">
        <div className="card">
          <div className="kpi-label">{t(locale, 'billingTotalUsage')}</div>
          <div className="kpi-value mono">{formatUsd(data?.totals.usageCents)}</div>
          <div className="kpi-meta">{t(locale, 'billingTotalUsageMeta')}</div>
        </div>
        <div className="card">
          <div className="kpi-label">{t(locale, 'billingCurrentDue')}</div>
          <div className="kpi-value mono">{formatUsd(data?.totals.dueCents)}</div>
          <div className="kpi-meta">{t(locale, 'billingCurrentDueMeta')}</div>
        </div>
        <div className="card">
          <div className="kpi-label">{t(locale, 'billingAvailableCredits')}</div>
          <div className="kpi-value mono" style={{ color: 'var(--status-ok)' }}>
            {formatUsd(data?.totals.creditBalanceCents)}
          </div>
          <div className="kpi-meta">{t(locale, 'billingAvailableCreditsMeta')}</div>
        </div>
      </div>

      {showBudget && (
        <form className="card" style={{ marginBottom: 16 }} onSubmit={createBudget}>
          <h2 className="card-title" style={{ marginBottom: 10 }}>{t(locale, 'billingCreateTitle')}</h2>
          <div className="form-grid">
            <div className="field">
              <label>{t(locale, 'billingBudgetName')}</label>
              <input className="input" value={budgetName} onChange={(e) => setBudgetName(e.target.value)} placeholder={t(locale, 'billingBudgetNamePlaceholder')} required />
            </div>
            <div className="field">
              <label>{t(locale, 'billingOrgSlug')}</label>
              <input className="input" value={scopeId} onChange={(e) => setScopeId(e.target.value)} placeholder={t(locale, 'billingOrgSlugPlaceholder')} required />
            </div>
            <div className="field">
              <label>{t(locale, 'billingMonthlyLimit')}</label>
              <input className="input mono" type="number" step="0.5" value={limitUsd} onChange={(e) => setLimitUsd(e.target.value)} required />
            </div>
          </div>
          <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '10px 0' }}>
            {t(locale, 'billingSoftNote')}
          </p>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-primary" type="submit" disabled={busyKey === 'budget:create'}>
              {t(locale, 'billingSaveBudgetBtn')}
            </button>
            <button className="btn" type="button" onClick={() => setShowBudget(false)} disabled={busyKey === 'budget:create'}>
              {t(locale, 'cancel')}
            </button>
          </div>
        </form>
      )}

      <div className="table-wrap" style={{ marginBottom: 18 }}>
        <table>
          <thead>
            <tr>
              <th>{t(locale, 'billingColOrg')}</th>
              <th>{t(locale, 'billingColPlanPolicy')}</th>
              <th>{t(locale, 'billingColUsageDue')}</th>
              <th>{t(locale, 'billingColCredits')}</th>
              <th>{t(locale, 'billingColForecast')}</th>
              <th>{t(locale, 'billingColConfidence')}</th>
              <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
            </tr>
          </thead>
          <tbody>
            {!data || data.organizations.length === 0 ? (
              <tr>
                <td colSpan={7} className="empty-state">
                  {t(locale, 'billingEmpty')}
                </td>
              </tr>
            ) : (
              data.organizations.map((org) => (
                <tr key={org.id}>
                  <td>
                    <div className="mono" style={{ fontWeight: 600 }}>{org.orgSlug}</div>
                    {(org.accountNames && org.accountNames.length > 0 ? org.accountNames.join(', ') : org.accountName) && (
                      <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                        {t(locale, 'billingAccountLabel', {
                          name: org.accountNames && org.accountNames.length > 0 ? org.accountNames.join(', ') : (org.accountName ?? ''),
                        })}
                      </div>
                    )}
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {org.syncedAt
                        ? t(locale, 'billingSyncedTime', { time: formatRelativeTime(org.syncedAt, locale) })
                        : t(locale, 'billingNotSyncedYet')}
                      {org.lastAttemptAt && (!org.syncedAt || org.lastAttemptAt > org.syncedAt) && (
                        <div>{t(locale, 'billingAttemptTime', { time: formatRelativeTime(org.lastAttemptAt, locale) })}</div>
                      )}
                    </div>
                  </td>
                  <td>
                    <div>{org.policy.displayName}</div>
                    {org.billedByParent && <span className="badge badge-neutral">{t(locale, 'billingBilledByParent')}</span>}
                  </td>
                  <td className="mono">
                    {org.dataSource === 'unavailable' ? t(locale, 'unavailable') : `${formatUsd(org.usageCents)} / ${formatUsd(org.totalDueCents)}`}
                  </td>
                  <td className="mono">
                    {org.dataSource === 'unavailable' ? '—' : formatUsd(org.creditBalanceCents)}
                    {org.dataSource !== 'unavailable' && org.credits && org.credits.length > 0 && (
                      <div
                        style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2, maxWidth: 210, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                        title={org.credits
                          .map((c) => `${c.name || c.kind || 'credit'}: ${formatUsd(c.remaining_cents ?? 0)}`)
                          .join(' · ')}
                      >
                        {org.credits
                          .map((c) => `${c.name || c.kind || 'credit'} ${formatUsd(c.remaining_cents ?? 0)}`)
                          .join(' + ')}
                      </div>
                    )}
                  </td>
                  <td className="mono">
                    {org.forecast.confidence === 'unavailable' ? '—' : formatUsd(org.forecast.projectedMonthEndCents)}
                    {org.forecast.estimatedExhaustionDate && (
                      <div style={{ fontSize: 11, color: 'var(--status-warn)' }}>
                        {t(locale, 'billingEstExhausted', { date: org.forecast.estimatedExhaustionDate })}
                      </div>
                    )}
                  </td>
                  <td>
                    <span className={`badge ${org.dataSource === 'official' ? 'badge-ok' : org.dataSource === 'unavailable' ? 'badge-err' : 'badge-warn'}`}>
                      {translateStatus(locale, org.dataSource)}
                    </span>
                    {org.dataSource === 'unavailable' && org.unavailableFields && org.unavailableFields.length > 0 && (
                      <div
                        style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3, maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                        title={org.unavailableFields.join('; ')}
                      >
                        {org.unavailableFields[0]}
                      </div>
                    )}
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'inline-flex', gap: 6 }}>
                      <button
                        className="btn btn-sm"
                        onClick={() => syncOrg(org.accountId, org.orgSlug)}
                        disabled={busyKey === `sync:${org.accountId}:${org.orgSlug}`}
                      >
                        <RefreshCw size={12} /> {t(locale, 'billingSyncBtn')}
                      </button>
                      <a
                        className="btn btn-sm"
                        href={org.officialDashboardUrl}
                        target="_blank"
                        rel="noreferrer"
                        title={t(locale, 'billingOpenOfficialTitle')}
                        aria-label={t(locale, 'billingOpenOfficialTitle')}
                      >
                        <ExternalLink size={12} />
                      </a>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {data?.unlinkedAccounts && data.unlinkedAccounts.length > 0 && (
        <div className="card" style={{ marginBottom: 18 }}>
          <div className="card-header">
            <h2 className="card-title">{t(locale, 'billingUnlinkedTitle', { count: data.unlinkedAccounts.length })}</h2>
          </div>
          <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 12 }}>
            {t(locale, 'billingUnlinkedHint')}
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t(locale, 'accountsColAccount')}</th>
                  <th>{t(locale, 'status')}</th>
                  <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
                </tr>
              </thead>
              <tbody>
                {data.unlinkedAccounts.map((acc) => (
                  <tr key={acc.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{acc.name}</div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{acc.email || acc.id}</div>
                    </td>
                    <td>
                      <span className={`badge ${acc.status === 'active' ? 'badge-ok' : acc.status === 'pending' ? 'badge-info' : 'badge-err'}`}>
                        {translateStatus(locale, acc.status)}
                      </span>
                      {acc.lastError && (
                        <div style={{ fontSize: 11, color: 'var(--status-err)', marginTop: 3 }} title={acc.lastError}>
                          {acc.lastError}
                        </div>
                      )}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        className="btn btn-sm"
                        disabled={busyKey === `verify:${acc.id}`}
                        onClick={() => verifyAndSyncAccount(acc.id, acc.name)}
                      >
                        <RefreshCw size={12} /> {t(locale, 'billingVerifyAndSyncBtn')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-header">
          <h2 className="card-title">{t(locale, 'billingBudgetsTitle')}</h2>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t(locale, 'name')}</th>
                <th>{t(locale, 'billingBudgetsColScope')}</th>
                <th>{t(locale, 'billingBudgetsColLimit')}</th>
                <th>{t(locale, 'billingBudgetsColMode')}</th>
                <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
              </tr>
            </thead>
            <tbody>
              {!data || data.budgets.length === 0 ? (
                <tr>
                  <td colSpan={5} className="empty-state">{t(locale, 'billingBudgetsEmpty')}</td>
                </tr>
              ) : (
                data.budgets.map((b) => (
                  <tr key={b.id}>
                    <td style={{ fontWeight: 500 }}>{b.name}</td>
                    <td className="mono">{b.scope_id}</td>
                    <td className="mono">{formatUsd(b.monthly_limit_cents)}</td>
                    <td>
                      <span className="badge badge-neutral">
                        {translateProtectionMode(locale, b.protection_mode)}
                      </span>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        className="btn btn-sm btn-danger"
                        onClick={() => deleteBudget(b.id, b.name)}
                        disabled={busyKey === `budget:delete:${b.id}`}
                        title={t(locale, 'delete')}
                        aria-label={t(locale, 'delete')}
                      >
                        <Trash2 size={12} />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
