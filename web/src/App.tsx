import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { AnimatePresence, LayoutGroup, motion } from 'motion/react';
import {
  LayoutDashboard,
  Users,
  Server,
  CreditCard,
  Activity,
  Workflow,
  Globe,
  Compass,
  ScrollText,
  Settings,
  Languages,
  Github,
  LogOut,
  Menu,
  X,
  Search,
} from 'lucide-react';
import {
  apiRequest,
  clearApiCache,
  getCachedResponse,
  setUnauthorizedHandler,
  subscribeApiCacheKey,
} from './lib/api';
import { formatBuildTime, resolveDisplayBuildInfo } from './lib/buildInfo';
import { GITHUB_REPO_URL } from './lib/constants';
import { getInitialLocale, persistLocale, t, type Locale } from './lib/i18n';
import { CURVES, DURATIONS, SPRING_INDICATOR } from './lib/motion';
import { navigateTo, useRouteState, type TabKey } from './lib/router';
import { applyTheme, getInitialTheme, persistTheme, type Theme } from './lib/theme';
import {
  CommandPalette,
  ErrorBoundary,
  KpiSkeleton,
  StatusBadge,
  ThemeToggleIcon,
  useToast,
  type CommandNavItem,
} from './components/ui';
import { acquireBodyScrollLock } from './components/ui/overlayUtils';
import { AuthPage } from './pages/AuthPage';

const OverviewPage = lazy(() => import('./pages/OverviewPage').then((m) => ({ default: m.OverviewPage })));
const AccountsPage = lazy(() => import('./pages/AccountsPage').then((m) => ({ default: m.AccountsPage })));
const AppsPage = lazy(() => import('./pages/AppsPage').then((m) => ({ default: m.AppsPage })));
const BillingPage = lazy(() => import('./pages/BillingPage').then((m) => ({ default: m.BillingPage })));
const MonitoringPage = lazy(() => import('./pages/MonitoringPage').then((m) => ({ default: m.MonitoringPage })));
const OperationsPage = lazy(() => import('./pages/OperationsPage').then((m) => ({ default: m.OperationsPage })));
const ProxiesPage = lazy(() => import('./pages/ProxiesPage').then((m) => ({ default: m.ProxiesPage })));
const ExplorerPage = lazy(() => import('./pages/ExplorerPage').then((m) => ({ default: m.ExplorerPage })));
const SystemLogsPage = lazy(() => import('./pages/SystemLogsPage').then((m) => ({ default: m.SystemLogsPage })));
const DiagnosticsPage = lazy(() => import('./pages/DiagnosticsPage').then((m) => ({ default: m.DiagnosticsPage })));

function PageSuspenseFallback() {
  return (
    <div style={{ paddingTop: 6 }}>
      <KpiSkeleton count={4} />
    </div>
  );
}

