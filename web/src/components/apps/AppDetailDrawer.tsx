import React from 'react';
import { LayoutGroup, motion } from 'motion/react';
import { ExternalLink, Globe, RefreshCw, Rocket, Terminal, Trash2 } from 'lucide-react';
import { t, translateStatus, type Locale } from '../../lib/i18n';
import { CURVES, DURATIONS, SPRING_INDICATOR } from '../../lib/motion';
import { Drawer, DrawerSkeleton } from '../ui';
import { AppDeployTab } from './AppDeployTab';
import { AppLogsTab } from './AppLogsTab';
import { AppNetworkingTab } from './AppNetworkingTab';
import { AppSecretsTab } from './AppSecretsTab';
import { MachinesTab } from './MachinesTab';
import { formatImageTagLabel, type AppDetailData, type AppSubTab, type LogEntry, type MachineRow } from './types';

export function AppDetailDrawer({
  open,
  locale,
  selectedApp,
  detail,
  subTab,
  onChangeSubTab,
  onClose,
  busyAction,
  pullingLatest,
  onPullLatest,
  onSaveImageUpdateTag,
  onDeleteApp,
  onMachineAction,
  onCloneMachine,
  networking,
  secrets,
  secretKey,
  secretVal,
  onChangeSecretKey,
  onChangeSecretVal,
  onSetSecret,
  onDeleteSecret,
  logs,
  logsNextToken,
  onLoadLogs,
  deployImage,
  deployRef,
  onChangeDeployImage,
  onChangeDeployRef,
  remoteDeployments,
  previousRollbackImage,
  onTriggerDeploy,
  onTriggerRollback,
  onRemoteDeployAction,
}: {
  open: boolean;
  locale: Locale;
  selectedApp: string | null;
  detail: AppDetailData | null;
  subTab: AppSubTab;
  onChangeSubTab: (tab: AppSubTab) => void;
  onClose: () => void;
  busyAction: string | null;
  pullingLatest: boolean;
  onPullLatest: () => void;
  onSaveImageUpdateTag: (tag: string) => void;
  onDeleteApp: () => void;
  onMachineAction: (m: MachineRow, action: 'start' | 'stop' | 'restart' | 'suspend' | 'cordon' | 'uncordon') => void;
  onCloneMachine: (m: MachineRow) => void;
  networking: { ips: Array<Record<string, unknown>>; certificates: Array<Record<string, unknown>> };
  secrets: Array<{ name: string; digest?: string; created_at?: string }>;
  secretKey: string;
  secretVal: string;
  onChangeSecretKey: (v: string) => void;
  onChangeSecretVal: (v: string) => void;
  onSetSecret: (e: React.FormEvent) => void;
  onDeleteSecret: (key: string) => void;
  logs: LogEntry[];
  logsNextToken: string | null;
  onLoadLogs: (append: boolean, signal?: AbortSignal) => Promise<void>;
  deployImage: string;
  deployRef: string;
  onChangeDeployImage: (v: string) => void;
  onChangeDeployRef: (v: string) => void;
  remoteDeployments: {
    remote: Array<Record<string, unknown>>;
    remoteAvailable: boolean;
    remoteNote: string | null;
  } | null;
  previousRollbackImage: string | null;
  onTriggerDeploy: (e: React.FormEvent) => void;
  onTriggerRollback: (targetImage: string) => void;
  onRemoteDeployAction: (deploymentId: string, action: 'retry' | 'cancel') => void;
}) {
  const title = detail ? detail.app.app_name : (selectedApp ?? '');
  const subtitle = detail
    ? `${detail.app.org_slug} · ${formatImageTagLabel(detail.app.current_image, locale) || t(locale, 'appsNoImage')}`
    : t(locale, 'loading');

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={title}
      subtitle={subtitle}
      closeLabel={t(locale, 'close')}
      busy={busyAction === 'delete-app'}
      headerActions={
        detail ? (
          <>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={onPullLatest}
              disabled={pullingLatest || busyAction === 'image-update-tag' || !detail.app.current_image || detail.machines.length === 0}
              title={
                !detail.app.current_image || detail.machines.length === 0
                  ? t(locale, 'appsPullLatestDisabledHint')
                  : t(locale, 'appsPullLatestBtn')
              }
            >
              <RefreshCw size={12} className={pullingLatest ? 'icon-spin' : ''} />{' '}
              {pullingLatest ? t(locale, 'appsPullLatestChecking') : t(locale, 'appsPullLatestBtn')}
            </button>
            {detail.app.officialConsoleUrl && (
              <a className="btn btn-sm" href={detail.app.officialConsoleUrl} target="_blank" rel="noreferrer">
                {t(locale, 'appsFlyDashboard')} <ExternalLink size={12} />
              </a>
            )}
            <button
              type="button"
              className="btn btn-sm btn-danger"
              onClick={onDeleteApp}
              disabled={busyAction === 'delete-app'}
            >
              <Trash2 size={12} /> {t(locale, 'appsDeleteBtn')}
            </button>
          </>
        ) : undefined
      }
    >
      {!detail ? (
        <DrawerSkeleton />
      ) : (
        <div>
          <LayoutGroup id="app-detail-tabs">
            <div className="tabs">
              {(
                [
                  {
                    key: 'machines' as const,
                    label: t(locale, 'appsTabMachines', { count: detail.machines.length }),
                    icon: null,
                  },
                  {
                    key: 'volumes' as const,
                    label: t(locale, 'appsTabVolumes', { count: detail.volumes.length }),
                    icon: null,
                  },
                  { key: 'networking' as const, label: t(locale, 'appsTabNetworking'), icon: <Globe size={12} /> },
                  { key: 'secrets' as const, label: t(locale, 'appsTabSecrets'), icon: null },
                  { key: 'logs' as const, label: t(locale, 'appsTabLogs'), icon: <Terminal size={12} /> },
                  {
                    key: 'deploy' as const,
                    label: t(locale, 'appsTabDeployments', { count: detail.deployments.length }),
                    icon: <Rocket size={12} />,
                  },
                ] as const
              ).map((tabItem) => (
                <button
                  key={tabItem.key}
                  type="button"
                  className={`tab-btn ${subTab === tabItem.key ? 'active' : ''}`}
                  aria-pressed={subTab === tabItem.key}
                  onClick={() => onChangeSubTab(tabItem.key)}
                >
                  {tabItem.icon}
                  <span>{tabItem.label}</span>
                  {subTab === tabItem.key && (
                    <motion.span
                      layoutId="app-detail-tab-indicator"
                      className="tab-active-indicator"
                      transition={SPRING_INDICATOR}
                      aria-hidden="true"
                    />
                  )}
                </button>
              ))}
            </div>
          </LayoutGroup>

          <motion.div
            key={subTab}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: DURATIONS.fast, ease: CURVES.outQuart }}
          >
          {subTab === 'machines' && (
            <MachinesTab
              locale={locale}
              machines={detail.machines}
              busyAction={busyAction}
              onAction={onMachineAction}
              onClone={onCloneMachine}
            />
          )}

          {subTab === 'volumes' && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t(locale, 'appsColVolume')}</th>
                    <th>{t(locale, 'appsColRegion')}</th>
                    <th>{t(locale, 'appsColSize')}</th>
                    <th>{t(locale, 'appsColState')}</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.volumes.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="empty-state">
                        {t(locale, 'appsVolumesEmpty')}
                      </td>
                    </tr>
                  ) : (
                    detail.volumes.map((v) => (
                      <tr key={v.volume_id}>
                        <td className="mono">
                          {v.name} ({v.volume_id})
                        </td>
                        <td className="mono">{v.region}</td>
                        <td className="num">{v.size_gb} GB</td>
                        <td>
                          <span className="badge badge-neutral">{translateStatus(locale, v.state)}</span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}

          {subTab === 'networking' && (
            <AppNetworkingTab
              locale={locale}
              ips={networking.ips}
              certificates={networking.certificates}
            />
          )}

          {subTab === 'secrets' && (
            <AppSecretsTab
              locale={locale}
              secrets={secrets}
              secretKey={secretKey}
              secretVal={secretVal}
              onChangeKey={onChangeSecretKey}
              onChangeVal={onChangeSecretVal}
              busyAction={busyAction}
              onSubmit={onSetSecret}
              onDelete={onDeleteSecret}
            />
          )}

          {subTab === 'logs' && (
            <AppLogsTab
              locale={locale}
              logs={logs}
              logsNextToken={logsNextToken}
              busy={busyAction === 'logs'}
              onLoadLogs={onLoadLogs}
            />
          )}

          {subTab === 'deploy' && (
            <AppDeployTab
              locale={locale}
              currentImage={detail.app.current_image}
              imageUpdateTag={detail.app.image_update_tag}
              onSaveImageUpdateTag={onSaveImageUpdateTag}
              hasMachines={detail.machines.length > 0}
              deployImage={deployImage}
              deployRef={deployRef}
              onChangeDeployImage={onChangeDeployImage}
              onChangeDeployRef={onChangeDeployRef}
              deployments={detail.deployments}
              remoteDeployments={remoteDeployments}
              previousRollbackImage={previousRollbackImage}
              busyAction={busyAction}
              pullingLatest={pullingLatest}
              onTriggerDeploy={onTriggerDeploy}
              onTriggerPullLatest={onPullLatest}
              onTriggerRollback={onTriggerRollback}
              onRemoteDeployAction={onRemoteDeployAction}
            />
          )}
          </motion.div>
        </div>
      )}
    </Drawer>
  );
}
