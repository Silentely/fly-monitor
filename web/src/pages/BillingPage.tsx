import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { RefreshCw, Plus, ExternalLink, Trash2 } from 'lucide-react';
import { apiRequest, formatRelativeTime, formatUsd, getCachedResponse } from '../lib/api';
import { t, translateProtectionMode, translateStatus, type Locale } from '../lib/i18n';
import {
  AnimatedProgressBar,
  Modal,
  StatefulButton,
  StatusBadge,
  TableSkeletonRows,
  useConfirm,
  useToast,
} from '../components/ui';
import { MetricNumber, NumberFlowGroup, UsdNumber } from '../components/ui/MetricNumber';

interface BillingOverview {
  policyVersion: string;
  totals: { usageCents: number | null; dueCents: number | null; creditBalanceCents: number | null };
  organizations: Array<{
    id: string;
    organizationId?: string;
    accountId: string;
    accountName?: string | null;
    accountNames?: string[];
    orgSlug: string;
    planName: string | null;
    billingStatus?: string | null;
    policy: {
      planCode?: string;
      displayName: string;
      rawPlanName?: string | null;
      cardStatus?: 'on_file' | 'none' | 'unknown';
      monthlyBaseFeeCents?: number;
      monthlyAllowanceCents: number;
      exhaustionBehavior?: string;
      reservePolicy?: string | null;
      notes: string;
    };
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
      isGuaranteedStopTime?: boolean;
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
  const [data, setData] = useState<BillingOverview | null>(() =>
    getCachedResponse<BillingOverview>('/api/v1/billing/overview'),
  );
  const [initialLoading, setInitialLoading] = useState(
    () => !getCachedResponse<BillingOverview>('/api/v1/billing/overview'),
  );
  const [budgetName, setBudgetName] = useState('');
  const [scopeId, setScopeId] = useState('');
  const [limitUsd, setLimitUsd] = useState('5');
  const [showBudget, setShowBudget] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const formId = useId();
  const abortRef = useRef<AbortController | null>(null);
  const toast = useToast();
  const confirm = useConfirm();

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await apiRequest<BillingOverview>('/api/v1/billing/overview', { signal: controller.signal });
      setData(res);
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

  const syncOrg = async (accountId: string, orgSlug: string) => {
    const key = `sync:${accountId}:${orgSlug}`;
    if (busyKey === key) return;
    setBusyKey(key);
    try {
      await apiRequest('/api/v1/billing/sync', { method: 'POST', body: { accountId, orgSlug } });
      toast.success(t(locale, 'billingSyncDone', { org: orgSlug }));
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      await load();
    } finally {
      setBusyKey((prev) => (prev === key ? null : prev));
    }
  };

  const syncAll = async () => {
    const key = 'sync:all';
    if (busyKey === key) return;
    setBusyKey(key);
    try {
      const res = await apiRequest<{ synced: number; failed: number }>('/api/v1/billing/sync-all', { method: 'POST' });
      const text = t(locale, 'billingSyncAllDone', { synced: res.synced, failed: res.failed });
      if (res.failed > 0) toast.warn(text);
      else toast.success(text);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey((prev) => (prev === key ? null : prev));
    }
  };

  const verifyAndSyncAccount = async (accId: string, accName: string) => {
    const key = `verify:${accId}`;
    if (busyKey === key) return;
    setBusyKey(key);
    try {
      const verifyRes = await apiRequest<{ organizations?: Array<{ slug: string }> }>(`/api/v1/accounts/${accId}/verify`, {
        method: 'POST',
      });
      for (const org of verifyRes.organizations ?? []) {
        await apiRequest('/api/v1/billing/sync', { method: 'POST', body: { accountId: accId, orgSlug: org.slug } });
      }
      toast.success(t(locale, 'billingVerifySyncDone', { name: accName }));
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey((prev) => (prev === key ? null : prev));
    }
  };

  const openBudgetModal = () => {
    setScopeId(data?.organizations[0]?.orgSlug ?? '');
    setBudgetName('');
    setLimitUsd('5');
    setShowBudget(true);
  };

  const createBudget = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = 'budget:create';
    if (busyKey === key) return;
    setBusyKey(key);
    try {
      await apiRequest('/api/v1/billing/budgets', {
        method: 'POST',
        body: {
          name: budgetName,
          scopeType: 'organization',
          scopeId: scopeId.trim(),
          monthlyLimitCents: Math.round(Number(limitUsd) * 100),
          protectionMode: 'notify_only',
        },
      });
      setBudgetName('');
      setScopeId('');
      setShowBudget(false);
      toast.success(t(locale, 'billingBudgetCreated'));
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey((prev) => (prev === key ? null : prev));
    }
  };

