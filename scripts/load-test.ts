import http from "node:http";
import { serve } from "@hono/node-server";
import sharp from "sharp";
import { createApp } from "../server/src/app.js";
import { loadConfig } from "../server/src/config.js";
import { openDatabase } from "../server/src/db.js";
import { EmbeddingOrchestrator } from "../server/src/pipeline/orchestrator.js";
import { EmbeddingProviderError } from "../server/src/providers/errors.js";
import type {
  EmbeddingProvider,
  EmbeddingResult,
} from "../server/src/providers/types.js";
import { DisabledTieBreakerProvider } from "../server/src/providers/openaiCompatTieBreaker.js";
import { l2Normalize, VectorIndex } from "../server/src/vectorIndex.js";

interface SimulatedScenarioOptions {
  primaryBaseLatencyMs: number;
  primaryFailureRate: number;
  secondaryBaseLatencyMs: number;
  secondaryFailureRate: number;
  localLatencyMs: number;
}

function createSimulatedProvider(opts: {
  id: string;
  providerName: string;
  model: string;
  dimensions: number;
  baseLatencyMs: number;
  failureRate: number;
}): EmbeddingProvider {
  return {
    id: opts.id,
    providerName: opts.providerName,
    model: opts.model,
    dimensions: opts.dimensions,
    async embedImage(_buf, _mime, embedOpts): Promise<EmbeddingResult> {
      const start = performance.now();
      const jitter = Math.random() * opts.baseLatencyMs * 0.4;
      const delay = opts.baseLatencyMs + jitter;

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delay);
        embedOpts?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "TimeoutError"));
          },
          { once: true }
        );
      });

      if (Math.random() < opts.failureRate) {
        const is429 = Math.random() < 0.5;
        throw new EmbeddingProviderError(
          is429 ? "Simulated 429" : "Simulated 503",
          {
            code: is429 ? "RATE_LIMITED" : "UPSTREAM_ERROR",
            provider: opts.providerName,
            model: opts.model,
            statusCode: is429 ? 429 : 503,
            retryable: true,
            retryAfterMs: is429 ? 50 : undefined,
          }
        );
      }

      const vec = new Float32Array(opts.dimensions);
      vec[0] = 1;
      vec[1] = 0.1;
      return {
        vector: l2Normalize(vec),
        provider: opts.providerName,
        model: opts.model,
        modelKey: opts.id,
        dimensions: opts.dimensions,
        durationMs: Math.round((performance.now() - start) * 100) / 100,
      };
    },
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(p * sorted.length) - 1)
  );
  return Math.round(sorted[idx] * 100) / 100;
}

async function createSampleJpeg(seed: number): Promise<Buffer> {
  return sharp({
    create: {
      width: 400,
      height: 400,
      channels: 3,
      background: {
        r: (seed * 47) % 255,
        g: (seed * 83) % 255,
        b: (seed * 131) % 255,
      },
    },
  })
    .jpeg({ quality: 82 })
    .toBuffer();
}

async function sendScan(
  baseUrl: string,
  jpegBuffer: Buffer,
  idx: number
): Promise<{ status: number; latencyMs: number; provider?: string }> {
  const start = performance.now();
  const form = new FormData();
  form.append(
    "image",
    new Blob([jpegBuffer], { type: "image/jpeg" }),
    `scan-${idx}.jpg`
  );
  const res = await fetch(`${baseUrl}/api/scan`, {
    method: "POST",
    body: form,
  });
  const latencyMs = Math.round((performance.now() - start) * 100) / 100;
  let provider: string | undefined;
  if (res.ok) {
    const json = (await res.json()) as { provider?: string };
    provider = json.provider;
  } else {
    await res.text().catch(() => {});
  }
  return { status: res.status, latencyMs, provider };
}

async function runPhase(
  name: string,
  baseUrl: string,
  images: Buffer[],
  requests: number,
  concurrency: number
) {
  const results: Array<{ status: number; latencyMs: number; provider?: string }> = [];
  let cursor = 0;
  const phaseStart = performance.now();

  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= requests) return;
      const img = images[i % images.length];
      results.push(await sendScan(baseUrl, img, i));
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, requests) }, () => worker())
  );
  const totalSec = (performance.now() - phaseStart) / 1000;
  const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
  const okCount = results.filter((r) => r.status === 200).length;
  const errCount = results.length - okCount;
  const dist: Record<string, number> = {};
  for (const r of results) {
    const key = r.provider ?? `http_${r.status}`;
    dist[key] = (dist[key] ?? 0) + 1;
  }

  return {
    name,
    requests,
    concurrency,
    durationSec: Math.round(totalSec * 100) / 100,
    throughputRps: Math.round((requests / totalSec) * 100) / 100,
    p50Ms: percentile(latencies, 0.5),
    p95Ms: percentile(latencies, 0.95),
    p99Ms: percentile(latencies, 0.99),
    errorRatePct: Math.round((errCount / requests) * 10000) / 100,
    providerDistribution: dist,
  };
}

