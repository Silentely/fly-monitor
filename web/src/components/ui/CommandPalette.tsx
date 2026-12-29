import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Search, ArrowRight, RefreshCw, Sun, Moon, Languages, Play } from 'lucide-react';
import { apiRequest, fetchAllApps, getCachedAppsList, getCachedResponse } from '../../lib/api';
import { t, type Locale } from '../../lib/i18n';
import type { Theme } from '../../lib/theme';
import { acquireBodyScrollLock, trapFocusOnTab } from './overlayUtils';

export interface CommandNavItem {
  key: string;
  label: string;
  icon: React.ReactNode;
}

interface PaletteEntry {
  id: string;
  group: 'nav' | 'actions' | 'apps' | 'accounts';
  label: string;
  meta?: string;
  icon: React.ReactNode;
  run: () => void;
}

export function CommandPalette({
  open,
  onClose,
  locale,
  theme,
  navItems,
  onNavigate,
  onToggleTheme,
  onToggleLocale,
  onRunSyncBatch,
}: {
  open: boolean;
  onClose: () => void;
  locale: Locale;
  theme: Theme;
  navItems: CommandNavItem[];
  onNavigate: (tab: string, params?: Record<string, string>) => void;
  onToggleTheme: () => void;
  onToggleLocale: () => void;
  onRunSyncBatch: () => void;
}) {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const [apps, setApps] = useState<Array<{ app_name: string; account_id: string; org_slug: string }>>(
    () => getCachedAppsList<{ app_name: string; account_id: string; org_slug: string }>(),
  );
  const [appsTruncation, setAppsTruncation] = useState<{ loaded: number; total: number } | null>(null);
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string; status: string }>>(
    () => getCachedResponse<{ items: Array<{ id: string; name: string; status: string }> }>('/api/v1/accounts')?.items ?? [],
  );
  const inputRef = useRef<HTMLInputElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) {
      setQuery('');
      setActiveIdx(0);
      return;
    }
    const prevActive = document.activeElement as HTMLElement | null;
    const unlock = acquireBodyScrollLock();
    const raf = window.requestAnimationFrame(() => inputRef.current?.focus());

    const onDocKeyDown = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      const lastDialog = dialogs[dialogs.length - 1];
      if (lastDialog && lastDialog !== panelRef.current) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      trapFocusOnTab(e, panelRef.current);
    };
    document.addEventListener('keydown', onDocKeyDown, true);

    const controller = new AbortController();
    void Promise.all([
      fetchAllApps<{ app_name: string; account_id: string; org_slug: string }>({ signal: controller.signal })
        .then((r) => {
          setApps(r.items ?? []);
          setAppsTruncation(r.truncated ? { loaded: r.items.length, total: r.total } : null);
        })
        .catch(() => {}),
      apiRequest<{ items: typeof accounts }>('/api/v1/accounts', { signal: controller.signal }).then((r) => setAccounts(r.items ?? [])).catch(() => {}),
    ]);

    return () => {
      controller.abort();
      window.cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onDocKeyDown, true);
      unlock();
      if (prevActive && typeof prevActive.focus === 'function') {
        prevActive.focus();
      }
    };
  }, [open]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const list: PaletteEntry[] = [
      ...navItems.map((item) => ({
        id: `nav:${item.key}`,
        group: 'nav' as const,
        label: item.label,
        meta: t(locale, 'cmdkGoToPage'),
        icon: item.icon,
        run: () => onNavigate(item.key),
      })),
      {
        id: 'act:sync',
        group: 'actions',
        label: t(locale, 'overviewRunDueSync'),
        meta: t(locale, 'cmdkQuickAction'),
        icon: <Play size={14} />,
        run: onRunSyncBatch,
      },
      {
        id: 'act:refresh',
        group: 'actions',
        label: t(locale, 'cmdkReloadCurrent'),
        meta: t(locale, 'cmdkQuickAction'),
        icon: <RefreshCw size={14} />,
        run: () => window.dispatchEvent(new CustomEvent('flymonitor:refresh')),
      },
      {
        id: 'act:theme',
        group: 'actions',
        label: theme === 'dark' ? t(locale, 'switchToLight') : t(locale, 'switchToDark'),
        meta: t(locale, 'cmdkQuickAction'),
        icon: theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />,
        run: onToggleTheme,
      },
      {
        id: 'act:locale',
        group: 'actions',
        label: t(locale, 'toggleLanguage'),
        meta: locale === 'zh' ? 'EN' : '中文',
        icon: <Languages size={14} />,
        run: onToggleLocale,
      },
      ...apps.slice(0, 30).map((a) => ({
        id: `app:${a.account_id}:${a.app_name}`,
        group: 'apps' as const,
        label: a.app_name,
        meta: a.org_slug,
        icon: <ArrowRight size={14} />,
        run: () => onNavigate('apps', { app: a.app_name, accountId: a.account_id }),
      })),
      ...accounts.slice(0, 20).map((acc) => ({
        id: `acc:${acc.id}`,
        group: 'accounts' as const,
        label: acc.name,
        meta: acc.status,
        icon: <ArrowRight size={14} />,
        run: () => onNavigate('accounts'),
      })),
    ];
    return list;
  }, [navItems, apps, accounts, locale, theme, onNavigate, onToggleTheme, onToggleLocale, onRunSyncBatch]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries.slice(0, 18);
    return entries.filter(
      (e) => e.label.toLowerCase().includes(q) || (e.meta && e.meta.toLowerCase().includes(q)),
    );
  }, [entries, query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  if (!open || typeof document === 'undefined') return null;

  const groupLabels: Record<PaletteEntry['group'], string> = {
    nav: t(locale, 'cmdkGroupPages'),
    actions: t(locale, 'cmdkGroupActions'),
    apps: t(locale, 'cmdkGroupApps'),
    accounts: t(locale, 'cmdkGroupAccounts'),
  };

  let lastGroup: string | null = null;

  const execute = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    onClose();
    entry.run();
  };

  return createPortal(
    <div
      className="cmdk-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="cmdk-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t(locale, 'cmdkTitle')}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActiveIdx((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActiveIdx((i) => (filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            execute(filtered[activeIdx]);
          }
        }}
      >
        <div className="cmdk-input-wrap">
          <Search size={16} color="var(--text-muted)" />
          <input
            ref={inputRef}
            className="cmdk-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t(locale, 'cmdkPlaceholder')}
          />
          <span className="cmdk-kbd">Esc</span>
        </div>
        <div className="cmdk-list" role="listbox">
          {appsTruncation && (
            <div style={{ fontSize: 11, color: 'var(--text-muted)', padding: '6px 12px' }}>
              {t(locale, 'appsListTruncatedNotice', appsTruncation)}
            </div>
          )}
          {filtered.length === 0 ? (
            <div className="empty-state" style={{ padding: '24px 12px' }}>
              {t(locale, 'cmdkEmpty')}
            </div>
          ) : (
            filtered.map((entry, idx) => {
              const showHeader = entry.group !== lastGroup;
              lastGroup = entry.group;
              return (
                <React.Fragment key={entry.id}>
                  {showHeader && <div className="cmdk-group">{groupLabels[entry.group]}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={idx === activeIdx}
                    className={`cmdk-item ${idx === activeIdx ? 'active' : ''}`}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => execute(entry)}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                      {entry.icon}
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{entry.label}</span>
                    </span>
                    {entry.meta && <span className="cmdk-item-meta mono">{entry.meta}</span>}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
