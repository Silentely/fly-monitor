import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useReducedMotion } from 'motion/react';
import {
  RefreshCw,
  Play,
  AlertTriangle,
  CheckCircle2,
  Server,
  CreditCard,
  Layers,
  Cpu,
  GripVertical,
  RotateCcw,
} from 'lucide-react';
import { apiRequest, formatRelativeTime, formatUsd, getCachedResponse, setCachedResponse } from '../lib/api';
import { t, type Locale } from '../lib/i18n';
import {
  CSS_EASING,
  isDefaultKpiOrder,
  loadOverviewKpiOrder,
  resetOverviewKpiOrder,
  saveOverviewKpiOrder,
  type OverviewKpiId,
} from '../lib/motion';
import { shortenDigestsInText } from '../components/apps/types';
import {
  KpiSkeleton,
  RevealText,
  StatefulButton,
  StatusBadge,
  useToast,
} from '../components/ui';
import { CircularProgressRing } from '../components/ui/CircularProgressRing';
import { MetricNumber, NumberFlowGroup, UsdNumber } from '../components/ui/MetricNumber';

const POINTER_SENSOR_OPTIONS = { activationConstraint: { distance: 6 } };
const KEYBOARD_SENSOR_OPTIONS = { coordinateGetter: sortableKeyboardCoordinates };

interface OverviewData {
  accounts: { total: number; active: number; error: number };
  apps: { total: number; running: number };
  machines: { total: number; started: number; stopped: number; suspended: number; unhealthy: number };
  volumes: { total: number; totalGb: number };
  billing: { usageCents: number | null; dueCents: number | null; creditBalanceCents: number | null };
  jobs: { pending: number; running: number; failed24h: number };
  recentAlerts: Array<{ id: string; severity: string; title: string; body: string; created_at: string }>;
  runtime: string;
  generatedAt: string;
  cached?: boolean;
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

function renderKpiCardContent(
  id: OverviewKpiId,
  data: OverviewData | null,
  locale: Locale,
) {
  if (id === 'accounts') {
    return (
      <>
        <div className="kpi-label">
          <span>{t(locale, 'overviewManagedAccounts')}</span>
          <Layers size={15} color="var(--accent)" />
        </div>
        <div className="kpi-value">
          <MetricNumber value={data?.accounts.total} />
        </div>
        <div className="kpi-meta">
          {data
            ? t(locale, 'overviewAccountsMeta', { active: data.accounts.active, error: data.accounts.error })
            : t(locale, 'loading')}
        </div>
      </>
    );
  }
  if (id === 'apps') {
    return (
      <>
        <div className="kpi-label">
          <span>{t(locale, 'overviewApplications')}</span>
          <Server size={15} color="var(--status-ok)" />
        </div>
        <div className="kpi-value">
          <MetricNumber value={data?.apps.total} />
        </div>
        <div className="kpi-meta">
          {data
            ? t(locale, 'overviewAppsMeta', {
                running: data.apps.running,
                volumes: data.volumes.total,
                gb: data.volumes.totalGb,
              })
            : t(locale, 'loading')}
        </div>
      </>
    );
  }
  if (id === 'machines') {
    return (
      <>
        <div className="kpi-label">
          <span>{t(locale, 'overviewMachines')}</span>
          <Cpu size={15} color="var(--status-info)" />
        </div>
        <div className="kpi-value">
          <MetricNumber value={data?.machines.total} />
        </div>
        <div className="kpi-meta">
          {data
            ? t(locale, 'overviewMachinesMeta', {
                started: data.machines.started,
                stopped: data.machines.stopped,
                suspended: data.machines.suspended,
              })
            : t(locale, 'loading')}
        </div>
      </>
    );
  }
  return (
    <>
      <div className="kpi-label">
        <span>{t(locale, 'overviewMtdUsage')}</span>
        <CreditCard size={15} color="var(--status-warn)" />
      </div>
      <div className="kpi-value">
        <UsdNumber cents={data?.billing.usageCents} />
      </div>
      <div className="kpi-meta">
        {data
          ? t(locale, 'overviewBillingMeta', {
              due: formatUsd(data.billing.dueCents),
              credits: formatUsd(data.billing.creditBalanceCents),
            })
          : t(locale, 'loading')}
      </div>
    </>
  );
}

function getKpiLabel(id: OverviewKpiId, locale: Locale): string {
  if (id === 'accounts') return t(locale, 'overviewManagedAccounts');
  if (id === 'apps') return t(locale, 'overviewApplications');
  if (id === 'machines') return t(locale, 'overviewMachines');
  return t(locale, 'overviewMtdUsage');
}

function getKpiTarget(id: OverviewKpiId): string {
  if (id === 'accounts') return 'accounts';
  if (id === 'billing') return 'billing';
  return 'apps';
}

function SortableKpiCard({
  id,
  data,
  locale,
  reducedMotion,
  onSelect,
}: {
  id: OverviewKpiId;
  data: OverviewData | null;
  locale: Locale;
  reducedMotion: boolean;
  onSelect: (target: string) => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id,
    transition: reducedMotion ? null : { duration: 240, easing: CSS_EASING.outQuart },
    attributes: {
      roleDescription: t(locale, 'dndRoleDescription'),
    },
  });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition: reducedMotion ? undefined : (transition ?? `transform 240ms ${CSS_EASING.outQuart}`),
  };

  const handlePointerDown: React.PointerEventHandler<HTMLDivElement> | undefined = listeners?.onPointerDown
    ? (e) => (listeners.onPointerDown as React.PointerEventHandler<HTMLDivElement>)(e)
    : undefined;
  const handleKeyDown: React.KeyboardEventHandler<HTMLButtonElement> | undefined = listeners?.onKeyDown
    ? (e) => (listeners.onKeyDown as React.KeyboardEventHandler<HTMLButtonElement>)(e)
    : undefined;
  const dragLabel = t(locale, 'overviewDragCardHandle', { card: getKpiLabel(id, locale) });

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-kpi-id={id}
      className={`kpi-sortable-item ${isDragging ? 'is-dragging' : ''}`}
      onPointerDown={handlePointerDown}
    >
      <button
        type="button"
        className="card card-interactive kpi-card-body"
        onClick={() => onSelect(getKpiTarget(id))}
      >
        {renderKpiCardContent(id, data, locale)}
      </button>
      <button
        ref={setActivatorNodeRef}
        type="button"
        className="kpi-drag-handle"
        aria-label={dragLabel}
        title={dragLabel}
        {...attributes}
        onKeyDown={handleKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <GripVertical size={13} />
      </button>
    </div>
  );
}

