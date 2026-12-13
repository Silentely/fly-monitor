import type { CacheProvider, CacheStats } from '@fly-monitor/shared';

interface CacheEntry {
  value: string;
  bytes: number;
  expiresAt: number;
}

export class BoundedMemoryCache implements CacheProvider {
  private readonly store = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;

  constructor(maxEntries = 500, maxBytes = 16 * 1024 * 1024) {
    this.maxEntries = Math.max(16, maxEntries);
    this.maxBytes = Math.max(64 * 1024, maxBytes);
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }
    if (Date.now() > entry.expiresAt) {
      this.removeKey(key);
      this.misses++;
      return null;
    }
    // Refresh LRU position
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits++;
    try {
      return JSON.parse(entry.value) as T;
    } catch {
      this.removeKey(key);
      return null;
    }
  }

  async set<T = unknown>(key: string, value: T, ttlSeconds = 60): Promise<void> {
    const serialized = JSON.stringify(value);
    const bytes = serialized.length * 2;
    if (bytes > this.maxBytes / 4) {
      // Never let a single huge payload evict the whole cache
      return;
    }
    this.removeKey(key);
    const entry: CacheEntry = {
      value: serialized,
      bytes,
      expiresAt: Date.now() + ttlSeconds * 1000,
    };
    this.store.set(key, entry);
    this.totalBytes += bytes;
    this.evictIfNeeded();
  }

  async delete(key: string): Promise<void> {
    this.removeKey(key);
  }

  async clear(): Promise<void> {
    this.store.clear();
    this.totalBytes = 0;
  }

  getStats(): CacheStats {
    return {
      provider: 'bounded-memory-lru',
      entries: this.store.size,
      bytes: this.totalBytes,
      hits: this.hits,
      misses: this.misses,
    };
  }

  private removeKey(key: string): void {
    const existing = this.store.get(key);
    if (existing) {
      this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
      this.store.delete(key);
    }
  }

  private evictIfNeeded(): void {
    const now = Date.now();
    for (const [k, v] of this.store) {
      if (now > v.expiresAt) {
        this.removeKey(k);
      } else {
        break;
      }
    }
    while (this.store.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.removeKey(oldestKey);
    }
  }
}
