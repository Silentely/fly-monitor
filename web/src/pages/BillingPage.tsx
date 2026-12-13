import React, { useEffect, useState } from 'react';
import { RefreshCw, Plus, ExternalLink } from 'lucide-react';
import { apiRequest, formatRelativeTime, formatUsd } from '../lib/api';

interface BillingOverview {
  policyVersion: string;
  totals: { usageCents: number; dueCents: number; creditBalanceCents: number };
  organizations: Array<{
    id: string;
    accountId: string;
    orgSlug: string;
    planName: string | null;
    policy: { displayName: string; monthlyAllowanceCents: number; notes: string };
    billedByParent: boolean;
    usageCents: number;
    creditUsedCents: number;
    totalDueCents: number;
    creditBalanceCents: number;
    dataSource: string;
    forecast: {
      dailyAvgCents: number;
      projectedMonthEndCents: number;
      estimatedExhaustionDate: string | null;
      confidence: string;
    };
    syncedAt: string;
    officialDashboardUrl: string;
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

export function BillingPage() {
  const [data, setData] = useState<BillingOverview | null>(null);
  const [budgetName, setBudgetName] = useState('');
  const [scopeId, setScopeId] = useState('');
  const [limitUsd, setLimitUsd] = useState('5');
  const [showBudget, setShowBudget] = useState(false);

  const load = async () => {
    setData(await apiRequest<BillingOverview>('/api/v1/billing/overview'));
  };

  useEffect(() => {
    void load();
  }, []);

  const syncOrg = async (accountId: string, orgSlug: string) => {
    await apiRequest('/api/v1/billing/sync', { method: 'POST', body: { accountId, orgSlug } });
    await load();
  };

  const createBudget = async (e: React.FormEvent) => {
    e.preventDefault();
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
    await load();
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Billing, Credits & Budgets</h1>
          <p className="page-subtitle">
            Verified Fly.io Billing API (`fly.io/api/v1/organizations/{'{org}'}/billing`) · Policy Engine v{data?.policyVersion ?? '2026-12'}
          </p>
        </div>
        <button className="btn btn-primary" onClick={() => setShowBudget((v) => !v)}>
          <Plus size={14} /> Add Budget Alert
        </button>
      </div>

      <div className="kpi-grid">
        <div className="card">
          <div className="kpi-label">Total Month-to-Date Usage</div>
          <div className="kpi-value mono">{formatUsd(data?.totals.usageCents)}</div>
          <div className="kpi-meta">Deduplicated across organizations</div>
        </div>
        <div className="card">
          <div className="kpi-label">Current Amount Due</div>
          <div className="kpi-value mono">{formatUsd(data?.totals.dueCents)}</div>
          <div className="kpi-meta">After applying active credits</div>
        </div>
        <div className="card">
          <div className="kpi-label">Available Credits</div>
          <div className="kpi-value mono" style={{ color: 'var(--status-ok)' }}>
            {formatUsd(data?.totals.creditBalanceCents)}
          </div>
          <div className="kpi-meta">Includes Free Plan ($5/mo w/ card) & Sprites credits</div>
        </div>
      </div>

      {showBudget && (
        <form className="card" style={{ marginBottom: 16 }} onSubmit={createBudget}>
          <h2 className="card-title" style={{ marginBottom: 10 }}>Create Soft Budget Alert (Notify Only)</h2>
          <div className="form-grid">
            <div className="field">
              <label>Budget Name</label>
              <input className="input" value={budgetName} onChange={(e) => setBudgetName(e.target.value)} placeholder="Personal Org $5 Free Cap" required />
            </div>
            <div className="field">
              <label>Organization Slug</label>
              <input className="input" value={scopeId} onChange={(e) => setScopeId(e.target.value)} placeholder="personal" required />
            </div>
            <div className="field">
              <label>Monthly Threshold (USD)</label>
              <input className="input mono" type="number" step="0.5" value={limitUsd} onChange={(e) => setLimitUsd(e.target.value)} required />
            </div>
          </div>
          <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '10px 0' }}>
            Note: Budget alerts are soft notifications (60% / 70% / 80% / 90%) and do not act as an official hard Fly.io spending cap.
          </p>
          <button className="btn btn-primary" type="submit">Save Budget</button>
        </form>
      )}

      <div className="table-wrap" style={{ marginBottom: 18 }}>
        <table>
          <thead>
            <tr>
              <th>Organization</th>
              <th>Plan Policy</th>
              <th>Usage / Due</th>
              <th>Credits</th>
              <th>Month-End Forecast</th>
              <th>Confidence</th>
              <th style={{ textAlign: 'right' }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {!data || data.organizations.length === 0 ? (
              <tr>
                <td colSpan={7} className="empty-state">
                  No billing snapshots synced yet. Add an account and sync billing to view official figures.
                </td>
              </tr>
            ) : (
              data.organizations.map((org) => (
                <tr key={org.id}>
                  <td>
                    <div className="mono" style={{ fontWeight: 600 }}>{org.orgSlug}</div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Synced {formatRelativeTime(org.syncedAt)}</div>
                  </td>
                  <td>
                    <div>{org.policy.displayName}</div>
                    {org.billedByParent && <span className="badge badge-neutral">Billed by Parent</span>}
                  </td>
                  <td className="mono">
                    {org.dataSource === 'unavailable' ? 'Unavailable' : `${formatUsd(org.usageCents)} / ${formatUsd(org.totalDueCents)}`}
                  </td>
                  <td className="mono">{org.dataSource === 'unavailable' ? '—' : formatUsd(org.creditBalanceCents)}</td>
                  <td className="mono">
                    {org.forecast.confidence === 'unavailable' ? '—' : formatUsd(org.forecast.projectedMonthEndCents)}
                    {org.forecast.estimatedExhaustionDate && (
                      <div style={{ fontSize: 11, color: 'var(--status-warn)' }}>
                        Est. exhausted: {org.forecast.estimatedExhaustionDate}
                      </div>
                    )}
                  </td>
                  <td>
                    <span className={`badge ${org.dataSource === 'official' ? 'badge-ok' : org.dataSource === 'unavailable' ? 'badge-err' : 'badge-warn'}`}>
                      {org.dataSource}
                    </span>
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'inline-flex', gap: 6 }}>
                      <button className="btn btn-sm" onClick={() => syncOrg(org.accountId, org.orgSlug)}>
                        <RefreshCw size={12} /> Sync
                      </button>
                      <a className="btn btn-sm" href={org.officialDashboardUrl} target="_blank" rel="noreferrer">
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
    </div>
  );
}
