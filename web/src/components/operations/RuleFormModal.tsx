import React, { useEffect, useId, useState } from 'react';
import { t, translateChannelType, type Locale } from '../../lib/i18n';
import { Modal } from '../ui';
import type { ImageCheckConfigView } from './types';

export interface RuleFormValues {
  id?: string;
  name: string;
  ruleType: string;
  cronExpr: string;
  imgMode: 'notify_only' | 'auto_update';
  imgScopeType: 'all' | 'app';
  imgTargetApps: string;
  imgIntervalSec: number;
  imgCooldownSec: number;
  imgChannelIds: string[];
}

export function ruleRecordToFormValues(r: Record<string, unknown>): RuleFormValues {
  const cfg = r.imageCheckConfig as ImageCheckConfigView | undefined;
  return {
    id: String(r.id),
    name: String(r.name ?? ''),
    ruleType: String(r.rule_type ?? 'auto_image_update'),
    cronExpr: String(r.cron_expr ?? '0 * * * *'),
    imgMode: cfg?.mode ?? 'notify_only',
    imgScopeType: cfg?.scopeType ?? 'all',
    imgTargetApps: cfg?.appNames?.join(', ') ?? '',
    imgIntervalSec: cfg?.intervalSec ?? 3600,
    imgCooldownSec: cfg?.cooldownSec ?? Number(r.cooldown_sec ?? 3600),
    imgChannelIds: cfg?.channelIds ?? [],
  };
}

