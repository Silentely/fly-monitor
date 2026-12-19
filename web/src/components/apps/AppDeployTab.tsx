import React from 'react';
import { RefreshCw, RotateCcw } from 'lucide-react';
import { formatRelativeTime } from '../../lib/api';
import { t, translateStatus, type Locale } from '../../lib/i18n';
import { StatusBadge } from '../ui';
import {
  formatDeploymentRefLabel,
  formatImageRefLabel,
  type DeploymentRow,
} from './types';

export function AppDeployTab({
  locale,
  currentImage,
  imageUpdateTag,
  onSaveImageUpdateTag,
  hasMachines,
  deployImage,
  deployRef,
  onChangeDeployImage,
  onChangeDeployRef,
  deployments,
  remoteDeployments,
  previousRollbackImage,
  busyAction,
  pullingLatest,
  onTriggerDeploy,
  onTriggerPullLatest,
  onTriggerRollback,
  onRemoteDeployAction,
}: {
  locale: Locale;
  currentImage: string | null;
  imageUpdateTag?: string | null;
  onSaveImageUpdateTag: (tag: string) => void;
  hasMachines: boolean;
  deployImage: string;
  deployRef: string;
  onChangeDeployImage: (v: string) => void;
  onChangeDeployRef: (v: string) => void;
  deployments: DeploymentRow[];
  remoteDeployments: {
    remote: Array<Record<string, unknown>>;
    remoteAvailable: boolean;
    remoteNote: string | null;
  } | null;
  previousRollbackImage: string | null;
  busyAction: string | null;
  pullingLatest: boolean;
  onTriggerDeploy: (e: React.FormEvent) => void;
  onTriggerPullLatest: () => void;
  onTriggerRollback: (targetImage: string) => void;
  onRemoteDeployAction: (deploymentId: string, action: 'retry' | 'cancel') => void;
}) {
  const tagInputId = React.useId();
  const savingTag = busyAction === 'image-update-tag';
  const rollbackImageLabel = previousRollbackImage
    ? formatImageRefLabel(previousRollbackImage, locale) || previousRollbackImage
    : '';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <form
        key={imageUpdateTag ?? ''}
        onSubmit={(event) => {
          event.preventDefault();
          onSaveImageUpdateTag(String(new FormData(event.currentTarget).get('tag') ?? ''));
        }}
      >
        <div className="field">
          <label htmlFor={tagInputId}>{t(locale, 'appsImageUpdateTagLabel')}</label>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              id={tagInputId}
              name="tag"
              className="input mono"
              style={{ minWidth: 0 }}
              aria-describedby={`${tagInputId}-hint`}
              defaultValue={imageUpdateTag ?? ''}
              maxLength={128}
              disabled={savingTag || pullingLatest}
            />
            <button type="submit" className="btn" disabled={savingTag || pullingLatest}>
              {savingTag ? t(locale, 'submitting') : t(locale, 'save')}
            </button>
          </div>
          <small id={`${tagInputId}-hint`}>{t(locale, 'appsImageUpdateTagHint')}</small>
        </div>
      </form>
      <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: 0 }}>{t(locale, 'appsDeployModeHint')}</p>
      <form onSubmit={onTriggerDeploy} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="form-grid">
          <div className="field">
            <label>{t(locale, 'appsDeployImageLabel')}</label>
            <input
              className="input mono"
              value={deployImage}
              onChange={(e) => onChangeDeployImage(e.target.value)}
              placeholder={t(locale, 'appsDeployImagePlaceholder')}
            />
          </div>
          <div className="field">
            <label>{t(locale, 'appsDeployRefLabel')}</label>
            <input
              className="input mono"
              value={deployRef}
              onChange={(e) => onChangeDeployRef(e.target.value)}
              placeholder={t(locale, 'appsDeployRefPlaceholder')}
            />
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-primary" type="submit" disabled={busyAction === 'deploy'}>
            {busyAction === 'deploy' ? t(locale, 'submitting') : t(locale, 'appsDeployTriggerBtn')}
          </button>
          <button
            type="button"
            className="btn"
            onClick={onTriggerPullLatest}
            disabled={pullingLatest || savingTag || !currentImage || !hasMachines}
            title={!currentImage || !hasMachines ? t(locale, 'appsPullLatestDisabledHint') : t(locale, 'appsPullLatestBtn')}
          >
            <RefreshCw size={13} className={pullingLatest ? 'icon-spin' : ''} />{' '}
            {pullingLatest ? t(locale, 'appsPullLatestChecking') : t(locale, 'appsPullLatestBtn')}
          </button>
          {previousRollbackImage && (
            <button
              type="button"
              className="btn"
              onClick={() => onTriggerRollback(previousRollbackImage)}
              disabled={busyAction === 'rollback'}
              title={previousRollbackImage}
            >
              <RotateCcw size={13} /> {t(locale, 'appsDeployRollbackBtn')} ({rollbackImageLabel})
            </button>
          )}
        </div>
      </form>

      <div>
        <h3 style={{ fontSize: 13, margin: '0 0 8px' }}>{t(locale, 'appsDeployHistoryTitle')}</h3>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>{t(locale, 'type')}</th>
                <th>Ref / Image</th>
                <th>{t(locale, 'status')}</th>
                <th>{t(locale, 'diagColTime')}</th>
              </tr>
            </thead>
            <tbody>
              {deployments.length === 0 ? (
                <tr>
                  <td colSpan={5} className="empty-state">
                    {t(locale, 'appsDeployHistoryEmpty')}
                  </td>
                </tr>
              ) : (
                deployments.map((d) => {
                  const refValue = d.image_ref ?? d.source_ref ?? '';
                  const refLabel = d.image_ref
                    ? formatImageRefLabel(d.image_ref, locale) || d.image_ref
                    : formatDeploymentRefLabel(d.source_ref, locale) || '—';
                  return (
                    <tr key={d.id}>
                      <td className="mono">{d.id}</td>
                      <td className="mono">{d.deploy_type}</td>
                      <td className="mono" style={{ fontSize: 11 }} title={refValue || undefined}>
                        {refLabel}
                      </td>
                      <td>
                        <StatusBadge
                          tone={d.status === 'succeeded' ? 'ok' : d.status === 'failed' ? 'err' : 'info'}
                        >
                          {translateStatus(locale, d.status)}
                        </StatusBadge>
                      </td>
                      <td>{formatRelativeTime(d.started_at, locale)}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {remoteDeployments && (
        <div>
          <h3 style={{ fontSize: 13, margin: '0 0 8px' }}>{t(locale, 'appsDeployRemoteTitle')}</h3>
          {!remoteDeployments.remoteAvailable ? (
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {t(locale, 'appsDeployRemoteUnavailable', { note: remoteDeployments.remoteNote ?? '—' })}
            </div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Ref</th>
                    <th>{t(locale, 'status')}</th>
                    <th style={{ textAlign: 'right' }}>{t(locale, 'actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {remoteDeployments.remote.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="empty-state">
                        {t(locale, 'appsDeployHistoryEmpty')}
                      </td>
                    </tr>
                  ) : (
                    remoteDeployments.remote.map((rd, idx) => {
                      const rId = String(rd.id ?? idx);
                      const rStatus = String(rd.status ?? 'unknown');
                      const rBusy = busyAction === `remote-deploy:${rId}`;
                      const rRef = String(rd.ref ?? rd.git_sha ?? '');
                      const rRefLabel = formatDeploymentRefLabel(rRef, locale) || '—';
                      return (
                        <tr key={rId}>
                          <td className="mono">{rId}</td>
                          <td className="mono" title={rRef || undefined}>
                            {rRefLabel}
                          </td>
                          <td>
                            <span className="badge badge-neutral">{translateStatus(locale, rStatus)}</span>
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            <div style={{ display: 'inline-flex', gap: 6 }}>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => onRemoteDeployAction(rId, 'retry')}
                                disabled={rBusy}
                              >
                                {t(locale, 'appsDeployRetryBtn')}
                              </button>
                              {['running', 'pending', 'queued'].includes(rStatus.toLowerCase()) && (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-danger"
                                  onClick={() => onRemoteDeployAction(rId, 'cancel')}
                                  disabled={rBusy}
                                >
                                  {t(locale, 'appsDeployCancelBtn')}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
