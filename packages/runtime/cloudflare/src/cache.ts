import type { CacheProvider, CacheStats, ObjectStorageProvider } from '@fly-monitor/shared';

export interface KVNamespaceLike {
  get(key: string, type?: 'text' | 'json'): Promise<unknown>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface R2BucketLike {
  put(key: string, value: string | ArrayBuffer | ArrayBufferView, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(key: string): Promise<void>;
}

export class CloudflareKVCacheProvider implements CacheProvider {
  private readonly kv: KVNamespaceLike;
  private hits = 0;
  private misses = 0;

  constructor(kv: KVNamespaceLike) {
    this.kv = kv;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    try {
      const val = (await this.kv.get(key, 'json')) as T | null;
      if (val === null || val === undefined) {
        this.misses++;
        return null;
      }
      this.hits++;
      return val;
    } catch {
      this.misses++;
      return null;
    }
  }

  async set<T = unknown>(key: string, value: T, ttlSeconds = 120): Promise<void> {
    try {
      // KV minimum expirationTtl is 60 seconds
      await this.kv.put(key, JSON.stringify(value), { expirationTtl: Math.max(60, ttlSeconds) });
    } catch {
      // Degrade gracefully on KV daily write quota or transient errors
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.kv.delete(key);
    } catch {
      // Ignore transient KV delete failures
    }
  }

  getStats(): CacheStats {
    return {
      provider: 'cloudflare-kv',
      entries: null,
      bytes: null,
      hits: this.hits,
      misses: this.misses,
    };
  }
}

export class NoopCacheProvider implements CacheProvider {
  private misses = 0;
  async get<T = unknown>(): Promise<T | null> {
    this.misses++;
    return null;
  }
  async set(): Promise<void> {}
  async delete(): Promise<void> {}
  getStats(): CacheStats {
    return { provider: 'disabled (no KV bound)', entries: 0, bytes: 0, hits: 0, misses: this.misses };
  }
}

export class CloudflareR2Provider implements ObjectStorageProvider {
  readonly enabled: boolean;
  private readonly bucket?: R2BucketLike;

  constructor(bucket?: R2BucketLike) {
    this.bucket = bucket;
    this.enabled = Boolean(bucket);
  }

  async put(key: string, content: string | Uint8Array, contentType?: string): Promise<void> {
    if (!this.bucket) return;
    await this.bucket.put(key, content, contentType ? { httpMetadata: { contentType } } : undefined);
  }

  async get(key: string): Promise<Uint8Array | null> {
    if (!this.bucket) return null;
    const obj = await this.bucket.get(key);
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    if (!this.bucket) return;
    await this.bucket.delete(key);
  }
}
