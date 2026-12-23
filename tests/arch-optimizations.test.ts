import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudflareAccountTransport } from '../packages/runtime/cloudflare/src/index.js';
import {
  apiRequest,
  clearApiCache,
  getCachedResponse,
  subscribeApiCacheKey,
} from '../web/src/lib/api.js';

describe('Architecture & frontend optimizations regression tests', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearApiCache();
  });

  it('caches validated DoH host resolutions in CloudflareAccountTransport and reduces subrequest cost', async () => {
    const dnsResolver = vi.fn(async () => ['93.184.216.34']);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const transport = new CloudflareAccountTransport({ dnsResolver });
    const reserved: number[] = [];

    await transport.request({
      url: 'https://registry-1.docker.io/v2/',
      reserveSubrequests: (n) => reserved.push(n),
    });
    await transport.request({
      url: 'https://registry-1.docker.io/v2/library/nginx/manifests/latest',
      reserveSubrequests: (n) => reserved.push(n),
    });

    expect(dnsResolver).toHaveBeenCalledTimes(1);
    expect(reserved).toEqual([3, 1]);
  });

  it('never caches DoH results for non-allowlisted arbitrary hosts (blocks subsequent rebinding to private IPs)', async () => {
    const dnsResolver = vi
      .fn<() => Promise<string[]>>()
      .mockResolvedValueOnce(['93.184.216.34'])
      .mockResolvedValueOnce(['169.254.169.254']);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const transport = new CloudflareAccountTransport({ dnsResolver });
    const reserved: number[] = [];

    await transport.request({
      url: 'https://custom-host.example.com/hook',
      reserveSubrequests: (n) => reserved.push(n),
    });

    await expect(
      transport.request({
        url: 'https://custom-host.example.com/hook',
        reserveSubrequests: (n) => reserved.push(n),
      }),
    ).rejects.toThrow();

    expect(dnsResolver).toHaveBeenCalledTimes(2);
    expect(reserved).toEqual([3, 3]);
  });

  it('deduplicates concurrent GET requests even when callers pass distinct AbortSignals', async () => {
    let resolveFetch!: (res: Response) => void;
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const c1 = new AbortController();
    const c2 = new AbortController();

    const p1 = apiRequest<{ ok: boolean }>('/api/v1/overview', { signal: c1.signal });
    const p2 = apiRequest<{ ok: boolean }>('/api/v1/overview', { signal: c2.signal });

    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Aborting one caller rejects only that caller without aborting the shared fetch
    c1.abort();
    await expect(p1).rejects.toThrow();
    expect(capturedSignal?.aborted).toBe(false);

    // Second caller still resolves with the shared response
    resolveFetch(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await expect(p2).resolves.toEqual({ ok: true });
    expect(getCachedResponse('/api/v1/overview')).toEqual({ ok: true });
  });

  it('aborts the underlying GET fetch only when all subscribers abort', async () => {
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const c1 = new AbortController();
    const c2 = new AbortController();

    const p1 = apiRequest('/api/v1/apps?q=', { signal: c1.signal });
    const p2 = apiRequest('/api/v1/apps?q=', { signal: c2.signal });

    c1.abort();
    await expect(p1).rejects.toThrow();
    expect(capturedSignal?.aborted).toBe(false);

    c2.abort();
    await expect(p2).rejects.toThrow();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('notifies cache key subscribers on write and clear', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ jobs: { running: 2 } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const listener = vi.fn();
    const unsub = subscribeApiCacheKey('/api/v1/overview', listener);

    await apiRequest('/api/v1/overview');
    expect(listener).toHaveBeenCalledTimes(1);

    clearApiCache();
    expect(listener).toHaveBeenCalledTimes(2);

    unsub();
    await apiRequest('/api/v1/overview');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('does not reuse stale in-flight GETs or backfill cache after a mutation clears cache epoch', async () => {
    let resolveStaleGet!: (res: Response) => void;
    let callIdx = 0;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise<Response>((resolve) => {
          resolveStaleGet = resolve;
        });
      }
      if (init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ created: true }), { status: 201 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ items: ['fresh'] }), { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const staleGet = apiRequest<{ items: string[] }>('/api/v1/apps?q=');
    await apiRequest('/api/v1/apps', { method: 'POST', body: { appName: 'fresh' } });

    // New GET after mutation must trigger a fresh fetch instead of joining the pre-mutation GET
    const freshResult = await apiRequest<{ items: string[] }>('/api/v1/apps?q=');
    expect(freshResult).toEqual({ items: ['fresh'] });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // When the pre-mutation GET finally resolves, it must not overwrite the fresh cache entry
    resolveStaleGet(new Response(JSON.stringify({ items: ['stale'] }), { status: 200 }));
    await staleGet;
    expect(getCachedResponse('/api/v1/apps?q=')).toEqual({ items: ['fresh'] });
  });
});
