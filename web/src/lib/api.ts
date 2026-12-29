import { t, type Locale } from './i18n';

interface InFlightEntry {
  controller: AbortController;
  promise: Promise<unknown>;
  subscribers: number;
  epoch: number;
}

const MAX_CACHE_ENTRIES = 80;
const DEFAULT_CACHE_MAX_AGE_MS = 120_000;
const responseCache = new Map<string, { data: unknown; storedAt: number }>();
const inFlightGets = new Map<string, InFlightEntry>();
const cacheKeyListeners = new Map<string, Set<() => void>>();
let cacheEpoch = 0;

function notifyCacheKey(path: string): void {
  const listeners = cacheKeyListeners.get(path);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

function notifyAllCacheListeners(prefix?: string): void {
  for (const [key, listeners] of cacheKeyListeners.entries()) {
    if (prefix && !key.startsWith(prefix)) continue;
    for (const listener of listeners) {
      listener();
    }
  }
}

export function subscribeApiCacheKey(path: string, listener: () => void): () => void {
  let set = cacheKeyListeners.get(path);
  if (!set) {
    set = new Set();
    cacheKeyListeners.set(path, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      cacheKeyListeners.delete(path);
    }
  };
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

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
    if (oldestKey !== undefined) {
      responseCache.delete(oldestKey);
      notifyCacheKey(oldestKey);
    }
  }
  responseCache.set(path, { data, storedAt: Date.now() });
  notifyCacheKey(path);
}

export function buildApiUrl(
  basePath: string,
  params?: Record<string, string | number | boolean | null | undefined>,
): string {
  if (!params) return basePath;
  const entries = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return basePath;
  const qs = new URLSearchParams();
  for (const [key, value] of entries) {
    qs.set(key, String(value));
  }
  return `${basePath}?${qs.toString()}`;
}

function matchesCachePrefix(key: string, prefix: string): boolean {
  return key === prefix || key.startsWith(`${prefix}?`) || key.startsWith(`${prefix}/`);
}

export function clearApiCache(prefix?: string): void {
  cacheEpoch += 1;
  if (!prefix) {
    responseCache.clear();
    inFlightGets.clear();
    notifyAllCacheListeners();
    return;
  }
  for (const key of responseCache.keys()) {
    if (matchesCachePrefix(key, prefix)) responseCache.delete(key);
  }
  for (const key of inFlightGets.keys()) {
    if (matchesCachePrefix(key, prefix)) inFlightGets.delete(key);
  }
  notifyAllCacheListeners(prefix);
}

async function performFetch<T>(
  path: string,
  method: string,
  options?: {
    body?: unknown;
    signal?: AbortSignal;
    skipCache?: boolean;
    expectedEpoch?: number;
    invalidate?: string[] | 'all' | 'none';
  },
): Promise<T> {
  const isGet = method === 'GET';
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
    if (options?.expectedEpoch === undefined || options.expectedEpoch === cacheEpoch) {
      setCachedResponse(path, json);
    }
  } else if (!isGet) {
    const mode = options?.invalidate ?? 'all';
    if (mode === 'all') {
      clearApiCache();
    } else if (Array.isArray(mode)) {
      for (const prefix of mode) {
        clearApiCache(prefix);
      }
    }
  }

  return json as T;
}

export async function apiRequest<T = unknown>(
  path: string,
  options?: {
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
    skipCache?: boolean;
    invalidate?: string[] | 'all' | 'none';
  },
): Promise<T> {
  const method = (options?.method ?? 'GET').toUpperCase();
  const isGet = method === 'GET';

  if (options?.signal?.aborted) {
    throw createAbortError();
  }

  if (!isGet || options?.skipCache) {
    return performFetch<T>(path, method, options);
  }

  // Reference-counted in-flight GET deduplication scoped by cacheEpoch.
  const requestEpoch = cacheEpoch;
  let entry = inFlightGets.get(path);
  if (entry && entry.epoch !== requestEpoch) {
    entry = undefined;
  }
  if (!entry) {
    const controller = new AbortController();
    const promise = performFetch<T>(path, method, {
      body: options?.body,
      signal: controller.signal,
      skipCache: false,
      expectedEpoch: requestEpoch,
    }).finally(() => {
      if (inFlightGets.get(path) === entry) {
        inFlightGets.delete(path);
      }
    });
    entry = { controller, promise, subscribers: 0, epoch: requestEpoch };
    inFlightGets.set(path, entry);
  }

  entry.subscribers += 1;
  const activeEntry = entry;
  const callerSignal = options?.signal;

  if (!callerSignal) {
    try {
      return (await activeEntry.promise) as T;
    } finally {
      activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1);
    }
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const releaseSubscriber = (shouldAbortShared: boolean) => {
      if (settled) return;
      settled = true;
      callerSignal.removeEventListener('abort', onAbort);
      activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1);
      if (shouldAbortShared && activeEntry.subscribers === 0) {
        if (inFlightGets.get(path) === activeEntry) {
          inFlightGets.delete(path);
        }
        activeEntry.controller.abort();
      }
    };

    const onAbort = () => {
      releaseSubscriber(true);
      reject(createAbortError());
    };

    callerSignal.addEventListener('abort', onAbort, { once: true });
    if (callerSignal.aborted) {
      onAbort();
      return;
    }

    activeEntry.promise.then(
      (value) => {
        if (settled) return;
        releaseSubscriber(false);
        resolve(value as T);
      },
      (err) => {
        if (settled) return;
        releaseSubscriber(false);
        reject(err);
      },
    );
  });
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

export const APPS_LIST_PAGE_SIZE = 100;
export const APPS_LIST_FIRST_PAGE_URL = buildApiUrl('/api/v1/apps', { pageSize: APPS_LIST_PAGE_SIZE });

export function getCachedAppsList<T>(): T[] {
  return getCachedResponse<{ items: T[] }>(APPS_LIST_FIRST_PAGE_URL)?.items ?? [];
}

export async function fetchAllApps<T extends { id?: string; app_name?: string; account_id?: string }>(
  options?: { signal?: AbortSignal; maxPages?: number },
): Promise<{ items: T[]; total: number; truncated: boolean }> {
  const maxPages = Math.max(1, options?.maxPages ?? 20);
  const first = await apiRequest<{ items?: T[]; total?: number }>(APPS_LIST_FIRST_PAGE_URL, {
    signal: options?.signal,
  });
  const firstItems = first.items ?? [];
  const total = typeof first.total === 'number' ? first.total : firstItems.length;
  if (total <= firstItems.length) {
    return { items: firstItems, total, truncated: false };
  }

  const totalPages = Math.ceil(total / APPS_LIST_PAGE_SIZE);
  const limitPages = Math.min(totalPages, maxPages);
  const merged = [...firstItems];
  for (let p = 2; p <= limitPages; p += 4) {
    const batch: number[] = [];
    for (let k = p; k < p + 4 && k <= limitPages; k++) {
      batch.push(k);
    }
    const results = await Promise.all(
      batch.map((page) =>
        apiRequest<{ items?: T[] }>(
          buildApiUrl('/api/v1/apps', { page, pageSize: APPS_LIST_PAGE_SIZE }),
          { signal: options?.signal },
        ),
      ),
    );
    for (const r of results) {
      merged.push(...(r.items ?? []));
    }
  }

  const seen = new Set<string>();
  const deduped: T[] = [];
  for (const item of merged) {
    const key = item.id ?? `${item.account_id ?? ''}:${item.app_name ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return {
    items: deduped,
    total,
    truncated: totalPages > limitPages || deduped.length < total,
  };
}
