import { t, type Locale } from './i18n';

export async function apiRequest<T = unknown>(
  path: string,
  options?: { method?: string; body?: unknown; signal?: AbortSignal },
): Promise<T> {
  const res = await fetch(path, {
    method: options?.method ?? 'GET',
    headers: options?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    credentials: 'include',
    signal: options?.signal,
  });

  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // Non-JSON response
  }

  if (!res.ok) {
    const errObj = json.error as { message?: string; code?: string } | undefined;
    throw new Error(errObj?.message ?? `Request failed (${res.status})`);
  }
  return json as T;
}

export function formatUsd(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return '—';
  return `$${(cents / 100).toFixed(2)}`;
}

export function formatBytes(bytes: number | null | undefined, locale: Locale = 'en'): string {
  if (bytes === null || bytes === undefined) return t(locale, 'unavailable');
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(Math.abs(bytes)) / Math.log(1024)));
  const val = bytes / Math.pow(1024, idx);
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatRelativeTime(iso: string | null | undefined, locale: Locale = 'en'): string {
  if (!iso) return '—';
  const diffSec = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (diffSec < 60) return t(locale, 'relSecondsAgo', { n: Math.max(0, diffSec) });
  if (diffSec < 3600) return t(locale, 'relMinutesAgo', { n: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t(locale, 'relHoursAgo', { n: Math.floor(diffSec / 3600) });
  return t(locale, 'relDaysAgo', { n: Math.floor(diffSec / 86400) });
}
