import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { apiRequest, buildApiUrl, formatRelativeTime, getCachedResponse } from '../lib/api';
import { t, translateStatus, type Locale } from '../lib/i18n';
import { getSearchParam, isTestHarnessPath, updateSearchParams } from '../lib/router';
import { Modal, StatusBadge, TableSkeletonRows, useConfirm, useToast } from '../components/ui';
import { AppDetailDrawer } from '../components/apps/AppDetailDrawer';
import {
  formatImageRefLabel,
  formatImageTagLabel,
  getAppStatusTone,
  shortDigestLabel,
  type AccountOpt,
  type AppDetailData,
  type AppRow,
  type AppSubTab,
  type LogEntry,
  type MachineRow,
} from '../components/apps/types';

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

export function AppsPage({ locale }: { locale: Locale }) {
  const initialSearch = getSearchParam('q') ?? '';
  const initialAccount = getSearchParam('account') ?? 'all';
  const initialStatus = getSearchParam('status') ?? 'all';
  const initialListUrl = buildApiUrl('/api/v1/apps', {
    q: initialSearch,
    accountId: initialAccount !== 'all' ? initialAccount : undefined,
    status: initialStatus !== 'all' ? initialStatus : undefined,
    page: 1,
    pageSize: 50,
  });
  const [apps, setApps] = useState<AppRow[]>(
    () => getCachedResponse<{ items: AppRow[] }>(initialListUrl)?.items ?? [],
  );
  const [knownStatuses, setKnownStatuses] = useState<string[]>(() =>
    Array.from(
      new Set(
        (getCachedResponse<{ items: AppRow[] }>(initialListUrl)?.items ?? []).map((a) =>
          a.status.toLowerCase(),
        ),
      ),
    ),
  );
  const [totalApps, setTotalApps] = useState<number>(
    () => getCachedResponse<{ items: AppRow[]; total?: number }>(initialListUrl)?.total ?? 0,
  );
  const [page, setPage] = useState(1);
  const pageSize = 50;
  const [accounts, setAccounts] = useState<AccountOpt[]>(
    () => getCachedResponse<{ items: AccountOpt[] }>('/api/v1/accounts')?.items ?? [],
  );
  const [initialLoading, setInitialLoading] = useState(
    () => !getCachedResponse<{ items: AppRow[] }>(initialListUrl),
  );
  const [searchInput, setSearchInput] = useState(() => initialSearch);
  const [debouncedSearch, setDebouncedSearch] = useState(() => initialSearch);
  const [accountFilter, setAccountFilter] = useState(() => initialAccount);
  const [statusFilter, setStatusFilter] = useState(() => initialStatus);

  const [selectedApp, setSelectedApp] = useState<string | null>(null);
  const selection = useRef<{ name: string; accountId: string; controller: AbortController } | null>(null);
  useEffect(() => () => selection.current?.controller.abort(), []);

  const [detail, setDetail] = useState<AppDetailData | null>(null);
  const [subTab, setSubTab] = useState<AppSubTab>('machines');
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [logsNextToken, setLogsNextToken] = useState<string | null>(null);
  const [secrets, setSecrets] = useState<Array<{ name: string; digest?: string; created_at?: string }>>([]);
  const [secretKey, setSecretKey] = useState('');
  const [secretVal, setSecretVal] = useState('');
  const [networking, setNetworking] = useState<{
    ips: Array<Record<string, unknown>>;
    certificates: Array<Record<string, unknown>>;
  }>({ ips: [], certificates: [] });
  const [remoteDeployments, setRemoteDeployments] = useState<{
    remote: Array<Record<string, unknown>>;
    remoteAvailable: boolean;
    remoteNote: string | null;
  } | null>(null);
  const [deployImage, setDeployImage] = useState('');
  const [deployRef, setDeployRef] = useState('');
  const [pullingLatest, setPullingLatest] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Create App modal state
  const [showCreate, setShowCreate] = useState(false);
  const [newAppAccountId, setNewAppAccountId] = useState('');
  const [newAppOrgSlug, setNewAppOrgSlug] = useState('');
  const [newAppName, setNewAppName] = useState('');

  const createFormId = useId();
  const orgListId = useId();
  const toast = useToast();
  const confirm = useConfirm();
  const subTabControllers = useRef<{
    logs: AbortController | null;
    secrets: AbortController | null;
    networking: AbortController | null;
    deployments: AbortController | null;
  }>({ logs: null, secrets: null, networking: null, deployments: null });

  const abortSubTabRequests = useCallback(() => {
    for (const key of ['logs', 'secrets', 'networking', 'deployments'] as const) {
      subTabControllers.current[key]?.abort();
      subTabControllers.current[key] = null;
    }
  }, []);

  // Debounce search input
  const prevDebouncedSearchRef = useRef(debouncedSearch);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (prevDebouncedSearchRef.current !== debouncedSearch) {
      prevDebouncedSearchRef.current = debouncedSearch;
      setPage(1);
    }
  }, [debouncedSearch]);

  const appsListUrl = useMemo(
    () =>
      buildApiUrl('/api/v1/apps', {
        q: debouncedSearch,
        accountId: accountFilter !== 'all' ? accountFilter : undefined,
        status: statusFilter !== 'all' ? statusFilter : undefined,
        page,
        pageSize,
      }),
    [debouncedSearch, accountFilter, statusFilter, page],
  );

  const loadApps = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await apiRequest<{ items: AppRow[]; total?: number }>(appsListUrl, { signal });
        const items = res.items ?? [];
        const total = res.total ?? items.length;
        setApps(items);
        setTotalApps(total);
        if (items.length > 0) {
          setKnownStatuses((prev) => {
            const next = new Set(prev);
            let changed = false;
            for (const item of items) {
              const s = item.status.toLowerCase();
              if (!next.has(s)) {
                next.add(s);
                changed = true;
              }
            }
            return changed ? Array.from(next) : prev;
          });
        }
        if (page > 1 && items.length === 0) {
          setPage(total > 0 ? Math.max(1, Math.ceil(total / pageSize)) : 1);
        }
      } catch (err) {
        if (isAbortError(err)) return;
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setInitialLoading(false);
      }
    },
    [appsListUrl, toast],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadApps(controller.signal);
    const onRefresh = () => void loadApps();
    window.addEventListener('flymonitor:refresh', onRefresh);
    return () => {
      window.removeEventListener('flymonitor:refresh', onRefresh);
      controller.abort();
    };
  }, [loadApps]);

  useEffect(() => {
    const controller = new AbortController();
    void apiRequest<{ items: AccountOpt[] }>('/api/v1/accounts', { signal: controller.signal })
      .then((res) => {
        setAccounts(res.items);
        if (res.items[0]) {
          setNewAppAccountId((prev) => prev || res.items[0]!.id);
          if (res.items[0].organizations[0]) {
            setNewAppOrgSlug((prev) => prev || res.items[0]!.organizations[0]!.fly_org_slug);
          }
        }
      })
      .catch((err) => {
        if (isAbortError(err)) return;
        toast.error(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [toast]);

  const openApp = useCallback(
    async (appName: string, accountId: string, keepSubTab = false) => {
      if (keepSubTab && (selection.current?.name !== appName || selection.current.accountId !== accountId)) return;
      selection.current?.controller.abort();
      const current = { name: appName, accountId, controller: new AbortController() };
      selection.current = current;
      setSelectedApp(appName);
      if (!keepSubTab) {
        abortSubTabRequests();
        setDetail(null);
        setSubTab('machines');
        setLogs([]);
        setLogsNextToken(null);
        setSecrets([]);
        setSecretKey('');
        setSecretVal('');
        setNetworking({ ips: [], certificates: [] });
        setRemoteDeployments(null);
        setDeployImage('');
        setDeployRef('');
        setBusyAction((prev) => (prev === 'logs' ? null : prev));
        if (!isTestHarnessPath()) {
          updateSearchParams({ app: appName, accountId }, true);
        }
      }
      try {
        const res = await apiRequest<AppDetailData>(
          `/api/v1/apps/${encodeURIComponent(appName)}?accountId=${encodeURIComponent(accountId)}`,
          { signal: current.controller.signal },
        );
        if (selection.current === current) setDetail(res);
      } catch (err) {
        if (selection.current !== current || current.controller.signal.aborted) return;
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [toast],
  );

  // Sync deep-link ?app=... on mount when not running under test harness
  const initialDeepLinkHandled = useRef(false);
  useEffect(() => {
    if (initialDeepLinkHandled.current || isTestHarnessPath()) return;
    const urlApp = getSearchParam('app');
    if (!urlApp) {
      initialDeepLinkHandled.current = true;
      return;
    }
    const urlAcc = getSearchParam('accountId') ?? apps.find((a) => a.app_name === urlApp)?.account_id;
    if (urlAcc) {
      initialDeepLinkHandled.current = true;
      void openApp(urlApp, urlAcc);
    }
  }, [apps, openApp]);

  const closeDrawer = useCallback(() => {
    abortSubTabRequests();
    selection.current?.controller.abort();
    selection.current = null;
    setSelectedApp(null);
    setDetail(null);
    setLogs([]);
    setLogsNextToken(null);
    setSecrets([]);
    setSecretKey('');
    setSecretVal('');
    setNetworking({ ips: [], certificates: [] });
    setRemoteDeployments(null);
    setDeployImage('');
    setDeployRef('');
    setBusyAction((prev) => (prev === 'logs' ? null : prev));
    if (!isTestHarnessPath()) {
      updateSearchParams({ app: null, accountId: null }, true);
    }
  }, [abortSubTabRequests]);

  const handleCreateApp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyAction === 'create-app') return;
    setBusyAction('create-app');
    try {
      const createdName = newAppName.trim();
      await apiRequest('/api/v1/apps', {
        method: 'POST',
        body: { accountId: newAppAccountId, orgSlug: newAppOrgSlug, appName: createdName },
      });
      toast.success(t(locale, 'appsCreatedMsg', { app: createdName }));
      setNewAppName('');
      setShowCreate(false);
      await loadApps();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction((prev) => (prev === 'create-app' ? null : prev));
    }
  };

  const handleDeleteApp = async () => {
    if (!detail || busyAction === 'delete-app') return;
    const current = selection.current;
    const appName = detail.app.app_name;
    await confirm({
      tone: 'danger',
      title: t(locale, 'appsDeleteConfirmTitle', { app: appName }),
      description: t(locale, 'appsDeletePrompt', { app: appName }),
      warningNote: t(locale, 'appsDeleteWarning'),
      details: [
        { label: t(locale, 'appsColOrg'), value: detail.app.org_slug, mono: true },
        { label: t(locale, 'appsDetailMachinesLabel'), value: String(detail.machines.length), mono: true },
        { label: t(locale, 'appsDetailVolumesLabel'), value: String(detail.volumes.length), mono: true },
      ],
      requireTypedText: appName,
      typeToConfirmLabel: t(locale, 'typeToConfirmLabel', { text: appName }),
      confirmText: t(locale, 'appsDeleteBtn'),
      cancelText: t(locale, 'cancel'),
      onConfirm: async () => {
        setBusyAction('delete-app');
        try {
          await apiRequest(
            `/api/v1/apps/${encodeURIComponent(appName)}?accountId=${encodeURIComponent(detail.app.account_id)}`,
            { method: 'DELETE' },
          );
          if (selection.current === current) {
            current?.controller.abort();
            selection.current = null;
            setDetail(null);
            setSelectedApp(null);
            if (!isTestHarnessPath()) {
              updateSearchParams({ app: null, accountId: null }, true);
            }
          }
          toast.success(t(locale, 'appsDeletedMsg', { app: appName }));
          await loadApps();
        } finally {
          setBusyAction((prev) => (prev === 'delete-app' ? null : prev));
        }
      },
    });
  };

  const machineAction = async (
    machine: MachineRow,
    action: 'start' | 'stop' | 'restart' | 'suspend' | 'cordon' | 'uncordon',
  ) => {
    const key = `machine:${machine.machine_id}`;
    if (!detail || busyAction === key) return;
    const actionLabelMap = {
      start: t(locale, 'appsActionStart'),
      stop: t(locale, 'appsActionStop'),
      restart: t(locale, 'appsActionRestart'),
      suspend: t(locale, 'appsActionSuspend'),
      cordon: t(locale, 'appsActionCordon'),
      uncordon: t(locale, 'appsActionUncordon'),
    };
    const actionLabel = actionLabelMap[action];
    const needsConfirm = action === 'stop' || action === 'restart' || action === 'cordon';

    const run = async () => {
      setBusyAction(key);
      try {
        await apiRequest(
          `/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/machines/${machine.machine_id}/action`,
          {
            method: 'POST',
            body: { accountId: detail.app.account_id, action },
          },
        );
        toast.success(t(locale, 'appsMachineActionSent', { action: actionLabel, id: machine.machine_id }));
        await openApp(detail.app.app_name, detail.app.account_id, true);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction((prev) => (prev === key ? null : prev));
      }
    };

    if (!needsConfirm) {
      await run();
      return;
    }

    await confirm({
      tone: action === 'stop' ? 'danger' : 'warn',
      title: `${actionLabel} Machine`,
      description: t(locale, 'appsConfirmMachineAction', { action: actionLabel, id: machine.machine_id }),
      details: [
        { label: t(locale, 'appsColApp'), value: detail.app.app_name, mono: true },
        { label: t(locale, 'appsColMachineId'), value: machine.machine_id, mono: true },
        { label: t(locale, 'appsColRegion'), value: machine.region, mono: true },
        { label: t(locale, 'status'), value: translateStatus(locale, machine.state) },
      ],
      confirmText: actionLabel,
      cancelText: t(locale, 'cancel'),
      onConfirm: run,
    });
  };

  const cloneMachine = async (machine: MachineRow) => {
    const key = `machine:${machine.machine_id}`;
    if (!detail || busyAction === key) return;
    await confirm({
      tone: 'default',
      title: t(locale, 'appsActionClone'),
      description: t(locale, 'appsConfirmClone', { id: machine.machine_id, app: detail.app.app_name }),
      details: [
        { label: t(locale, 'appsColApp'), value: detail.app.app_name, mono: true },
        { label: t(locale, 'appsColMachineId'), value: machine.machine_id, mono: true },
        { label: t(locale, 'appsColRegion'), value: machine.region, mono: true },
      ],
      confirmText: t(locale, 'appsActionClone'),
      cancelText: t(locale, 'cancel'),
      onConfirm: async () => {
        setBusyAction(key);
        try {
          await apiRequest(
            `/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/machines/${machine.machine_id}/clone`,
            {
              method: 'POST',
              body: { accountId: detail.app.account_id },
            },
          );
          toast.success(t(locale, 'appsMachineCloned', { id: machine.machine_id }));
          await openApp(detail.app.app_name, detail.app.account_id, true);
        } finally {
          setBusyAction((prev) => (prev === key ? null : prev));
        }
      },
    });
  };

  const loadLogs = useCallback(
    async (append = false, externalSignal?: AbortSignal): Promise<void> => {
      const current = selection.current;
      if (!detail || !current || detail.app.app_name !== current.name || detail.app.account_id !== current.accountId) return;
      if (externalSignal?.aborted || current.controller.signal.aborted) return;

      subTabControllers.current.logs?.abort();
      const controller = new AbortController();
      subTabControllers.current.logs = controller;

      const onAbort = () => controller.abort();
      current.controller.signal.addEventListener('abort', onAbort, { once: true });
      externalSignal?.addEventListener('abort', onAbort, { once: true });

      setBusyAction('logs');
      try {
        const qs = new URLSearchParams({ accountId: current.accountId });
        if (append && logsNextToken) qs.set('nextToken', logsNextToken);
        const res = await apiRequest<{ entries: LogEntry[]; nextToken: string | null }>(
          `/api/v1/apps/${encodeURIComponent(current.name)}/logs?${qs.toString()}`,
          { signal: controller.signal },
        );
        if (selection.current !== current || subTabControllers.current.logs !== controller || controller.signal.aborted) return;
        setLogs((prev) => (append ? [...prev, ...res.entries].slice(-200) : res.entries));
        setLogsNextToken(res.nextToken ?? null);
      } catch (err) {
        if (selection.current !== current || subTabControllers.current.logs !== controller || controller.signal.aborted || isAbortError(err)) return;
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        current.controller.signal.removeEventListener('abort', onAbort);
        externalSignal?.removeEventListener('abort', onAbort);
        if (subTabControllers.current.logs === controller) {
          subTabControllers.current.logs = null;
          setBusyAction((prev) => (prev === 'logs' ? null : prev));
        }
      }
    },
    [detail, logsNextToken, toast],
  );

  const loadSecrets = async () => {
    const current = selection.current;
    if (!detail || !current || detail.app.app_name !== current.name || detail.app.account_id !== current.accountId) return;
    subTabControllers.current.secrets?.abort();
    const controller = new AbortController();
    subTabControllers.current.secrets = controller;
    const onSelectionAbort = () => controller.abort();
    current.controller.signal.addEventListener('abort', onSelectionAbort, { once: true });
    try {
      const res = await apiRequest<{ secrets: typeof secrets }>(
        `/api/v1/apps/${encodeURIComponent(current.name)}/secrets?accountId=${encodeURIComponent(current.accountId)}`,
        { signal: controller.signal },
      );
      if (selection.current !== current || subTabControllers.current.secrets !== controller || controller.signal.aborted) return;
      setSecrets(res.secrets);
    } catch (err) {
      if (selection.current !== current || subTabControllers.current.secrets !== controller || controller.signal.aborted || isAbortError(err)) return;
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      current.controller.signal.removeEventListener('abort', onSelectionAbort);
      if (subTabControllers.current.secrets === controller) {
        subTabControllers.current.secrets = null;
      }
    }
  };

  const handleSetSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !secretKey.trim() || busyAction === 'secret:set') return;
    setBusyAction('secret:set');
    try {
      const trimmedKey = secretKey.trim();
      await apiRequest(`/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/secrets`, {
        method: 'POST',
        body: { accountId: detail.app.account_id, values: { [trimmedKey]: secretVal } },
      });
      toast.success(t(locale, 'appsSecretSaved', { key: trimmedKey }));
      setSecretKey('');
      setSecretVal('');
      await loadSecrets();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction((prev) => (prev === 'secret:set' ? null : prev));
    }
  };

  const handleDeleteSecret = async (key: string) => {
    const actionKey = `secret:delete:${key}`;
    if (!detail || busyAction === actionKey) return;
    await confirm({
      tone: 'danger',
      title: t(locale, 'delete'),
      description: t(locale, 'appsSecretDeleteConfirm', { key, app: detail.app.app_name }),
      details: [
        { label: t(locale, 'appsColApp'), value: detail.app.app_name, mono: true },
        { label: t(locale, 'appsColSecretName'), value: key, mono: true },
      ],
      confirmText: t(locale, 'delete'),
      cancelText: t(locale, 'cancel'),
      onConfirm: async () => {
        setBusyAction(actionKey);
        try {
          await apiRequest(
            `/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/secrets/${encodeURIComponent(key)}?accountId=${encodeURIComponent(detail.app.account_id)}`,
            { method: 'DELETE' },
          );
          toast.success(t(locale, 'appsSecretDeleted', { key }));
          await loadSecrets();
        } finally {
          setBusyAction((prev) => (prev === actionKey ? null : prev));
        }
      },
    });
  };

  const loadNetworking = async () => {
    const current = selection.current;
    if (!detail || !current || detail.app.app_name !== current.name || detail.app.account_id !== current.accountId) return;
    subTabControllers.current.networking?.abort();
    const controller = new AbortController();
    subTabControllers.current.networking = controller;
    const onSelectionAbort = () => controller.abort();
    current.controller.signal.addEventListener('abort', onSelectionAbort, { once: true });
    try {
      const res = await apiRequest<typeof networking>(
        `/api/v1/apps/${encodeURIComponent(current.name)}/networking?accountId=${encodeURIComponent(current.accountId)}`,
        { signal: controller.signal },
      );
      if (selection.current !== current || subTabControllers.current.networking !== controller || controller.signal.aborted) return;
      setNetworking(res);
    } catch (err) {
      if (selection.current !== current || subTabControllers.current.networking !== controller || controller.signal.aborted || isAbortError(err)) return;
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      current.controller.signal.removeEventListener('abort', onSelectionAbort);
      if (subTabControllers.current.networking === controller) {
        subTabControllers.current.networking = null;
      }
    }
  };

  const loadDeployments = async () => {
    const current = selection.current;
    if (!detail || !current || detail.app.app_name !== current.name || detail.app.account_id !== current.accountId) return;
    subTabControllers.current.deployments?.abort();
    const controller = new AbortController();
    subTabControllers.current.deployments = controller;
    const onSelectionAbort = () => controller.abort();
    current.controller.signal.addEventListener('abort', onSelectionAbort, { once: true });
    try {
      const res = await apiRequest<{
        local: AppDetailData['deployments'];
        remote: Array<Record<string, unknown>>;
        remoteAvailable: boolean;
        remoteNote: string | null;
      }>(
        `/api/v1/apps/${encodeURIComponent(current.name)}/deployments?accountId=${encodeURIComponent(current.accountId)}`,
        { signal: controller.signal },
      );
      if (selection.current !== current || subTabControllers.current.deployments !== controller || controller.signal.aborted) return;
      setRemoteDeployments({
        remote: res.remote,
        remoteAvailable: res.remoteAvailable,
        remoteNote: res.remoteNote,
      });
      setDetail((prev) => (prev ? { ...prev, deployments: res.local } : prev));
    } catch (err) {
      if (selection.current !== current || subTabControllers.current.deployments !== controller || controller.signal.aborted || isAbortError(err)) return;
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      current.controller.signal.removeEventListener('abort', onSelectionAbort);
      if (subTabControllers.current.deployments === controller) {
        subTabControllers.current.deployments = null;
      }
    }
  };

  const triggerDeploy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || busyAction === 'deploy') return;
    const isImage = Boolean(deployImage.trim());
    await confirm({
      tone: 'warn',
      title: t(locale, 'appsDeployTriggerBtn'),
      description: t(locale, 'appsDeployConfirm', { app: detail.app.app_name }),
      details: [
        { label: t(locale, 'appsColApp'), value: detail.app.app_name, mono: true },
        {
          label: isImage ? 'Image' : 'Ref',
          value: (isImage ? deployImage.trim() : deployRef.trim()) || 'default',
          mono: true,
        },
      ],
      confirmText: t(locale, 'appsDeployTriggerBtn'),
      cancelText: t(locale, 'cancel'),
      onConfirm: async () => {
        setBusyAction('deploy');
        try {
          await apiRequest(`/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/deployments`, {
            method: 'POST',
            body: {
              accountId: detail.app.account_id,
              deployType: isImage ? 'image' : 'source',
              image: deployImage.trim() || undefined,
              ref: deployRef.trim() || undefined,
            },
          });
          toast.success(t(locale, 'appsDeploySubmitted'));
          setDeployImage('');
          setDeployRef('');
          await openApp(detail.app.app_name, detail.app.account_id, true);
          await loadDeployments();
        } finally {
          setBusyAction((prev) => (prev === 'deploy' ? null : prev));
        }
      },
    });
  };

  const saveImageUpdateTag = async (tag: string) => {
    const current = selection.current;
    if (!current || pullingLatest || busyAction === 'image-update-tag') return;
    setBusyAction('image-update-tag');
    try {
      const result = await apiRequest<{ imageUpdateTag: string | null }>(
        `/api/v1/apps/${encodeURIComponent(current.name)}/image-update-tag`,
        { method: 'PUT', body: { accountId: current.accountId, tag: tag.trim() || null } },
      );
      if (selection.current !== current) return;
      setDetail((previous) => previous ? { ...previous, app: { ...previous.app, image_update_tag: result.imageUpdateTag } } : previous);
      toast.success(t(locale, 'appsImageUpdateTagSaved'));
    } catch (err) {
      if (selection.current === current) toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction((previous) => previous === 'image-update-tag' ? null : previous);
    }
  };

  const triggerPullLatest = async () => {
    if (!detail || pullingLatest || busyAction === 'image-update-tag') return;
    const currentImage = detail.app.current_image?.trim();
    if (!currentImage || detail.machines.length === 0) return;
    await confirm({
      tone: 'warn',
      title: t(locale, 'appsPullLatestBtn'),
      description: t(locale, 'appsPullLatestConfirm'),
      details: [
        { label: t(locale, 'appsColApp'), value: detail.app.app_name, mono: true },
        { label: t(locale, 'appsPullLatestImageTag'), value: formatImageTagLabel(currentImage, locale, detail.app.image_update_tag), mono: true },
      ],
      confirmText: t(locale, 'appsPullLatestBtn'),
      cancelText: t(locale, 'cancel'),
      onConfirm: async () => {
        setPullingLatest(true);
        try {
          const res = await apiRequest<{
            updated: boolean;
            reason?: string;
            digest?: string;
            updatedMachines?: string[];
          }>(`/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/deployments`, {
            method: 'POST',
            body: {
              accountId: detail.app.account_id,
              deployType: 'pull_latest',
            },
          });
          const shortDigest = shortDigestLabel(res.digest);
          if (!res.updated) {
            toast.info(
              t(locale, 'appsPullLatestAlreadyLatest', {
                app: detail.app.app_name,
                digest: shortDigest,
              }),
            );
          } else {
            toast.success(
              t(locale, 'appsPullLatestUpdated', {
                app: detail.app.app_name,
                digest: shortDigest,
                count: res.updatedMachines?.length ?? 0,
              }),
            );
            await openApp(detail.app.app_name, detail.app.account_id, true);
            if (subTab === 'deploy') {
              await loadDeployments();
            }
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          toast.error(t(locale, 'appsPullLatestFailed', { reason }));
        } finally {
          setPullingLatest(false);
        }
      },
    });
  };

  const triggerRollback = async (targetImage: string) => {
    if (!detail || busyAction === 'rollback') return;
    const targetLabel = formatImageRefLabel(targetImage, locale) || targetImage;
    const currentLabel = detail.app.current_image
      ? formatImageRefLabel(detail.app.current_image, locale) || detail.app.current_image
      : '—';
    await confirm({
      tone: 'warn',
      title: t(locale, 'appsDeployRollbackBtn'),
      description: t(locale, 'appsDeployRollbackConfirm', { app: detail.app.app_name, image: targetLabel }),
      details: [
        { label: t(locale, 'appsColApp'), value: detail.app.app_name, mono: true },
        { label: 'Current', value: currentLabel, mono: true },
        { label: 'Target', value: targetLabel, mono: true },
      ],
      confirmText: t(locale, 'appsDeployRollbackBtn'),
      cancelText: t(locale, 'cancel'),
      onConfirm: async () => {
        setBusyAction('rollback');
        try {
          await apiRequest(`/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/deployments`, {
            method: 'POST',
            body: {
              accountId: detail.app.account_id,
              deployType: 'rollback',
              image: targetImage,
            },
          });
          toast.success(t(locale, 'appsDeploySubmitted'));
          await openApp(detail.app.app_name, detail.app.account_id, true);
          await loadDeployments();
        } finally {
          setBusyAction((prev) => (prev === 'rollback' ? null : prev));
        }
      },
    });
  };

  const remoteDeployAction = async (deploymentId: string, action: 'retry' | 'cancel') => {
    const key = `remote-deploy:${deploymentId}`;
    if (!detail || busyAction === key) return;
    setBusyAction(key);
    try {
      await apiRequest(
        `/api/v1/apps/${encodeURIComponent(detail.app.app_name)}/deployments/${encodeURIComponent(deploymentId)}/${action}`,
        {
          method: 'POST',
          body: { accountId: detail.app.account_id },
        },
      );
      toast.success(t(locale, 'appsDeployActionDone', { action, id: deploymentId }));
      await loadDeployments();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction((prev) => (prev === key ? null : prev));
    }
  };

  const handleSubTabChange = (nextTab: AppSubTab) => {
    setSubTab(nextTab);
    if (nextTab === 'networking') void loadNetworking();
    if (nextTab === 'secrets') void loadSecrets();
    if (nextTab === 'logs') void loadLogs(false);
    if (nextTab === 'deploy') void loadDeployments();
  };

  const filteredApps = useMemo(() => {
    return apps.filter((a) => {
      if (accountFilter !== 'all' && a.account_id !== accountFilter) return false;
      if (statusFilter !== 'all' && a.status.toLowerCase() !== statusFilter) return false;
      return true;
    });
  }, [apps, accountFilter, statusFilter]);

  const distinctStatuses = useMemo(() => {
    const merged = new Set<string>(knownStatuses);
    for (const a of apps) merged.add(a.status.toLowerCase());
    if (statusFilter !== 'all') merged.add(statusFilter);
    if (totalApps > pageSize) {
      for (const s of ['deployed', 'deploying', 'running', 'stopped', 'suspended', 'unhealthy']) {
        merged.add(s);
      }
    }
    return Array.from(merged).sort();
  }, [apps, knownStatuses, statusFilter, totalApps]);

  const selectedAccountOrgs = useMemo(
    () => accounts.find((a) => a.id === newAppAccountId)?.organizations ?? [],
    [accounts, newAppAccountId],
  );

  const previousRollbackImage =
    detail?.deployments.find((d) => d.previous_image_ref && d.previous_image_ref !== detail.app.current_image)
      ?.previous_image_ref ?? null;

  return (
    <div>
      <div className="page-header">
        <h1 className="page-title">{t(locale, 'appsTitle')}</h1>
        <div className="page-actions">
          <div style={{ position: 'relative', width: 220 }}>
            <Search size={14} style={{ position: 'absolute', left: 10, top: 10, color: 'var(--text-muted)' }} />
            <input
              className="input"
              style={{ paddingLeft: 32 }}
              placeholder={t(locale, 'appsFilterPlaceholder')}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
          </div>
          {accounts.length > 1 && (
            <select
              className="select"
              style={{ width: 'auto', minWidth: 140 }}
              value={accountFilter}
              onChange={(e) => {
                setAccountFilter(e.target.value);
                setPage(1);
              }}
              aria-label={t(locale, 'appsFilterAllAccounts')}
            >
              <option value="all">{t(locale, 'appsFilterAllAccounts')}</option>
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.name}
                </option>
              ))}
            </select>
          )}
          {(distinctStatuses.length > 1 || statusFilter !== 'all') && (
            <select
              className="select"
              style={{ width: 'auto', minWidth: 130 }}
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
              aria-label={t(locale, 'appsFilterAllStatuses')}
            >
              <option value="all">{t(locale, 'appsFilterAllStatuses')}</option>
              {distinctStatuses.map((s) => (
                <option key={s} value={s}>
                  {translateStatus(locale, s)}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setShowCreate(true)}
            disabled={accounts.length === 0}
          >
            <Plus size={14} /> {t(locale, 'appsCreateBtn')}
          </button>
        </div>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t(locale, 'appsColApp')}</th>
              <th>{t(locale, 'appsColOrg')}</th>
              <th>{t(locale, 'appsColMachines')}</th>
              <th>{t(locale, 'appsColRegions')}</th>
              <th>{t(locale, 'appsColStatus')}</th>
              <th>{t(locale, 'appsColSynced')}</th>
            </tr>
          </thead>
          <tbody>
            {initialLoading && filteredApps.length === 0 ? (
              <TableSkeletonRows cols={6} rows={5} />
            ) : filteredApps.length === 0 ? (
              <tr>
                <td colSpan={6} className="empty-state">
                  {t(locale, 'appsEmpty')}
                </td>
              </tr>
            ) : (
              filteredApps.map((a) => (
                <tr
                  key={a.id}
                  tabIndex={0}
                  style={{
                    cursor: 'pointer',
                    background: selectedApp === a.app_name ? 'var(--accent-soft)' : undefined,
                  }}
                  onClick={() => void openApp(a.app_name, a.account_id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      void openApp(a.app_name, a.account_id);
                    }
                  }}
                >
                  <td>
                    <div style={{ fontWeight: 600 }}>{a.app_name}</div>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {a.hostname}
                    </div>
                  </td>
                  <td className="mono">{a.org_slug}</td>
                  <td className="num">
                    {a.running_machine_count} / {a.machine_count}
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      {a.regions.map((r) => (
                        <span key={r} className="badge badge-neutral mono">
                          {r}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <StatusBadge
                      tone={getAppStatusTone(a)}
                      pulse={a.status === 'deploying'}
                    >
                      {translateStatus(locale, a.status)}
                    </StatusBadge>
                  </td>
                  <td style={{ color: 'var(--text-secondary)' }}>{formatRelativeTime(a.last_synced_at, locale)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {totalApps > pageSize && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginTop: 12,
            gap: 10,
            fontSize: 12,
            color: 'var(--text-secondary)',
          }}
        >
          <span className="mono">
            {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, totalApps)} / {totalApps}
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              ‹
            </button>
            <span className="mono">
              {page} / {Math.max(1, Math.ceil(totalApps / pageSize))}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={page * pageSize >= totalApps}
              onClick={() => setPage((p) => p + 1)}
            >
              ›
            </button>
          </div>
        </div>
      )}

      {/* Create App Modal */}
      <Modal
        open={showCreate}
        onClose={() => setShowCreate(false)}
        title={t(locale, 'appsCreateTitle')}
        size="md"
        busy={busyAction === 'create-app'}
        dirty={Boolean(newAppName.trim())}
        dirtyHint={t(locale, 'discardChangesHint')}
        discardLabel={t(locale, 'discardBtn')}
        keepEditingLabel={t(locale, 'keepEditingBtn')}
        closeLabel={t(locale, 'close')}
        footer={
          <>
            <button
              type="button"
              className="btn"
              onClick={() => setShowCreate(false)}
              disabled={busyAction === 'create-app'}
            >
              {t(locale, 'cancel')}
            </button>
            <button
              className="btn btn-primary"
              type="submit"
              form={createFormId}
              disabled={busyAction === 'create-app'}
            >
              {busyAction === 'create-app' ? t(locale, 'submitting') : t(locale, 'appsCreateSubmitBtn')}
            </button>
          </>
        }
      >
        <form id={createFormId} onSubmit={handleCreateApp} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="field">
            <label>{t(locale, 'appsCreateAccountLabel')}</label>
            <select
              className="select"
              value={newAppAccountId}
              onChange={(e) => {
                const id = e.target.value;
                setNewAppAccountId(id);
                const acc = accounts.find((a) => a.id === id);
                if (acc?.organizations[0]) setNewAppOrgSlug(acc.organizations[0].fly_org_slug);
              }}
              required
            >
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>{t(locale, 'appsCreateOrgLabel')}</label>
            <input
              className="input mono"
              list={orgListId}
              value={newAppOrgSlug}
              onChange={(e) => setNewAppOrgSlug(e.target.value)}
              required
            />
            <datalist id={orgListId}>
              {selectedAccountOrgs.map((org) => (
                <option key={org.fly_org_slug} value={org.fly_org_slug}>
                  {org.name}
                </option>
              ))}
            </datalist>
          </div>
          <div className="field">
            <label>{t(locale, 'appsCreateNameLabel')}</label>
            <input
              className="input mono"
              value={newAppName}
              onChange={(e) => setNewAppName(e.target.value)}
              placeholder={t(locale, 'appsCreateNamePlaceholder')}
              required
            />
          </div>
        </form>
      </Modal>

      {/* App Detail Slide-over Drawer */}
      <AppDetailDrawer
        open={Boolean(selectedApp)}
        locale={locale}
        selectedApp={selectedApp}
        detail={detail}
        subTab={subTab}
        onChangeSubTab={handleSubTabChange}
        onClose={closeDrawer}
        busyAction={busyAction}
        pullingLatest={pullingLatest}
        onPullLatest={() => void triggerPullLatest()}
        onSaveImageUpdateTag={(tag) => void saveImageUpdateTag(tag)}
        onDeleteApp={() => void handleDeleteApp()}
        onMachineAction={(m, act) => void machineAction(m, act)}
        onCloneMachine={(m) => void cloneMachine(m)}
        networking={networking}
        secrets={secrets}
        secretKey={secretKey}
        secretVal={secretVal}
        onChangeSecretKey={setSecretKey}
        onChangeSecretVal={setSecretVal}
        onSetSecret={(e) => void handleSetSecret(e)}
        onDeleteSecret={(k) => void handleDeleteSecret(k)}
        logs={logs}
        logsNextToken={logsNextToken}
        onLoadLogs={loadLogs}
        deployImage={deployImage}
        deployRef={deployRef}
        onChangeDeployImage={setDeployImage}
        onChangeDeployRef={setDeployRef}
        remoteDeployments={remoteDeployments}
        previousRollbackImage={previousRollbackImage}
        onTriggerDeploy={(e) => void triggerDeploy(e)}
        onTriggerRollback={(img) => void triggerRollback(img)}
        onRemoteDeployAction={(id, act) => void remoteDeployAction(id, act)}
      />
    </div>
  );
}