  const deleteBudget = async (id: string, name: string) => {
    const key = `budget:delete:${id}`;
    if (busyKey === key) return;
    await confirm({
      tone: 'danger',
      title: t(locale, 'delete'),
      description: t(locale, 'billingBudgetDeleteConfirm', { name }),
      confirmText: t(locale, 'delete'),
      cancelText: t(locale, 'cancel'),
      onConfirm: async () => {
        setBusyKey(key);
        try {
          await apiRequest(`/api/v1/billing/budgets/${id}`, { method: 'DELETE' });
          toast.success(t(locale, 'billingBudgetDeleted'));
          await load();
        } finally {
          setBusyKey((prev) => (prev === key ? null : prev));
        }
      },
    });
  };

  const orgOptions = data?.organizations ?? [];
  const orgUsageMap = new Map(orgOptions.map((o) => [o.orgSlug, o.usageCents]));

  return (
    <div>
      <div className="page-header">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <h1 className="page-title">{t(locale, 'billingTitle')}</h1>
          {data?.policyVersion && (
            <span className="badge badge-neutral mono">v{data.policyVersion}</span>
          )}
        </div>
        <div className="page-actions">
          <StatefulButton
            className="btn"
            onClick={() => void syncAll()}
            loading={busyKey === 'sync:all'}
            idleIcon={<RefreshCw size={14} />}
            loadingIcon={<RefreshCw size={14} className="icon-spin" />}
          >
            {t(locale, 'billingSyncAllBtn')}
          </StatefulButton>
          <button type="button" className="btn btn-primary" onClick={openBudgetModal}>
            <Plus size={14} /> {t(locale, 'billingAddBudgetBtn')}
          </button>
        </div>
      </div>

      <NumberFlowGroup>
        <div className="kpi-grid">
          <div className="card">
            <div className="kpi-label">{t(locale, 'billingTotalUsage')}</div>
            <div className="kpi-value">
              <UsdNumber cents={data?.totals.usageCents} />
            </div>
          </div>
          <div className="card">
            <div className="kpi-label">{t(locale, 'billingCurrentDue')}</div>
            <div className="kpi-value">
              <UsdNumber cents={data?.totals.dueCents} />
            </div>
          </div>
          <div className="card">
            <div className="kpi-label">{t(locale, 'billingAvailableCredits')}</div>
            <div className="kpi-value" style={{ color: 'var(--status-ok)' }}>
              <UsdNumber cents={data?.totals.creditBalanceCents} />
            </div>
          </div>
        </div>
      </NumberFlowGroup>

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
            {initialLoading && orgOptions.length === 0 ? (
              <TableSkeletonRows cols={7} rows={3} />
            ) : orgOptions.length === 0 ? (
              <tr>
                <td colSpan={7} className="empty-state">
                  {t(locale, 'billingEmpty')}
                </td>
              </tr>
            ) : (
              orgOptions.map((org) => {
                const syncKey = `sync:${org.accountId}:${org.orgSlug}`;
                const rowBusy = busyKey === syncKey;
                return (
                  <tr key={org.id}>
                    <td>
                      <div className="mono" style={{ fontWeight: 600 }}>
                        {org.orgSlug}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                        {[
                          org.accountNames && org.accountNames.length > 0 ? org.accountNames.join(', ') : org.accountName,
                          org.syncedAt
                            ? t(locale, 'billingSyncedTime', { time: formatRelativeTime(org.syncedAt, locale) })
                            : t(locale, 'billingNotSyncedYet'),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                        {org.lastAttemptAt && (!org.syncedAt || org.lastAttemptAt > org.syncedAt) && (
                          <div>{t(locale, 'billingAttemptTime', { time: formatRelativeTime(org.lastAttemptAt, locale) })}</div>
                        )}
                      </div>
                    </td>
                    <td>
                      <div title={org.policy.notes}>{org.policy.displayName}</div>
                      {org.policy.rawPlanName &&
                        org.policy.rawPlanName.toLowerCase() !== org.policy.displayName.toLowerCase() && (
                          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                            {t(locale, 'billingRawPlan', { plan: org.policy.rawPlanName })}
                          </div>
                        )}
                      {(org.policy.planCode === 'free' || org.policy.planCode === 'free_with_card') && (
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }} title={org.policy.notes}>
                          {t(locale, 'billingPolicyFreeHint')}
                        </div>
                      )}
                      {org.policy.planCode === 'agent' && (
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }} title={org.policy.notes}>
                          {t(locale, 'billingPolicyAgentHint')}
                        </div>
                      )}
                      {org.billedByParent && (
                        <span className="badge badge-neutral">{t(locale, 'billingBilledByParent')}</span>
                      )}
                    </td>
                    <td className="mono">
                      {org.dataSource === 'unavailable'
                        ? t(locale, 'unavailable')
                        : `${formatUsd(org.usageCents)} / ${formatUsd(org.totalDueCents)}`}
                    </td>
                    <td className="mono">
                      {org.dataSource === 'unavailable' ? '—' : formatUsd(org.creditBalanceCents)}
                      {org.dataSource !== 'unavailable' && org.credits && org.credits.length > 0 && (
                        <div
                          style={{
                            fontSize: 11,
                            color: 'var(--text-muted)',
                            marginTop: 2,
                            maxWidth: 210,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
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
                        <div
                          style={{ fontSize: 11, color: 'var(--status-warn)' }}
                          title={t(locale, 'billingForecastNotStopHint')}
                        >
                          {t(locale, 'billingEstExhausted', { date: org.forecast.estimatedExhaustionDate })}
                        </div>
                      )}
                    </td>
                    <td>
                      <StatusBadge
                        tone={
                          org.dataSource === 'official'
                            ? 'ok'
                            : org.dataSource === 'unavailable'
                              ? 'err'
                              : 'warn'
                        }
                      >
                        {translateStatus(locale, org.dataSource)}
                      </StatusBadge>
                      {org.dataSource === 'unavailable' && org.unavailableFields && org.unavailableFields.length > 0 && (
                        <div
                          style={{
                            fontSize: 11,
                            color: 'var(--text-muted)',
                            marginTop: 3,
                            maxWidth: 200,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={org.unavailableFields.join('; ')}
                        >
                          {org.unavailableFields[0]}
                        </div>
                      )}
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', gap: 6 }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void syncOrg(org.accountId, org.orgSlug)}
                          disabled={rowBusy}
                        >
                          <RefreshCw size={12} className={rowBusy ? 'icon-spin' : ''} /> {t(locale, 'billingSyncBtn')}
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
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {data?.unlinkedAccounts && data.unlinkedAccounts.length > 0 && (
        <div className="card" style={{ marginBottom: 18 }}>
          <div className="card-header">
            <h2 className="card-title">{t(locale, 'billingUnlinkedTitle', { count: data.unlinkedAccounts.length })}</h2>
          </div>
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
                {data.unlinkedAccounts.map((acc) => {
                  const verifyBusy = busyKey === `verify:${acc.id}`;
                  return (
                    <tr key={acc.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{acc.name}</div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{acc.email || acc.id}</div>
                      </td>
                      <td>
                        <StatusBadge
                          tone={acc.status === 'active' ? 'ok' : acc.status === 'pending' ? 'info' : 'err'}
                        >
                          {translateStatus(locale, acc.status)}
                        </StatusBadge>
                        {acc.lastError && (
                          <div style={{ fontSize: 11, color: 'var(--status-err)', marginTop: 3 }} title={acc.lastError}>
                            {acc.lastError}
                          </div>
                        )}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={verifyBusy}
                          onClick={() => void verifyAndSyncAccount(acc.id, acc.name)}
                        >
                          <RefreshCw size={12} className={verifyBusy ? 'icon-spin' : ''} /> {t(locale, 'billingVerifyAndSyncBtn')}
                        </button>
                      </td>
                    </tr>
                  );
                })}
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
                <th>{t(locale, 'billingBudgetsColProgress')}</th>
                <th>{t(locale, 'billingBudgetsColMode')}</th>
                <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
              </tr>
            </thead>
            <tbody>
              {!data || data.budgets.length === 0 ? (
                <tr>
                  <td colSpan={6} className="empty-state">
                    {t(locale, 'billingBudgetsEmpty')}
                  </td>
                </tr>
              ) : (
                data.budgets.map((b) => {
                  const usedCents = orgUsageMap.get(b.scope_id) ?? 0;
                  const limitCents = b.monthly_limit_cents ?? 0;
                  const pct = limitCents > 0 ? Math.round((usedCents / limitCents) * 100) : 0;
                  const barTone = pct >= 100 ? 'err' : pct >= 75 ? 'warn' : 'ok';
                  return (
                    <tr key={b.id}>
                      <td style={{ fontWeight: 500 }}>{b.name}</td>
                      <td className="mono">{b.scope_id}</td>
                      <td className="mono">{formatUsd(b.monthly_limit_cents)}</td>
                      <td style={{ minWidth: 160 }}>
                        {limitCents > 0 ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                            <AnimatedProgressBar value={pct} tone={barTone} ariaLabel={b.name} />
                            <div
                              className="mono"
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 8,
                                fontSize: 11,
                                color: 'var(--text-muted)',
                              }}
                            >
                              <span>
                                {formatUsd(usedCents)} / {formatUsd(limitCents)}
                              </span>
                              <MetricNumber value={pct} suffix="%" style={{ fontWeight: 600 }} />
                            </div>
                          </div>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        <span className="badge badge-neutral">
                          {translateProtectionMode(locale, b.protection_mode)}
                        </span>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={() => void deleteBudget(b.id, b.name)}
                          disabled={busyKey === `budget:delete:${b.id}`}
                          title={t(locale, 'delete')}
                          aria-label={t(locale, 'delete')}
                        >
                          <Trash2 size={12} />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Add Budget Modal */}
      <Modal
        open={showBudget}
        onClose={() => setShowBudget(false)}
        title={t(locale, 'billingCreateTitle')}
        size="md"
        busy={busyKey === 'budget:create'}
        dirty={Boolean(budgetName.trim())}
        dirtyHint={t(locale, 'discardChangesHint')}
        discardLabel={t(locale, 'discardBtn')}
        keepEditingLabel={t(locale, 'keepEditingBtn')}
        closeLabel={t(locale, 'close')}
        footer={
          <>
            <button
              type="button"
              className="btn"
              onClick={() => setShowBudget(false)}
              disabled={busyKey === 'budget:create'}
            >
              {t(locale, 'cancel')}
            </button>
            <button
              className="btn btn-primary"
              type="submit"
              form={formId}
              disabled={busyKey === 'budget:create'}
            >
              {busyKey === 'budget:create' ? t(locale, 'submitting') : t(locale, 'billingSaveBudgetBtn')}
            </button>
          </>
        }
      >
        <form id={formId} onSubmit={createBudget} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="field">
            <label>{t(locale, 'billingBudgetName')}</label>
            <input
              className="input"
              value={budgetName}
              onChange={(e) => setBudgetName(e.target.value)}
              placeholder={t(locale, 'billingBudgetNamePlaceholder')}
              required
            />
          </div>
          <div className="form-grid">
            <div className="field">
              <label>{t(locale, 'billingOrgSlug')}</label>
              {orgOptions.length > 0 ? (
                <select className="select mono" value={scopeId} onChange={(e) => setScopeId(e.target.value)} required>
                  {orgOptions.map((o) => (
                    <option key={o.id} value={o.orgSlug}>
                      {o.orgSlug}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  className="input mono"
                  value={scopeId}
                  onChange={(e) => setScopeId(e.target.value)}
                  placeholder={t(locale, 'billingOrgSlugPlaceholder')}
                  required
                />
              )}
              {orgOptions.length === 0 && (
                <span className="field-hint">{t(locale, 'billingOrgSelectFallback')}</span>
              )}
            </div>
            <div className="field">
              <label>{t(locale, 'billingMonthlyLimit')}</label>
              <input
                className="input mono"
                type="number"
                min={0.5}
                step="0.5"
                value={limitUsd}
                onChange={(e) => setLimitUsd(e.target.value)}
                required
              />
            </div>
          </div>
          <div className="alert-banner alert-info" style={{ marginBottom: 0 }}>
            <span>{t(locale, 'billingSoftNote')}</span>
          </div>
        </form>
      </Modal>
    </div>
  );
}
