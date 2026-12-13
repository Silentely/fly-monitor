import {
  AppError,
  type AccountTransport,
  type ProxyConfig,
  type TransportRequest,
  type TransportResponse,
} from '@fly-monitor/shared';
import { assertSafeExternalUrl } from '@fly-monitor/security';

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

export class CloudflareAccountTransport implements AccountTransport {
  readonly supportedProtocols = ['direct'] as const;

  async request(req: TransportRequest): Promise<TransportResponse> {
    assertSafeExternalUrl(req.url);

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
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (req.signal) {
      if (req.signal.aborted) {
        controller.abort();
      } else {
        req.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const started = Date.now();

    try {
      const response = await fetch(req.url, {
        method: req.method ?? 'GET',
        headers: req.headers,
        body: req.body as BodyInit | undefined,
        signal: controller.signal,
      });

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
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw new AppError('UPSTREAM_TIMEOUT', `Cloudflare fetch timed out after ${timeoutMs}ms`, 504);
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
