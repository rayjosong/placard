import crypto from "node:crypto";
import type { ResilienceConfig } from "../config.js";
import { normalizeScanImage } from "../images.js";
import { logStructured } from "../logger.js";
import {
  combineAbortSignals,
  EmbeddingProviderError,
  isEmbeddingProviderError,
} from "../providers/errors.js";
import type {
  EmbeddingProvider,
  EmbeddingResult,
} from "../providers/types.js";
import type { VectorIndex } from "../vectorIndex.js";
import { EmbeddingCache } from "./cache.js";
import { CircuitBreaker } from "./circuitBreaker.js";
import { BoundedSemaphore } from "./concurrency.js";
import { PipelineMetrics } from "./metrics.js";

export interface RankedProviderSlot {
  id: string;
  provider: EmbeddingProvider;
  maxConcurrency: number;
  timeoutMs: number;
}

export interface EmbeddingOrchestratorOptions {
  slots: RankedProviderSlot[];
  resilience: ResilienceConfig;
  preprocessImage?: (buf: Buffer) => Promise<Buffer>;
  random?: () => number;
}

export interface EmbedPipelineResult {
  embedding: EmbeddingResult;
  normalizedBuffer: Buffer;
  imageHash: string;
  cacheHit: boolean;
  attempts: number;
  failovers: number;
  preprocessMs: number;
  queueWaitMs: number;
}

