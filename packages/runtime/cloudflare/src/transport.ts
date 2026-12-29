import {
  AppError,
  type AccountTransport,
  type ProxyConfig,
  type TransportRequest,
  type TransportResponse,
} from '@fly-monitor/shared';
import { assertSafeExternalUrl, assertSafeIpAddress } from '@fly-monitor/security';

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);
const DEFAULT_DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query';
const TRUSTED_FIRST_PARTY_HOSTS = new Set([
  'api.machines.dev',
  'api.fly.io',
  'fly.io',
  'registry.fly.io',
  'api.sprites.dev',
  'api.telegram.org',
]);

export type CloudflareDnsResolver = (hostname: string, signal?: AbortSignal) => Promise<string[]>;

export interface CloudflareAccountTransportOptions {
  dnsResolver?: CloudflareDnsResolver;
  dohEndpoint?: string;
}

interface DohJsonResponse {
  Status?: number;
  Answer?: Array<{ type?: number; data?: string }>;
}

function isIpLiteral(hostname: string): boolean {
  const clean = hostname.trim().replace(/^\[|\]$/g, '');
  if (clean.includes(':')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(clean)) return true;
  if (/^(0x[0-9a-f]+|\d+)$/i.test(clean)) return true;
  return false;
}

async function queryDohRecord(
  endpoint: string,
  hostname: string,
  recordType: 'A' | 'AAAA',
  signal?: AbortSignal,
): Promise<string[]> {
  const url = `${endpoint}?name=${encodeURIComponent(hostname)}&type=${recordType}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/dns-json' },
    signal,
    redirect: 'manual',
  });
  if (!res.ok) {
    throw new AppError('UPSTREAM_ERROR', `DNS-over-HTTPS query failed with status ${res.status}`, 502);
  }
  const data = (await res.json()) as DohJsonResponse;
  const expectedType = recordType === 'A' ? 1 : 28;
  const ips: string[] = [];
  for (const ans of data.Answer ?? []) {
    if (ans.type === expectedType && typeof ans.data === 'string' && ans.data.trim()) {
      ips.push(ans.data.trim());
    }
  }
  return ips;
}

function createDohResolver(endpoint: string): CloudflareDnsResolver {
  return async (hostname: string, signal?: AbortSignal): Promise<string[]> => {
    const [v4, v6] = await Promise.all([
      queryDohRecord(endpoint, hostname, 'A', signal),
      queryDohRecord(endpoint, hostname, 'AAAA', signal),
    ]);
    return [...v4, ...v6];
  };
}

function stripHeaders(
  headers: Record<string, string> | undefined,
  names: Set<string>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!names.has(k.toLowerCase())) {
      next[k] = v;
    }
  }
  return next;
}

const DOH_CACHE_TTL_MS = 30_000;
const DOH_CACHE_MAX_ENTRIES = 64;
// Restrict first-hop DoH caching strictly to well-known public container registries;
// arbitrary user-supplied hosts always run fresh DoH validation on every request.
const DOH_CACHEABLE_REGISTRY_HOSTS = new Set([
  'registry-1.docker.io',
  'auth.docker.io',
  'hub.docker.com',
  'docker.io',
  'index.docker.io',
  'ghcr.io',
  'gcr.io',
  'quay.io',
  'registry.k8s.io',
]);

export class CloudflareAccountTransport implements AccountTransport {
  readonly supportedProtocols = ['direct'] as const;
  private readonly dnsResolver: CloudflareDnsResolver;
  private readonly hasCustomDnsResolver: boolean;
  private readonly dohCache = new Map<string, { ips: string[]; expiresAt: number }>();

  constructor(opts: CloudflareAccountTransportOptions = {}) {
    this.hasCustomDnsResolver = Boolean(opts.dnsResolver);
    this.dnsResolver = opts.dnsResolver ?? createDohResolver(opts.dohEndpoint ?? DEFAULT_DOH_ENDPOINT);
  }

  private getCachedSafeHostIps(hostname: string): string[] | null {
    const key = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase();
    const entry = this.dohCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.dohCache.delete(key);
      return null;
    }
    return entry.ips;
  }

  private cacheSafeHostIps(hostname: string, ips: string[]): void {
    const key = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase();
    if (this.dohCache.size >= DOH_CACHE_MAX_ENTRIES) {
      const oldestKey = this.dohCache.keys().next().value;
      if (oldestKey !== undefined) this.dohCache.delete(oldestKey);
    }
    this.dohCache.set(key, { ips, expiresAt: Date.now() + DOH_CACHE_TTL_MS });
  }

  private shouldSkipDohForTrustedHost(parsed: URL): boolean {
    if (this.hasCustomDnsResolver) return false;
    if (parsed.protocol !== 'https:') return false;
    if (parsed.port && parsed.port !== '443') return false;
    return TRUSTED_FIRST_PARTY_HOSTS.has(parsed.hostname.trim().toLowerCase());
  }

  private async resolveAndAssertSafeHost(hostname: string, signal?: AbortSignal, allowCache = true): Promise<void> {
    const clean = hostname.trim().replace(/^\[|\]$/g, '');
    if (isIpLiteral(clean)) {
      assertSafeIpAddress(clean, 'external');
      return;
    }

    if (allowCache) {
      const cached = this.getCachedSafeHostIps(clean);
      if (cached) {
        return;
      }
    }

    let ips: string[];
    try {
      ips = await this.dnsResolver(clean, signal);
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof Error && err.name === 'AbortError') throw err;
      throw new AppError(
        'UPSTREAM_ERROR',
        `DNS resolution failed for ${clean}: ${err instanceof Error ? err.message : String(err)}`,
        502,
      );
    }

    if (!Array.isArray(ips) || ips.length === 0) {
      throw new AppError('UPSTREAM_ERROR', `DNS resolution returned no addresses for ${clean}`, 502);
    }

    for (const ip of ips) {
      assertSafeIpAddress(ip, 'external');
    }
    this.cacheSafeHostIps(clean, ips);
  }

  async request(req: TransportRequest): Promise<TransportResponse> {
    let currentParsed = assertSafeExternalUrl(req.url);

    // Explicitly block unsupported proxies — NEVER silently fall back to direct!
    if (req.proxy && req.proxy.protocol !== 'direct') {
      throw new AppError(
        'PROXY_UNSUPPORTED',
        `Proxy protocol "${req.proxy.protocol}" is Docker Only and cannot be used in Cloudflare Workers. Switch account transport to Direct or deploy via Docker Standalone.`,
        400,
      );
    }

    const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = req.maxResponseBytes ?? DEFAULT_MAX_BYTES;
    const controller = new AbortController();
    let timedOut = false;
    const started = Date.now();
    const deadline = started + timeoutMs;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (req.signal) {
      if (req.signal.aborted) {
        controller.abort();
      } else {
        req.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let currentUrl = currentParsed.toString();
    let currentMethod = req.method ?? 'GET';
    let currentHeaders = req.headers ? { ...req.headers } : undefined;
    let currentBody: BodyInit | undefined = req.body as BodyInit | undefined;

    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (Date.now() >= deadline) {
          timedOut = true;
          throw new AppError('UPSTREAM_TIMEOUT', `Cloudflare fetch timed out after ${timeoutMs}ms`, 504);
        }

        const skipDoh = this.shouldSkipDohForTrustedHost(currentParsed);
        const normalizedHost = currentParsed.hostname.trim().replace(/^\[|\]$/g, '').toLowerCase();
        const allowDohCache = hop === 0 && DOH_CACHEABLE_REGISTRY_HOSTS.has(normalizedHost);
        const dohCached =
          allowDohCache &&
          !skipDoh &&
          !isIpLiteral(currentParsed.hostname) &&
          Boolean(this.getCachedSafeHostIps(currentParsed.hostname));
        // Built-in Fly.io API origins, IP literals, and cached allowlisted registry hosts bypass redundant DoH queries (1 subrequest);
        // arbitrary hosts and redirect hops always run fresh A + AAAA DoH + fetch (3 subrequests).
        req.reserveSubrequests?.(skipDoh || dohCached || isIpLiteral(currentParsed.hostname) ? 1 : 3);
        if (!skipDoh) {
          await this.resolveAndAssertSafeHost(currentParsed.hostname, controller.signal, allowDohCache);
        }

        if (Date.now() >= deadline) {
          timedOut = true;
          throw new AppError('UPSTREAM_TIMEOUT', `Cloudflare fetch timed out after ${timeoutMs}ms`, 504);
        }

        const response = await fetch(currentUrl, {
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody,
          signal: controller.signal,
          redirect: 'manual',
        });

        const location = response.headers.get('location');
        if (REDIRECT_STATUSES.has(response.status) && location) {
          // Cancel unread redirect body before following next hop
          await response.body?.cancel().catch(() => {});
          if (hop === MAX_REDIRECTS) {
            throw new AppError('UPSTREAM_ERROR', `Too many redirects (exceeded ${MAX_REDIRECTS})`, 502);
          }

          let nextUrl: string;
          try {
            nextUrl = new URL(location, currentUrl).toString();
          } catch {
            throw new AppError('UPSTREAM_ERROR', 'Upstream returned invalid redirect location', 502);
          }

          const nextParsed = assertSafeExternalUrl(nextUrl);
          if (nextParsed.origin !== currentParsed.origin) {
            currentHeaders = stripHeaders(currentHeaders, SENSITIVE_REDIRECT_HEADERS);
          }
          if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) && currentMethod.toUpperCase() === 'POST')
          ) {
            currentMethod = 'GET';
            currentBody = undefined;
            currentHeaders = stripHeaders(currentHeaders, new Set(['content-length', 'content-type']));
          }
          currentParsed = nextParsed;
          currentUrl = nextParsed.toString();
          continue;
        }

        const bodyText = await this.readBoundedResponse(response, maxBytes);
        const headers: Record<string, string> = {};
        response.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });

        return {
          status: response.status,
          statusText: response.statusText,
          headers,
          bodyText,
          latencyMs: Date.now() - started,
        };
      }

      throw new AppError('UPSTREAM_ERROR', `Too many redirects (exceeded ${MAX_REDIRECTS})`, 502);
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        if (timedOut) {
          throw new AppError('UPSTREAM_TIMEOUT', `Cloudflare fetch timed out after ${timeoutMs}ms`, 504);
        }
        throw new AppError('UPSTREAM_ERROR', 'Cloudflare fetch aborted by caller', 499);
      }
      throw new AppError(
        'UPSTREAM_ERROR',
        `Cloudflare fetch failed: ${err instanceof Error ? err.message : String(err)}`,
        502,
      );
    } finally {
      clearTimeout(timer);
      if (req.signal) {
        req.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  private async readBoundedResponse(response: Response, maxBytes: number): Promise<string> {
    if (!response.body) return '';
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let out = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new AppError('BUDGET_EXCEEDED', `Upstream response exceeded ${maxBytes} bytes limit`, 502);
        }
        out += decoder.decode(value, { stream: true });
      }
      out += decoder.decode();
      return out;
    } finally {
      reader.releaseLock();
    }
  }

  async testProxy(proxy: ProxyConfig): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    if (proxy.protocol !== 'direct') {
      return {
        ok: false,
        latencyMs: 0,
        error: `Proxy protocol "${proxy.protocol}" is Docker Only (unsupported on Cloudflare Workers)`,
      };
    }
    const started = Date.now();
    try {
      const res = await this.request({
        url: 'https://api.machines.dev/v1/platform/regions',
        method: 'GET',
        timeoutMs: 8_000,
        maxResponseBytes: 128 * 1024,
      });
      return { ok: res.status > 0 && res.status < 500, latencyMs: res.latencyMs };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