export function RuleFormModal({
  open,
  onClose,
  locale,
  initialRule,
  apps,
  channels,
  submitting,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  locale: Locale;
  initialRule: Record<string, unknown> | null;
  apps: Array<{ app_name: string }>;
  channels: Array<Record<string, unknown>>;
  submitting: boolean;
  onSubmit: (values: RuleFormValues) => Promise<void>;
}) {
  const isEdit = Boolean(initialRule);
  const [name, setName] = useState('');
  const [ruleType, setRuleType] = useState('auto_image_update');
  const [cronExpr, setCronExpr] = useState('0 * * * *');
  const [imgMode, setImgMode] = useState<'notify_only' | 'auto_update'>('notify_only');
  const [imgScopeType, setImgScopeType] = useState<'all' | 'app'>('all');
  const [imgTargetApps, setImgTargetApps] = useState('');
  const [imgIntervalSec, setImgIntervalSec] = useState(3600);
  const [imgCooldownSec, setImgCooldownSec] = useState(3600);
  const [imgChannelIds, setImgChannelIds] = useState<string[]>([]);
  const formId = useId();

  useEffect(() => {
    if (!open) return;
    if (initialRule) {
      const vals = ruleRecordToFormValues(initialRule);
      setName(vals.name);
      setRuleType(vals.ruleType);
      setCronExpr(vals.cronExpr);
      setImgMode(vals.imgMode);
      setImgScopeType(vals.imgScopeType);
      setImgTargetApps(vals.imgTargetApps);
      setImgIntervalSec(vals.imgIntervalSec);
      setImgCooldownSec(vals.imgCooldownSec);
      setImgChannelIds(vals.imgChannelIds);
    } else {
      setName('');
      setRuleType('auto_image_update');
      setCronExpr('0 * * * *');
      setImgMode('notify_only');
      setImgScopeType('all');
      setImgTargetApps('');
      setImgIntervalSec(3600);
      setImgCooldownSec(3600);
      setImgChannelIds([]);
    }
  }, [open, initialRule]);

  const handleModeChange = (nextMode: 'notify_only' | 'auto_update') => {
    setImgMode(nextMode);
    if (nextMode === 'auto_update' && imgScopeType !== 'app') {
      setImgScopeType('app');
    }
  };

  const toggleTargetAppChip = (appName: string) => {
    const parts = imgTargetApps
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const exists = parts.includes(appName);
    const next = exists ? parts.filter((p) => p !== appName) : [...parts, appName];
    setImgTargetApps(next.join(', '));
  };

  const toggleChannelId = (id: string) => {
    setImgChannelIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSubmit({
      id: initialRule ? String(initialRule.id) : undefined,
      name,
      ruleType,
      cronExpr,
      imgMode,
      imgScopeType,
      imgTargetApps,
      imgIntervalSec,
      imgCooldownSec,
      imgChannelIds,
    });
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isEdit ? t(locale, 'opsEditRuleTitle') : t(locale, 'opsAddRuleBtn')}
      size="lg"
      busy={submitting}
      closeLabel={t(locale, 'close')}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            {t(locale, 'cancel')}
          </button>
          <button type="submit" form={formId} className="btn btn-primary" disabled={submitting}>
            {submitting ? t(locale, 'submitting') : isEdit ? t(locale, 'opsSaveRuleBtn') : t(locale, 'opsAddRuleBtn')}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={handleFormSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="form-grid">
          <div className="field">
            <label>{t(locale, 'opsRuleName')}</label>
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t(locale, 'opsRuleNamePlaceholder')}
              required
            />
          </div>
          <div className="field">
            <label>{t(locale, 'opsRuleType')}</label>
            <select
              className="select"
              value={ruleType}
              onChange={(e) => setRuleType(e.target.value)}
              disabled={isEdit}
            >
              <option value="auto_image_update">{t(locale, 'rule_auto_image_update')}</option>
              <option value="auto_recover">{t(locale, 'rule_auto_recover')}</option>
              <option value="schedule_start">{t(locale, 'rule_schedule_start')}</option>
              <option value="schedule_stop">{t(locale, 'rule_schedule_stop')}</option>
              <option value="budget_alert">{t(locale, 'rule_budget_alert')}</option>
              <option value="token_expiry">{t(locale, 'rule_token_expiry')}</option>
            </select>
          </div>
        </div>

        {ruleType === 'auto_image_update' ? (
          <>
            <div className="form-grid">
              <div className="field">
                <label>{t(locale, 'opsImgModeLabel')}</label>
                <select
                  className="select"
                  value={imgMode}
                  onChange={(e) => handleModeChange(e.target.value as 'notify_only' | 'auto_update')}
                >
                  <option value="notify_only">{t(locale, 'opsImgModeNotifyOnly')}</option>
                  <option value="auto_update">{t(locale, 'opsImgModeAutoUpdate')}</option>
                </select>
              </div>
              <div className="field">
                <label>{t(locale, 'opsImgScopeLabel')}</label>
                <select
                  className="select"
                  value={imgScopeType}
                  onChange={(e) => setImgScopeType(e.target.value as 'all' | 'app')}
                  disabled={imgMode === 'auto_update'}
                >
                  <option value="all">{t(locale, 'opsImgScopeAll')}</option>
                  <option value="app">{t(locale, 'opsImgScopeApp')}</option>
                </select>
              </div>
              <div className="field">
                <label>{t(locale, 'opsImgIntervalLabel')}</label>
                <select
                  className="select"
                  value={imgIntervalSec}
                  onChange={(e) => setImgIntervalSec(Number(e.target.value))}
                >
                  <option value={900}>{t(locale, 'opsInterval15m')}</option>
                  <option value={1800}>{t(locale, 'opsInterval30m')}</option>
                  <option value={3600}>{t(locale, 'opsInterval1h')}</option>
                  <option value={21600}>{t(locale, 'opsInterval6h')}</option>
                  <option value={86400}>{t(locale, 'opsInterval24h')}</option>
                </select>
              </div>
              <div className="field">
                <label>{t(locale, 'opsImgCooldownLabel')}</label>
                <input
                  className="input num"
                  type="number"
                  min={60}
                  max={604800}
                  value={imgCooldownSec}
                  onChange={(e) => setImgCooldownSec(Number(e.target.value))}
                />
              </div>
            </div>

            {imgMode === 'auto_update' && (
              <div className="alert-banner alert-warn" style={{ marginBottom: 0 }}>
                <span>{t(locale, 'opsImgAutoUpdateWarn')}</span>
              </div>
            )}

            {imgScopeType === 'app' && (
              <div className="field">
                <label>{t(locale, 'opsImgTargetAppsLabel')}</label>
                <input
                  className="input mono"
                  value={imgTargetApps}
                  onChange={(e) => setImgTargetApps(e.target.value)}
                  placeholder={t(locale, 'opsImgTargetAppsPlaceholder')}
                  required
                />
                {apps.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                    {apps.map((a) => {
                      const selected = imgTargetApps
                        .split(',')
                        .map((s) => s.trim())
                        .includes(a.app_name);
                      return (
                        <button
                          key={a.app_name}
                          type="button"
                          className={`btn btn-sm ${selected ? 'btn-primary' : ''}`}
                          onClick={() => toggleTargetAppChip(a.app_name)}
                        >
                          {a.app_name}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            <div className="field">
              <label>{t(locale, 'opsImgChannelsLabel')}</label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
                {channels.length === 0 ? (
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    {t(locale, 'opsImgChannelsAutoHint')}
                  </span>
                ) : (
                  <>
                    {channels.map((ch) => {
                      const id = String(ch.id);
                      const checked = imgChannelIds.includes(id);
                      return (
                        <label
                          key={id}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            fontSize: 13,
                            cursor: 'pointer',
                          }}
                        >
                          <input type="checkbox" checked={checked} onChange={() => toggleChannelId(id)} />
                          <span>
                            {String(ch.name)} ({translateChannelType(locale, String(ch.channel_type))})
                          </span>
                        </label>
                      );
                    })}
                    {imgChannelIds.length === 0 && (
                      <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                        · {t(locale, 'opsImgChannelsAutoHint')}
                      </span>
                    )}
                  </>
                )}
              </div>
            </div>
          </>
        ) : (
          <div className="field">
            <label>{t(locale, 'opsCronExpr')}</label>
            <input className="input mono" value={cronExpr} onChange={(e) => setCronExpr(e.target.value)} required />
          </div>
        )}
      </form>
    </Modal>
  );
}
