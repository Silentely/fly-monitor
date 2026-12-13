import React, { useEffect, useState } from 'react';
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
  Sun,
  Moon,
  Languages,
  Github,
  LogOut,
  Menu,
  X,
} from 'lucide-react';
import { apiRequest, clearApiCache } from './lib/api';
import { formatBuildTime, resolveDisplayBuildInfo } from './lib/buildInfo';
import { GITHUB_REPO_URL } from './lib/constants';
import { getInitialLocale, persistLocale, t, type Locale } from './lib/i18n';
import { applyTheme, getInitialTheme, persistTheme, type Theme } from './lib/theme';
import { AuthPage } from './pages/AuthPage';
import { OverviewPage } from './pages/OverviewPage';
import { AccountsPage } from './pages/AccountsPage';
import { AppsPage } from './pages/AppsPage';
import { BillingPage } from './pages/BillingPage';
import { MonitoringPage } from './pages/MonitoringPage';
import { OperationsPage } from './pages/OperationsPage';
import { ProxiesPage } from './pages/ProxiesPage';
import { ExplorerPage } from './pages/ExplorerPage';
import { SystemLogsPage } from './pages/SystemLogsPage';
import { DiagnosticsPage } from './pages/DiagnosticsPage';

type TabKey =
  | 'overview'
  | 'accounts'
  | 'apps'
  | 'billing'
  | 'monitoring'
  | 'operations'
  | 'proxies'
  | 'explorer'
  | 'system_logs'
  | 'diagnostics';

