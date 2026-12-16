import {
  AppError,
  type AccountTransport,
  type ProxyConfig,
} from '@fly-monitor/shared';
import { redactSensitiveText } from '@fly-monitor/security';

export const FLY_BASE_URLS = {
  machines: 'https://api.machines.dev',
  api: 'https://api.fly.io',
  billing: 'https://fly.io',
  sprites: 'https://api.sprites.dev',
} as const;

export interface FlyClientOptions {
  token: string;
  transport: AccountTransport;
  proxy?: ProxyConfig | null;
  maxResponseBytes?: number;
  defaultTimeoutMs?: number;
  accountId?: string;
}

export interface FlyRequestResult<T> {
  data: T;
  status: number;
  latencyMs: number;
  requestId: string | null;
}

export function formatFlyAuthHeader(token: string): string {
  const trimmed = token.trim();
  if (/^(Bearer|FlyV1)\s+/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('fm1r_') || trimmed.startsWith('fm2_')) {
    return `FlyV1 ${trimmed}`;
  }
  return `Bearer ${trimmed}`;
}

const MAX_RETRY_DELAY_MS = 3_000;

export function parseRetryAfterMs(retryAfter?: string, nowMs = Date.now()): number | null {
  const raw = retryAfter?.trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : null;
  }
  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return null;
}

