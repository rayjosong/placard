import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { CircuitBreaker } from "../src/pipeline/circuitBreaker.js";
import { BoundedSemaphore } from "../src/pipeline/concurrency.js";
import { EmbeddingOrchestrator } from "../src/pipeline/orchestrator.js";
import { EmbeddingProviderError } from "../src/providers/errors.js";
import { OpenRouterEmbeddingProvider } from "../src/providers/openrouter.js";
import type {
  EmbedImageOptions,
  EmbeddingProvider,
  EmbeddingResult,
} from "../src/providers/types.js";
import { l2Normalize, VectorIndex } from "../src/vectorIndex.js";
import { createSyntheticArtwork } from "./helpers.js";

function makeResilienceOverrides(
  overrides: Partial<ReturnType<typeof loadConfig>["resilience"]> = {}
) {
  const base = loadConfig().resilience;
  return {
    ...base,
    maxRetriesPerProvider: 1,
    initialBackoffMs: 5,
    maxBackoffMs: 20,
    requestDeadlineMs: 2000,
    circuitBreakerFailureThreshold: 2,
    circuitBreakerResetMs: 120,
    remoteMaxConcurrency: 10,
    localMaxConcurrency: 1,
    preprocessMaxConcurrency: 16,
    queueMaxSize: 40,
    cacheMaxEntries: 100,
    cacheTtlMs: 60_000,
    ...overrides,
  };
}

function makeMockProvider(opts: {
  id: string;
  providerName?: string;
  model?: string;
  dimensions: number;
  handler: (
    buf: Buffer,
    mime: string,
    options?: EmbedImageOptions
  ) => Promise<Float32Array>;
}): EmbeddingProvider {
  const providerName = opts.providerName ?? opts.id;
  const model = opts.model ?? opts.id;
  return {
    id: opts.id,
    providerName,
    model,
    dimensions: opts.dimensions,
    async embedImage(buf, mime, options): Promise<EmbeddingResult> {
      const start = performance.now();
      const vec = await opts.handler(buf, mime, options);
      return {
        vector: l2Normalize(vec),
        provider: providerName,
        model,
        modelKey: opts.id,
        dimensions: vec.length,
        durationMs: Math.round((performance.now() - start) * 100) / 100,
      };
    },
  };
}

function makeIndexWithModel(
  modelKey: string,
  dims: number,
  artworkId = "art-1"
): VectorIndex {
  const idx = new VectorIndex();
  idx.setActiveModelKey(modelKey);
  const vec = new Float32Array(dims);
  vec[0] = 1;
  idx.upsertVectorForModel(modelKey, {
    referenceImageId: `ref-${modelKey}`,
    artworkId,
    vector: vec,
  });
  return idx;
}

