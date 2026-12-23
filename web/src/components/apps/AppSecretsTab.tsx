import React, { useState } from 'react';
import { Eye, EyeOff, Trash2 } from 'lucide-react';
import { formatRelativeTime } from '../../lib/api';
import { t, type Locale } from '../../lib/i18n';
import { CopyButton } from '../ui';

export function AppSecretsTab({
  locale,
  secrets,
  secretKey,
  secretVal,
  onChangeKey,
  onChangeVal,
  busyAction,
  onSubmit,
  onDelete,
}: {
  locale: Locale;
  secrets: Array<{ name: string; digest?: string; created_at?: string }>;
  secretKey: string;
  secretVal: string;
  onChangeKey: (v: string) => void;
  onChangeVal: (v: string) => void;
  busyAction: string | null;
  onSubmit: (e: React.FormEvent) => void;
  onDelete: (key: string) => void;
}) {
  const [showVal, setShowVal] = useState(false);

  return (
    <div>
      <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '0 0 10px' }}>{t(locale, 'appsSecretsHint')}</p>
      <form onSubmit={onSubmit} style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
        <input
          className="input mono"
          style={{ flex: '1 1 180px' }}
          value={secretKey}
          onChange={(e) => onChangeKey(e.target.value)}
          placeholder={t(locale, 'appsSecretKeyLabel')}
          required
        />
        <div className="input-with-addon" style={{ flex: '2 1 240px' }}>
          <input
            className="input mono"
            type={showVal ? 'text' : 'password'}
            value={secretVal}
            onChange={(e) => onChangeVal(e.target.value)}
            placeholder={t(locale, 'appsSecretValueLabel')}
            required
          />
          <button
            type="button"
            className="input-addon-btn"
            onClick={() => setShowVal((v) => !v)}
            aria-label={showVal ? t(locale, 'hidePassword') : t(locale, 'showPassword')}
          >
            {showVal ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
        </div>
        <button className="btn btn-primary" type="submit" disabled={busyAction === 'secret:set'}>
          {busyAction === 'secret:set' ? t(locale, 'submitting') : t(locale, 'appsSecretSetBtn')}
        </button>
      </form>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t(locale, 'appsColSecretName')}</th>
              <th>{t(locale, 'appsColSecretDigest')}</th>
              <th>{t(locale, 'appsColSecretCreated')}</th>
              <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
            </tr>
          </thead>
          <tbody>
            {secrets.length === 0 ? (
              <tr>
                <td colSpan={4} className="empty-state">
                  {t(locale, 'appsSecretsEmpty')}
                </td>
              </tr>
            ) : (
              secrets.map((s) => (
                <tr key={s.name}>
                  <td className="mono">{s.name}</td>
                  <td className="mono" style={{ fontSize: 11 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span>{s.digest ?? '—'}</span>
                      {s.digest && (
                        <CopyButton
                          value={s.digest}
                          label={t(locale, 'copy')}
                          copiedLabel={t(locale, 'copied')}
                          className="btn btn-ghost btn-icon"
                          iconOnly
                        />
                      )}
                    </span>
                  </td>
                  <td>{formatRelativeTime(s.created_at, locale)}</td>
                  <td style={{ textAlign: 'right' }}>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      onClick={() => onDelete(s.name)}
                      disabled={busyAction === `secret:delete:${s.name}`}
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
  );
}
