import { useEffect, useState } from 'react';

export type TabKey =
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

const TAB_TO_PATH: Record<TabKey, string> = {
  overview: '/',
  accounts: '/accounts',
  apps: '/apps',
  billing: '/billing',
  monitoring: '/monitoring',
  operations: '/operations',
  proxies: '/proxies',
  explorer: '/explorer',
  system_logs: '/system-logs',
  diagnostics: '/diagnostics',
};

const PATH_TO_TAB: Record<string, TabKey> = Object.fromEntries(
  Object.entries(TAB_TO_PATH).map(([k, v]) => [v, k as TabKey]),
) as Record<string, TabKey>;

const ROUTE_EVENT = 'flymonitor:routechange';

export function isTestHarnessPath(pathname?: string): boolean {
  const path = pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '');
  return path.startsWith('/__');
}

export function parseLocation(
  pathname: string,
  search = '',
): { tab: TabKey; params: URLSearchParams } {
  const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const tab = PATH_TO_TAB[normalized] ?? 'overview';
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  return { tab, params };
}

export function buildUrl(
  tab: TabKey,
  params?: Record<string, string | null | undefined>,
): string {
  const path = TAB_TO_PATH[tab] ?? '/';
  if (!params) return path;
  const qs = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val !== undefined && val !== null && val !== '') {
      qs.set(key, val);
    }
  }
  const str = qs.toString();
  return str ? `${path}?${str}` : path;
}

export function navigateTo(
  tab: TabKey,
  params?: Record<string, string | null | undefined>,
  replace = false,
): void {
  if (typeof window === 'undefined' || isTestHarnessPath()) return;
  const nextUrl = buildUrl(tab, params);
  const current = `${window.location.pathname}${window.location.search}`;
  if (current === nextUrl) return;
  if (replace) {
    window.history.replaceState(null, '', nextUrl);
  } else {
    window.history.pushState(null, '', nextUrl);
  }
  window.dispatchEvent(new CustomEvent(ROUTE_EVENT));
}

export function updateSearchParams(
  updates: Record<string, string | null | undefined>,
  replace = true,
): void {
  if (typeof window === 'undefined' || isTestHarnessPath()) return;
  const { tab, params } = parseLocation(window.location.pathname, window.location.search);
  for (const [k, v] of Object.entries(updates)) {
    if (v === undefined || v === null || v === '') {
      params.delete(k);
    } else {
      params.set(k, v);
    }
  }
  const nextObj: Record<string, string> = {};
  params.forEach((v, k) => {
    nextObj[k] = v;
  });
  navigateTo(tab, nextObj, replace);
}

export function getSearchParam(key: string): string | null {
  if (typeof window === 'undefined' || isTestHarnessPath()) return null;
  return new URLSearchParams(window.location.search).get(key);
}

export function useRouteState(): { tab: TabKey; search: string } {
  const [route, setRoute] = useState<{ tab: TabKey; search: string }>(() => {
    if (typeof window === 'undefined') return { tab: 'overview', search: '' };
    const parsed = parseLocation(window.location.pathname, window.location.search);
    return { tab: parsed.tab, search: window.location.search };
  });

  useEffect(() => {
    const sync = () => {
      const parsed = parseLocation(window.location.pathname, window.location.search);
      setRoute({ tab: parsed.tab, search: window.location.search });
    };
    window.addEventListener('popstate', sync);
    window.addEventListener(ROUTE_EVENT, sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener(ROUTE_EVENT, sync);
    };
  }, []);

  return route;
}
