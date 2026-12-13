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
import { assertSafeExternalUrl, assertSafeProxyHost } from '@fly-monitor/security';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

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

function connectHttpTunnel(
  proxy: ProxyConfig,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const proxyHost = proxy.host!;
    const proxyPort = proxy.port!;
    const connectHeaders: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    };
    if (proxy.username) {
      const auth = Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64');
      connectHeaders['Proxy-Authorization'] = `Basic ${auth}`;
    }

    const reqFn = proxy.protocol === 'https' ? https.request : http.request;
    const req = reqFn({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: connectHeaders,
      timeout: timeoutMs,
    });

    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new AppError('UPSTREAM_ERROR', `Proxy CONNECT rejected with status ${res.statusCode}`, 502));
        return;
      }
      resolve(socket);
    });
    req.on('timeout', () => {
      req.destroy();
      reject(new AppError('UPSTREAM_TIMEOUT', 'Proxy CONNECT timed out', 504));
    });
    req.on('error', (err) => reject(new AppError('UPSTREAM_ERROR', `Proxy connection failed: ${err.message}`, 502)));
    req.end();
  });
}

function connectSocks5Tunnel(
  proxy: ProxyConfig,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host!, port: proxy.port! });
    socket.setTimeout(timeoutMs);

    let stage: 'greeting' | 'auth' | 'connect' = 'greeting';
    const hasAuth = Boolean(proxy.username);

    const fail = (msg: string) => {
      socket.destroy();
      reject(new AppError('UPSTREAM_ERROR', msg, 502));
    };

    socket.on('timeout', () => fail('SOCKS5 proxy timed out'));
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
      if (stage === 'greeting') {
        if (chunk.length < 2 || chunk[0] !== 0x05) return fail('Invalid SOCKS5 greeting response');
        const chosen = chunk[1];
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
          fail('SOCKS5 proxy rejected authentication methods');
        }
      } else if (stage === 'auth') {
        if (chunk.length < 2 || chunk[1] !== 0x00) return fail('SOCKS5 authentication failed');
        sendConnect();
      } else if (stage === 'connect') {
        if (chunk.length < 2 || chunk[0] !== 0x05 || chunk[1] !== 0x00) {
          return fail(`SOCKS5 CONNECT failed with code ${chunk[1] ?? 'unknown'}`);
        }
        socket.setTimeout(0);
        socket.removeAllListeners('data');
        socket.removeAllListeners('timeout');
        socket.removeAllListeners('error');
        resolve(socket);
      }
    });
  });
}

export class NodeAccountTransport implements AccountTransport {
  readonly supportedProtocols = ['direct', 'http', 'https', 'socks5'] as const;
  private readonly directHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 4 });
  private readonly directHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 4 });

  async request(req: TransportRequest): Promise<TransportResponse> {
    const parsedUrl = assertSafeExternalUrl(req.url);
    const timeoutMs = req.timeoutMs ?? req.proxy?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = req.maxResponseBytes ?? DEFAULT_MAX_BYTES;
    const started = Date.now();

    const proxy = req.proxy;
    if (!proxy || proxy.protocol === 'direct') {
      return this.doDirectRequest(parsedUrl, req, timeoutMs, maxBytes, started);
    }

    if (!proxy.host || !proxy.port) {
      throw new AppError('BAD_REQUEST', 'Proxy host and port are required', 400);
    }
    assertSafeProxyHost(proxy.host, proxy.port);

    // Strictly fail if proxy fails — NEVER silently fall back to direct!
    const isHttps = parsedUrl.protocol === 'https:';
    const targetPort = parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80;

    const rawSocket =
      proxy.protocol === 'socks5'
        ? await connectSocks5Tunnel(proxy, parsedUrl.hostname, targetPort, timeoutMs)
        : await connectHttpTunnel(proxy, parsedUrl.hostname, targetPort, timeoutMs);

    const transportSocket: net.Socket = isHttps
      ? tls.connect({ socket: rawSocket, servername: parsedUrl.hostname })
      : rawSocket;

    return this.sendOverSocket(parsedUrl, req, transportSocket, isHttps, timeoutMs, maxBytes, started);
  }

  private doDirectRequest(
    parsedUrl: URL,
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
        },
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
    isHttps: boolean,
    timeoutMs: number,
    maxBytes: number,
    started: number,
  ): Promise<TransportResponse> {
    return new Promise((resolve, reject) => {
      const mod = isHttps ? https : http;
      const clientReq = mod.request(
        {
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || (isHttps ? 443 : 80),
          path: parsedUrl.pathname + parsedUrl.search,
          method: req.method ?? 'GET',
          headers: { Host: parsedUrl.host, ...req.headers },
          createConnection: () => socket,
          agent: false,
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
        socket.destroy();
        reject(new AppError('UPSTREAM_TIMEOUT', `Proxied request timed out after ${timeoutMs}ms`, 504));
      });
      clientReq.on('error', (err) => {
        socket.destroy();
        reject(new AppError('UPSTREAM_ERROR', `Proxied request failed: ${err.message}`, 502));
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
