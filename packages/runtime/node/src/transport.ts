import * as dns from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import {
  AppError,
  type AccountTransport,
  type ProxyConfig,
  type TransportRequest,
  type TransportResponse,
} from '@fly-monitor/shared';
import { assertSafeExternalUrl, assertSafeIpAddress, assertSafeProxyHost } from '@fly-monitor/security';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);
const DNS_CACHE_TTL_MS = 30_000;
const DNS_CACHE_MAX_ENTRIES = 64;
const DNS_CACHEABLE_HOSTS = new Set([
  'api.machines.dev',
  'api.fly.io',
  'fly.io',
  'registry.fly.io',
  'api.sprites.dev',
  'api.telegram.org',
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

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family: number }>>;

export interface NodeAccountTransportOptions {
  dnsLookup?: DnsLookupFn;
}

export function createPinnedLookup(resolvedTargets: ResolvedAddress[]): net.LookupFunction {
  return ((
    _hostname: string,
    options:
      | dns.LookupOptions
      | number
      | ((err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void),
    callback?: (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number,
    ) => void,
  ) => {
    const cb = typeof options === 'function' ? options : callback!;
    const opts: dns.LookupOptions =
      typeof options === 'number'
        ? { family: options }
        : typeof options === 'object' && options !== null
          ? options
          : {};
    const requestedFamily = opts.family === 4 || opts.family === 6 ? opts.family : undefined;
    const matching = requestedFamily
      ? resolvedTargets.filter((t) => t.family === requestedFamily)
      : resolvedTargets;
    const candidates = matching.length > 0 ? matching : resolvedTargets;

    if (opts.all) {
      cb(
        null,
        candidates.map((t) => ({ address: t.address, family: t.family })),
      );
      return;
    }

    const selected = candidates[0]!;
    cb(null, selected.address, selected.family);
  }) as unknown as net.LookupFunction;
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

function readBoundedStream(
  res: http.IncomingMessage,
  maxBytes: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    res.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        res.destroy();
        reject(new AppError('BUDGET_EXCEEDED', `Upstream response exceeded ${maxBytes} bytes limit`, 502));
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });
}

export function connectHttpTunnel(
  proxy: ProxyConfig,
  resolvedProxy: ResolvedAddress,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AppError('UPSTREAM_ERROR', 'Proxy CONNECT aborted by caller', 499));
      return;
    }

    const proxyHost = proxy.host!;
    const proxyPort = proxy.port!;
    const connectHeaders: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    };
    if (proxy.username) {
      const auth = Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64');
      connectHeaders['Proxy-Authorization'] = `Basic ${auth}`;
    }

    let settled = false;
    const reqOptions: https.RequestOptions = {
      host: resolvedProxy.address,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: connectHeaders,
      timeout: timeoutMs,
      ...(proxy.protocol === 'https' ? { servername: proxyHost } : {}),
    };
    const req = proxy.protocol === 'https' ? https.request(reqOptions) : http.request(reqOptions);

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err: AppError) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.destroy();
      reject(err);
    };

    const onAbort = () => {
      fail(new AppError('UPSTREAM_ERROR', 'Proxy CONNECT aborted by caller', 499));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('connect', (res, socket) => {
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(new AppError('UPSTREAM_ERROR', `Proxy CONNECT rejected with status ${res.statusCode}`, 502));
        return;
      }
      settled = true;
      cleanup();
      resolve(socket);
    });
    req.on('timeout', () => {
      fail(new AppError('UPSTREAM_TIMEOUT', 'Proxy CONNECT timed out', 504));
    });
    req.on('error', (err) => {
      fail(new AppError('UPSTREAM_ERROR', `Proxy connection failed: ${err.message}`, 502));
    });
    req.end();
  });
}

