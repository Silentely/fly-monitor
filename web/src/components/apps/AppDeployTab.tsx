import React from 'react';
import { RefreshCw, RotateCcw } from 'lucide-react';
import { formatRelativeTime } from '../../lib/api';
import { t, translateStatus, type Locale } from '../../lib/i18n';
import { StatusBadge } from '../ui';
import type { DeploymentRow } from './types';

export function AppDeployTab({
  locale,
  currentImage,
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
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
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
            disabled={pullingLatest || !currentImage || !hasMachines}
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
            >
              <RotateCcw size={13} /> {t(locale, 'appsDeployRollbackBtn')} ({previousRollbackImage})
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
                deployments.map((d) => (
                  <tr key={d.id}>
                    <td className="mono">{d.id}</td>
                    <td className="mono">{d.deploy_type}</td>
                    <td className="mono" style={{ fontSize: 11 }}>
                      {d.image_ref ?? d.source_ref ?? '—'}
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
                ))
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
                      return (
                        <tr key={rId}>
                          <td className="mono">{rId}</td>
                          <td className="mono">{String(rd.ref ?? rd.git_sha ?? '—')}</td>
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