function isLocalProviderName(providerName: string): boolean {
  return providerName === "local-dinov2" || providerName === "dev-local";
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new EmbeddingProviderError("Request cancelled during retry backoff", {
      code: "CANCELLED",
      provider: "orchestrator",
      retryable: false,
    });
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new EmbeddingProviderError("Request cancelled during retry backoff", {
          code: "CANCELLED",
          provider: "orchestrator",
          retryable: false,
        })
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class EmbeddingOrchestrator {
  private readonly slots: RankedProviderSlot[];
  private readonly resilience: ResilienceConfig;
  private readonly preprocessImage: (buf: Buffer) => Promise<Buffer>;
  private readonly random: () => number;

  readonly metrics = new PipelineMetrics();
  readonly cache: EmbeddingCache;
  private readonly circuitBreakers = new Map<string, CircuitBreaker>();
  private readonly providerSemaphores = new Map<string, BoundedSemaphore>();
  private readonly localSemaphore: BoundedSemaphore;
  private readonly preprocessSemaphore: BoundedSemaphore;
  private shuttingDown = false;

  constructor(options: EmbeddingOrchestratorOptions) {
    this.slots = options.slots;
    this.resilience = options.resilience;
    this.preprocessImage =
      options.preprocessImage ??
      ((buf) =>
        normalizeScanImage(buf, {
          maxDimension: this.resilience.embedMaxDimension,
          quality: this.resilience.embedJpegQuality,
        }));
    this.random = options.random ?? Math.random;

    this.cache = new EmbeddingCache({
      maxEntries: this.resilience.cacheMaxEntries,
      ttlMs: this.resilience.cacheTtlMs,
    });

    this.preprocessSemaphore = new BoundedSemaphore({
      name: "image-preprocess",
      maxConcurrency: this.resilience.preprocessMaxConcurrency,
      maxQueueSize: this.resilience.queueMaxSize,
    });

    this.localSemaphore = new BoundedSemaphore({
      name: "local-inference",
      maxConcurrency: this.resilience.localMaxConcurrency,
      maxQueueSize: this.resilience.queueMaxSize,
    });

    for (const slot of this.slots) {
      this.circuitBreakers.set(
        slot.id,
        new CircuitBreaker({
          name: slot.id,
          failureThreshold: this.resilience.circuitBreakerFailureThreshold,
          resetTimeoutMs: this.resilience.circuitBreakerResetMs,
        })
      );

      if (isLocalProviderName(slot.provider.providerName)) {
        this.providerSemaphores.set(slot.id, this.localSemaphore);
      } else {
        this.providerSemaphores.set(
          slot.id,
          new BoundedSemaphore({
            name: slot.id,
            maxConcurrency: slot.maxConcurrency,
            maxQueueSize: this.resilience.queueMaxSize,
          })
        );
      }
    }
  }

  get primaryProviderId(): string {
    return this.slots[0]?.provider.id ?? "none";
  }

  /**
   * Returns all unique configured embedding providers in priority order
   * (primary first, followed by fallbacks).
   */
  getProviders(): EmbeddingProvider[] {
    const seen = new Set<string>();
    const providers: EmbeddingProvider[] = [];
    for (const slot of this.slots) {
      if (seen.has(slot.provider.id)) continue;
      seen.add(slot.provider.id);
      providers.push(slot.provider);
    }
    return providers;
  }

  async warmup(): Promise<void> {
    await Promise.all(
      this.slots.map((s) =>
        s.provider.warmup ? s.provider.warmup().catch(() => {}) : Promise.resolve()
      )
    );
  }

  getObservabilitySnapshot() {
    const semaphores: BoundedSemaphore[] = [
      this.preprocessSemaphore,
      this.localSemaphore,
    ];
    for (const sem of this.providerSemaphores.values()) {
      if (sem !== this.localSemaphore && !semaphores.includes(sem)) {
        semaphores.push(sem);
      }
    }
    return this.metrics.getSnapshot({
      circuitBreakers: Array.from(this.circuitBreakers.values()).map((cb) =>
        cb.getSnapshot()
      ),
      semaphores: semaphores.map((s) => s.getSnapshot()),
      cache: this.cache.getSnapshot(),
    });
  }

  async shutdown(timeoutMs = 5000): Promise<void> {
    this.shuttingDown = true;
    const uniqueSemaphores = new Set<BoundedSemaphore>([
      this.preprocessSemaphore,
      this.localSemaphore,
      ...this.providerSemaphores.values(),
    ]);
    await Promise.all(
      Array.from(uniqueSemaphores).map((s) => s.shutdown(timeoutMs))
    );
  }

  /**
   * Embeds a query image for search, enforcing model-aware index compatibility,
   * caching, circuit breakers, bounded retries, and failover.
   */
  async embedForSearch(
    rawImageBuffer: Buffer,
    mimeType: string,
    vectorIndex: VectorIndex,
    options?: {
      signal?: AbortSignal;
      skipPreprocess?: boolean;
      deadlineMs?: number;
    }
  ): Promise<EmbedPipelineResult> {
    const hasAnyIndex = vectorIndex.listModelIndexes().length > 0;
    return this.execute(rawImageBuffer, mimeType, {
      vectorIndex,
      requireCompatibleIndex: hasAnyIndex,
      onlyPrimary: !hasAnyIndex,
      signal: options?.signal,
      skipPreprocess: options?.skipPreprocess,
      deadlineMs: options?.deadlineMs,
    });
  }

  /**
   * Embeds an already-preprocessed (or raw) reference image for catalogue indexing
   * using the primary configured provider.
   */
  async embedForCatalog(
    imageBuffer: Buffer,
    mimeType: string,
    options?: {
      signal?: AbortSignal;
      skipPreprocess?: boolean;
      deadlineMs?: number;
    }
  ): Promise<EmbedPipelineResult> {
    return this.execute(imageBuffer, mimeType, {
      requireCompatibleIndex: false,
      onlyPrimary: true,
      signal: options?.signal,
      skipPreprocess: options?.skipPreprocess ?? true,
      deadlineMs: options?.deadlineMs,
    });
  }

  private async execute(
    rawImageBuffer: Buffer,
    mimeType: string,
    opts: {
      vectorIndex?: VectorIndex;
      requireCompatibleIndex: boolean;
      onlyPrimary?: boolean;
      signal?: AbortSignal;
      skipPreprocess?: boolean;
      deadlineMs?: number;
    }
  ): Promise<EmbedPipelineResult> {
    const reqStartMs = performance.now();
    this.metrics.requestsReceived += 1;
    this.metrics.activeRequests += 1;

    const deadlineMs = opts.deadlineMs ?? this.resilience.requestDeadlineMs;
    const deadlineAt = Date.now() + deadlineMs;
    const { signal: requestSignal, cleanup: cleanupDeadline } = combineAbortSignals(
      deadlineMs,
      opts.signal
    );

    let totalQueueWaitMs = 0;
    let preprocessMs = 0;
    let attempts = 0;
    let failovers = 0;

    try {
      if (this.shuttingDown) {
        throw new EmbeddingProviderError(
          "Embedding service is shutting down",
          {
            code: "UNAVAILABLE",
            provider: "orchestrator",
            retryable: false,
          }
        );
      }

      // Step 1: Preprocess image under bounded concurrency (once, reused on failover)
      let normalizedBuffer: Buffer;
      const prepStart = performance.now();
      if (opts.skipPreprocess) {
        normalizedBuffer = rawImageBuffer;
      } else {
        const waitStart = performance.now();
        normalizedBuffer = await this.preprocessSemaphore.run(
          () => this.preprocessImage(rawImageBuffer),
          { signal: requestSignal, waitTimeoutMs: Math.max(100, deadlineAt - Date.now()) }
        );
        totalQueueWaitMs += performance.now() - waitStart;
      }
      preprocessMs = Math.round((performance.now() - prepStart) * 100) / 100;
      this.metrics.preprocessMs.record(preprocessMs);

      const effectiveMime = opts.skipPreprocess ? mimeType : "image/jpeg";
      const imageHash = crypto
        .createHash("sha256")
        .update(normalizedBuffer)
        .digest("hex");

      const candidateSlots = opts.onlyPrimary
        ? this.slots.slice(0, 1)
        : this.slots;

      let lastError: EmbeddingProviderError | null = null;
      let skippedIncompatibleCount = 0;

      for (let slotIdx = 0; slotIdx < candidateSlots.length; slotIdx += 1) {
        const slot = candidateSlots[slotIdx];
        const provider = slot.provider;

        // Enforce model/index compatibility before attempting a model
        if (opts.requireCompatibleIndex && opts.vectorIndex) {
          const compatible = opts.vectorIndex.hasCompatibleIndex(
            provider.id,
            provider.dimensions > 0 ? provider.dimensions : undefined
          );
          if (!compatible) {
            skippedIncompatibleCount += 1;
            logStructured("debug", "embedding.provider_skipped_no_index", {
              slotId: slot.id,
              provider: provider.providerName,
              modelKey: provider.id,
            });
            continue;
          }
        }

        // Check model-aware cache
        const cached = this.cache.get(provider.id, imageHash);
        if (cached) {
          this.metrics.cacheHits += 1;
          this.metrics.requestsSucceeded += 1;
          const totalMs = Math.round((performance.now() - reqStartMs) * 100) / 100;
          this.metrics.totalLatencyMs.record(totalMs);
          this.metrics.queueWaitMs.record(Math.round(totalQueueWaitMs * 100) / 100);
          return {
            embedding: cached,
            normalizedBuffer,
            imageHash,
            cacheHit: true,
            attempts,
            failovers,
            preprocessMs,
            queueWaitMs: Math.round(totalQueueWaitMs * 100) / 100,
          };
        }
        this.metrics.cacheMisses += 1;

        // Check circuit breaker
        const cb = this.circuitBreakers.get(slot.id)!;
        if (!cb.canExecute()) {
          logStructured("warn", "embedding.circuit_open", {
            slotId: slot.id,
            provider: provider.providerName,
            model: provider.model,
          });
          lastError = new EmbeddingProviderError(
            `Circuit breaker open for ${slot.id}`,
            {
              code: "UNAVAILABLE",
              provider: provider.providerName,
              model: provider.model,
              retryable: true,
            }
          );
          failovers += 1;
          this.metrics.failovers += 1;
          continue;
        }

        this.metrics.recordProviderSelected(slot.id);
        const semaphore = this.providerSemaphores.get(slot.id)!;
        const maxAttempts = 1 + this.resilience.maxRetriesPerProvider;
        let slotFailed = false;

        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          const remainingMs = deadlineAt - Date.now();
          if (remainingMs <= 10) {
            lastError = new EmbeddingProviderError(
              `Request deadline exceeded (${deadlineMs}ms)`,
              {
                code: "TIMEOUT",
                provider: provider.providerName,
                model: provider.model,
                retryable: false,
              }
            );
            slotFailed = true;
            break;
          }

          attempts += 1;
          const attemptTimeoutMs = Math.min(slot.timeoutMs, remainingMs);
          const waitStart = performance.now();
          let release: (() => void) | null = null;
          try {
            release = await semaphore.acquire(requestSignal, remainingMs);
            totalQueueWaitMs += performance.now() - waitStart;
          } catch (acqErr) {
            totalQueueWaitMs += performance.now() - waitStart;
            const classified = isEmbeddingProviderError(acqErr)
              ? acqErr
              : new EmbeddingProviderError(String(acqErr), {
                  code: "UNAVAILABLE",
                  provider: provider.providerName,
                  model: provider.model,
                  retryable: false,
                  cause: acqErr,
                });
            if (classified.message.includes("Queue saturated")) {
              this.metrics.queueSaturated += 1;
            }
            if (classified.code === "CANCELLED") {
              throw classified;
            }
            lastError = classified;
            slotFailed = true;
            break;
          }

          try {
            const result = await provider.embedImage(
              normalizedBuffer,
              effectiveMime,
              {
                timeoutMs: attemptTimeoutMs,
                signal: requestSignal,
              }
            );

            cb.recordSuccess();
            this.cache.set(provider.id, imageHash, result);
            this.metrics.recordProviderSuccess(slot.id, result.durationMs);
            if (provider.providerName === "local-dinov2") {
              this.metrics.localFallbacks += 1;
            }
            this.metrics.requestsSucceeded += 1;
            const totalMs = Math.round((performance.now() - reqStartMs) * 100) / 100;
            this.metrics.totalLatencyMs.record(totalMs);
            this.metrics.queueWaitMs.record(Math.round(totalQueueWaitMs * 100) / 100);

            return {
              embedding: result,
              normalizedBuffer,
              imageHash,
              cacheHit: false,
              attempts,
              failovers,
              preprocessMs,
              queueWaitMs: Math.round(totalQueueWaitMs * 100) / 100,
            };
          } catch (err) {
            const classified = isEmbeddingProviderError(err)
              ? err
              : new EmbeddingProviderError(
                  err instanceof Error ? err.message : String(err),
                  {
                    code: "UPSTREAM_ERROR",
                    provider: provider.providerName,
                    model: provider.model,
                    retryable: true,
                    cause: err,
                  }
                );

            this.metrics.recordProviderError(slot.id);
            if (classified.code === "RATE_LIMITED") {
              this.metrics.rateLimit429 += 1;
            } else if (
              classified.code === "UPSTREAM_ERROR" &&
              classified.statusCode &&
              classified.statusCode >= 500
            ) {
              this.metrics.upstream5xx += 1;
            }

            // Never retry or failover on invalid input or caller cancellation
            if (
              classified.code === "INVALID_INPUT" ||
              classified.code === "CANCELLED"
            ) {
              throw classified;
            }

            lastError = classified;

            // Do not retry non-retryable errors (e.g. AUTH_ERROR) on the same provider
            if (!classified.retryable || attempt + 1 >= maxAttempts) {
              cb.recordFailure();
              slotFailed = true;
              break;
            }

            const timeLeft = deadlineAt - Date.now();
            if (timeLeft <= 20) {
              cb.recordFailure();
              slotFailed = true;
              break;
            }

            // Bounded exponential backoff with jitter, respecting Retry-After
            const expBackoff = Math.min(
              this.resilience.maxBackoffMs,
              this.resilience.initialBackoffMs * 2 ** attempt
            );
            const jittered = Math.round(expBackoff * (0.5 + this.random() * 0.5));
            const delayMs = Math.min(
              Math.max(jittered, classified.retryAfterMs ?? 0),
              Math.max(0, timeLeft - 10)
            );

            this.metrics.retries += 1;
            logStructured("warn", "embedding.retry", {
              slotId: slot.id,
              provider: provider.providerName,
              model: provider.model,
              attempt: attempt + 1,
              delayMs,
              code: classified.code,
            });

            // Release semaphore BEFORE sleeping so we don't hold a concurrency slot while backing off
            release();
            release = null;
            await sleepWithSignal(delayMs, requestSignal);
          } finally {
            if (release) {
              release();
            }
          }
        }

        if (slotFailed && slotIdx + 1 < candidateSlots.length) {
          failovers += 1;
          this.metrics.failovers += 1;
          logStructured("warn", "embedding.failover", {
            fromSlot: slot.id,
            fromProvider: provider.providerName,
            fromModel: provider.model,
            reasonCode: lastError?.code ?? "UNAVAILABLE",
          });
        }
      }

      if (lastError) {
        throw lastError;
      }

      throw new EmbeddingProviderError(
        skippedIncompatibleCount > 0
          ? "No embedding provider has a compatible catalogue index"
          : "No embedding provider available",
        {
          code: "UNAVAILABLE",
          provider: "orchestrator",
          retryable: false,
        }
      );
    } catch (err) {
      this.metrics.requestsFailed += 1;
      const totalMs = Math.round((performance.now() - reqStartMs) * 100) / 100;
      this.metrics.totalLatencyMs.record(totalMs);
      this.metrics.queueWaitMs.record(Math.round(totalQueueWaitMs * 100) / 100);
      throw err;
    } finally {
      this.metrics.activeRequests = Math.max(0, this.metrics.activeRequests - 1);
      cleanupDeadline();
    }
  }
}
