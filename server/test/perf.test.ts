import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { DevLocalEmbeddingProvider } from "../src/providers/devLocal.js";
import { DisabledTieBreakerProvider } from "../src/providers/openaiCompatTieBreaker.js";
import { VectorIndex } from "../src/vectorIndex.js";
import { createSyntheticArtwork, makeTempDir } from "./helpers.js";

let pipelineCalls = 0;
let inFlightExtractions = 0;
let maxInFlightExtractions = 0;
let shouldFailNextExtraction = false;

vi.mock("@huggingface/transformers", () => {
  class MockRawImage {
    constructor(
      public readonly data: Uint8ClampedArray,
      public readonly width: number,
      public readonly height: number,
      public readonly channels: number
    ) {}
  }

  return {
    env: { cacheDir: "" },
    RawImage: MockRawImage,
    pipeline: async () => {
      pipelineCalls += 1;
      return async (_rawImage: unknown) => {
        inFlightExtractions += 1;
        maxInFlightExtractions = Math.max(
          maxInFlightExtractions,
          inFlightExtractions
        );
        try {
          await new Promise((resolve) => setTimeout(resolve, 25));
          if (shouldFailNextExtraction) {
            shouldFailNextExtraction = false;
            throw new Error("Simulated inference failure");
          }
          const data = new Float32Array(384);
          data[0] = 1;
          return { data, dims: [1, 384] };
        } finally {
          inFlightExtractions -= 1;
        }
      };
    },
  };
});

const tempDirs: string[] = [];