async function main() {
  const scenario: SimulatedScenarioOptions = {
    primaryBaseLatencyMs: 220,
    primaryFailureRate: 0.12, // 12% simulated transient 429/503 failures
    secondaryBaseLatencyMs: 260,
    secondaryFailureRate: 0.05,
    localLatencyMs: 380,
  };

  const config = loadConfig(
    {
      PORT: "0",
      DATA_DIR: "/tmp/image-to-link-loadtest",
      ADMIN_PASSWORD: "loadtest-admin-password",
      SESSION_SECRET: "loadtest-session-secret-long-enough",
    },
    {
      rateLimits: { scan: { max: 10_000, windowMs: 60_000 } },
      resilience: {
        maxRetriesPerProvider: 1,
        initialBackoffMs: 40,
        maxBackoffMs: 200,
        requestDeadlineMs: 8000,
        circuitBreakerFailureThreshold: 4,
        circuitBreakerResetMs: 2000,
        remoteMaxConcurrency: 24,
        localMaxConcurrency: 1,
        preprocessMaxConcurrency: 16,
        queueMaxSize: 64,
        cacheMaxEntries: 0, // Disable cache to stress-test full pipeline under load
      },
    }
  );

  const db = openDatabase(":memory:");
  const vectorIndex = new VectorIndex();
  const primaryId = "google/gemini-embedding-2";
  const secondaryId = "nvidia/nemotron-3.5-embed-1b";
  const localId = "local:Xenova/dinov2-small";

  vectorIndex.setActiveModelKey(primaryId);
  for (const [modelKey, dims] of [
    [primaryId, 1536],
    [secondaryId, 2048],
    [localId, 384],
  ] as const) {
    const vec = new Float32Array(dims);
    vec[0] = 1;
    vec[1] = 0.1;
    vectorIndex.upsertVectorForModel(modelKey, {
      referenceImageId: `ref-${modelKey}`,
      artworkId: "art-load-1",
      vector: vec,
    });
  }
  db.prepare(
    `INSERT INTO artworks (id, slug, title, story, created_at, updated_at)
     VALUES ('art-load-1', 'load-art', 'Load Art', 'Story', '2026-01-01', '2026-01-01')`
  ).run();

  const primary = createSimulatedProvider({
    id: primaryId,
    providerName: "openrouter",
    model: primaryId,
    dimensions: 1536,
    baseLatencyMs: scenario.primaryBaseLatencyMs,
    failureRate: scenario.primaryFailureRate,
  });
  const secondary = createSimulatedProvider({
    id: secondaryId,
    providerName: "openrouter",
    model: secondaryId,
    dimensions: 2048,
    baseLatencyMs: scenario.secondaryBaseLatencyMs,
    failureRate: scenario.secondaryFailureRate,
  });
  const localFallback = createSimulatedProvider({
    id: localId,
    providerName: "local-dinov2",
    model: "Xenova/dinov2-small",
    dimensions: 384,
    baseLatencyMs: scenario.localLatencyMs,
    failureRate: 0,
  });

  const orchestrator = new EmbeddingOrchestrator({
    slots: [
      { id: "openrouter-gemini", provider: primary, maxConcurrency: 24, timeoutMs: 2500 },
      { id: "openrouter-nemotron", provider: secondary, maxConcurrency: 24, timeoutMs: 2500 },
      { id: "local-dinov2", provider: localFallback, maxConcurrency: 1, timeoutMs: 4000 },
    ],
    resilience: config.resilience,
  });

  const app = createApp({
    config,
    db,
    vectorIndex,
    embeddingProvider: primary,
    tieBreakerProvider: new DisabledTieBreakerProvider(),
    orchestrator,
  });

  const server = serve({
    fetch: app.fetch,
    port: 0,
    hostname: "127.0.0.1",
    overrideGlobalObjects: false,
  }) as unknown as http.Server;

  await new Promise<void>((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 3000;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Generate 30 distinct synthetic JPEGs so each concurrent user uploads a unique image
  const images = await Promise.all(
    Array.from({ length: 30 }, (_, i) => createSampleJpeg(i + 1))
  );

  const memBefore = process.memoryUsage();
  const cpuBefore = process.cpuUsage();

  const phases = [];
  phases.push(await runPhase("1. Single Burst (30 concurrent)", baseUrl, images, 30, 30));
  phases.push(await runPhase("2. Repeated Bursts (3x30 = 90 reqs)", baseUrl, images, 90, 30));
  phases.push(await runPhase("3. Sustained Load (150 reqs @ 30 conc)", baseUrl, images, 150, 30));

  const cpuAfter = process.cpuUsage(cpuBefore);
  const memAfter = process.memoryUsage();
  const obs = orchestrator.getObservabilitySnapshot();

  const report = {
    note: "Simulated provider latency & failure load test (NOT live OpenRouter API calls)",
    scenario,
    phases,
    pipelineObservability: obs,
    resources: {
      rssBeforeMb: Math.round((memBefore.rss / 1024 / 1024) * 10) / 10,
      rssAfterMb: Math.round((memAfter.rss / 1024 / 1024) * 10) / 10,
      heapUsedBeforeMb: Math.round((memBefore.heapUsed / 1024 / 1024) * 10) / 10,
      heapUsedAfterMb: Math.round((memAfter.heapUsed / 1024 / 1024) * 10) / 10,
      cpuUserMs: Math.round(cpuAfter.user / 1000),
      cpuSystemMs: Math.round(cpuAfter.system / 1000),
    },
  };

  console.log(JSON.stringify(report, null, 2));

  await orchestrator.shutdown(2000);
  server.close();
  db.close();
}

main().catch((err) => {
  console.error("Load test failed:", err);
  process.exit(1);
});
