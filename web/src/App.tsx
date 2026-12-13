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
  Settings,
  Sun,
  Moon,
  Languages,
  LogOut,
  Menu,
  X,
} from 'lucide-react';
import { apiRequest } from './lib/api';
import { t, type Locale } from './lib/i18n';
import { AuthPage } from './pages/AuthPage';
import { OverviewPage } from './pages/OverviewPage';
import { AccountsPage } from './pages/AccountsPage';
import { AppsPage } from './pages/AppsPage';
import { BillingPage } from './pages/BillingPage';
import { MonitoringPage } from './pages/MonitoringPage';
import { OperationsPage } from './pages/OperationsPage';
import { ProxiesPage } from './pages/ProxiesPage';
import { ExplorerPage } from './pages/ExplorerPage';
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
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [locale, setLocale] = useState<Locale>('zh');
  const [mobileOpen, setMobileOpen] = useState(false);

  const checkAuth = async () => {
    try {
      const res = await apiRequest<{
        initialized: boolean;
        authenticated: boolean;
        runtime: string;
        user?: { username: string };
      }>('/api/v1/auth/status');
      setAuthState({
        loading: false,
        initialized: res.initialized,
        authenticated: res.authenticated,
        runtime: res.runtime,
        username: res.user?.username,
      });
      if (res.authenticated) {
        const cap = await apiRequest<Record<string, unknown>>('/api/v1/system/capabilities');
        setCapabilities(cap);
      }
    } catch {
      setAuthState((s) => ({ ...s, loading: false }));
    }
  };

  useEffect(() => {
    void checkAuth();
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const logout = async () => {
    await apiRequest('/api/v1/auth/logout', { method: 'POST' });
    await checkAuth();
  };

  if (authState.loading) {
    return <div className="auth-screen"><div className="mono" style={{ color: 'var(--text-muted)' }}>Loading Fly Monitor...</div></div>;
  }

  if (!authState.authenticated) {
    return (
      <AuthPage
        initialized={authState.initialized}
        runtime={authState.runtime}
        locale={locale}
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
    { key: 'diagnostics', label: t(locale, 'diagnostics'), icon: <Settings size={15} /> },
  ];

  const navigate = (next: string) => {
    setTab(next as TabKey);
    setMobileOpen(false);
  };

  return (
    <div className="app-shell">
      <aside className={`sidebar ${mobileOpen ? 'open' : ''}`}>
        <div className="brand">
          <div className="brand-mark">FM</div>
          <div style={{ flex: 1 }}>
            <div className="brand-title">Fly Monitor</div>
            <div className="brand-sub">{t(locale, 'brandSub')}</div>
          </div>
          <button className="btn btn-sm mobile-menu-btn" onClick={() => setMobileOpen(false)} aria-label="Close menu">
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

        <div style={{ marginTop: 'auto', paddingTop: 14, borderTop: '1px solid var(--border-subtle)', fontSize: 11, color: 'var(--text-muted)' }}>
          <div className="mono">v{String(capabilities?.version ?? '1.0.0')}</div>
          <div>Schema v{String(capabilities?.schemaVersion ?? '0001')}</div>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <button className="btn btn-sm mobile-menu-btn" onClick={() => setMobileOpen(true)} aria-label="Open menu">
              <Menu size={15} />
            </button>
            <span className={`badge ${authState.runtime === 'cloudflare' ? 'badge-info' : 'badge-ok'}`}>
              {authState.runtime === 'cloudflare' ? t(locale, 'runtimeCf') : t(locale, 'runtimeDocker')}
            </span>
          </div>
          <div className="topbar-right">
            <button
              className="btn btn-sm"
              onClick={() => setLocale((l) => (l === 'zh' ? 'en' : 'zh'))}
              title="Toggle Language"
            >
              <Languages size={14} /> {locale === 'zh' ? 'EN' : '中文'}
            </button>
            <button
              className="btn btn-sm"
              onClick={() => setTheme((th) => (th === 'dark' ? 'light' : 'dark'))}
              title="Toggle Theme"
            >
              {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            </button>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{authState.username}</span>
            <button className="btn btn-sm" onClick={logout} title={t(locale, 'logout')}>
              <LogOut size={14} />
            </button>
          </div>
        </header>

        <main className="content">
          {tab === 'overview' && <OverviewPage onNavigate={navigate} />}
          {tab === 'accounts' && <AccountsPage />}
          {tab === 'apps' && <AppsPage />}
          {tab === 'billing' && <BillingPage />}
          {tab === 'monitoring' && <MonitoringPage />}
          {tab === 'operations' && <OperationsPage />}
          {tab === 'proxies' && <ProxiesPage runtime={authState.runtime} />}
          {tab === 'explorer' && <ExplorerPage />}
          {tab === 'diagnostics' && <DiagnosticsPage capabilities={capabilities} />}
        </main>
      </div>
    </div>
  );
}