export function App() {
  const [authState, setAuthState] = useState<{
    loading: boolean;
    initialized: boolean;
    authenticated: boolean;
    runtime: string;
    username?: string;
  }>({ loading: true, initialized: true, authenticated: false, runtime: 'docker' });
  const [capabilities, setCapabilities] = useState<Record<string, unknown> | null>(null);
  const { tab } = useRouteState();
  const [theme, setTheme] = useState<Theme>(() => getInitialTheme());
  const [locale, setLocale] = useState<Locale>(() => getInitialLocale());
  const [mobileOpen, setMobileOpen] = useState(false);
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const toast = useToast();

  const toggleTheme = useCallback(() => {
    setTheme((th) => {
      const next: Theme = th === 'dark' ? 'light' : 'dark';
      persistTheme(next);
      return next;
    });
  }, []);

  const toggleLocale = useCallback(() => {
    setLocale((l) => {
      const next: Locale = l === 'zh' ? 'en' : 'zh';
      persistLocale(next);
      return next;
    });
  }, []);

  const checkAuth = useCallback(async () => {
    try {
      const res = await apiRequest<{
        initialized: boolean;
        authenticated: boolean;
        runtime: string;
        user?: { username: string };
        capabilities?: Record<string, unknown>;
      }>('/api/v1/auth/status', { skipCache: true });
      setAuthState({
        loading: false,
        initialized: res.initialized,
        authenticated: res.authenticated,
        runtime: res.runtime,
        username: res.user?.username,
      });
      if (res.authenticated) {
        if (res.capabilities) {
          setCapabilities(res.capabilities);
        } else {
          const cap = await apiRequest<Record<string, unknown>>('/api/v1/system/capabilities');
          setCapabilities(cap);
        }
      }
    } catch {
      setAuthState((s) => ({ ...s, loading: false }));
    }
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthState((s) => {
        if (!s.authenticated) return s;
        toast.warn(t(locale, 'sessionExpired'));
        return { ...s, authenticated: false, username: undefined };
      });
    });
    return () => setUnauthorizedHandler(null);
  }, [locale, toast]);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    document.title = t(locale, 'appTitle');
  }, [locale]);

  useEffect(() => {
    if (!authState.authenticated) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdkOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [authState.authenticated]);

  useEffect(() => {
    if (!mobileOpen) return;
    const unlock = acquireBodyScrollLock();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      unlock();
    };
  }, [mobileOpen]);

  const logout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      clearApiCache();
      await apiRequest('/api/v1/auth/logout', { method: 'POST' });
      await checkAuth();
    } finally {
      setLoggingOut(false);
    }
  };

  const navigate = useCallback((next: string, params?: Record<string, string>) => {
    navigateTo(next as TabKey, params);
    setMobileOpen(false);
  }, []);

  const runSyncBatchFromPalette = useCallback(async () => {
    try {
      const res = await apiRequest<{ processed?: number; enqueued?: number; recovered?: number }>('/api/v1/jobs/run', { method: 'POST' });
      toast.success(
        t(locale, 'overviewSyncDone', {
          processed: res.processed ?? 0,
          enqueued: res.enqueued ?? 0,
          recovered: res.recovered ?? 0,
        }),
      );
      window.dispatchEvent(new CustomEvent('flymonitor:refresh'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [locale, toast]);

  const infraNav: Array<{ key: TabKey; label: string; icon: React.ReactNode }> = useMemo(
    () => [
      { key: 'overview', label: t(locale, 'overview'), icon: <LayoutDashboard size={15} /> },
      { key: 'accounts', label: t(locale, 'accounts'), icon: <Users size={15} /> },
      { key: 'apps', label: t(locale, 'apps'), icon: <Server size={15} /> },
      { key: 'billing', label: t(locale, 'billing'), icon: <CreditCard size={15} /> },
      { key: 'monitoring', label: t(locale, 'monitoring'), icon: <Activity size={15} /> },
    ],
    [locale],
  );

  const opsNav: Array<{ key: TabKey; label: string; icon: React.ReactNode }> = useMemo(
    () => [
      { key: 'operations', label: t(locale, 'operations'), icon: <Workflow size={15} /> },
      { key: 'proxies', label: t(locale, 'proxies'), icon: <Globe size={15} /> },
      { key: 'explorer', label: t(locale, 'explorer'), icon: <Compass size={15} /> },
      { key: 'system_logs', label: t(locale, 'systemLogs'), icon: <ScrollText size={15} /> },
      { key: 'diagnostics', label: t(locale, 'diagnostics'), icon: <Settings size={15} /> },
    ],
    [locale],
  );

  const allNavItems: CommandNavItem[] = useMemo(() => [...infraNav, ...opsNav], [infraNav, opsNav]);
  const subscribeOverviewCache = useCallback(
    (onStoreChange: () => void) => subscribeApiCacheKey('/api/v1/overview', onStoreChange),
    [],
  );
  const cachedOverview = useSyncExternalStore(
    subscribeOverviewCache,
    () => getCachedResponse<{ jobs?: { running?: number } }>('/api/v1/overview'),
    () => null,
  );
  const runningJobsCount = cachedOverview?.jobs?.running ?? 0;

  if (authState.loading) {
    return (
      <div className="auth-screen">
        <div className="mono" style={{ color: 'var(--text-muted)' }}>
          {t(locale, 'loadingApp')}
        </div>
      </div>
    );
  }

  if (!authState.authenticated) {
    return (
      <AuthPage
        initialized={authState.initialized}
        runtime={authState.runtime}
        locale={locale}
        theme={theme}
        onToggleLocale={toggleLocale}
        onToggleTheme={toggleTheme}
        onSuccess={checkAuth}
      />
    );
  }

  const buildInfo = resolveDisplayBuildInfo(capabilities);

  return (
    <div className="app-shell">
      <AnimatePresence>
        {mobileOpen && (
          <motion.div
            key="sidebar-backdrop"
            className="sidebar-backdrop"
            aria-hidden="true"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: DURATIONS.base, ease: CURVES.outQuart }}
            onClick={() => setMobileOpen(false)}
          />
        )}
      </AnimatePresence>

      <aside id="main-sidebar" className={`sidebar ${mobileOpen ? 'open' : ''}`}>
        <div className="brand">
          <img className="brand-mark" src="/fly-monitor.png" alt="" width="28" height="28" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="brand-title">Fly Monitor</div>
          </div>
          <button
            type="button"
            className="btn btn-sm mobile-menu-btn"
            onClick={() => setMobileOpen(false)}
            aria-label={t(locale, 'closeMenu')}
          >
            <X size={14} />
          </button>
        </div>

        <LayoutGroup id="sidebar-nav">
          <nav aria-label={t(locale, 'navInfra')}>
            <div className="nav-section">{t(locale, 'navInfra')}</div>
            {infraNav.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`nav-btn ${tab === item.key ? 'active' : ''}`}
                aria-current={tab === item.key ? 'page' : undefined}
                onClick={() => navigate(item.key)}
              >
                {tab === item.key && (
                  <motion.span
                    layoutId="sidebar-active-pill"
                    className="nav-active-pill"
                    transition={SPRING_INDICATOR}
                    aria-hidden="true"
                  />
                )}
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}

            <div className="nav-section">{t(locale, 'navOps')}</div>
            {opsNav.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`nav-btn ${tab === item.key ? 'active' : ''}`}
                aria-current={tab === item.key ? 'page' : undefined}
                onClick={() => navigate(item.key)}
              >
                {tab === item.key && (
                  <motion.span
                    layoutId="sidebar-active-pill"
                    className="nav-active-pill"
                    transition={SPRING_INDICATOR}
                    aria-hidden="true"
                  />
                )}
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}
          </nav>
        </LayoutGroup>

        <div
          style={{
            marginTop: 'auto',
            paddingTop: 12,
            borderTop: '1px solid var(--border-subtle)',
            fontSize: 11,
            color: 'var(--text-secondary)',
          }}
        >
          <div
            className="mono"
            title={[
              `v${buildInfo.version}`,
              buildInfo.gitCommit && buildInfo.gitCommit !== 'local' ? buildInfo.gitCommit.slice(0, 7) : null,
              buildInfo.buildTime ? t(locale, 'builtAt', { time: formatBuildTime(buildInfo.buildTime) }) : null,
              capabilities?.schemaVersion ? t(locale, 'schemaVersion', { version: String(capabilities.schemaVersion) }) : null,
            ]
              .filter(Boolean)
              .join(' · ')}
            aria-label={[
              `v${buildInfo.version}`,
              buildInfo.gitCommit && buildInfo.gitCommit !== 'local' ? buildInfo.gitCommit.slice(0, 7) : null,
              capabilities?.schemaVersion ? t(locale, 'schemaVersion', { version: String(capabilities.schemaVersion) }) : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          >
            v{buildInfo.version}
            {buildInfo.gitCommit && buildInfo.gitCommit !== 'local' ? ` · ${buildInfo.gitCommit.slice(0, 7)}` : ''}
          </div>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar glass-chrome">
          <div className="topbar-left">
            <button
              type="button"
              className="btn btn-sm mobile-menu-btn"
              onClick={() => setMobileOpen(true)}
              aria-label={t(locale, 'openMenu')}
              aria-expanded={mobileOpen}
              aria-controls="main-sidebar"
            >
              <Menu size={15} />
            </button>
            <StatusBadge tone={authState.runtime === 'cloudflare' ? 'info' : 'ok'}>
              {authState.runtime === 'cloudflare' ? t(locale, 'runtimeCf') : t(locale, 'runtimeDocker')}
            </StatusBadge>
          </div>

          <div className="topbar-right">
            <AnimatePresence initial={false}>
              {runningJobsCount > 0 && (
                <motion.button
                  key="running-jobs-pill"
                  type="button"
                  className="btn btn-sm topbar-jobs-pill"
                  style={{ borderColor: 'rgba(56, 189, 248, 0.35)' }}
                  initial={{ opacity: 0, scale: 0.92, x: 6 }}
                  animate={{ opacity: 1, scale: 1, x: 0 }}
                  exit={{ opacity: 0, scale: 0.92, x: 6 }}
                  transition={{ duration: DURATIONS.base, ease: CURVES.outQuart }}
                  onClick={() => navigate('operations', { tab: 'jobs' })}
                >
                  <span className="status-dot status-dot-pulse" style={{ color: 'var(--status-info)' }} />
                  <span>{t(locale, 'topbarRunningJobs', { count: runningJobsCount })}</span>
                </motion.button>
              )}
            </AnimatePresence>
            <button
              type="button"
              className="cmdk-trigger"
              onClick={() => setCmdkOpen(true)}
              title={t(locale, 'cmdkTriggerLabel')}
              aria-label={t(locale, 'cmdkTriggerLabel')}
            >
              <Search size={13} />
              <span className="cmdk-label">{t(locale, 'cmdkTitle')}</span>
              <kbd className="cmdk-kbd">⌘K</kbd>
            </button>
            <a
              className="btn btn-sm topbar-github"
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              title={t(locale, 'githubRepo')}
              aria-label={t(locale, 'githubRepo')}
            >
              <Github size={14} />
            </a>
            <button
              type="button"
              className="btn btn-sm"
              onClick={toggleLocale}
              title={t(locale, 'toggleLanguage')}
              aria-label={t(locale, 'toggleLanguage')}
            >
              <Languages size={14} /> {locale === 'zh' ? 'EN' : '中文'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={toggleTheme}
              title={theme === 'dark' ? t(locale, 'switchToLight') : t(locale, 'switchToDark')}
              aria-label={t(locale, 'toggleTheme')}
            >
              <ThemeToggleIcon theme={theme} size={14} />
            </button>
            <span className="topbar-username" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{authState.username}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={logout}
              disabled={loggingOut}
              title={t(locale, 'logout')}
              aria-label={t(locale, 'logout')}
            >
              <LogOut size={14} />
            </button>
          </div>
        </header>

        <main className="content">
          <ErrorBoundary key={tab} locale={locale} onBackHome={() => navigate('overview')}>
            <motion.div
              key={tab}
              initial={{ opacity: 0, y: 5 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: DURATIONS.base, ease: CURVES.outQuart }}
            >
              <Suspense fallback={<PageSuspenseFallback />}>
                {tab === 'overview' && <OverviewPage locale={locale} onNavigate={navigate} />}
                {tab === 'accounts' && <AccountsPage locale={locale} />}
                {tab === 'apps' && <AppsPage locale={locale} />}
                {tab === 'billing' && <BillingPage locale={locale} />}
                {tab === 'monitoring' && <MonitoringPage locale={locale} />}
                {tab === 'operations' && <OperationsPage locale={locale} />}
                {tab === 'proxies' && <ProxiesPage locale={locale} runtime={authState.runtime} />}
                {tab === 'explorer' && <ExplorerPage locale={locale} />}
                {tab === 'system_logs' && <SystemLogsPage locale={locale} />}
                {tab === 'diagnostics' && <DiagnosticsPage locale={locale} capabilities={capabilities} />}
              </Suspense>
            </motion.div>
          </ErrorBoundary>
        </main>
      </div>

      <CommandPalette
        open={cmdkOpen}
        onClose={() => setCmdkOpen(false)}
        locale={locale}
        theme={theme}
        navItems={allNavItems}
        onNavigate={navigate}
        onToggleTheme={toggleTheme}
        onToggleLocale={toggleLocale}
        onRunSyncBatch={() => void runSyncBatchFromPalette()}
      />
    </div>
  );
}
