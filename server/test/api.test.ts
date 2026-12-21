import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { extractCropRegion } from "../src/images.js";
import { EmbeddingOrchestrator } from "../src/pipeline/orchestrator.js";
import { DevLocalEmbeddingProvider } from "../src/providers/devLocal.js";
import { EmbeddingProviderError } from "../src/providers/errors.js";
import { DisabledTieBreakerProvider } from "../src/providers/openaiCompatTieBreaker.js";
import type { EmbeddingProvider, TieBreakerProvider } from "../src/providers/types.js";
import { l2Normalize, VectorIndex } from "../src/vectorIndex.js";
import { createSyntheticArtwork, makeTempDir } from "./helpers.js";

const tempDirs: string[] = [];

function createTestContext(overrides?: {
  embeddingProvider?: EmbeddingProvider;
  tieBreakerProvider?: TieBreakerProvider;
  matchMinConfidence?: number;
  matchMarginThreshold?: number;
}) {
  const tmpDir = makeTempDir();
  tempDirs.push(tmpDir);

  const config = loadConfig(
    {
      DATA_DIR: tmpDir,
      ADMIN_PASSWORD: "secret-booth-password",
      SESSION_SECRET: "test-session-secret-long-enough",
    },
    {
      embedding: { provider: "dev-local" },
      matching: {
        minConfidence: overrides?.matchMinConfidence ?? 0.65,
        marginThreshold: overrides?.matchMarginThreshold ?? 0.06,
      },
    }
  );

  const db = openDatabase(config.dbPath);
  const vectorIndex = new VectorIndex();
  const embeddingProvider =
    overrides?.embeddingProvider ?? new DevLocalEmbeddingProvider();
  const tieBreakerProvider =
    overrides?.tieBreakerProvider ?? new DisabledTieBreakerProvider();

  const app = createApp({
    config,
    db,
    vectorIndex,
    embeddingProvider,
    tieBreakerProvider,
  });

  return { tmpDir, config, db, vectorIndex, app };
}

