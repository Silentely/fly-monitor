import React, { useId, useState } from 'react';
import { AlertTriangle, Key } from 'lucide-react';
import { t, type Locale } from '../../lib/i18n';
import { CopyButton, Modal } from '../ui';

export function IssueTokenModal({
  open,
  onClose,
  locale,
  submitting,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  locale: Locale;
  submitting: boolean;
  onSubmit: (payload: { name: string; scopes: string[]; expiresInDays?: number }) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(['read', 'write']);
  const [expiryDays, setExpiryDays] = useState<string>('90');
  const formId = useId();

  const toggleScope = (scope: string) => {
    setScopes((prev) => {
      if (prev.includes(scope)) {
        return prev.length > 1 ? prev.filter((s) => s !== scope) : prev;
      }
      return [...prev, scope];
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const days = expiryDays === 'never' ? undefined : Number(expiryDays);
    await onSubmit({ name: name.trim(), scopes, expiresInDays: days });
    setName('');
    setScopes(['read', 'write']);
    setExpiryDays('90');
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t(locale, 'diagTokensTitle')}
      size="md"
      busy={submitting}
      dirty={Boolean(name.trim())}
      dirtyHint={t(locale, 'discardChangesHint')}
      discardLabel={t(locale, 'discardBtn')}
      keepEditingLabel={t(locale, 'keepEditingBtn')}
      closeLabel={t(locale, 'close')}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            {t(locale, 'cancel')}
          </button>
          <button type="submit" form={formId} className="btn btn-primary" disabled={submitting}>
            <Key size={13} /> {submitting ? t(locale, 'submitting') : t(locale, 'diagIssueTokenBtn')}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="field">
          <label>{t(locale, 'diagTokenNameLabel')}</label>
          <input
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t(locale, 'diagTokenPlaceholder')}
            required
          />
        </div>

        <div className="field">
          <label>{t(locale, 'diagTokenScopesLabel')}</label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 2 }}>
            {[
              { key: 'read', label: t(locale, 'diagTokenScopeRead') },
              { key: 'write', label: t(locale, 'diagTokenScopeWrite') },
              { key: 'admin', label: t(locale, 'diagTokenScopeAdmin') },
            ].map((s) => (
              <label key={s.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={scopes.includes(s.key)}
                  onChange={() => toggleScope(s.key)}
                />
                <span>{s.label}</span>
              </label>
            ))}
          </div>
        </div>

        <div className="field">
          <label>{t(locale, 'diagTokenExpiryLabel')}</label>
          <select className="select" value={expiryDays} onChange={(e) => setExpiryDays(e.target.value)}>
            <option value="never">{t(locale, 'diagTokenExpiryNever')}</option>
            <option value="7">{t(locale, 'diagTokenExpiryDays', { days: 7 })}</option>
            <option value="30">{t(locale, 'diagTokenExpiryDays', { days: 30 })}</option>
            <option value="90">{t(locale, 'diagTokenExpiryDays', { days: 90 })}</option>
            <option value="365">{t(locale, 'diagTokenExpiryDays', { days: 365 })}</option>
          </select>
        </div>
      </form>
    </Modal>
  );
}

export function TokenRevealModal({
  rawToken,
  onClose,
  locale,
}: {
  rawToken: string | null;
  onClose: () => void;
  locale: Locale;
}) {
  return (
    <Modal
      open={Boolean(rawToken)}
      onClose={onClose}
      title={t(locale, 'diagTokenRevealTitle')}
      size="md"
      closeLabel={t(locale, 'close')}
      footer={
        <button type="button" className="btn btn-primary" onClick={onClose}>
          {t(locale, 'diagTokenRevealDone')}
        </button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="alert-banner alert-warn" style={{ marginBottom: 0 }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <AlertTriangle size={16} />
            <span>{t(locale, 'diagTokenRevealWarn')}</span>
          </span>
        </div>
        {rawToken && (
          <div className="code-wrap">
            <div className="code-copy-float">
              <CopyButton
                value={rawToken}
                label={t(locale, 'copy')}
                copiedLabel={t(locale, 'copied')}
                toastMessage={t(locale, 'copyDone')}
              />
            </div>
            <pre className="code-block mono" style={{ wordBreak: 'break-all', whiteSpace: 'pre-wrap' }}>
              {rawToken}
            </pre>
          </div>
        )}
      </div>
    </Modal>
  );
}
