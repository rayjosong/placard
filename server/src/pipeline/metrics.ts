import type { CircuitBreakerSnapshot } from "./circuitBreaker.js";
import type { SemaphoreSnapshot } from "./concurrency.js";

const MAX_SAMPLES = 1000;

class RollingHistogram {
  private readonly samples: number[] = [];
  private cursor = 0;

  record(value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    if (this.samples.length < MAX_SAMPLES) {
      this.samples.push(value);
    } else {
      this.samples[this.cursor] = value;
      this.cursor = (this.cursor + 1) % MAX_SAMPLES;
    }
  }

  percentiles(): { count: number; p50: number; p95: number; p99: number; avg: number } {
    if (this.samples.length === 0) {
      return { count: 0, p50: 0, p95: 0, p99: 0, avg: 0 };
    }
    const sorted = [...this.samples].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    const pick = (p: number) => {
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
      return Math.round(sorted[idx] * 100) / 100;
    };
    return {
      count: sorted.length,
      p50: pick(0.5),
      p95: pick(0.95),
      p99: pick(0.99),
      avg: Math.round((sum / sorted.length) * 100) / 100,
    };
  }
}

export class PipelineMetrics {
  requestsReceived = 0;
  activeRequests = 0;
  requestsSucceeded = 0;
  requestsFailed = 0;
  cacheHits = 0;
  cacheMisses = 0;
  retries = 0;
  failovers = 0;
  localFallbacks = 0;
  queueSaturated = 0;
  rateLimit429 = 0;
  upstream5xx = 0;

  readonly totalLatencyMs = new RollingHistogram();
  readonly preprocessMs = new RollingHistogram();
  readonly queueWaitMs = new RollingHistogram();
  readonly providerLatencyMs = new RollingHistogram();
  readonly vectorSearchMs = new RollingHistogram();

  private readonly providerSelections = new Map<string, number>();
  private readonly providerSuccesses = new Map<string, number>();
  private readonly providerErrors = new Map<string, number>();

  recordProviderSelected(key: string): void {
    this.providerSelections.set(key, (this.providerSelections.get(key) ?? 0) + 1);
  }

  recordProviderSuccess(key: string, latencyMs: number): void {
    this.providerSuccesses.set(key, (this.providerSuccesses.get(key) ?? 0) + 1);
    this.providerLatencyMs.record(latencyMs);
  }

  recordProviderError(key: string): void {
    this.providerErrors.set(key, (this.providerErrors.get(key) ?? 0) + 1);
  }

  getSnapshot(extras?: {
    circuitBreakers?: CircuitBreakerSnapshot[];
    semaphores?: SemaphoreSnapshot[];
    cache?: { size: number; maxEntries: number; hits: number; misses: number; hitRate: number };
  }) {
    const queueDepth =
      extras?.semaphores?.reduce((sum, s) => sum + s.queued, 0) ?? 0;
    return {
      requestsReceived: this.requestsReceived,
      activeRequests: this.activeRequests,
      requestsSucceeded: this.requestsSucceeded,
      requestsFailed: this.requestsFailed,
      queueDepth,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      retries: this.retries,
      failovers: this.failovers,
      localFallbacks: this.localFallbacks,
      queueSaturated: this.queueSaturated,
      rateLimit429: this.rateLimit429,
      upstream5xx: this.upstream5xx,
      latency: {
        totalMs: this.totalLatencyMs.percentiles(),
        preprocessMs: this.preprocessMs.percentiles(),
        queueWaitMs: this.queueWaitMs.percentiles(),
        providerMs: this.providerLatencyMs.percentiles(),
        vectorSearchMs: this.vectorSearchMs.percentiles(),
      },
      providers: {
        selections: Object.fromEntries(this.providerSelections),
        successes: Object.fromEntries(this.providerSuccesses),
        errors: Object.fromEntries(this.providerErrors),
      },
      circuitBreakers: extras?.circuitBreakers ?? [],
      semaphores: extras?.semaphores ?? [],
      cache: extras?.cache ?? null,
    };
  }
}