export function OverviewPage({
  locale,
  onNavigate,
}: {
  locale: Locale;
  onNavigate: (tab: string, params?: Record<string, string>) => void;
}) {
  const [data, setData] = useState<OverviewData | null>(() => getCachedResponse<OverviewData>('/api/v1/overview'));
  const [loading, setLoading] = useState(() => !getCachedResponse<OverviewData>('/api/v1/overview'));
  const [error, setError] = useState<string | null>(null);
  const [runningJobs, setRunningJobs] = useState(false);
  const [syncSuccess, setSyncSuccess] = useState(false);
  const [kpiOrder, setKpiOrder] = useState<OverviewKpiId[]>(() => loadOverviewKpiOrder());
  const [activeDragId, setActiveDragId] = useState<OverviewKpiId | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const syncAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const syncSuccessTimerRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const dndId = useId();
  const reducedMotion = Boolean(useReducedMotion());
  const toast = useToast();

  const sensors = useSensors(
    useSensor(PointerSensor, POINTER_SENSOR_OPTIONS),
    useSensor(KeyboardSensor, KEYBOARD_SENSOR_OPTIONS),
  );

  const load = useCallback(async (forceRefresh = false) => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    if (mountedRef.current) {
      setLoading(true);
      setError(null);
    }
    try {
      const res = forceRefresh
        ? await apiRequest<OverviewData>('/api/v1/overview?refresh=1', { skipCache: true, signal: controller.signal })
        : await apiRequest<OverviewData>('/api/v1/overview', { signal: controller.signal });
      if (!mountedRef.current || controller.signal.aborted) return;
      if (forceRefresh) {
        setCachedResponse('/api/v1/overview', res);
      }
      setData(res);
    } catch (err) {
      if (!mountedRef.current || isAbortError(err)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
        if (mountedRef.current) setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load(false);
    const onRefresh = () => void load(true);
    window.addEventListener('flymonitor:refresh', onRefresh);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('flymonitor:refresh', onRefresh);
      loadAbortRef.current?.abort();
      syncAbortRef.current?.abort();
      if (syncSuccessTimerRef.current !== null) {
        window.clearTimeout(syncSuccessTimerRef.current);
      }
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
      }
    };
  }, [load]);

  const triggerSyncBatch = async () => {
    if (runningJobs) return;
    syncAbortRef.current?.abort();
    const controller = new AbortController();
    syncAbortRef.current = controller;
    setRunningJobs(true);
    setSyncSuccess(false);
    setError(null);
    try {
      const res = await apiRequest<{ processed?: number; enqueued?: number; recovered?: number }>('/api/v1/jobs/run', {
        method: 'POST',
        signal: controller.signal,
      });
      if (!mountedRef.current || controller.signal.aborted) return;
      toast.success(
        t(locale, 'overviewSyncDone', {
          processed: res.processed ?? 0,
          enqueued: res.enqueued ?? 0,
          recovered: res.recovered ?? 0,
        }),
      );
      await load(true);
      if (!mountedRef.current || controller.signal.aborted) return;
      setSyncSuccess(true);
      if (syncSuccessTimerRef.current !== null) window.clearTimeout(syncSuccessTimerRef.current);
      syncSuccessTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setSyncSuccess(false);
      }, 1400);
    } catch (err) {
      if (!mountedRef.current || isAbortError(err)) return;
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      toast.error(message);
    } finally {
      if (syncAbortRef.current === controller) {
        syncAbortRef.current = null;
      }
      if (mountedRef.current) setRunningJobs(false);
    }
  };

  const releaseClickSuppression = () => {
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
    }
    suppressClickTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false;
      suppressClickTimerRef.current = null;
    }, 0);
  };

  const handleDragStart = (event: DragStartEvent) => {
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    suppressClickRef.current = true;
    setActiveDragId(String(event.active.id) as OverviewKpiId);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    releaseClickSuppression();
    setActiveDragId(null);
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    setKpiOrder((prev) => {
      const oldIndex = prev.indexOf(String(active.id) as OverviewKpiId);
      const newIndex = prev.indexOf(String(over.id) as OverviewKpiId);
      if (oldIndex < 0 || newIndex < 0) return prev;
      const next = arrayMove(prev, oldIndex, newIndex);
      saveOverviewKpiOrder(next);
      return next;
    });
  };

  const handleDragCancel = () => {
    releaseClickSuppression();
    setActiveDragId(null);
  };

  const handleKpiSelect = (target: string) => {
    if (suppressClickRef.current) return;
    onNavigate(target);
  };

  const handleResetLayout = () => {
    setKpiOrder(resetOverviewKpiOrder());
  };

  const totalMachines = data?.machines.total ?? 0;
  const normalMachines = Math.max(0, totalMachines - (data?.machines.unhealthy ?? 0));
  const normalPct = totalMachines > 0 ? (normalMachines / totalMachines) * 100 : 0;
  const normalTone =
    (data?.machines.unhealthy ?? 0) > 0
      ? normalPct >= 75
        ? 'warn'
        : 'err'
      : (data?.machines.started ?? 0) === 0
        ? 'info'
        : 'ok';
  const normalAria = t(locale, 'overviewFleetNormalAria', {
    normal: normalMachines,
    total: totalMachines,
    started: data?.machines.started ?? 0,
  });

  return (
    <div>
      <div className="page-header">
        <RevealText as="h1" className="page-title" text={t(locale, 'overviewTitle')} />
        <div className="page-actions">
          {!isDefaultKpiOrder(kpiOrder) && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={handleResetLayout}>
              <RotateCcw size={13} /> {t(locale, 'overviewResetCardOrder')}
            </button>
          )}
          <StatefulButton
            className="btn"
            onClick={() => void load(true)}
            loading={loading}
            idleIcon={<RefreshCw size={14} />}
            loadingIcon={<RefreshCw size={14} className="icon-spin" />}
          >
            {t(locale, 'refresh')}
          </StatefulButton>
          <StatefulButton
            className="btn btn-primary"
            onClick={triggerSyncBatch}
            state={runningJobs ? 'loading' : syncSuccess ? 'success' : 'idle'}
            idleIcon={<Play size={14} />}
            loadingIcon={<Play size={14} className="icon-spin" />}
          >
            {runningJobs ? t(locale, 'overviewSyncing') : t(locale, 'overviewRunDueSync')}
          </StatefulButton>
        </div>
      </div>

      {error && (
        <div className="alert-banner alert-err" role="alert">
          <span>{error}</span>
        </div>
      )}

      {!data && loading ? (
        <KpiSkeleton count={4} />
      ) : (
        <DndContext
          id={dndId}
          sensors={sensors}
          collisionDetection={closestCenter}
          accessibility={{
            screenReaderInstructions: { draggable: t(locale, 'dndInstructions') },
          }}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
          <SortableContext items={kpiOrder} strategy={rectSortingStrategy}>
            <NumberFlowGroup>
              <div className="kpi-grid">
                {kpiOrder.map((id) => (
                  <SortableKpiCard
                    key={id}
                    id={id}
                    data={data}
                    locale={locale}
                    reducedMotion={reducedMotion}
                    onSelect={handleKpiSelect}
                  />
                ))}
              </div>
            </NumberFlowGroup>
          </SortableContext>
          <DragOverlay
            dropAnimation={reducedMotion ? null : { duration: 240, easing: CSS_EASING.outQuart }}
          >
            {activeDragId ? (
              <div className="card kpi-drag-overlay" style={{ paddingRight: 34 }}>
                {renderKpiCardContent(activeDragId, data, locale)}
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>
      )}

      <div className="grid-2">
        <div className="card fleet-health-card">
          <div className="card-header">
            <h2 className="card-title">{t(locale, 'overviewFleetHealth')}</h2>
            {data?.cached && <StatusBadge tone="neutral" dot={false}>{t(locale, 'overviewCachedSnapshot')}</StatusBadge>}
          </div>
          <div className="fleet-health-layout">
            {data && totalMachines > 0 && (
              <div className="fleet-health-ring-wrap">
                <CircularProgressRing
                  value={normalPct}
                  size={64}
                  strokeWidth={5.5}
                  tone={normalTone}
                  label={t(locale, 'overviewFleetNormalRate')}
                  ariaLabel={normalAria}
                />
              </div>
            )}
            <NumberFlowGroup>
              <div className="fleet-health-grid">
                <button
                  type="button"
                  className="card-interactive"
                  style={{ padding: 12, borderRadius: 6, background: 'var(--bg-elevated)', border: '1px solid transparent' }}
                  onClick={() => onNavigate('apps', (data?.machines.unhealthy ?? 0) > 0 ? { status: 'unhealthy' } : undefined)}
                >
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'overviewUnhealthyMachines')}</div>
                  <div
                    style={{
                      fontSize: 20,
                      fontWeight: 600,
                      marginTop: 4,
                      color: (data?.machines.unhealthy ?? 0) > 0 ? 'var(--status-err)' : 'var(--status-ok)',
                    }}
                  >
                    <MetricNumber value={data?.machines.unhealthy ?? 0} />
                  </div>
                </button>
                <button
                  type="button"
                  className="card-interactive"
                  style={{ padding: 12, borderRadius: 6, background: 'var(--bg-elevated)', border: '1px solid transparent' }}
                  onClick={() => onNavigate('operations', { tab: 'jobs' })}
                >
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'overviewPendingJobs')}</div>
                  <div style={{ fontSize: 20, fontWeight: 600, marginTop: 4 }}>
                    <MetricNumber value={data?.jobs.pending ?? 0} />
                  </div>
                </button>
                <button
                  type="button"
                  className="card-interactive"
                  style={{ padding: 12, borderRadius: 6, background: 'var(--bg-elevated)', border: '1px solid transparent' }}
                  onClick={() => onNavigate('operations', { tab: 'jobs' })}
                >
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t(locale, 'overviewFailedJobs24h')}</div>
                  <div
                    style={{
                      fontSize: 20,
                      fontWeight: 600,
                      marginTop: 4,
                      color: (data?.jobs.failed24h ?? 0) > 0 ? 'var(--status-warn)' : 'var(--text-primary)',
                    }}
                  >
                    <MetricNumber value={data?.jobs.failed24h ?? 0} />
                  </div>
                </button>
              </div>
            </NumberFlowGroup>
          </div>
          {data && data.accounts.total === 0 && (
            <div className="alert-banner alert-info" style={{ marginTop: 14, marginBottom: 0 }}>
              <span>{t(locale, 'overviewNoAccountsHint')}</span>
              <button type="button" className="btn btn-sm btn-primary" onClick={() => onNavigate('accounts')}>
                {t(locale, 'overviewAddAccount')}
              </button>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h2 className="card-title">{t(locale, 'overviewRecentAlerts')}</h2>
            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              {t(locale, 'overviewUpdated', { time: formatRelativeTime(data?.generatedAt, locale) })}
            </span>
          </div>
          {!data || data.recentAlerts.length === 0 ? (
            <div className="empty-state" style={{ padding: '22px 12px' }}>
              <CheckCircle2 size={20} color="var(--status-ok)" style={{ marginBottom: 6 }} />
              <div>{t(locale, 'overviewNoAlerts')}</div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {data.recentAlerts.map((a) => (
                <div
                  key={a.id}
                  style={{
                    padding: '8px 10px',
                    borderRadius: 6,
                    background: 'var(--bg-elevated)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontWeight: 500,
                        fontSize: 13,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        overflowWrap: 'anywhere',
                      }}
                    >
                      <AlertTriangle
                        size={13}
                        color={a.severity === 'critical' ? 'var(--status-err)' : 'var(--status-warn)'}
                        style={{ flexShrink: 0 }}
                      />
                      <span>{shortenDigestsInText(a.title)}</span>
                    </div>
                    <div
                      title={a.body}
                      style={{
                        fontSize: 12,
                        color: 'var(--text-secondary)',
                        marginTop: 2,
                        overflowWrap: 'anywhere',
                        wordBreak: 'break-word',
                      }}
                    >
                      {shortenDigestsInText(a.body)}
                    </div>
                  </div>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap', flexShrink: 0 }}>
                    {formatRelativeTime(a.created_at, locale)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