export function connectSocks5Tunnel(
  proxy: ProxyConfig,
  resolvedProxy: ResolvedAddress,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AppError('UPSTREAM_ERROR', 'SOCKS5 proxy connection aborted by caller', 499));
      return;
    }
    if (Buffer.byteLength(targetHost, 'utf8') > 255) {
      reject(new AppError('BAD_REQUEST', 'SOCKS5 target hostname exceeds 255 bytes limit', 400));
      return;
    }
    if (
      proxy.username &&
      (Buffer.byteLength(proxy.username, 'utf8') > 255 ||
        Buffer.byteLength(proxy.password ?? '', 'utf8') > 255)
    ) {
      reject(new AppError('BAD_REQUEST', 'SOCKS5 credentials exceed 255 bytes limit', 400));
      return;
    }

    const socket = net.connect({
      host: resolvedProxy.address,
      port: proxy.port!,
      family: resolvedProxy.family,
    });
    socket.setTimeout(timeoutMs);

    let stage: 'greeting' | 'auth' | 'connect' = 'greeting';
    let settled = false;
    let buffer: Buffer = Buffer.alloc(0);
    const hasAuth = Boolean(proxy.username);

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (msg: string, code: 'UPSTREAM_ERROR' | 'UPSTREAM_TIMEOUT' | 'BAD_REQUEST' = 'UPSTREAM_ERROR', status = 502) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.removeAllListeners();
      socket.destroy();
      reject(new AppError(code, msg, status));
    };

    const onAbort = () => {
      fail('SOCKS5 proxy connection aborted by caller', 'UPSTREAM_ERROR', 499);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    socket.on('timeout', () => fail('SOCKS5 proxy timed out', 'UPSTREAM_TIMEOUT', 504));
    socket.on('error', (err) => fail(`SOCKS5 proxy error: ${err.message}`));

    socket.on('connect', () => {
      const methods = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
      socket.write(methods);
    });

    const sendConnect = () => {
      stage = 'connect';
      const hostBuf = Buffer.from(targetHost, 'utf8');
      const req = Buffer.alloc(7 + hostBuf.length);
      req[0] = 0x05; // VER
      req[1] = 0x01; // CMD CONNECT
      req[2] = 0x00; // RSV
      req[3] = 0x03; // ATYP DOMAIN
      req[4] = hostBuf.length;
      hostBuf.copy(req, 5);
      req.writeUInt16BE(targetPort, 5 + hostBuf.length);
      socket.write(req);
    };

    socket.on('data', (chunk: Buffer) => {
      if (settled) return;
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

      while (!settled) {
        if (stage === 'greeting') {
          if (buffer.length < 2) return;
          const ver = buffer[0];
          const chosen = buffer[1];
          buffer = buffer.subarray(2);
          if (ver !== 0x05) return fail('Invalid SOCKS5 greeting response');
          if (chosen === 0x00) {
            sendConnect();
          } else if (chosen === 0x02 && hasAuth) {
            stage = 'auth';
            const u = Buffer.from(proxy.username ?? '', 'utf8');
            const p = Buffer.from(proxy.password ?? '', 'utf8');
            const buf = Buffer.alloc(3 + u.length + p.length);
            buf[0] = 0x01;
            buf[1] = u.length;
            u.copy(buf, 2);
            buf[2 + u.length] = p.length;
            p.copy(buf, 3 + u.length);
            socket.write(buf);
          } else {
            return fail('SOCKS5 proxy rejected authentication methods');
          }
          continue;
        }

        if (stage === 'auth') {
          if (buffer.length < 2) return;
          const status = buffer[1];
          buffer = buffer.subarray(2);
          if (status !== 0x00) return fail('SOCKS5 authentication failed');
          sendConnect();
          continue;
        }

        if (stage === 'connect') {
          if (buffer.length < 4) return;
          const ver = buffer[0];
          const rep = buffer[1];
          const atyp = buffer[3];
          if (ver !== 0x05 || rep !== 0x00) {
            return fail(`SOCKS5 CONNECT failed with code ${rep ?? 'unknown'}`);
          }

          let expectedLen: number;
          if (atyp === 0x01) {
            expectedLen = 10; // VER(1)+REP(1)+RSV(1)+ATYP(1)+IPv4(4)+PORT(2)
          } else if (atyp === 0x03) {
            if (buffer.length < 5) return;
            expectedLen = 7 + buffer[4]!; // VER(1)+REP(1)+RSV(1)+ATYP(1)+LEN(1)+DOMAIN(N)+PORT(2)
          } else if (atyp === 0x04) {
            expectedLen = 22; // VER(1)+REP(1)+RSV(1)+ATYP(1)+IPv6(16)+PORT(2)
          } else {
            return fail(`Invalid SOCKS5 CONNECT address type: ${atyp}`);
          }

          if (buffer.length < expectedLen) return;
          const extra = buffer.length > expectedLen ? Buffer.from(buffer.subarray(expectedLen)) : null;
          buffer = Buffer.alloc(0);

          settled = true;
          cleanup();
          socket.setTimeout(0);
          socket.pause();
          socket.removeAllListeners('data');
          socket.removeAllListeners('timeout');
          socket.removeAllListeners('error');
          if (extra && extra.length > 0) {
            socket.unshift(extra);
          }
          // Re-arm flowing mode once the next consumer (http.request / tls.connect / caller) attaches a 'data' listener
          const onNextConsumer = (event: string | symbol) => {
            if (event === 'data') {
              socket.removeListener('newListener', onNextConsumer);
              process.nextTick(() => {
                if (!socket.destroyed) socket.resume();
              });
            } else if (event === 'readable') {
              socket.removeListener('newListener', onNextConsumer);
            }
          };
          socket.on('newListener', onNextConsumer);
          resolve(socket);
          return;
        }
      }
    });
  });
}

