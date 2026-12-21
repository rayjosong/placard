import type { EmbeddingResult } from "../providers/types.js";

export interface EmbeddingCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

interface CacheEntry {
  result: EmbeddingResult;
  expiresAt: number;
}

export class EmbeddingCache {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly store = new Map<string, CacheEntry>();

  private hits = 0;
  private misses = 0;

  constructor(options: EmbeddingCacheOptions = {}) {
    this.maxEntries = Math.max(0, options.maxEntries ?? 512);
    this.ttlMs = Math.max(1000, options.ttlMs ?? 300_000);
    this.now = options.now ?? (() => Date.now());
  }

  private static makeKey(modelKey: string, imageHash: string): string {
    return `${modelKey}::${imageHash}`;
  }

  get(modelKey: string, imageHash: string): EmbeddingResult | null {
    if (this.maxEntries === 0) {
      this.misses += 1;
      return null;
    }

    const key = EmbeddingCache.makeKey(modelKey, imageHash);
    const entry = this.store.get(key);
    if (!entry) {
      this.misses += 1;
      return null;
    }

    if (this.now() >= entry.expiresAt) {
      this.store.delete(key);
      this.misses += 1;
      return null;
    }

    // Refresh LRU order
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits += 1;
    return entry.result;
  }

  set(modelKey: string, imageHash: string, result: EmbeddingResult): void {
    if (this.maxEntries === 0) return;
    if (result.modelKey !== modelKey) {
      throw new Error(
        `Cache model boundary violation: key="${modelKey}" vs result="${result.modelKey}"`
      );
    }

    const key = EmbeddingCache.makeKey(modelKey, imageHash);
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }

    this.store.set(key, {
      result,
      expiresAt: this.now() + this.ttlMs,
    });
  }

  clear(): void {
    this.store.clear();
  }

  getSnapshot(): {
    size: number;
    maxEntries: number;
    hits: number;
    misses: number;
    hitRate: number;
  } {
    const total = this.hits + this.misses;
    return {
      size: this.store.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Math.round((this.hits / total) * 10000) / 10000 : 0,
    };
  }
}