async function loginAdmin(
  app: ReturnType<typeof createApp>,
  password = "secret-booth-password"
): Promise<string> {
  const res = await app.request("/api/admin/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  expect(setCookie).toContain("HttpOnly");
  return setCookie!.split(";")[0];
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("API integration tests", () => {
  it("protects admin routes with signed HttpOnly cookie auth", async () => {
    const { app, db } = createTestContext();

    const meBefore = await app.request("/api/admin/me");
    expect(await meBefore.json()).toEqual({ authenticated: false });

    const unauthArtworks = await app.request("/api/admin/artworks");
    expect(unauthArtworks.status).toBe(401);

    const badLogin = await app.request("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "wrong" }),
    });
    expect(badLogin.status).toBe(401);

    const cookie = await loginAdmin(app);

    const meAfter = await app.request("/api/admin/me", {
      headers: { Cookie: cookie },
    });
    expect(await meAfter.json()).toEqual({ authenticated: true });

    const forgedRes = await app.request("/api/admin/artworks", {
      headers: { Cookie: "admin_session=tampered.signature" },
    });
    expect(forgedRes.status).toBe(401);

    const authArtworks = await app.request("/api/admin/artworks", {
      headers: { Cookie: cookie },
    });
    expect(authArtworks.status).toBe(200);

    const logoutRes = await app.request("/api/admin/logout", {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");
    db.close();
  });

  it("handles artwork CRUD, media serving, public counters, and cleanup", async () => {
    const { app, db, config, vectorIndex } = createTestContext();
    const cookie = await loginAdmin(app);

    const sunsetBuf = await createSyntheticArtwork("sunset");
    const oceanBuf = await createSyntheticArtwork("ocean");

    const form = new FormData();
    form.append("title", "Golden Sunset");
    form.append("story", "Painted at the end of summer near the harbor.");
    form.append("externalUrl", "https://example.com/sunset");
    form.append(
      "images",
      new File([sunsetBuf], "sunset.png", { type: "image/png" })
    );

    const createRes = await app.request("/api/admin/artworks", {
      method: "POST",
      headers: { Cookie: cookie },
      body: form,
    });
    expect(createRes.status).toBe(201);
    const createdJson = (await createRes.json()) as {
      artwork: {
        id: string;
        slug: string;
        thumbUrl: string;
        imageUrl: string;
        referenceImages: Array<{ id: string }>;
      };
    };
    expect(createdJson.artwork.slug).toBe("golden-sunset");
    expect(createdJson.artwork.referenceImages).toHaveLength(1);
    expect(vectorIndex.size).toBe(1);

    // Media serving + cache headers + path traversal guard
    const mediaRes = await app.request(createdJson.artwork.thumbUrl);
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("content-type")).toBe("image/webp");
    expect(mediaRes.headers.get("cache-control")).toContain("immutable");

    const traversalRes = await app.request("/media/..%2Fapp.db");
    expect(traversalRes.status).toBe(400);

    // Add second reference image
    const addImgForm = new FormData();
    addImgForm.append(
      "images",
      new File([oceanBuf], "alt.png", { type: "image/png" })
    );
    const addImgRes = await app.request(
      `/api/admin/artworks/${createdJson.artwork.id}/images`,
      {
        method: "POST",
        headers: { Cookie: cookie },
        body: addImgForm,
      }
    );
    expect(addImgRes.status).toBe(201);
    expect(vectorIndex.size).toBe(2);

    const addImgJson = (await addImgRes.json()) as {
      referenceImages: Array<{ id: string }>;
    };
    const secondImgId = addImgJson.referenceImages[0].id;

    // Patch primary image & title
    const patchRes = await app.request(
      `/api/admin/artworks/${createdJson.artwork.id}`,
      {
        method: "PATCH",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Golden Harbor Sunset",
          primaryImageId: secondImgId,
        }),
      }
    );
    expect(patchRes.status).toBe(200);

    // Public list & detail view tracking
    const listRes = await app.request("/api/artworks");
    const listJson = (await listRes.json()) as {
      artworks: Array<{ slug: string; title: string }>;
    };
    expect(listJson.artworks).toHaveLength(1);
    expect(listJson.artworks[0].title).toBe("Golden Harbor Sunset");

    const detailNoTrack = await app.request(
      "/api/artworks/golden-sunset?track=0"
    );
    expect(
      ((await detailNoTrack.json()) as { artwork: { viewCount: number } })
        .artwork.viewCount
    ).toBe(0);

    const detailTrack = await app.request("/api/artworks/golden-sunset");
    expect(
      ((await detailTrack.json()) as { artwork: { viewCount: number } }).artwork
        .viewCount
    ).toBe(1);

    const confirmRes = await app.request(
      `/api/artworks/${createdJson.artwork.id}/confirm-scan`,
      { method: "POST" }
    );
    expect(await confirmRes.json()).toEqual({ ok: true, scanCount: 1 });

    // Delete single reference image
    const delImgRes = await app.request(`/api/admin/images/${secondImgId}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(delImgRes.status).toBe(200);
    expect(vectorIndex.size).toBe(1);

    // Delete artwork & verify files + index cleaned up
    const delArtRes = await app.request(
      `/api/admin/artworks/${createdJson.artwork.id}`,
      {
        method: "DELETE",
        headers: { Cookie: cookie },
      }
    );
    expect(delArtRes.status).toBe(200);
    expect(vectorIndex.size).toBe(0);
    expect(fs.readdirSync(config.uploadsDir)).toEqual([]);

    const missingArt = await app.request("/api/artworks/golden-sunset");
    expect(missingArt.status).toBe(404);
    db.close();
  });

  it("scans visitor photos, invokes tie-breaker on ambiguous calls, and degrades gracefully on failure", async () => {
    let tieBreakerShouldFail = false;
    let tieBreakerCalls = 0;

    // Custom deterministic provider so we can test both confident and ambiguous margins reliably
    const controlledEmbedder: EmbeddingProvider = {
      id: "controlled-test",
      providerName: "controlled-test",
      model: "controlled-test",
      dimensions: 3,
      async embedImage(buf) {
        const meta = await sharp(buf).stats();
        const r = meta.channels[0].mean;
        const g = meta.channels[1].mean;
        const b = meta.channels[2].mean;
        const vector = l2Normalize(new Float32Array([r, g, b]));
        return {
          vector,
          provider: "controlled-test",
          model: "controlled-test",
          modelKey: "controlled-test",
          dimensions: 3,
          durationMs: 1,
        };
      },
    };

    let promotedTargetId: string | null = null;
    const mockTieBreaker: TieBreakerProvider = {
      id: "openai-compat",
      async rerank(_query, candidates) {
        tieBreakerCalls += 1;
        if (tieBreakerShouldFail) {
          return { bestArtworkId: null, confidence: "low" };
        }
        const target =
          candidates.find((c) => c.artworkId === promotedTargetId) ??
          candidates[1] ??
          candidates[0];
        return { bestArtworkId: target.artworkId, confidence: "high" };
      },
    };

    const { app, db, config } = createTestContext({
      embeddingProvider: controlledEmbedder,
      tieBreakerProvider: mockTieBreaker,
      matchMinConfidence: 0.9,
      matchMarginThreshold: 0.08,
    });
    const cookie = await loginAdmin(app);

    const imgA = await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 3,
        background: { r: 220, g: 30, b: 30 },
      },
    })
      .png()
      .toBuffer();

    const imgB = await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 3,
        background: { r: 30, g: 30, b: 220 },
      },
    })
      .png()
      .toBuffer();

    const imgC = await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 3,
        background: { r: 35, g: 35, b: 215 },
      },
    })
      .png()
      .toBuffer();

    const uploadArtwork = async (title: string, buf: Buffer) => {
      const f = new FormData();
      f.append("title", title);
      f.append("images", new File([buf], `${title}.png`, { type: "image/png" }));
      const r = await app.request("/api/admin/artworks", {
        method: "POST",
        headers: { Cookie: cookie },
        body: f,
      });
      return ((await r.json()) as { artwork: { id: string } }).artwork.id;
    };

    const redId = await uploadArtwork("Red Piece", imgA);
    await uploadArtwork("Blue Piece 1", imgB);
    const blue2Id = await uploadArtwork("Blue Piece 2", imgC);

    const filesBeforeScan = fs.readdirSync(config.uploadsDir).length;

    // 1. Confident scan -> fast path, no tie-breaker
    const redScanForm = new FormData();
    redScanForm.append(
      "image",
      new File([imgA], "query.jpg", { type: "image/jpeg" })
    );
    const redScanRes = await app.request("/api/scan", {
      method: "POST",
      body: redScanForm,
    });
    expect(redScanRes.status).toBe(200);
    const redScanJson = (await redScanRes.json()) as {
      confidence: string;
      usedTieBreaker: boolean;
      matches: Array<{ artworkId: string }>;
    };
    expect(redScanJson.confidence).toBe("high");
    expect(redScanJson.usedTieBreaker).toBe(false);
    expect(redScanJson.matches[0].artworkId).toBe(redId);
    expect(tieBreakerCalls).toBe(0);

    // Visitor photo must NOT be saved to disk
    expect(fs.readdirSync(config.uploadsDir).length).toBe(filesBeforeScan);

    // 2. Ambiguous scan -> triggers tie-breaker & promotes Blue Piece 2
    promotedTargetId = blue2Id;
    const blueScanForm = new FormData();
    blueScanForm.append(
      "image",
      new File([imgB], "query-blue.jpg", { type: "image/jpeg" })
    );
    const blueScanRes = await app.request("/api/scan", {
      method: "POST",
      body: blueScanForm,
    });
    expect(blueScanRes.status).toBe(200);
    const blueScanJson = (await blueScanRes.json()) as {
      confidence: string;
      usedTieBreaker: boolean;
      matches: Array<{ artworkId: string }>;
    };
    expect(blueScanJson.usedTieBreaker).toBe(true);
    expect(blueScanJson.confidence).toBe("high");
    expect(blueScanJson.matches[0].artworkId).toBe(blue2Id);
    expect(tieBreakerCalls).toBe(1);

    // 3. Tie-breaker returns bestArtworkId: null -> degrades to Stage 1 ranking with low confidence
    tieBreakerShouldFail = true;
    const fallbackForm = new FormData();
    fallbackForm.append(
      "image",
      new File([imgB], "query-blue2.jpg", { type: "image/jpeg" })
    );
    const fallbackRes = await app.request("/api/scan", {
      method: "POST",
      body: fallbackForm,
    });
    expect(fallbackRes.status).toBe(200);
    const fallbackJson = (await fallbackRes.json()) as {
      confidence: string;
      usedTieBreaker: boolean;
      matches: Array<{ artworkId: string }>;
    };
    expect(fallbackJson.usedTieBreaker).toBe(true);
    expect(fallbackJson.confidence).toBe("low");
    expect(fallbackJson.matches).toHaveLength(3);

    // Low confidence with candidates is logged as no_match, not matched,
    // while keeping the candidate list for correction-rate analysis.
    const fallbackLog = db
      .prepare(
        "SELECT outcome, confidence, matched_artwork_id, candidates_json FROM scan_logs ORDER BY id DESC LIMIT 1"
      )
      .get() as {
      outcome: string;
      confidence: string;
      matched_artwork_id: string | null;
      candidates_json: string | null;
    };
    expect(fallbackLog.outcome).toBe("no_match");
    expect(fallbackLog.confidence).toBe("low");
    expect(fallbackLog.matched_artwork_id).toBeTruthy();
    expect(JSON.parse(fallbackLog.candidates_json!)).toHaveLength(3);

    // 4. Reject oversized scan (> 4 MB)
    const oversized = Buffer.alloc(4 * 1024 * 1024 + 10, 0xaa);
    const bigForm = new FormData();
    bigForm.append(
      "image",
      new File([oversized], "huge.jpg", { type: "image/jpeg" })
    );
    const bigRes = await app.request("/api/scan", {
      method: "POST",
      body: bigForm,
    });
    expect(bigRes.status).toBe(413);

    // Check stats aggregation
    const statsRes = await app.request("/api/admin/stats", {
      headers: { Cookie: cookie },
    });
    const statsJson = (await statsRes.json()) as {
      totalScanRequests: number;
      tieBreakerRate: number;
      activeProvider: string;
    };
    expect(statsJson.totalScanRequests).toBe(3);
    expect(statsJson.tieBreakerRate).toBeCloseTo(2 / 3, 2);
    expect(statsJson.activeProvider).toBe("controlled-test");

    db.close();
  });

  it("supports CSV & JSON bulk ZIP import with upsert, row errors, zip-slip protection, and re-index", async () => {
    const { app, db, vectorIndex, config } = createTestContext();
    const cookie = await loginAdmin(app);

    const [sunset, ocean, forest] = await Promise.all([
      createSyntheticArtwork("sunset"),
      createSyntheticArtwork("ocean"),
      createSyntheticArtwork("forest"),
    ]);

    // 1. Zip-slip attempt in archive entry name must be rejected
    const badZip = new AdmZip();
    badZip.addFile("xx/evil.txt", Buffer.from("nope"));
    badZip.addFile("manifest.csv", Buffer.from("title,images\nTest,a.png\n"));
    const badBuf = badZip.toBuffer();
    // Patch "xx/evil.txt" -> "../evil.txt" in central directory & local header (adm-zip strips .. on addFile)
    const patchedBuf = Buffer.from(
      badBuf.toString("binary").replaceAll("xx/evil.txt", "../evil.txt"),
      "binary"
    );
    const badZipForm = new FormData();
    badZipForm.append(
      "archive",
      new File([patchedBuf], "bad.zip", { type: "application/zip" })
    );
    const badZipRes = await app.request("/api/admin/bulk-import", {
      method: "POST",
      headers: { Cookie: cookie },
      body: badZipForm,
    });
    expect(badZipRes.status).toBe(400);

    // 2. Valid CSV bulk import with multi-image row + invalid row
    const csvZip = new AdmZip();
    csvZip.addFile(
      "manifest.csv",
      Buffer.from(
        [
          "slug,title,story,images,external_url",
          'drifting-above,"Drifting Above","Sky story",images/sunset.png;images/ocean.png,https://example.com/1',
          ',"Auto Slug Forest","Tree story",images/forest.png,',
          'broken-row,"Missing Img","Oops",images/does-not-exist.png,',
        ].join("\n")
      )
    );
    csvZip.addFile("images/sunset.png", sunset);
    csvZip.addFile("images/ocean.png", ocean);
    csvZip.addFile("images/forest.png", forest);

    const csvForm = new FormData();
    csvForm.append(
      "archive",
      new File([csvZip.toBuffer()], "bundle.zip", { type: "application/zip" })
    );
    const csvRes = await app.request("/api/admin/bulk-import", {
      method: "POST",
      headers: { Cookie: cookie },
      body: csvForm,
    });
    expect(csvRes.status).toBe(200);
    const csvJson = (await csvRes.json()) as {
      totalRows: number;
      imported: number;
      updated: number;
      imagesAdded: number;
      errors: Array<{ row: number; message: string }>;
    };
    expect(csvJson.totalRows).toBe(3);
    expect(csvJson.imported).toBe(2);
    expect(csvJson.updated).toBe(0);
    expect(csvJson.imagesAdded).toBe(3);
    expect(csvJson.errors).toHaveLength(1);
    expect(csvJson.errors[0].row).toBe(3);
    expect(csvJson.errors[0].message).toContain("does-not-exist.png");
    expect(vectorIndex.size).toBe(3);

    // 3. Re-import via JSON manifest to upsert existing slug metadata
    const jsonZip = new AdmZip();
    jsonZip.addFile(
      "manifest.json",
      Buffer.from(
        JSON.stringify([
          {
            slug: "drifting-above",
            title: "Drifting Above (Updated)",
            story: "Updated story text",
            images: [],
          },
        ])
      )
    );
    const jsonForm = new FormData();
    jsonForm.append(
      "archive",
      new File([jsonZip.toBuffer()], "update.zip", { type: "application/zip" })
    );
    const jsonRes = await app.request("/api/admin/bulk-import", {
      method: "POST",
      headers: { Cookie: cookie },
      body: jsonForm,
    });
    expect(jsonRes.status).toBe(200);
    const jsonSummary = (await jsonRes.json()) as {
      imported: number;
      updated: number;
      errors: unknown[];
    };
    expect(jsonSummary.imported).toBe(0);
    expect(jsonSummary.updated).toBe(1);
    expect(jsonSummary.errors).toHaveLength(0);

    const updatedDetail = await app.request(
      "/api/artworks/drifting-above?track=0"
    );
    expect(
      ((await updatedDetail.json()) as { artwork: { title: string } }).artwork
        .title
    ).toBe("Drifting Above (Updated)");

    // 4. Simulate switching provider -> stale images -> 1-click re-index
    db.prepare(
      "UPDATE reference_images SET embedding_model = 'old-provider' WHERE rowid = 1"
    ).run();

    const healthBefore = (await (await app.request("/api/health")).json()) as {
      ok: boolean;
      status: string;
      staleImageCount: number;
      checks: { db: boolean; indexReady: boolean; providersAvailable: boolean };
    };
    expect(healthBefore.ok).toBe(true);
    expect(healthBefore.status).toBe("degraded");
    expect(healthBefore.staleImageCount).toBe(1);
    expect(healthBefore.checks).toEqual({
      db: true,
      indexReady: true,
      providersAvailable: true,
    });

    const reindexRes = await app.request("/api/admin/reindex", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ onlyStale: true }),
    });
    expect(reindexRes.status).toBe(200);
    const reindexJson = (await reindexRes.json()) as {
      reindexed: number;
      failed: number;
      provider: string;
    };
    expect(reindexJson).toMatchObject({
      reindexed: 1,
      failed: 0,
      provider: "dev-local",
    });

    const healthAfter = (await (await app.request("/api/health")).json()) as {
      ok: boolean;
      status: string;
      staleImageCount: number;
    };
    expect(healthAfter.ok).toBe(true);
    expect(healthAfter.status).toBe("ok");
    expect(healthAfter.staleImageCount).toBe(0);
    expect(fs.existsSync(path.join(config.uploadsDir))).toBe(true);
    db.close();
  });

  it("handles HTTPS reverse-proxy cookies (cloudflared/tailscale), SPA fallback, and malformed URIs", async () => {
    const tmpDir = makeTempDir();
    tempDirs.push(tmpDir);
    const webDistDir = path.join(tmpDir, "web-dist");
    fs.mkdirSync(path.join(webDistDir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(webDistDir, "index.html"),
      "<!doctype html><html><body>SPA</body></html>",
    );
    fs.writeFileSync(
      path.join(webDistDir, "assets", "app.js"),
      "console.log('ok');",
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
    const app = createApp({
      config,
      db,
      vectorIndex: new VectorIndex(),
      embeddingProvider: new DevLocalEmbeddingProvider(),
      tieBreakerProvider: new DisabledTieBreakerProvider(),
    });

    // Plain HTTP login omits Secure flag (local dev)
    const httpLogin = await app.request("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "secret-booth-password" }),
    });
    expect(httpLogin.status).toBe(200);
    expect(httpLogin.headers.get("set-cookie")).not.toContain("Secure");

    // HTTPS via X-Forwarded-Proto (cloudflared / tailscale serve) sets Secure + HttpOnly + SameSite=Lax
    const httpsLogin = await app.request("/api/admin/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-Proto": "https",
      },
      body: JSON.stringify({ password: "secret-booth-password" }),
    });
    expect(httpsLogin.status).toBe(200);
    const httpsCookieHeader = httpsLogin.headers.get("set-cookie") ?? "";
    expect(httpsCookieHeader).toContain("HttpOnly");
    expect(httpsCookieHeader).toContain("Secure");
    expect(httpsCookieHeader).toContain("SameSite=Lax");

    const httpsLogout = await app.request("/api/admin/logout", {
      method: "POST",
      headers: {
        Cookie: httpsCookieHeader.split(";")[0],
        "X-Forwarded-Proto": "https",
      },
    });
    expect(httpsLogout.status).toBe(200);
    expect(httpsLogout.headers.get("set-cookie")).toContain("Secure");

    // SPA routes serve index.html with no-cache
    for (const route of ["/", "/gallery", "/admin", "/art/midnight-sun"]) {
      const res = await app.request(route);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("cache-control")).toBe("no-cache");
      expect(await res.text()).toContain("SPA");
    }

    // Hashed assets served with immutable cache header
    const assetRes = await app.request("/assets/app.js");
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("cache-control")).toContain("immutable");

    // Malformed URI encoding returns 400 instead of 500
    const badUriRes = await app.request("/%E0%A4%A");
    expect(badUriRes.status).toBe(400);

    db.close();
  });

  it("returns 404 for missing static files, keeps SPA fallback, and sends security headers", async () => {
    const tmpDir = makeTempDir();
    tempDirs.push(tmpDir);
    const webDistDir = path.join(tmpDir, "web-dist");
    fs.mkdirSync(path.join(webDistDir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(webDistDir, "index.html"),
      "<!doctype html><html><body>SPA</body></html>",
    );
    fs.writeFileSync(
      path.join(webDistDir, "assets", "app.js"),
      "console.log('ok');",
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
    const app = createApp({
      config,
      db,
      vectorIndex: new VectorIndex(),
      embeddingProvider: new DevLocalEmbeddingProvider(),
      tieBreakerProvider: new DisabledTieBreakerProvider(),
    });

    // Missing files with an extension get a plain 404, not the SPA HTML
    for (const missing of [
      "/favicon.ico",
      "/robots.txt",
      "/apple-touch-icon.png",
      "/assets/missing.js",
    ]) {
      const res = await app.request(missing);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).not.toContain("text/html");
    }

    // Extensionless SPA routes still fall back to index.html
    for (const route of ["/", "/scan", "/gallery", "/about", "/art/some-slug"]) {
      const res = await app.request(route);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(await res.text()).toContain("SPA");
    }

    // A dot in the middle of an SPA route is not a file extension
    const dottedSlugRes = await app.request("/art/v2.0-midnight-sun");
    expect(dottedSlugRes.status).toBe(200);
    expect(await dottedSlugRes.text()).toContain("SPA");

    // Real files with extensions are still served
    const assetRes = await app.request("/assets/app.js");
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("content-type")).toContain("javascript");
    expect(assetRes.headers.get("x-content-type-options")).toBe("nosniff");

    // Security headers are applied to SPA responses
    const pageRes = await app.request("/");
    expect(pageRes.headers.get("content-security-policy")).toContain(
      "script-src 'self'"
    );
    expect(pageRes.headers.get("x-frame-options")).toBe("DENY");
    expect(pageRes.headers.get("referrer-policy")).toBe(
      "strict-origin-when-cross-origin"
    );
    expect(pageRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pageRes.headers.get("strict-transport-security")).toBe(
      "max-age=31536000"
    );

    db.close();
  });

  it("supports series CRUD, structured artwork fields, ?series= filtering, timelapse range serving, and bulk metadata import", async () => {
    const { app, db, config } = createTestContext();
    const cookie = await loginAdmin(app);

    // 1. Series CRUD
    const createSeriesRes = await app.request("/api/admin/series", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Small Guy, Big Sky",
        description: "A 12-piece collection of digitally painted skies.",
      }),
    });
    expect(createSeriesRes.status).toBe(201);
    const createdSeries = (await createSeriesRes.json()) as {
      series: { id: string; slug: string; name: string; description: string };
    };
    expect(createdSeries.series.slug).toBe("small-guy-big-sky");

    const patchSeriesRes = await app.request(
      `/api/admin/series/${createdSeries.series.id}`,
      {
        method: "PATCH",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          description: "Updated shared series description.",
        }),
      }
    );
    expect(patchSeriesRes.status).toBe(200);

    // 2. Reject invalid timelapseUrl on create
    const sunsetBuf = await createSyntheticArtwork("sunset");
    const oceanBuf = await createSyntheticArtwork("ocean");

    const badTlForm = new FormData();
    badTlForm.append("title", "Bad Timelapse");
    badTlForm.append("timelapseUrl", "javascript:alert(1)");
    badTlForm.append(
      "images",
      new File([sunsetBuf], "sunset.png", { type: "image/png" })
    );
    const badTlRes = await app.request("/api/admin/artworks", {
      method: "POST",
      headers: { Cookie: cookie },
      body: badTlForm,
    });
    expect(badTlRes.status).toBe(400);

    // 3. Create artwork with seriesId, medium, location, external timelapseUrl
    const form1 = new FormData();
    form1.append("title", "Lighthouse");
    form1.append("seriesId", createdSeries.series.id);
    form1.append("medium", "Digital illustration");
    form1.append("location", "Philippines");
    form1.append("story", "Walked out after a long day.");
    form1.append("timelapseUrl", "https://cdn.example.com/lighthouse.mp4");
    form1.append(
      "images",
      new File([sunsetBuf], "lighthouse.png", { type: "image/png" })
    );
    const create1Res = await app.request("/api/admin/artworks", {
      method: "POST",
      headers: { Cookie: cookie },
      body: form1,
    });
    expect(create1Res.status).toBe(201);
    const created1 = (await create1Res.json()) as {
      artwork: { id: string; slug: string; seriesSlug: string };
    };
    expect(created1.artwork.seriesSlug).toBe("small-guy-big-sky");

    // 4. Create second artwork via bulk import with series + metadata
    const zip = new AdmZip();
    zip.addFile(
      "manifest.csv",
      Buffer.from(
        [
          "slug,title,series,series_description,medium,location,story,images,timelapse_url",
          'geometric-sun,"Geometric Sun","Test Series","A synthetic test series.","Digital art","","Sun story.",images/ocean.png,https://cdn.example.com/sun.mp4',
        ].join("\n")
      )
    );
    zip.addFile("images/ocean.png", oceanBuf);
    const zipForm = new FormData();
    zipForm.append(
      "archive",
      new File([zip.toBuffer()], "meta.zip", { type: "application/zip" })
    );
    const zipRes = await app.request("/api/admin/bulk-import", {
      method: "POST",
      headers: { Cookie: cookie },
      body: zipForm,
    });
    expect(zipRes.status).toBe(200);
    const zipJson = (await zipRes.json()) as { imported: number; errors: unknown[] };
    expect(zipJson.imported).toBe(1);
    expect(zipJson.errors).toHaveLength(0);

    // 5. Public gallery ?series= filter and series list
    const allGalleryRes = await app.request("/api/artworks");
    const allGalleryJson = (await allGalleryRes.json()) as {
      artworks: Array<{ slug: string; seriesSlug: string | null }>;
      series: Array<{ slug: string; artworkCount: number }>;
    };
    expect(allGalleryJson.artworks).toHaveLength(2);
    expect(allGalleryJson.series).toHaveLength(2);

    const filteredRes = await app.request("/api/artworks?series=test-series");
    const filteredJson = (await filteredRes.json()) as {
      artworks: Array<{ slug: string; seriesName: string }>;
      series: Array<{ slug: string }>;
    };
    expect(filteredJson.artworks).toHaveLength(1);
    expect(filteredJson.artworks[0].slug).toBe("geometric-sun");
    expect(filteredJson.artworks[0].seriesName).toBe("Test Series");
    expect(filteredJson.series).toHaveLength(2);

    // 6. Artwork detail includes structured metadata
    const detailRes = await app.request("/api/artworks/lighthouse?track=0");
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      artwork: {
        series: { slug: string; name: string; description: string } | null;
        medium: string;
        location: string;
        timelapseUrl: string | null;
      };
    };
    expect(detailJson.artwork.series).toMatchObject({
      slug: "small-guy-big-sky",
      name: "Small Guy, Big Sky",
      description: "Updated shared series description.",
    });
    expect(detailJson.artwork.medium).toBe("Digital illustration");
    expect(detailJson.artwork.location).toBe("Philippines");
    expect(detailJson.artwork.timelapseUrl).toBe(
      "https://cdn.example.com/lighthouse.mp4"
    );

    // 7. Scan includes structured metadata on ScanMatch
    const scanForm = new FormData();
    scanForm.append(
      "image",
      new File([sunsetBuf], "scan.png", { type: "image/png" })
    );
    const scanRes = await app.request("/api/scan", {
      method: "POST",
      body: scanForm,
    });
    expect(scanRes.status).toBe(200);
    const scanJson = (await scanRes.json()) as {
      matches: Array<{
        slug: string;
        seriesName: string | null;
        seriesSlug: string | null;
        seriesDescription: string | null;
        medium: string;
        location: string;
        timelapseUrl: string | null;
      }>;
    };
    expect(scanJson.matches[0]).toMatchObject({
      slug: "lighthouse",
      seriesName: "Small Guy, Big Sky",
      seriesSlug: "small-guy-big-sky",
      seriesDescription: "Updated shared series description.",
      medium: "Digital illustration",
      location: "Philippines",
      timelapseUrl: "https://cdn.example.com/lighthouse.mp4",
    });

    // 8. Upload local .mp4 timelapse and test HTTP Range requests
    const fakeMp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from("ftypisom", "ascii"),
      Buffer.from("0123456789abcdef0123456789abcdef", "ascii"),
    ]);
    const tlUploadForm = new FormData();
    tlUploadForm.append(
      "timelapse",
      new File([fakeMp4], "process.mp4", { type: "video/mp4" })
    );
    const tlUploadRes = await app.request(
      `/api/admin/artworks/${created1.artwork.id}/timelapse`,
      {
        method: "POST",
        headers: { Cookie: cookie },
        body: tlUploadForm,
      }
    );
    expect(tlUploadRes.status).toBe(200);
    const tlJson = (await tlUploadRes.json()) as {
      artwork: { timelapseUrl: string };
    };
    expect(tlJson.artwork.timelapseUrl).toMatch(/^\/media\/.+-timelapse\.mp4$/);

    const rangeRes = await app.request(tlJson.artwork.timelapseUrl, {
      headers: { Range: "bytes=0-11" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(rangeRes.headers.get("content-range")).toBe(
      `bytes 0-11/${fakeMp4.length}`
    );
    expect(rangeRes.headers.get("content-type")).toBe("video/mp4");
    const rangeBytes = Buffer.from(await rangeRes.arrayBuffer());
    expect(rangeBytes.equals(fakeMp4.subarray(0, 12))).toBe(true);

    // Invalid range returns 416
    const badRangeRes = await app.request(tlJson.artwork.timelapseUrl, {
      headers: { Range: "bytes=9999-10000" },
    });
    expect(badRangeRes.status).toBe(416);

    // 8b. Upload sky reference photo + caption and verify public detail returns it
    const refPhotoForm = new FormData();
    refPhotoForm.append(
      "referencePhoto",
      new File([sunsetBuf], "sky-ref.png", {
        type: "image/png",
      })
    );
    refPhotoForm.append("caption", "Sunset over Manila Bay");
    const refPhotoRes = await app.request(
      `/api/admin/artworks/${created1.artwork.id}/reference-photo`,
      {
        method: "POST",
        headers: { Cookie: cookie },
        body: refPhotoForm,
      }
    );
    expect(refPhotoRes.status).toBe(200);
    const refPhotoJson = (await refPhotoRes.json()) as {
      artwork: { referencePhotoUrl: string; referencePhotoCaption: string };
    };
    expect(refPhotoJson.artwork.referencePhotoUrl).toMatch(
      /^\/media\/.+-refphoto\.webp$/
    );
    expect(refPhotoJson.artwork.referencePhotoCaption).toBe(
      "Sunset over Manila Bay"
    );

    const detailAfterRef = await app.request(
      `/api/artworks/${created1.artwork.slug}?track=0`
    );
    expect(detailAfterRef.status).toBe(200);
    const detailAfterRefJson = (await detailAfterRef.json()) as {
      artwork: { referencePhotoUrl: string; referencePhotoCaption: string };
      howToUse: string;
    };
    expect(detailAfterRefJson.artwork.referencePhotoUrl).toBe(
      refPhotoJson.artwork.referencePhotoUrl
    );
    expect(detailAfterRefJson.artwork.referencePhotoCaption).toBe(
      "Sunset over Manila Bay"
    );

    // 9. About settings API (including howToUse)
    const aboutPatchRes = await app.request("/api/admin/settings", {
      method: "PATCH",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        artistName: "Rachel",
        exhibitionTitle: "Autumn Booth",
        bio: "Short artist bio.",
        howToUse: "Frame it or slip it into a journal.",
        links: [{ label: "Instagram", url: "https://instagram.com/artist" }],
      }),
    });
    expect(aboutPatchRes.status).toBe(200);
    const aboutGetRes = await app.request("/api/about");
    expect(await aboutGetRes.json()).toEqual({
      artistName: "Rachel",
      exhibitionTitle: "Autumn Booth",
      bio: "Short artist bio.",
      howToUse: "Frame it or slip it into a journal.",
      links: [{ label: "Instagram", url: "https://instagram.com/artist" }],
    });

    // 10. Deleting artwork cleans up uploaded timelapse and reference photo files
    const tlFilename = tlJson.artwork.timelapseUrl.slice("/media/".length);
    const refPhotoFilename = refPhotoJson.artwork.referencePhotoUrl.slice(
      "/media/".length
    );
    expect(fs.existsSync(path.join(config.uploadsDir, tlFilename))).toBe(true);
    expect(fs.existsSync(path.join(config.uploadsDir, refPhotoFilename))).toBe(
      true
    );
    const delRes = await app.request(
      `/api/admin/artworks/${created1.artwork.id}`,
      { method: "DELETE", headers: { Cookie: cookie } }
    );
    expect(delRes.status).toBe(200);
    expect(fs.existsSync(path.join(config.uploadsDir, tlFilename))).toBe(false);
    expect(fs.existsSync(path.join(config.uploadsDir, refPhotoFilename))).toBe(
      false
    );

    // Delete series leaves artworks intact with null series_id
    const delSeriesRes = await app.request(
      `/api/admin/series/${createdSeries.series.id}`,
      { method: "DELETE", headers: { Cookie: cookie } }
    );
    expect(delSeriesRes.status).toBe(200);

    db.close();
  });

  it("extractCropRegion supports centered and off-center crops and rejects tiny images", async () => {
    const img = await sharp({
      create: {
        width: 400,
        height: 400,
        channels: 3,
        background: { r: 100, g: 120, b: 140 },
      },
    })
      .jpeg()
      .toBuffer();

    const center = await extractCropRegion(img, { fraction: 0.4 });
    expect(center).not.toBeNull();
    const centerMeta = await sharp(center!).metadata();
    expect(centerMeta.width).toBe(160);
    expect(centerMeta.height).toBe(160);

    // Off-center near edge clamps cleanly to image bounds
    const edge = await extractCropRegion(img, {
      fraction: 0.5,
      centerX: 0.05,
      centerY: 0.95,
    });
    expect(edge).not.toBeNull();
    const edgeMeta = await sharp(edge!).metadata();
    expect(edgeMeta.width).toBe(200);
    expect(edgeMeta.height).toBe(200);

    const tiny = await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
      },
    })
      .jpeg()
      .toBuffer();
    expect(await extractCropRegion(tiny, { fraction: 0.5 })).toBeNull();
  });

  it("indexes and re-indexes fallback models (including local-dinov2) for failover scanning", async () => {
    const tmpDir = makeTempDir();
    tempDirs.push(tmpDir);
    const config = loadConfig(
      {
        DATA_DIR: tmpDir,
        ADMIN_PASSWORD: "secret-booth-password",
        SESSION_SECRET: "test-session-secret-long-enough",
      },
      { embedding: { provider: "dev-local" } }
    );
    const db = openDatabase(config.dbPath);
    const vectorIndex = new VectorIndex();
    const devLocal = new DevLocalEmbeddingProvider();
    let failPrimary = false;

    const primaryProvider: EmbeddingProvider = {
      id: "remote:primary-test",
      providerName: "openrouter",
      model: "primary-test",
      dimensions: 4,
      async embedImage() {
        if (failPrimary) {
          throw new EmbeddingProviderError("Simulated upstream outage", {
            code: "UPSTREAM_5XX",
            provider: "openrouter",
            model: "primary-test",
            retryable: false,
          });
        }
        return {
          vector: l2Normalize(new Float32Array([1, 0, 0, 0])),
          provider: "openrouter",
          model: "primary-test",
          modelKey: "remote:primary-test",
          dimensions: 4,
          durationMs: 1,
        };
      },
    };

    const localFallbackProvider: EmbeddingProvider = {
      id: "local:Xenova/dinov2-small",
      providerName: "local-dinov2",
      model: "Xenova/dinov2-small",
      dimensions: devLocal.dimensions,
      async embedImage(buf, mime) {
        const res = await devLocal.embedImage(buf, mime);
        return {
          ...res,
          provider: "local-dinov2",
          model: "Xenova/dinov2-small",
          modelKey: "local:Xenova/dinov2-small",
        };
      },
    };

    const orchestrator = new EmbeddingOrchestrator({
      slots: [
        { id: "slot-primary", provider: primaryProvider, maxConcurrency: 4, timeoutMs: 2000 },
        { id: "slot-local", provider: localFallbackProvider, maxConcurrency: 1, timeoutMs: 2000 },
      ],
      resilience: {
        ...config.resilience,
        maxRetriesPerProvider: 0,
      },
    });

    vectorIndex.setActiveModelKey(primaryProvider.id);
    const app = createApp({
      config,
      db,
      vectorIndex,
      embeddingProvider: primaryProvider,
      tieBreakerProvider: new DisabledTieBreakerProvider(),
      orchestrator,
    });

    const loginRes = await app.request("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: config.adminPassword }),
    });
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0];

    // 1. Upload artwork -> both primary & local fallback indexes populated automatically
    const imgBuf = await createSyntheticArtwork("sunset");
    const form = new FormData();
    form.append("title", "Fallback Sunset");
    form.append("images", new File([imgBuf], "sunset.png", { type: "image/png" }));
    const createRes = await app.request("/api/admin/artworks", {
      method: "POST",
      headers: { Cookie: cookie },
      body: form,
    });
    expect(createRes.status).toBe(201);

    expect(vectorIndex.getIndexSize("remote:primary-test")).toBe(1);
    expect(vectorIndex.getIndexSize("local:Xenova/dinov2-small")).toBe(1);

    // 2. Simulate missing fallback embeddings (e.g. existing DB before multi-model deploy)
    db.prepare(
      "DELETE FROM reference_image_embeddings WHERE model_key = ?"
    ).run("local:Xenova/dinov2-small");
    vectorIndex.reloadAllFromDb(db, primaryProvider.id);
    expect(vectorIndex.getIndexSize("remote:primary-test")).toBe(1);
    expect(vectorIndex.getIndexSize("local:Xenova/dinov2-small")).toBe(0);

    // 3. Re-index with onlyStale=true fills missing fallback model without re-embedding primary
    const staleReindexRes = await app.request("/api/admin/reindex", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ onlyStale: true }),
    });
    expect(staleReindexRes.status).toBe(200);
    const staleJson = (await staleReindexRes.json()) as {
      reindexed: number;
      failed: number;
      models: Array<{ provider: string; reindexed: number; failed: number }>;
    };
    expect(staleJson.reindexed).toBe(0);
    expect(staleJson.failed).toBe(0);
    expect(staleJson.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "remote:primary-test", reindexed: 0, failed: 0 }),
        expect.objectContaining({ provider: "local:Xenova/dinov2-small", reindexed: 1, failed: 0 }),
      ])
    );
    expect(vectorIndex.getIndexSize("local:Xenova/dinov2-small")).toBe(1);

    // 4. Reload from DB to verify persistence across restarts, then simulate primary outage
    vectorIndex.reloadAllFromDb(db, primaryProvider.id);
    expect(vectorIndex.getIndexSize("local:Xenova/dinov2-small")).toBe(1);

    failPrimary = true;
    const scanForm = new FormData();
    scanForm.append("image", new File([imgBuf], "query.png", { type: "image/png" }));
    const scanRes = await app.request("/api/scan", {
      method: "POST",
      body: scanForm,
    });
    expect(scanRes.status).toBe(200);
    const scanJson = (await scanRes.json()) as {
      provider: string;
      matches: Array<{ slug: string }>;
    };
    expect(scanJson.provider).toBe("local:Xenova/dinov2-small");
    expect(scanJson.matches[0]?.slug).toBe("fallback-sunset");

    db.close();
  });
});