export class NodeAccountTransport implements AccountTransport {
  readonly supportedProtocols = ['direct', 'http', 'https', 'socks5'] as const;
  private readonly directHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 4 });
  private readonly directHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 4 });
  private readonly dnsLookup: DnsLookupFn;
  private readonly hasCustomDnsLookup: boolean;
  private readonly dnsCache = new Map<string, { addresses: ResolvedAddress[]; expiresAt: number }>();

  constructor(opts: NodeAccountTransportOptions = {}) {
    this.hasCustomDnsLookup = Boolean(opts.dnsLookup);
    this.dnsLookup = opts.dnsLookup ?? ((hostname, options) => dns.promises.lookup(hostname, options));
  }

  private async resolveSafeHost(hostname: string, context: string): Promise<ResolvedAddress[]> {
    const clean = hostname.trim().replace(/^\[|\]$/g, '');
    const ipFamily = net.isIP(clean);
    if (ipFamily === 4 || ipFamily === 6) {
      assertSafeIpAddress(clean, context);
      return [{ address: clean, family: ipFamily }];
    }

    const cacheKey = clean.toLowerCase();
    const canCache = !this.hasCustomDnsLookup && DNS_CACHEABLE_HOSTS.has(cacheKey);
    if (canCache) {
      const cached = this.dnsCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.addresses;
      }
      if (cached) this.dnsCache.delete(cacheKey);
    }

    let records: Array<{ address: string; family: number }>;
    try {
      records = await this.dnsLookup(clean, { all: true, verbatim: true });
    } catch (err) {
      throw new AppError(
        'UPSTREAM_ERROR',
        `DNS resolution failed for ${clean}: ${err instanceof Error ? err.message : String(err)}`,
        502,
      );
    }

    if (!Array.isArray(records) || records.length === 0) {
      throw new AppError('UPSTREAM_ERROR', `DNS resolution returned no addresses for ${clean}`, 502);
    }

    const resolved: ResolvedAddress[] = [];
    for (const rec of records) {
      assertSafeIpAddress(rec.address, context);
      resolved.push({
        address: rec.address,
        family: rec.family === 6 ? 6 : 4,
      });
    }

    if (canCache) {
      if (this.dnsCache.size >= DNS_CACHE_MAX_ENTRIES) {
        const oldestKey = this.dnsCache.keys().next().value;
        if (oldestKey !== undefined) this.dnsCache.delete(oldestKey);
      }
      this.dnsCache.set(cacheKey, { addresses: resolved, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
    }

    return resolved;
  }

  async request(req: TransportRequest): Promise<TransportResponse> {
    let currentParsed = assertSafeExternalUrl(req.url);
    const timeoutMs = req.timeoutMs ?? req.proxy?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = req.maxResponseBytes ?? DEFAULT_MAX_BYTES;
    const started = Date.now();
    const deadline = started + timeoutMs;

    let currentReq: TransportRequest = {
      ...req,
      url: currentParsed.toString(),
      headers: req.headers ? { ...req.headers } : undefined,
    };

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new AppError('UPSTREAM_TIMEOUT', `Request timed out after ${timeoutMs}ms`, 504);
      }
      const response = await this.executeSingleHop(currentParsed, currentReq, remainingMs, maxBytes, started, deadline);
      const location = response.headers.location;
      if (REDIRECT_STATUSES.has(response.status) && location) {
        if (hop === MAX_REDIRECTS) {
          throw new AppError('UPSTREAM_ERROR', `Too many redirects (exceeded ${MAX_REDIRECTS})`, 502);
        }

        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentParsed.toString()).toString();
        } catch {
          throw new AppError('UPSTREAM_ERROR', 'Upstream returned invalid redirect location', 502);
        }

        const nextParsed = assertSafeExternalUrl(nextUrl);
        let nextHeaders = currentReq.headers;
        if (nextParsed.origin !== currentParsed.origin) {
          nextHeaders = stripHeaders(nextHeaders, SENSITIVE_REDIRECT_HEADERS);
        }

        let nextMethod = currentReq.method ?? 'GET';
        let nextBody = currentReq.body;
        if (
          response.status === 303 ||
          ((response.status === 301 || response.status === 302) && nextMethod.toUpperCase() === 'POST')
        ) {
          nextMethod = 'GET';
          nextBody = undefined;
          nextHeaders = stripHeaders(nextHeaders, new Set(['content-length', 'content-type']));
        }

        currentParsed = nextParsed;
        currentReq = {
          ...currentReq,
          url: nextParsed.toString(),
          method: nextMethod,
          headers: nextHeaders,
          body: nextBody,
        };
        continue;
      }

      return response;
    }

    throw new AppError('UPSTREAM_ERROR', `Too many redirects (exceeded ${MAX_REDIRECTS})`, 502);
  }

  private async executeSingleHop(
    parsedUrl: URL,
    req: TransportRequest,
    timeoutMs: number,
    maxBytes: number,
    started: number,
    deadline: number,
  ): Promise<TransportResponse> {
    const proxy = req.proxy;
    if (!proxy || proxy.protocol === 'direct') {
      const resolvedTargets = await this.resolveSafeHost(parsedUrl.hostname, 'external');
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new AppError('UPSTREAM_TIMEOUT', `Request timed out after ${timeoutMs}ms`, 504);
      }
      return this.doDirectRequest(parsedUrl, resolvedTargets, req, remainingMs, maxBytes, started);
    }

    if (!proxy.host || !proxy.port) {
      throw new AppError('BAD_REQUEST', 'Proxy host and port are required', 400);
    }
    assertSafeProxyHost(proxy.host, proxy.port);
    // Validate both proxy host and target host DNS before opening any tunnel
    const [resolvedProxyList] = await Promise.all([
      this.resolveSafeHost(proxy.host, 'proxy'),
      this.resolveSafeHost(parsedUrl.hostname, 'external'),
    ]);
    const resolvedProxy = resolvedProxyList[0]!;

    const connectRemainingMs = deadline - Date.now();
    if (connectRemainingMs <= 0) {
      throw new AppError('UPSTREAM_TIMEOUT', `Proxied request timed out after ${timeoutMs}ms`, 504);
    }

    // Strictly fail if proxy fails — NEVER silently fall back to direct!
    const isHttps = parsedUrl.protocol === 'https:';
    const targetPort = parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80;

    const rawSocket =
      proxy.protocol === 'socks5'
        ? await connectSocks5Tunnel(proxy, resolvedProxy, parsedUrl.hostname, targetPort, connectRemainingMs, req.signal)
        : await connectHttpTunnel(proxy, resolvedProxy, parsedUrl.hostname, targetPort, connectRemainingMs, req.signal);

    let transportSocket: net.Socket = rawSocket;
    let earlyError: Error | null = null;
    const onEarlyError = (err: Error) => {
      earlyError = err;
      if (!transportSocket.destroyed) transportSocket.destroy();
      if (!rawSocket.destroyed) rawSocket.destroy();
    };

    try {
      if (isHttps) {
        transportSocket = tls.connect({ socket: rawSocket, servername: parsedUrl.hostname });
      }
      transportSocket.on('error', onEarlyError);
      if (rawSocket !== transportSocket) {
        rawSocket.on('error', onEarlyError);
      }

      if (req.signal?.aborted) {
        throw new AppError('UPSTREAM_ERROR', 'Proxied request aborted by caller', 499);
      }
      if (earlyError) {
        throw new AppError('UPSTREAM_ERROR', `TLS tunnel setup failed: ${(earlyError as Error).message}`, 502);
      }

      const sendRemainingMs = deadline - Date.now();
      if (sendRemainingMs <= 0) {
        throw new AppError('UPSTREAM_TIMEOUT', `Proxied request timed out after ${timeoutMs}ms`, 504);
      }

      return await this.sendOverSocket(
        parsedUrl,
        req,
        transportSocket,
        rawSocket,
        isHttps,
        sendRemainingMs,
        maxBytes,
        started,
        onEarlyError,
      );
    } catch (err) {
      if (!transportSocket.destroyed) transportSocket.destroy();
      if (!rawSocket.destroyed) rawSocket.destroy();
      throw err;
    } finally {
      transportSocket.removeListener('error', onEarlyError);
      if (rawSocket !== transportSocket) {
        rawSocket.removeListener('error', onEarlyError);
      }
      if (!transportSocket.destroyed) transportSocket.destroy();
      if (!rawSocket.destroyed) rawSocket.destroy();
    }
  }

  private doDirectRequest(
    parsedUrl: URL,
    resolvedTargets: ResolvedAddress[],
    req: TransportRequest,
    timeoutMs: number,
    maxBytes: number,
    started: number,
  ): Promise<TransportResponse> {
    return new Promise((resolve, reject) => {
      const isHttps = parsedUrl.protocol === 'https:';
      const mod = isHttps ? https : http;
      const clientReq = mod.request(
        {
          protocol: parsedUrl.protocol,
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || (isHttps ? 443 : 80),
          path: parsedUrl.pathname + parsedUrl.search,
          method: req.method ?? 'GET',
          headers: req.headers,
          agent: isHttps ? this.directHttpsAgent : this.directHttpAgent,
          timeout: timeoutMs,
          signal: req.signal,
          lookup: createPinnedLookup(resolvedTargets),
          ...(isHttps ? { servername: parsedUrl.hostname } : {}),
        } as https.RequestOptions,
        async (res) => {
          try {
            const bodyText = await readBoundedStream(res, maxBytes);
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === 'string') headers[k.toLowerCase()] = v;
              else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(', ');
            }
            resolve({
              status: res.statusCode ?? 0,
              statusText: res.statusMessage ?? '',
              headers,
              bodyText,
              latencyMs: Date.now() - started,
            });
          } catch (err) {
            reject(err);
          }
        },
      );

      clientReq.on('timeout', () => {
        clientReq.destroy();
        reject(new AppError('UPSTREAM_TIMEOUT', `Request timed out after ${timeoutMs}ms`, 504));
      });
      clientReq.on('error', (err) => {
        reject(new AppError('UPSTREAM_ERROR', `Network request failed: ${err.message}`, 502));
      });

      if (req.body) clientReq.write(req.body);
      clientReq.end();
    });
  }

  private sendOverSocket(
    parsedUrl: URL,
    req: TransportRequest,
    socket: net.Socket,
    rawSocket: net.Socket,
    isHttps: boolean,
    timeoutMs: number,
    maxBytes: number,
    started: number,
    earlyErrorHandler?: (err: Error) => void,
  ): Promise<TransportResponse> {
    return new Promise((resolve, reject) => {
      let settled = false;

      const destroySockets = () => {
        if (!socket.destroyed) socket.destroy();
        if (rawSocket !== socket && !rawSocket.destroyed) rawSocket.destroy();
      };

      const onSocketError = (err: Error) => {
        finishReject(new AppError('UPSTREAM_ERROR', `Proxied socket error: ${err.message}`, 502));
      };

      const cleanupListeners = () => {
        socket.removeListener('error', onSocketError);
        if (rawSocket !== socket) {
          rawSocket.removeListener('error', onSocketError);
        }
      };

      const finishResolve = (res: TransportResponse) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        destroySockets();
        resolve(res);
      };

      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        destroySockets();
        reject(err);
      };

      socket.on('error', onSocketError);
      if (rawSocket !== socket) {
        rawSocket.on('error', onSocketError);
      }
      if (earlyErrorHandler) {
        socket.removeListener('error', earlyErrorHandler);
        if (rawSocket !== socket) {
          rawSocket.removeListener('error', earlyErrorHandler);
        }
      }

      const mod = isHttps ? https : http;
      const clientReq = mod.request(
        {
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || (isHttps ? 443 : 80),
          path: parsedUrl.pathname + parsedUrl.search,
          method: req.method ?? 'GET',
          headers: { Host: parsedUrl.host, Connection: 'close', ...req.headers },
          // Note: keep agent undefined so Node uses custom createConnection instead of spawning a default Agent that bypasses the tunnel socket
          createConnection: () => socket,
          agent: undefined,
          timeout: timeoutMs,
          signal: req.signal,
        },
        async (res) => {
          try {
            const bodyText = await readBoundedStream(res, maxBytes);
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === 'string') headers[k.toLowerCase()] = v;
              else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(', ');
            }
            finishResolve({
              status: res.statusCode ?? 0,
              statusText: res.statusMessage ?? '',
              headers,
              bodyText,
              latencyMs: Date.now() - started,
            });
          } catch (err) {
            finishReject(err);
          }
        },
      );

      clientReq.on('timeout', () => {
        clientReq.destroy();
        finishReject(new AppError('UPSTREAM_TIMEOUT', `Proxied request timed out after ${timeoutMs}ms`, 504));
      });
      clientReq.on('error', (err) => {
        finishReject(new AppError('UPSTREAM_ERROR', `Proxied request failed: ${err.message}`, 502));
      });

      if (req.body) clientReq.write(req.body);
      clientReq.end();
    });
  }

  async testProxy(
    proxy: ProxyConfig,
    targetUrl = 'https://api.machines.dev/v1/platform/regions',
  ): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const started = Date.now();
    try {
      const res = await this.request({
        url: targetUrl,
        method: 'GET',
        timeoutMs: proxy.timeoutMs || 10_000,
        maxResponseBytes: 256 * 1024,
        proxy,
      });
      // Any HTTP response from upstream (even 401) proves proxy connectivity works
      return { ok: res.status > 0 && res.status < 500, latencyMs: res.latencyMs };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  destroy(): void {
    this.directHttpAgent.destroy();
    this.directHttpsAgent.destroy();
  }
}
