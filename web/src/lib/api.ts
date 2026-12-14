import { t, type Locale } from './i18n';

const MAX_CACHE_ENTRIES = 80;
const DEFAULT_CACHE_MAX_AGE_MS = 120_000;
const responseCache = new Map<string, { data: unknown; storedAt: number }>();
const inFlightGets = new Map<string, Promise<unknown>>();

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

let unauthorizedHandler: (() => void) | null = null;
let lastUnauthorizedAt = 0;

export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

function notifyUnauthorized(path: string): void {
  if (path.startsWith('/api/v1/auth/')) return;
  clearApiCache();
  const now = Date.now();
  if (now - lastUnauthorizedAt < 600) return;
  lastUnauthorizedAt = now;
  unauthorizedHandler?.();
}

export function getCachedResponse<T>(path: string, maxAgeMs = DEFAULT_CACHE_MAX_AGE_MS): T | null {
  const entry = responseCache.get(path);
  if (!entry) return null;
  if (Date.now() - entry.storedAt > maxAgeMs) {
    responseCache.delete(path);
    return null;
  }
  return entry.data as T;
}

export function setCachedResponse<T>(path: string, data: T): void {
  if (responseCache.size >= MAX_CACHE_ENTRIES && !responseCache.has(path)) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey !== undefined) responseCache.delete(oldestKey);
  }
  responseCache.set(path, { data, storedAt: Date.now() });
}

export function clearApiCache(prefix?: string): void {
  if (!prefix) {
    responseCache.clear();
    return;
  }
  for (const key of responseCache.keys()) {
    if (key.startsWith(prefix)) responseCache.delete(key);
  }
}

export async function apiRequest<T = unknown>(
  path: string,
  options?: { method?: string; body?: unknown; signal?: AbortSignal; skipCache?: boolean },
): Promise<T> {
  const method = (options?.method ?? 'GET').toUpperCase();
  const isGet = method === 'GET';

  if (isGet && !options?.signal && !options?.skipCache) {
    const existing = inFlightGets.get(path);
    if (existing) return existing as Promise<T>;
  }

  const exec = (async () => {
    const res = await fetch(path, {
      method,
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
      if (res.status === 401) {
        notifyUnauthorized(path);
      }
      const errObj = json.error as { message?: string; code?: string } | undefined;
      throw new ApiError(errObj?.message ?? `Request failed (${res.status})`, res.status, errObj?.code);
    }

    if (isGet && !options?.skipCache) {
      setCachedResponse(path, json);
    } else if (!isGet) {
      clearApiCache();
    }

    return json as T;
  })();

  if (isGet && !options?.signal && !options?.skipCache) {
    inFlightGets.set(path, exec);
    const cleanup = () => {
      inFlightGets.delete(path);
    };
    exec.then(cleanup, cleanup);
  }

  return exec;
}

export async function apiUploadPart(
  path: string,
  chunk: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Blob([chunk.slice()]),
    credentials: 'include',
    signal,
  });

  if (!res.ok) {
    if (res.status === 401) {
      notifyUnauthorized(path);
    }
    const text = await res.text();
    let message = `Upload failed (${res.status})`;
    let code: string | undefined;
    try {
      const json = text ? (JSON.parse(text) as { error?: { message?: string; code?: string } }) : {};
      if (json.error?.message) message = json.error.message;
      code = json.error?.code;
    } catch {
      // Ignore parse error
    }
    throw new ApiError(message, res.status, code);
  }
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