export function App() {
  const [authState, setAuthState] = useState<{
    loading: boolean;
    initialized: boolean;
    authenticated: boolean;
    runtime: string;
    username?: string;
  }>({ loading: true, initialized: true, authenticated: false, runtime: 'docker' });
  const [capabilities, setCapabilities] = useState<Record<string, unknown> | null>(null);
  const [tab, setTab] = useState<TabKey>('overview');
  const [theme, setTheme] = useState<Theme>(() => getInitialTheme());
  const [locale, setLocale] = useState<Locale>(() => getInitialLocale());
  const [mobileOpen, setMobileOpen] = useState(false);

  const toggleTheme = () => {
    setTheme((th) => {
      const next: Theme = th === 'dark' ? 'light' : 'dark';
      persistTheme(next);
      return next;
    });
  };

  const toggleLocale = () => {
    setLocale((l) => {
      const next: Locale = l === 'zh' ? 'en' : 'zh';
      persistLocale(next);
      return next;
    });
  };

  const checkAuth = async () => {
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
  };

  useEffect(() => {
    void checkAuth();
  }, []);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    document.title = t(locale, 'appTitle');
  }, [locale]);

  const logout = async () => {
    clearApiCache();
    await apiRequest('/api/v1/auth/logout', { method: 'POST' });
    await checkAuth();
  };

  if (authState.loading) {
    return <div className="auth-screen"><div className="mono" style={{ color: 'var(--text-muted)' }}>{t(locale, 'loadingApp')}</div></div>;
  }

  if (!authState.authenticated) {
    return (
      <AuthPage
        initialized={authState.initialized}
        runtime={authState.runtime}
        locale={locale}
        onToggleLocale={toggleLocale}
        onSuccess={checkAuth}
      />
    );
  }

  const infraNav: Array<{ key: TabKey; label: string; icon: React.ReactNode }> = [
    { key: 'overview', label: t(locale, 'overview'), icon: <LayoutDashboard size={15} /> },
    { key: 'accounts', label: t(locale, 'accounts'), icon: <Users size={15} /> },
    { key: 'apps', label: t(locale, 'apps'), icon: <Server size={15} /> },
    { key: 'billing', label: t(locale, 'billing'), icon: <CreditCard size={15} /> },
    { key: 'monitoring', label: t(locale, 'monitoring'), icon: <Activity size={15} /> },
  ];

  const opsNav: Array<{ key: TabKey; label: string; icon: React.ReactNode }> = [
    { key: 'operations', label: t(locale, 'operations'), icon: <Workflow size={15} /> },
    { key: 'proxies', label: t(locale, 'proxies'), icon: <Globe size={15} /> },
    { key: 'explorer', label: t(locale, 'explorer'), icon: <Compass size={15} /> },
    { key: 'system_logs', label: t(locale, 'systemLogs'), icon: <ScrollText size={15} /> },
    { key: 'diagnostics', label: t(locale, 'diagnostics'), icon: <Settings size={15} /> },
  ];

  const navigate = (next: string) => {
    setTab(next as TabKey);
    setMobileOpen(false);
  };

  const buildInfo = resolveDisplayBuildInfo(capabilities);

  return (
    <div className="app-shell">
      <aside className={`sidebar ${mobileOpen ? 'open' : ''}`}>
        <div className="brand">
          <img className="brand-mark" src="/fly-monitor.png" alt="" width="28" height="28" />
          <div style={{ flex: 1 }}>
            <div className="brand-title">Fly Monitor</div>
            <div className="brand-sub">{t(locale, 'brandSub')}</div>
          </div>
          <button className="btn btn-sm mobile-menu-btn" onClick={() => setMobileOpen(false)} aria-label={t(locale, 'closeMenu')}>
            <X size={14} />
          </button>
        </div>

        <div className="nav-section">{t(locale, 'navInfra')}</div>
        {infraNav.map((item) => (
          <button
            key={item.key}
            className={`nav-btn ${tab === item.key ? 'active' : ''}`}
            onClick={() => navigate(item.key)}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}

        <div className="nav-section">{t(locale, 'navOps')}</div>
        {opsNav.map((item) => (
          <button
            key={item.key}
            className={`nav-btn ${tab === item.key ? 'active' : ''}`}
            onClick={() => navigate(item.key)}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}

        <div style={{ marginTop: 'auto', paddingTop: 14, borderTop: '1px solid var(--border-subtle)', fontSize: 11, color: 'var(--text-muted)', display: 'flex', flexDirection: 'column', gap: 2 }}>
          <div className="mono">
            v{buildInfo.version}
            {buildInfo.gitCommit && buildInfo.gitCommit !== 'local' ? ` (${buildInfo.gitCommit.slice(0, 7)})` : ''}
          </div>
          {buildInfo.buildTime && (
            <div className="mono" title={buildInfo.buildTime}>
              {t(locale, 'builtAt', { time: formatBuildTime(buildInfo.buildTime) })}
            </div>
          )}
          <div>{t(locale, 'schemaVersion', { version: String(capabilities?.schemaVersion ?? '0004') })}</div>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <button className="btn btn-sm mobile-menu-btn" onClick={() => setMobileOpen(true)} aria-label={t(locale, 'openMenu')}>
              <Menu size={15} />
            </button>
            <span className={`badge ${authState.runtime === 'cloudflare' ? 'badge-info' : 'badge-ok'}`}>
              {authState.runtime === 'cloudflare' ? t(locale, 'runtimeCf') : t(locale, 'runtimeDocker')}
            </span>
          </div>
          <div className="topbar-right">
            <a
              className="btn btn-sm"
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              title={t(locale, 'githubRepo')}
              aria-label={t(locale, 'githubRepo')}
            >
              <Github size={14} />
            </a>
            <button
              className="btn btn-sm"
              onClick={toggleLocale}
              title={t(locale, 'toggleLanguage')}
              aria-label={t(locale, 'toggleLanguage')}
            >
              <Languages size={14} /> {locale === 'zh' ? 'EN' : '中文'}
            </button>
            <button
              className="btn btn-sm"
              onClick={toggleTheme}
              title={theme === 'dark' ? t(locale, 'switchToLight') : t(locale, 'switchToDark')}
              aria-label={t(locale, 'toggleTheme')}
            >
              {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            </button>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{authState.username}</span>
            <button className="btn btn-sm" onClick={logout} title={t(locale, 'logout')} aria-label={t(locale, 'logout')}>
              <LogOut size={14} />
            </button>
          </div>
        </header>

        <main className="content">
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
        </main>
      </div>
    </div>
  );
}