export function computeRetryDelayMs(
  status: number,
  attempt: number,
  retryAfter?: string,
  randomFn: () => number = Math.random,
): number {
  const headerMs = status === 429 ? parseRetryAfterMs(retryAfter) : null;
  const baseMs =
    headerMs !== null
      ? Math.min(MAX_RETRY_DELAY_MS, headerMs)
      : Math.min(MAX_RETRY_DELAY_MS, 300 * Math.pow(2, Math.max(0, attempt - 1)));

  const jitterWindow = Math.min(250, Math.max(50, Math.round(baseMs * 0.2)));
  const jitter = Math.floor(Math.max(0, Math.min(1, randomFn())) * jitterWindow);

  if (baseMs === 0) {
    return Math.max(1, jitter);
  }
  if (baseMs + jitter <= MAX_RETRY_DELAY_MS) {
    return baseMs + jitter;
  }
  return Math.max(1, MAX_RETRY_DELAY_MS - jitter);
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error('The request was aborted');
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return err instanceof Error && err.name === 'AbortError';
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class FlyApiClient {
  private readonly token: string;
  private readonly transport: AccountTransport;
  private readonly proxy: ProxyConfig | null;
  private readonly maxResponseBytes: number;
  private readonly defaultTimeoutMs: number;
  private readonly inFlightGets = new Map<string, Promise<FlyRequestResult<unknown>>>();

  constructor(opts: FlyClientOptions) {
    this.token = opts.token;
    this.transport = opts.transport;
    this.proxy = opts.proxy ?? null;
    this.maxResponseBytes = opts.maxResponseBytes ?? 4 * 1024 * 1024;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 15_000;
  }

  async request<T = unknown>(opts: {
    baseUrl?: string;
    path: string;
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    query?: Record<string, string | number | boolean | undefined | null>;
    body?: unknown;
    headers?: Record<string, string>;
    timeoutMs?: number;
    maxRetries?: number;
    signal?: AbortSignal;
  }): Promise<FlyRequestResult<T>> {
    if (opts.signal?.aborted) {
      throw createAbortError(opts.signal);
    }

    const method = opts.method ?? 'GET';
    const base = (opts.baseUrl ?? FLY_BASE_URLS.machines).replace(/\/$/, '');
    const url = new URL(opts.path.startsWith('http') ? opts.path : `${base}${opts.path}`);
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined && v !== null && v !== '') {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const fullUrl = url.toString();
    // Deduplicate concurrent identical GET requests when no caller-scoped signal/headers are attached
    const canDeduplicate = method === 'GET' && !opts.headers && !opts.signal;
    if (canDeduplicate) {
      const existing = this.inFlightGets.get(fullUrl);
      if (existing) return existing as Promise<FlyRequestResult<T>>;
    }

    const execPromise = this.executeWithRetry<T>(fullUrl, method, opts);
    if (canDeduplicate) {
      this.inFlightGets.set(fullUrl, execPromise as Promise<FlyRequestResult<unknown>>);
      const cleanup = () => {
        this.inFlightGets.delete(fullUrl);
      };
      execPromise.then(cleanup, cleanup);
    }
    return execPromise;
  }

  private async executeWithRetry<T>(
    fullUrl: string,
    method: string,
    opts: {
      body?: unknown;
      headers?: Record<string, string>;
      timeoutMs?: number;
      maxRetries?: number;
      signal?: AbortSignal;
    },
  ): Promise<FlyRequestResult<T>> {
    // Only retry safe idempotent GET requests automatically
    const maxAttempts = method === 'GET' ? Math.max(1, (opts.maxRetries ?? 1) + 1) : 1;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (opts.signal?.aborted) {
        throw createAbortError(opts.signal);
      }
      try {
        const headers: Record<string, string> = {
          Authorization: formatFlyAuthHeader(this.token),
          Accept: 'application/json',
          'User-Agent': 'fly-monitor/1.0',
          ...opts.headers,
        };
        let bodyStr: string | undefined;
        if (opts.body !== undefined) {
          headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
          bodyStr = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
        }

        const res = await this.transport.request({
          url: fullUrl,
          method,
          headers,
          body: bodyStr,
          timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
          maxResponseBytes: this.maxResponseBytes,
          signal: opts.signal,
          proxy: this.proxy,
        });

        const requestId = res.headers['fly-request-id'] ?? res.headers['x-request-id'] ?? null;

        if (res.status >= 200 && res.status < 300) {
          let data: T;
          if (!res.bodyText.trim()) {
            data = {} as T;
          } else {
            try {
              data = JSON.parse(res.bodyText) as T;
            } catch {
              data = res.bodyText as unknown as T;
            }
          }
          return { data, status: res.status, latencyMs: res.latencyMs, requestId };
        }

        const err = this.classifyHttpError(res.status, res.bodyText, requestId, res.headers['retry-after']);
        if (attempt < maxAttempts && (res.status === 429 || res.status >= 500)) {
          const retryDelay = computeRetryDelayMs(res.status, attempt, res.headers['retry-after']);
          await sleepWithSignal(retryDelay, opts.signal);
          lastError = err;
          continue;
        }
        throw err;
      } catch (err) {
        lastError = err;
        if (isAbortError(err, opts.signal)) {
          throw err;
        }
        if (err instanceof AppError && !['UPSTREAM_ERROR', 'UPSTREAM_TIMEOUT', 'RATE_LIMITED'].includes(err.code)) {
          throw err;
        }
        if (attempt >= maxAttempts) throw err;
        const retryDelay = computeRetryDelayMs(
          err instanceof AppError && err.code === 'RATE_LIMITED' ? 429 : 502,
          attempt,
          err instanceof AppError && typeof err.details?.retryAfter === 'string'
            ? err.details.retryAfter
            : undefined,
        );
        await sleepWithSignal(retryDelay, opts.signal);
      }
    }

    throw lastError instanceof Error ? lastError : new AppError('UPSTREAM_ERROR', 'Unknown upstream failure', 502);
  }

  private classifyHttpError(
    status: number,
    bodyText: string,
    requestId: string | null,
    retryAfter?: string,
  ): AppError {
    let msg = `Fly.io API error (${status})`;
    try {
      const parsed = JSON.parse(bodyText) as { error?: string; message?: string };
      if (parsed.error || parsed.message) {
        msg = redactSensitiveText(parsed.error ?? parsed.message ?? msg);
      }
    } catch {
      if (bodyText.trim()) {
        msg = redactSensitiveText(bodyText.trim().slice(0, 240));
      }
    }

    const details: Record<string, unknown> = { upstreamStatus: status, requestId };
    if (retryAfter) details.retryAfter = retryAfter;

    if (status === 401) return new AppError('UNAUTHORIZED', `Fly.io token unauthorized: ${msg}`, 401, details);
    if (status === 403) return new AppError('FORBIDDEN', `Fly.io permission denied: ${msg}`, 403, details);
    if (status === 404) return new AppError('NOT_FOUND', `Fly.io resource not found: ${msg}`, 404, details);
    if (status === 409) return new AppError('CONFLICT', `Fly.io state conflict: ${msg}`, 409, details);
    if (status === 429) return new AppError('RATE_LIMITED', `Fly.io rate limited: ${msg}`, 429, details);
    return new AppError('UPSTREAM_ERROR', msg, status >= 500 ? 502 : status, details);
  }

  // ==================== TOKENS & ORGANIZATIONS ====================

  async getCurrentToken() {
    return this.request<{
      tokens?: Array<{
        type?: string;
        organization?: string;
        org_slug?: string;
        token_id?: string;
        user?: string;
        app_name?: string;
        expiry?: string;
        capabilities?: string[];
      }>;
    }>({
      baseUrl: FLY_BASE_URLS.machines,
      path: '/v1/tokens/current',
    });
  }

  async graphql<T = Record<string, unknown>>(query: string, variables?: Record<string, unknown>, signal?: AbortSignal) {
    const res = await this.request<{ data?: T; errors?: Array<{ message: string }> }>({
      baseUrl: FLY_BASE_URLS.api,
      path: '/graphql',
      method: 'POST',
      body: { query, variables },
      signal,
    });
    if (res.data.errors && res.data.errors.length > 0 && !res.data.data) {
      throw new AppError('UPSTREAM_ERROR', res.data.errors.map((e) => e.message).join('; '), 502);
    }
    return { ...res, data: res.data.data as T };
  }

  async resolveImageForApp(appName: string, imageRef: string, signal?: AbortSignal) {
    const response = await this.graphql<{
      app?: { image?: { digest?: string; ref?: string; manifest?: unknown } | null } | null;
    }>(`
      query ResolveImageForApp($appName: String!, $imageRef: String!) {
        app(name: $appName) {
          image(ref: $imageRef) { digest ref manifest }
        }
      }
    `, { appName, imageRef }, signal);
    return response.data?.app?.image ?? null;
  }

  async discoverOrganizations() {
    const query = `
      query DiscoverOrgs {
        viewer { email }
        organizations {
          nodes {
            id
            slug
            rawSlug
            name
            type
            billingStatus
            creditBalance
            paidPlan
            billable
          }
        }
      }
    `;
    return this.graphql<{
      viewer?: { email?: string };
      organizations?: {
        nodes: Array<{
          id: string;
          slug: string;
          rawSlug?: string;
          name: string;
          type?: string;
          billingStatus?: string;
          creditBalance?: number;
          paidPlan?: boolean;
          billable?: boolean;
        }>;
      };
    }>(query);
  }

  // ==================== APPS ====================

  async listApps(orgSlug: string) {
    return this.request<{ total_apps?: number; apps: Array<{ id: string; name: string; machine_count: number; network: string }> }>({
      baseUrl: FLY_BASE_URLS.machines,
      path: '/v1/apps',
      query: { org_slug: orgSlug },
    });
  }

  async getApp(appName: string) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}`,
    });
  }

  async createApp(input: { app_name: string; org_slug: string; network?: string }) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: '/v1/apps',
      method: 'POST',
      body: input,
    });
  }

  async deleteApp(appName: string, force = false) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}`,
      method: 'DELETE',
      query: force ? { force: true } : undefined,
    });
  }

  // ==================== MACHINES ====================

  async listMachines(appName: string) {
    return this.request<Array<Record<string, unknown>>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/machines`,
    });
  }

  async getMachine(appName: string, machineId: string) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}`,
    });
  }

  async createMachine(appName: string, body: Record<string, unknown>) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/machines`,
      method: 'POST',
      body,
    });
  }

  async updateMachine(appName: string, machineId: string, body: Record<string, unknown>, leaseNonce?: string) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}`,
      method: 'POST',
      body,
      headers: leaseNonce ? { 'fly-machine-lease-nonce': leaseNonce } : undefined,
    });
  }

  async deleteMachine(appName: string, machineId: string, force = false) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}`,
      method: 'DELETE',
      query: force ? { force: true } : undefined,
    });
  }

  async machineAction(
    appName: string,
    machineId: string,
    action: 'start' | 'stop' | 'restart' | 'suspend' | 'cordon' | 'uncordon',
    body?: Record<string, unknown>,
  ) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}/${action}`,
      method: 'POST',
      body,
    });
  }

  async waitMachine(appName: string, machineId: string, state: string, instanceId?: string, timeoutSec = 30) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}/wait`,
      query: { state, instance_id: instanceId, timeout: timeoutSec },
      timeoutMs: (timeoutSec + 5) * 1000,
    });
  }

  async acquireLease(appName: string, machineId: string, ttlSec = 30) {
    return this.request<{ status: string; data?: { nonce: string; expires_at: number; owner: string } }>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}/lease`,
      method: 'POST',
      body: { ttl: ttlSec },
    });
  }

  async releaseLease(appName: string, machineId: string, nonce: string) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}/lease`,
      method: 'DELETE',
      headers: { 'fly-machine-lease-nonce': nonce },
    });
  }

  async getMachineEvents(appName: string, machineId: string) {
    return this.request<Array<Record<string, unknown>>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}/events`,
    });
  }

  async execMachine(appName: string, machineId: string, cmd: string[], timeoutSec = 15) {
    return this.request<{ exit_code: number; stdout: string; stderr: string }>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}/exec`,
      method: 'POST',
      body: { cmd, timeout: timeoutSec },
      timeoutMs: (timeoutSec + 5) * 1000,
    });
  }

  // ==================== VOLUMES ====================

  async listVolumes(appName: string) {
    return this.request<Array<Record<string, unknown>>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/volumes`,
    });
  }

  async createVolume(appName: string, body: Record<string, unknown>) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/volumes`,
      method: 'POST',
      body,
    });
  }

  async extendVolume(appName: string, volumeId: string, sizeGb: number) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/volumes/${encodeURIComponent(volumeId)}/extend`,
      method: 'PUT',
      body: { size_gb: sizeGb },
    });
  }

  async deleteVolume(appName: string, volumeId: string) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/volumes/${encodeURIComponent(volumeId)}`,
      method: 'DELETE',
    });
  }

  async listVolumeSnapshots(appName: string, volumeId: string) {
    return this.request<Array<Record<string, unknown>>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/volumes/${encodeURIComponent(volumeId)}/snapshots`,
    });
  }

  async createVolumeSnapshot(appName: string, volumeId: string) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/volumes/${encodeURIComponent(volumeId)}/snapshots`,
      method: 'POST',
    });
  }

  // ==================== NETWORKING & CERTIFICATES ====================

  async listIpAssignments(appName: string) {
    return this.request<{ ips?: Array<Record<string, unknown>> }>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/ip_assignments`,
    });
  }

  async allocateIp(appName: string, body: { type: 'v4' | 'v6' | 'shared_v4' | 'private_v6'; region?: string }) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/ip_assignments`,
      method: 'POST',
      body,
    });
  }

  async releaseIp(appName: string, ip: string) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/ip_assignments/${encodeURIComponent(ip)}`,
      method: 'DELETE',
    });
  }

  async listCertificates(appName: string) {
    return this.request<{ certificates?: Array<Record<string, unknown>> }>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/certificates`,
    });
  }

  async addAcmeCertificate(appName: string, hostname: string) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/certificates/acme`,
      method: 'POST',
      body: { hostname },
    });
  }

  async checkCertificate(appName: string, hostname: string) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/certificates/${encodeURIComponent(hostname)}/check`,
      method: 'POST',
    });
  }

  async deleteCertificate(appName: string, hostname: string) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/certificates/${encodeURIComponent(hostname)}`,
      method: 'DELETE',
    });
  }

  // ==================== SECRETS ====================

  async listSecrets(appName: string) {
    return this.request<{ secrets?: Array<{ name: string; digest?: string; created_at?: string; status?: string }> }>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/secrets`,
    });
  }

  async setSecret(appName: string, secretName: string, value: string) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/secrets/${encodeURIComponent(secretName)}`,
      method: 'POST',
      body: { value },
    });
  }

  async setSecrets(appName: string, secrets: Record<string, string>) {
    const entries = Object.entries(secrets);
    let lastResult: FlyRequestResult<Record<string, unknown>> = {
      data: {},
      status: 200,
      latencyMs: 0,
      requestId: null,
    };
    for (const [key, value] of entries) {
      lastResult = await this.setSecret(appName, key, value);
    }
    return lastResult;
  }

  async deleteSecret(appName: string, secretName: string) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.machines,
      path: `/v1/apps/${encodeURIComponent(appName)}/secrets/${encodeURIComponent(secretName)}`,
      method: 'DELETE',
    });
  }

  // ==================== DEPLOYMENTS API (https://api.fly.io/api/v1) ====================

  async listDeployments(appName: string, limit = 20, before?: number) {
    return this.request<{ data: Array<Record<string, unknown>>; page?: { next_before?: number | null } }>({
      baseUrl: FLY_BASE_URLS.api,
      path: `/api/v1/apps/${encodeURIComponent(appName)}/deployments`,
      query: { limit, before },
    });
  }

  async createDeployment(appName: string, body: { ref?: string; image?: string; config?: string; replace?: boolean }) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.api,
      path: `/api/v1/apps/${encodeURIComponent(appName)}/deployments`,
      method: 'POST',
      body,
    });
  }

  async getDeployment(appName: string, id: string | number) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.api,
      path: `/api/v1/apps/${encodeURIComponent(appName)}/deployments/${encodeURIComponent(String(id))}`,
    });
  }

  async getDeploymentLogs(appName: string, id: string | number) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.api,
      path: `/api/v1/apps/${encodeURIComponent(appName)}/deployments/${encodeURIComponent(String(id))}/logs`,
    });
  }

  async getDeploymentDiagnosis(appName: string, id: string | number) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.api,
      path: `/api/v1/apps/${encodeURIComponent(appName)}/deployments/${encodeURIComponent(String(id))}/diagnosis`,
    });
  }

  async retryDeployment(appName: string, id: string | number) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.api,
      path: `/api/v1/apps/${encodeURIComponent(appName)}/deployments/${encodeURIComponent(String(id))}/retry`,
      method: 'POST',
    });
  }

  async cancelDeployment(appName: string, id: string | number) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.api,
      path: `/api/v1/apps/${encodeURIComponent(appName)}/deployments/${encodeURIComponent(String(id))}/cancel`,
      method: 'POST',
    });
  }

  // ==================== BILLING API (https://fly.io/api/v1/organizations/{org}/billing) ====================

  async getBillingSummary(orgSlug: string) {
    return this.request<{
      organization: string;
      billed_by_parent: boolean;
      plan: string | null;
      credits: Array<{ kind: string; name: string; remaining_cents: number; granted_cents: number | null; expires_at: string | null }>;
      period: { start: string; end: string; usage_cents: number; credit_used_cents: number; total_cents: number } | null;
      spend_alert_available: boolean;
      spend_alert: { amount_cents: number; approaching_cents: number; reached: boolean; approaching_reached: boolean } | null;
      unavailable: string[];
    }>({
      baseUrl: FLY_BASE_URLS.billing,
      path: `/api/v1/organizations/${encodeURIComponent(orgSlug)}/billing`,
    });
  }

  async getBillingUsage(
    orgSlug: string,
    query?: { by?: 'service' | 'app' | 'sprite'; from?: string; to?: string; app?: string; service?: string },
  ) {
    return this.request<{
      organization?: string;
      status?: 'pending' | 'ready' | string;
      days_ready?: number;
      days_total?: number;
      usage?: Array<{
        name?: string;
        service?: string;
        app?: string;
        organization?: string;
        usage_cents?: number;
        amount_cents?: number;
        products?: Array<{
          product?: string;
          name?: string;
          quantity?: number;
          unit?: string | null;
          usage_cents?: number;
          amount_cents?: number;
          unit_price_cents?: number;
        }>;
      }>;
    }>({
      baseUrl: FLY_BASE_URLS.billing,
      path: `/api/v1/organizations/${encodeURIComponent(orgSlug)}/billing/usage`,
      query,
    });
  }

  async getSpendAlert(orgSlug: string) {
    return this.request<{
      organization?: string;
      spend_alert: {
        amount_cents: number;
        approaching_cents: number;
        reached: boolean;
        approaching_reached: boolean;
      } | null;
    }>({
      baseUrl: FLY_BASE_URLS.billing,
      path: `/api/v1/organizations/${encodeURIComponent(orgSlug)}/billing/spend_alert`,
    });
  }

  async setSpendAlert(orgSlug: string, amountCents: number) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.billing,
      path: `/api/v1/organizations/${encodeURIComponent(orgSlug)}/billing/spend_alert`,
      method: 'PUT',
      body: { amount_cents: amountCents },
    });
  }

  async clearSpendAlert(orgSlug: string) {
    return this.request<Record<string, unknown>>({
      baseUrl: FLY_BASE_URLS.billing,
      path: `/api/v1/organizations/${encodeURIComponent(orgSlug)}/billing/spend_alert`,
      method: 'DELETE',
    });
  }

  // ==================== LOGS & PROMETHEUS METRICS ====================

  async getAppLogs(appName: string, opts?: { nextToken?: string; region?: string; instance?: string }) {
    return this.request<{
      data?: Array<{ id: string; attributes: { timestamp: string; message: string; level: string; instance: string; region: string; meta?: Record<string, unknown> } }>;
      meta?: { next_token?: string };
    }>({
      baseUrl: FLY_BASE_URLS.api,
      path: `/api/v1/apps/${encodeURIComponent(appName)}/logs`,
      query: { next_token: opts?.nextToken, region: opts?.region, instance: opts?.instance },
    });
  }

  async queryPrometheus(orgSlug: string, promql: string) {
    return this.request<{ status: string; data?: { resultType: string; result: Array<{ metric: Record<string, string>; value?: [number, string] }> } }>({
      baseUrl: FLY_BASE_URLS.api,
      path: `/prometheus/${encodeURIComponent(orgSlug)}/api/v1/query`,
      query: { query: promql },
    });
  }

  async queryPrometheusRange(orgSlug: string, promql: string, startSec: number, endSec: number, stepSec: number) {
    return this.request<{ status: string; data?: { resultType: string; result: Array<{ metric: Record<string, string>; values?: Array<[number, string]> }> } }>({
      baseUrl: FLY_BASE_URLS.api,
      path: `/prometheus/${encodeURIComponent(orgSlug)}/api/v1/query_range`,
      query: { query: promql, start: startSec, end: endSec, step: stepSec },
    });
  }

  // ==================== MANAGED POSTGRES, SPRITES, PLATFORM ====================

  async listPostgresClusters(orgSlug: string) {
    return this.request<{ data?: Array<Record<string, unknown>> }>({
      baseUrl: FLY_BASE_URLS.machines,
      path: '/v1/postgres',
      query: { org_slug: orgSlug },
    });
  }

  async listSprites() {
    return this.request<{ sprites?: Array<Record<string, unknown>> }>({
      baseUrl: FLY_BASE_URLS.sprites,
      path: '/v1/sprites',
    });
  }

  async listRegions() {
    return this.request<{ Regions?: Array<Record<string, unknown>> }>({
      baseUrl: FLY_BASE_URLS.machines,
      path: '/v1/platform/regions',
    });
  }
}
