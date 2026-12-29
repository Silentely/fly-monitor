import type { ProxyConfig, ResourceBudgetConfig, RuntimeCapabilities, SelfDiagnostics } from './types.js';

export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  changes: number;
  lastInsertRowid?: number | string;
}

export interface BatchStatement {
  sql: string;
  params?: unknown[];
}

export interface DatabaseProvider {
  readonly dialect: 'd1' | 'sqlite';
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  execute(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  batch(statements: BatchStatement[]): Promise<void>;
  execRaw(sql: string): Promise<void>;
  healthCheck(): Promise<boolean>;
  getStats(): Promise<{ sizeBytes: number | null; walBytes: number | null }>;
  maintenance?(): Promise<void>;
  close?(): Promise<void>;
}

export interface CacheStats {
  provider: string;
  entries: number | null;
  bytes: number | null;
  hits: number;
  misses: number;
}

export interface CacheProvider {
  get<T = unknown>(key: string): Promise<T | null>;
  set<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
  clear?(): Promise<void>;
  getStats(): CacheStats;
}

export interface TransportRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs?: number;
  maxResponseBytes?: number;
  reserveSubrequests?: (count: number) => void;
  signal?: AbortSignal;
  proxy?: ProxyConfig | null;
}

export interface TransportResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  bodyText: string;
  latencyMs: number;
}

export interface AccountTransport {
  readonly supportedProtocols: ReadonlyArray<'direct' | 'http' | 'https' | 'socks5'>;
  request(req: TransportRequest): Promise<TransportResponse>;
  testProxy(proxy: ProxyConfig, targetUrl?: string): Promise<{ ok: boolean; latencyMs: number; error?: string }>;
}

export interface ObjectStorageProvider {
  readonly enabled: boolean;
  put(key: string, content: string | Uint8Array, contentType?: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

export interface FlyctlAdapter {
  readonly available: boolean;
  getVersion(): Promise<string | null>;
  execJson<T = unknown>(args: string[], token: string, timeoutMs?: number): Promise<T>;
}

export interface RuntimeContext {
  db: DatabaseProvider;
  cache: CacheProvider;
  transport: AccountTransport;
  objectStorage?: ObjectStorageProvider;
  flyctl?: FlyctlAdapter;
  capabilities: RuntimeCapabilities;
  budget: ResourceBudgetConfig;
  masterEncryptionKey: string;
  sessionSecret: string;
  bootstrapToken?: string;
  dockerHubCredentials?: { username: string; password: string };
  getDiagnostics(jobStats: { pending: number; running: number; failed24h: number }, budgetStats: { dbWritesToday: number; degradedMode: boolean }): Promise<SelfDiagnostics>;
}