function createTestContext() {
  const tmpDir = makeTempDir("art-booth-perf-");
  tempDirs.push(tmpDir);

  const webDistDir = path.join(tmpDir, "web-dist");
  fs.mkdirSync(path.join(webDistDir, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(webDistDir, "index.html"),
    "<!doctype html><html><body>Booth</body></html>"
  );
  fs.writeFileSync(
    path.join(webDistDir, "assets", "app.js"),
    "console.log('booth');"
  );

  const config = loadConfig(
    {
      DATA_DIR: tmpDir,
      ADMIN_PASSWORD: "secret-booth-password",
      SESSION_SECRET: "test-session-secret-long-enough",
    },
    { embedding: { provider: "dev-local" } }
  );
  config.webDistDir = webDistDir;

  const db = openDatabase(config.dbPath);
  const vectorIndex = new VectorIndex();
  const app = createApp({
    config,
    db,
    vectorIndex,
    embeddingProvider: new DevLocalEmbeddingProvider(),
    tieBreakerProvider: new DisabledTieBreakerProvider(),
  });

  return { tmpDir, webDistDir, config, db, app };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Performance, streaming, ETag, and security headers", () => {
  it("streams /media/:filename with ETag, 304 Not Modified, and X-Content-Type-Options: nosniff", async () => {
    const { app, config, db } = createTestContext();
    try {
      const samplePng = await createSyntheticArtwork("sunset", 128, 128);
      fs.mkdirSync(config.uploadsDir, { recursive: true });
      const filePath = path.join(config.uploadsDir, "sample.png");
      fs.writeFileSync(filePath, samplePng);

      const res1 = await app.request("/media/sample.png");
      expect(res1.status).toBe(200);
      expect(res1.headers.get("content-type")).toBe("image/png");
      expect(res1.headers.get("content-length")).toBe(String(samplePng.length));
      expect(res1.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res1.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable"
      );

      const etag = res1.headers.get("etag");
      expect(etag).toMatch(/^W\/"\d+-\d+"$/);
      expect(res1.body).toBeInstanceOf(ReadableStream);

      const streamedBytes = Buffer.from(await res1.arrayBuffer());
      expect(streamedBytes.equals(samplePng)).toBe(true);

      const res304 = await app.request("/media/sample.png", {
        headers: { "If-None-Match": etag! },
      });
      expect(res304.status).toBe(304);
      expect(res304.headers.get("etag")).toBe(etag);
      expect(res304.headers.get("x-content-type-options")).toBe("nosniff");
      expect((await res304.arrayBuffer()).byteLength).toBe(0);

      // Comma-separated If-None-Match list should also match
      const res304List = await app.request("/media/sample.png", {
        headers: { "If-None-Match": `"other-tag", ${etag!}` },
      });
      expect(res304List.status).toBe(304);
    } finally {
      db.close();
    }
  });

  it("serves static assets and SPA fallback with ETag, 304, and nosniff", async () => {
    const { app, db } = createTestContext();
    try {
      const assetRes = await app.request("/assets/app.js");
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toBe(
        "application/javascript; charset=utf-8"
      );
      expect(assetRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(assetRes.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable"
      );
      const assetEtag = assetRes.headers.get("etag");
      expect(assetEtag).toBeTruthy();
      expect(await assetRes.text()).toBe("console.log('booth');");

      const asset304 = await app.request("/assets/app.js", {
        headers: { "If-None-Match": assetEtag! },
      });
      expect(asset304.status).toBe(304);
      expect(asset304.headers.get("x-content-type-options")).toBe("nosniff");

      const spaRes = await app.request("/some/spa/route");
      expect(spaRes.status).toBe(200);
      expect(spaRes.headers.get("content-type")).toBe(
        "text/html; charset=utf-8"
      );
      expect(spaRes.headers.get("cache-control")).toBe("no-cache");
      expect(spaRes.headers.get("x-content-type-options")).toBe("nosniff");
      const spaEtag = spaRes.headers.get("etag");
      expect(spaEtag).toBeTruthy();

      const spa304 = await app.request("/some/spa/route", {
        headers: { "If-None-Match": spaEtag! },
      });
      expect(spa304.status).toBe(304);
    } finally {
      db.close();
    }
  });

  it("applies distinct Cache-Control policies for sw.js, index.html, and root static files", async () => {
    const { app, config, db } = createTestContext();
    try {
      fs.writeFileSync(path.join(config.webDistDir, "sw.js"), "self.skipWaiting();");
      fs.writeFileSync(
        path.join(config.webDistDir, "manifest.webmanifest"),
        '{"name":"Art Booth"}'
      );
      fs.writeFileSync(path.join(config.webDistDir, "icon-192.png"), "png-bytes");

      const swRes = await app.request("/sw.js");
      expect(swRes.status).toBe(200);
      expect(swRes.headers.get("cache-control")).toBe("no-cache");

      const indexRes = await app.request("/index.html");
      expect(indexRes.status).toBe(200);
      expect(indexRes.headers.get("cache-control")).toBe("no-cache");

      const manifestRes = await app.request("/manifest.webmanifest");
      expect(manifestRes.status).toBe(200);
      expect(manifestRes.headers.get("content-type")).toBe(
        "application/manifest+json; charset=utf-8"
      );
      // Manifest is generated from site_config, so it revalidates.
      expect(manifestRes.headers.get("cache-control")).toBe("no-cache");

      const iconRes = await app.request("/icon-192.png");
      expect(iconRes.status).toBe(200);
      expect(iconRes.headers.get("cache-control")).toBe(
        "public, max-age=86400"
      );
    } finally {
      db.close();
    }
  });
});

describe("LocalDinov2EmbeddingProvider warmup & serialization", () => {
  it("warms up once and serializes concurrent embedImage calls", async () => {
    const { LocalDinov2EmbeddingProvider } = await import(
      "../src/providers/localDinov2.js"
    );

    pipelineCalls = 0;
    inFlightExtractions = 0;
    maxInFlightExtractions = 0;
    shouldFailNextExtraction = false;

    const provider = new LocalDinov2EmbeddingProvider();
    await provider.warmup();
    await provider.warmup();
    expect(pipelineCalls).toBe(1);

    const img = await createSyntheticArtwork("ocean", 64, 64);

    const results = await Promise.all([
      provider.embedImage(img, "image/png"),
      provider.embedImage(img, "image/png"),
      provider.embedImage(img, "image/png"),
    ]);

    expect(results).toHaveLength(3);
    expect(maxInFlightExtractions).toBe(1);
    for (const res of results) {
      expect(res.vector.length).toBe(384);
      expect(res.vector[0]).toBeCloseTo(1, 5);
      expect(res.provider).toBe("local-dinov2");
      expect(res.model).toBe("Xenova/dinov2-small");
      expect(res.modelKey).toBe("local:Xenova/dinov2-small");
    }

    // Ensure a failed inference does not poison the queue for subsequent calls
    shouldFailNextExtraction = true;
    await expect(provider.embedImage(img, "image/png")).rejects.toThrow(
      "Simulated inference failure",
    );
    const recoveredRes = await provider.embedImage(img, "image/png");
    expect(recoveredRes.vector[0]).toBeCloseTo(1, 5);
  });
});