describe("EmbeddingOrchestrator resilience & concurrency", () => {
  it("1. handles successful primary provider request", async () => {
    const img = await createSyntheticArtwork("sunset", 64, 64);
    const idx = makeIndexWithModel("google/gemini-embedding-2", 4);
    const primary = makeMockProvider({
      id: "google/gemini-embedding-2",
      providerName: "openrouter",
      dimensions: 4,
      handler: async () => new Float32Array([1, 0, 0, 0]),
    });

    const orch = new EmbeddingOrchestrator({
      slots: [
        { id: "primary", provider: primary, maxConcurrency: 10, timeoutMs: 500 },
      ],
      resilience: makeResilienceOverrides(),
    });

    const res = await orch.embedForSearch(img, "image/png", idx);
    expect(res.embedding.modelKey).toBe("google/gemini-embedding-2");
    expect(res.embedding.dimensions).toBe(4);
    expect(res.failovers).toBe(0);
    expect(res.cacheHit).toBe(false);
  });

  it("2. retries on primary provider timeout and fails over when exhausted", async () => {
    const img = await createSyntheticArtwork("ocean", 64, 64);
    const idx = makeIndexWithModel("google/gemini-embedding-2", 4);
    idx.upsertVectorForModel("fallback-a", {
      referenceImageId: "ref-fb",
      artworkId: "art-1",
      vector: new Float32Array([1, 0, 0, 0]),
    });

    let primaryCalls = 0;
    const primary = makeMockProvider({
      id: "google/gemini-embedding-2",
      providerName: "openrouter",
      dimensions: 4,
      handler: async () => {
        primaryCalls += 1;
        throw new EmbeddingProviderError("timed out", {
          code: "TIMEOUT",
          provider: "openrouter",
          retryable: true,
        });
      },
    });
    const fallback = makeMockProvider({
      id: "fallback-a",
      providerName: "openrouter",
      dimensions: 4,
      handler: async () => new Float32Array([1, 0, 0, 0]),
    });

    const orch = new EmbeddingOrchestrator({
      slots: [
        { id: "p", provider: primary, maxConcurrency: 5, timeoutMs: 100 },
        { id: "fb", provider: fallback, maxConcurrency: 5, timeoutMs: 100 },
      ],
      resilience: makeResilienceOverrides({ maxRetriesPerProvider: 1 }),
    });

    const res = await orch.embedForSearch(img, "image/png", idx);
    expect(primaryCalls).toBe(2); // 1 initial + 1 retry
    expect(res.embedding.modelKey).toBe("fallback-a");
    expect(res.failovers).toBe(1);
  });

  it("3. respects Retry-After on 429 and succeeds on retry", async () => {
    const img = await createSyntheticArtwork("forest", 64, 64);
    const idx = makeIndexWithModel("google/gemini-embedding-2", 4);
    let calls = 0;

    const provider = new OpenRouterEmbeddingProvider({
      apiKey: "or-key",
      model: "google/gemini-embedding-2",
      dimensions: 4,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response("rate limited", {
            status: 429,
            headers: { "Retry-After": "0.02" },
          });
        }
        return new Response(
          JSON.stringify({ data: [{ embedding: [1, 0, 0, 0] }] }),
          { status: 200 }
        );
      },
    });

    const orch = new EmbeddingOrchestrator({
      slots: [{ id: "or", provider, maxConcurrency: 5, timeoutMs: 500 }],
      resilience: makeResilienceOverrides({ maxRetriesPerProvider: 1 }),
    });

    const res = await orch.embedForSearch(img, "image/png", idx);
    expect(calls).toBe(2);
    expect(res.embedding.modelKey).toBe("google/gemini-embedding-2");
    expect(orch.metrics.rateLimit429).toBe(1);
    expect(orch.metrics.retries).toBe(1);
  });

  it("4. handles 5xx from primary and fails over to secondary", async () => {
    const img = await createSyntheticArtwork("stripes", 64, 64);
    const idx = makeIndexWithModel("google/gemini-embedding-2", 4);
    idx.upsertVectorForModel("nvidia/nemotron-3.5-embed-1b", {
      referenceImageId: "ref-nv",
      artworkId: "art-1",
      vector: new Float32Array([1, 0, 0, 0]),
    });

    const p500 = new OpenRouterEmbeddingProvider({
      apiKey: "or-key",
      model: "google/gemini-embedding-2",
      dimensions: 4,
      fetchImpl: async () => new Response("server error", { status: 503 }),
    });
    const pNv = new OpenRouterEmbeddingProvider({
      apiKey: "or-key",
      model: "nvidia/nemotron-3.5-embed-1b",
      dimensions: 4,
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: [{ embedding: [1, 0, 0, 0] }] }), {
          status: 200,
        }),
    });

    const orch = new EmbeddingOrchestrator({
      slots: [
        { id: "gemini", provider: p500, maxConcurrency: 5, timeoutMs: 500 },
        { id: "nemotron", provider: pNv, maxConcurrency: 5, timeoutMs: 500 },
      ],
      resilience: makeResilienceOverrides({ maxRetriesPerProvider: 1 }),
    });

    const res = await orch.embedForSearch(img, "image/png", idx);
    expect(res.embedding.modelKey).toBe("nvidia/nemotron-3.5-embed-1b");
    expect(orch.metrics.upstream5xx).toBe(2);
    expect(orch.metrics.failovers).toBe(1);
  });

  it("5. does not retry invalid credentials (401) on same provider", async () => {
    const img = await createSyntheticArtwork("sunset", 64, 64);
    const idx = makeIndexWithModel("google/gemini-embedding-2", 4);
    let calls = 0;

    const p401 = new OpenRouterEmbeddingProvider({
      apiKey: "bad-key",
      model: "google/gemini-embedding-2",
      dimensions: 4,
      fetchImpl: async () => {
        calls += 1;
        return new Response("unauthorized", { status: 401 });
      },
    });

    const orch = new EmbeddingOrchestrator({
      slots: [{ id: "gemini", provider: p401, maxConcurrency: 5, timeoutMs: 500 }],
      resilience: makeResilienceOverrides({ maxRetriesPerProvider: 3 }),
    });

    await expect(
      orch.embedForSearch(img, "image/png", idx)
    ).rejects.toMatchObject({ code: "AUTH_ERROR" });
    expect(calls).toBe(1); // Not retried!
  });

  it("6. rejects malformed embedding response and fails over", async () => {
    const img = await createSyntheticArtwork("ocean", 64, 64);
    const idx = makeIndexWithModel("google/gemini-embedding-2", 4);
    idx.upsertVectorForModel("local:Xenova/dinov2-small", {
      referenceImageId: "ref-local",
      artworkId: "art-1",
      vector: new Float32Array([1, 0, 0]),
    });

    const pBad = new OpenRouterEmbeddingProvider({
      apiKey: "or-key",
      model: "google/gemini-embedding-2",
      dimensions: 4,
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: [{ embedding: [1, 2] }] }), {
          status: 200,
        }),
    });
    const pLocal = makeMockProvider({
      id: "local:Xenova/dinov2-small",
      providerName: "local-dinov2",
      model: "Xenova/dinov2-small",
      dimensions: 3,
      handler: async () => new Float32Array([1, 0, 0]),
    });

    const orch = new EmbeddingOrchestrator({
      slots: [
        { id: "gemini", provider: pBad, maxConcurrency: 5, timeoutMs: 500 },
        { id: "local", provider: pLocal, maxConcurrency: 1, timeoutMs: 500 },
      ],
      resilience: makeResilienceOverrides({ maxRetriesPerProvider: 0 }),
    });

    const res = await orch.embedForSearch(img, "image/png", idx);
    expect(res.embedding.modelKey).toBe("local:Xenova/dinov2-small");
  });

  it("7. supports same-model provider failover", async () => {
    const img = await createSyntheticArtwork("forest", 64, 64);
    const idx = makeIndexWithModel("shared-model", 4);

    const endpointA = makeMockProvider({
      id: "shared-model",
      providerName: "endpoint-a",
      dimensions: 4,
      handler: async () => {
        throw new EmbeddingProviderError("down", {
          code: "UPSTREAM_ERROR",
          provider: "endpoint-a",
          retryable: true,
        });
      },
    });
    const endpointB = makeMockProvider({
      id: "shared-model",
      providerName: "endpoint-b",
      dimensions: 4,
      handler: async () => new Float32Array([1, 0, 0, 0]),
    });

    const orch = new EmbeddingOrchestrator({
      slots: [
        { id: "ep-a", provider: endpointA, maxConcurrency: 5, timeoutMs: 200 },
        { id: "ep-b", provider: endpointB, maxConcurrency: 5, timeoutMs: 200 },
      ],
      resilience: makeResilienceOverrides({ maxRetriesPerProvider: 0 }),
    });

    const res = await orch.embedForSearch(img, "image/png", idx);
    expect(res.embedding.provider).toBe("endpoint-b");
    expect(res.embedding.modelKey).toBe("shared-model");
  });

  it("8 & 9 & 10. different-model fallback only runs when matching index exists, skipping unindexed models to local DINOv2", async () => {
    const img = await createSyntheticArtwork("sunset", 64, 64);
    const idx = new VectorIndex();
    idx.setActiveModelKey("model-primary");
    idx.upsertVectorForModel("model-primary", {
      referenceImageId: "r1",
      artworkId: "art-1",
      vector: new Float32Array([1, 0, 0, 0]),
    });
    // Note: "model-unindexed" has NO index in VectorIndex!
    // "local:Xenova/dinov2-small" DOES have a 3D index.
    idx.upsertVectorForModel("local:Xenova/dinov2-small", {
      referenceImageId: "r2",
      artworkId: "art-1",
      vector: new Float32Array([1, 0, 0]),
    });

    let unindexedCalled = false;
    const primary = makeMockProvider({
      id: "model-primary",
      dimensions: 4,
      handler: async () => {
        throw new EmbeddingProviderError("down", {
          code: "UPSTREAM_ERROR",
          provider: "primary",
          retryable: false,
        });
      },
    });
    const unindexed = makeMockProvider({
      id: "model-unindexed",
      dimensions: 8,
      handler: async () => {
        unindexedCalled = true;
        return new Float32Array(8).fill(1);
      },
    });
    const localFallback = makeMockProvider({
      id: "local:Xenova/dinov2-small",
      providerName: "local-dinov2",
      model: "Xenova/dinov2-small",
      dimensions: 3,
      handler: async () => new Float32Array([1, 0, 0]),
    });

    const orch = new EmbeddingOrchestrator({
      slots: [
        { id: "p", provider: primary, maxConcurrency: 5, timeoutMs: 200 },
        { id: "u", provider: unindexed, maxConcurrency: 5, timeoutMs: 200 },
        { id: "l", provider: localFallback, maxConcurrency: 1, timeoutMs: 200 },
      ],
      resilience: makeResilienceOverrides({ maxRetriesPerProvider: 0 }),
    });

    const res = await orch.embedForSearch(img, "image/png", idx);
    expect(unindexedCalled).toBe(false);
    expect(res.embedding.modelKey).toBe("local:Xenova/dinov2-small");
    expect(orch.metrics.localFallbacks).toBe(1);
  });

  it("11. returns explicit UNAVAILABLE error when all providers fail", async () => {
    const img = await createSyntheticArtwork("ocean", 64, 64);
    const idx = makeIndexWithModel("m1", 4);
    const failing = makeMockProvider({
      id: "m1",
      dimensions: 4,
      handler: async () => {
        throw new EmbeddingProviderError("all down", {
          code: "UPSTREAM_ERROR",
          provider: "m1",
          retryable: false,
        });
      },
    });

    const orch = new EmbeddingOrchestrator({
      slots: [{ id: "m1", provider: failing, maxConcurrency: 5, timeoutMs: 200 }],
      resilience: makeResilienceOverrides({ maxRetriesPerProvider: 0 }),
    });

    await expect(
      orch.embedForSearch(img, "image/png", idx)
    ).rejects.toBeInstanceOf(EmbeddingProviderError);
  });

  it("12. circuit breaker opens after threshold and recovers via half-open", async () => {
    let nowMs = 1000;
    const cb = new CircuitBreaker({
      name: "test-cb",
      failureThreshold: 2,
      resetTimeoutMs: 500,
      now: () => nowMs,
    });

    expect(cb.getState()).toBe("closed");
    expect(cb.canExecute()).toBe(true);
    cb.recordFailure();
    expect(cb.getState()).toBe("closed");
    cb.recordFailure();
    expect(cb.getState()).toBe("open");
    expect(cb.canExecute()).toBe(false);

    nowMs += 500;
    expect(cb.getState()).toBe("half_open");
    expect(cb.canExecute()).toBe(true);
    expect(cb.canExecute()).toBe(false); // only 1 probe allowed
    cb.recordSuccess();
    expect(cb.getState()).toBe("closed");
    expect(cb.canExecute()).toBe(true);
  });

  it("13. enforces retry limits and bounded total retry time", async () => {
    const img = await createSyntheticArtwork("forest", 64, 64);
    const idx = makeIndexWithModel("m1", 4);
    let calls = 0;

    const slowRetryable = makeMockProvider({
      id: "m1",
      dimensions: 4,
      handler: async () => {
        calls += 1;
        throw new EmbeddingProviderError("err", {
          code: "UPSTREAM_ERROR",
          provider: "m1",
          retryable: true,
        });
      },
    });

    const orch = new EmbeddingOrchestrator({
      slots: [
        { id: "m1", provider: slowRetryable, maxConcurrency: 5, timeoutMs: 200 },
      ],
      resilience: makeResilienceOverrides({ maxRetriesPerProvider: 2 }),
    });

    await expect(orch.embedForSearch(img, "image/png", idx)).rejects.toThrow();
    expect(calls).toBe(3); // 1 + 2 retries
    expect(orch.metrics.retries).toBe(2);
  });

  it("14. rejects cleanly on queue saturation", async () => {
    const sem = new BoundedSemaphore({
      name: "sat-test",
      maxConcurrency: 1,
      maxQueueSize: 1,
    });

    const release1 = await sem.acquire();
    const p2 = sem.acquire(); // queued (1/1)
    await expect(sem.acquire()).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });

    release1();
    const release2 = await p2;
    release2();
  });

  it("15. supports per-request cancellation", async () => {
    const img = await createSyntheticArtwork("sunset", 64, 64);
    const idx = makeIndexWithModel("m1", 4);
    const ac = new AbortController();

    const slow = makeMockProvider({
      id: "m1",
      dimensions: 4,
      handler: async (_b, _m, opts) =>
        new Promise((_res, rej) => {
          opts?.signal?.addEventListener("abort", () => {
            rej(new DOMException("Aborted", "AbortError"));
          });
        }),
    });

    const orch = new EmbeddingOrchestrator({
      slots: [{ id: "m1", provider: slow, maxConcurrency: 5, timeoutMs: 5000 }],
      resilience: makeResilienceOverrides(),
    });

    const promise = orch.embedForSearch(img, "image/png", idx, {
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 20);
    await expect(promise).rejects.toMatchObject({ code: "CANCELLED" });
  });

  it("16. graceful shutdown waits for in-flight requests and rejects new ones", async () => {
    const img = await createSyntheticArtwork("ocean", 64, 64);
    const idx = makeIndexWithModel("m1", 4);
    let completed = false;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const slow = makeMockProvider({
      id: "m1",
      dimensions: 4,
      handler: async () => {
        markStarted();
        await new Promise((r) => setTimeout(r, 40));
        completed = true;
        return new Float32Array([1, 0, 0, 0]);
      },
    });

    const orch = new EmbeddingOrchestrator({
      slots: [{ id: "m1", provider: slow, maxConcurrency: 2, timeoutMs: 1000 }],
      resilience: makeResilienceOverrides(),
    });

    const inFlight = orch.embedForSearch(img, "image/png", idx);
    await started;
    const shutdownPromise = orch.shutdown(1000);

    await expect(orch.embedForSearch(img, "image/png", idx)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });

    const [, result] = await Promise.all([shutdownPromise, inFlight]);
    expect(completed).toBe(true);
    expect(result).toMatchObject({ cacheHit: false });
  });

  it("17. caches embeddings per modelKey and never crosses model boundaries", async () => {
    const img = await createSyntheticArtwork("stripes", 64, 64);
    const idx = new VectorIndex();
    idx.setActiveModelKey("model-a");
    idx.upsertVectorForModel("model-a", {
      referenceImageId: "ra",
      artworkId: "art-1",
      vector: new Float32Array([1, 0, 0, 0]),
    });
    idx.upsertVectorForModel("model-b", {
      referenceImageId: "rb",
      artworkId: "art-1",
      vector: new Float32Array([0, 1, 0, 0]),
    });

    let callsA = 0;
    const providerA = makeMockProvider({
      id: "model-a",
      dimensions: 4,
      handler: async () => {
        callsA += 1;
        return new Float32Array([1, 0, 0, 0]);
      },
    });

    const orch = new EmbeddingOrchestrator({
      slots: [{ id: "a", provider: providerA, maxConcurrency: 5, timeoutMs: 500 }],
      resilience: makeResilienceOverrides(),
    });

    const r1 = await orch.embedForSearch(img, "image/png", idx);
    const r2 = await orch.embedForSearch(img, "image/png", idx);
    expect(r1.cacheHit).toBe(false);
    expect(r2.cacheHit).toBe(true);
    expect(callsA).toBe(1);
    expect(orch.cache.get("model-b", r1.imageHash)).toBeNull();
  });

  it("18. processes 30 concurrent uploads with bounded concurrency", async () => {
    const idx = makeIndexWithModel("m1", 4);
    let maxInFlight = 0;
    let inFlight = 0;

    const provider = makeMockProvider({
      id: "m1",
      providerName: "openrouter",
      dimensions: 4,
      handler: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return new Float32Array([1, 0, 0, 0]);
      },
    });

    const orch = new EmbeddingOrchestrator({
      slots: [{ id: "m1", provider, maxConcurrency: 12, timeoutMs: 2000 }],
      resilience: makeResilienceOverrides({
        remoteMaxConcurrency: 12,
        queueMaxSize: 40,
        cacheMaxEntries: 0, // disable cache so all 30 hit provider
      }),
    });

    const img = await createSyntheticArtwork("sunset", 64, 64);
    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        orch.embedForSearch(img, "image/png", idx)
      )
    );

    expect(results).toHaveLength(30);
    expect(maxInFlight).toBeLessThanOrEqual(12);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(orch.metrics.requestsSucceeded).toBe(30);
  });
});
