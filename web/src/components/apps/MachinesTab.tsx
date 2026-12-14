import {
  Copy,
  MoreHorizontal,
  Pause,
  Play,
  RotateCw,
  ShieldCheck,
  ShieldOff,
  Square,
} from 'lucide-react';
import { t, translateAutoStop, translateStatus, type Locale } from '../../lib/i18n';
import { DropdownMenu, StatusBadge, type DropdownMenuItem } from '../ui';
import { getMachineStatusTone, type MachineRow } from './types';

export function MachinesTab({
  locale,
  machines,
  busyAction,
  onAction,
  onClone,
}: {
  locale: Locale;
  machines: MachineRow[];
  busyAction: string | null;
  onAction: (machine: MachineRow, action: 'start' | 'stop' | 'restart' | 'suspend' | 'cordon' | 'uncordon') => void;
  onClone: (machine: MachineRow) => void;
}) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>{t(locale, 'appsColMachineId')}</th>
            <th>{t(locale, 'appsColRegion')}</th>
            <th>{t(locale, 'appsColStateAutoStop')}</th>
            <th>{t(locale, 'appsColResources')}</th>
            <th style={{ textAlign: 'right' }}>{t(locale, 'appsColControls')}</th>
          </tr>
        </thead>
        <tbody>
          {machines.length === 0 ? (
            <tr>
              <td colSpan={5} className="empty-state">
                {t(locale, 'appsEmpty')}
              </td>
            </tr>
          ) : (
            machines.map((m) => {
              const rowBusy = busyAction === `machine:${m.machine_id}`;
              const isStarted = m.state === 'started' || m.state === 'starting';
              const tone = getMachineStatusTone(m);

              const moreItems: DropdownMenuItem[] = [
                ...(isStarted
                  ? [
                      {
                        key: 'suspend',
                        label: t(locale, 'appsActionSuspend'),
                        icon: <Pause size={13} />,
                        onClick: () => onAction(m, 'suspend'),
                      },
                    ]
                  : [
                      {
                        key: 'restart',
                        label: t(locale, 'appsActionRestart'),
                        icon: <RotateCw size={13} />,
                        onClick: () => onAction(m, 'restart'),
                      },
                    ]),
                {
                  key: 'cordon',
                  label: t(locale, 'appsActionCordon'),
                  icon: <ShieldOff size={13} />,
                  dividerBefore: true,
                  onClick: () => onAction(m, 'cordon'),
                },
                {
                  key: 'uncordon',
                  label: t(locale, 'appsActionUncordon'),
                  icon: <ShieldCheck size={13} />,
                  onClick: () => onAction(m, 'uncordon'),
                },
                {
                  key: 'clone',
                  label: t(locale, 'appsActionClone'),
                  icon: <Copy size={13} />,
                  dividerBefore: true,
                  onClick: () => onClone(m),
                },
              ];

              return (
                <tr key={m.machine_id}>
                  <td>
                    <div className="mono" style={{ fontWeight: 600 }}>
                      {m.machine_id}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{m.name}</div>
                  </td>
                  <td className="mono">{m.region}</td>
                  <td>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 5 }}>
                      <StatusBadge tone={tone} pulse={m.state === 'starting' || m.state === 'replacing'}>
                        {translateStatus(locale, m.state)}
                      </StatusBadge>
                      {m.state === 'started' && m.health_status && m.health_status !== 'unknown' && (
                        <StatusBadge
                          tone={
                            m.health_status === 'passing'
                              ? 'ok'
                              : m.health_status === 'critical'
                                ? 'err'
                                : 'warn'
                          }
                          dot={false}
                        >
                          {translateStatus(locale, m.health_status)}
                        </StatusBadge>
                      )}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>
                      {t(locale, 'appsAutoStopPrefix', { value: translateAutoStop(locale, m.auto_stop) })}
                    </div>
                  </td>
                  <td className="mono">
                    {m.cpus ?? '?'} vCPU · {m.memory_mb ?? '?'} MB
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
                      {isStarted ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => onAction(m, 'restart')}
                            disabled={rowBusy}
                            title={t(locale, 'appsActionRestart')}
                            aria-label={t(locale, 'appsActionRestart')}
                          >
                            <RotateCw size={12} className={rowBusy ? 'icon-spin' : ''} /> {t(locale, 'appsActionRestart')}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            onClick={() => onAction(m, 'stop')}
                            disabled={rowBusy}
                            title={t(locale, 'appsActionStop')}
                            aria-label={t(locale, 'appsActionStop')}
                          >
                            <Square size={12} /> {t(locale, 'appsActionStop')}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() => onAction(m, 'start')}
                          disabled={rowBusy}
                          title={t(locale, 'appsActionStart')}
                          aria-label={t(locale, 'appsActionStart')}
                        >
                          <Play size={12} /> {t(locale, 'appsActionStart')}
                        </button>
                      )}
                      <DropdownMenu
                        items={moreItems}
                        disabled={rowBusy}
                        ariaLabel={t(locale, 'moreActions')}
                        trigger={<MoreHorizontal size={13} />}
                      />
                    </div>
                  </td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}
