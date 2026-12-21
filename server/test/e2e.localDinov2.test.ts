import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { getRepoRoot, loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { LocalDinov2EmbeddingProvider } from "../src/providers/localDinov2.js";
import { DisabledTieBreakerProvider } from "../src/providers/openaiCompatTieBreaker.js";
import { VectorIndex } from "../src/vectorIndex.js";
import { makeTempDir } from "./helpers.js";

interface E2eArtworkFixture {
  slug: string;
  title: string;
  referenceImage: string;
  boothPhoto: string;
  story: string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, "fixtures", "e2e");
const FIXTURES: E2eArtworkFixture[] = JSON.parse(
  fs.readFileSync(path.join(FIXTURE_DIR, "artworks.json"), "utf8")
);

describe("E2E booth photo matching with real local DINOv2 embedding model", () => {
  const tmpDir = makeTempDir("placard-e2e-");
  const config = loadConfig(
    {
      DATA_DIR: tmpDir,
      ADMIN_PASSWORD: "e2e-booth-password",
      SESSION_SECRET: "e2e-session-secret-long-enough",
    },
    { embedding: { provider: "local-dinov2" } }
  );

  const db = openDatabase(config.dbPath);
  const vectorIndex = new VectorIndex();
  const embeddingProvider = new LocalDinov2EmbeddingProvider({
    cacheDir: path.join(getRepoRoot(), "data", "models"),
  });
  const app = createApp({
    config,
    db,
    vectorIndex,
    embeddingProvider,
    tieBreakerProvider: new DisabledTieBreakerProvider(),
  });

  afterAll(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it(
    "uploads all 3 synthetic artworks and resolves each simulated booth photo to the right artwork and full story",
    async () => {
      const loginRes = await app.request("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "e2e-booth-password" }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";
      expect(cookie).toBeTruthy();

      // 1. Upload each reference artwork + story via the Admin API
      for (const item of FIXTURES) {
        const refBytes = await fsp.readFile(
          path.join(FIXTURE_DIR, item.referenceImage)
        );
        const form = new FormData();
        form.append("title", item.title);
        form.append("slug", item.slug);
        form.append("story", item.story);
        form.append(
          "images",
          new Blob([refBytes], { type: "image/jpeg" }),
          item.referenceImage
        );

        const res = await app.request("/api/admin/artworks", {
          method: "POST",
          headers: { Cookie: cookie },
          body: form,
        });
        expect(res.status).toBe(201);
      }

      expect(vectorIndex.size).toBe(FIXTURES.length);

      // 2. Scan each simulated booth photo (uncropped, resized to 512px JPEG like the phone client)
      for (const item of FIXTURES) {
        const boothBytes = await fsp.readFile(
          path.join(FIXTURE_DIR, item.boothPhoto)
        );
        const clientResized = await sharp(boothBytes)
          .rotate()
          .resize(512, 512, { fit: "inside" })
          .jpeg({ quality: 80 })
          .toBuffer();

        const scanForm = new FormData();
        scanForm.append(
          "image",
          new Blob([clientResized], { type: "image/jpeg" }),
          item.boothPhoto
        );

        const scanRes = await app.request("/api/scan", {
          method: "POST",
          body: scanForm,
        });
        expect(scanRes.status).toBe(200);

        const scanJson = (await scanRes.json()) as {
          provider: string;
          confidence: string;
          matches: Array<{
            artworkId: string;
            slug: string;
            title: string;
            score: number;
            imageUrl: string | null;
          }>;
        };

        expect(scanJson.provider).toBe("local:Xenova/dinov2-small");
        expect(scanJson.matches.length).toBe(FIXTURES.length);
        expect(scanJson.matches[0].slug).toBe(item.slug);
        expect(scanJson.matches[0].title).toBe(item.title);
        // Clear margin over runner-up
        expect(scanJson.matches[0].score).toBeGreaterThan(
          scanJson.matches[1].score + 0.1
        );

        // 3. Confirm match & open the resolved story page
        const confirmRes = await app.request(
          `/api/artworks/${scanJson.matches[0].artworkId}/confirm-scan`,
          { method: "POST" }
        );
        expect(confirmRes.status).toBe(200);
        expect(await confirmRes.json()).toEqual({ ok: true, scanCount: 1 });

        const storyRes = await app.request(
          `/api/artworks/${encodeURIComponent(scanJson.matches[0].slug)}`
        );
        expect(storyRes.status).toBe(200);
        const storyJson = (await storyRes.json()) as {
          artwork: {
            slug: string;
            title: string;
            story: string;
            imageUrl: string | null;
            viewCount: number;
            scanCount: number;
          };
        };

        expect(storyJson.artwork.slug).toBe(item.slug);
        expect(storyJson.artwork.title).toBe(item.title);
        expect(storyJson.artwork.story.replace(/\r\n/g, "\n")).toBe(item.story);
        expect(storyJson.artwork.imageUrl).toMatch(/^\/media\/.+-display\.webp$/);
        expect(storyJson.artwork.viewCount).toBe(1);
        expect(storyJson.artwork.scanCount).toBe(1);
      }
    },
    60_000
  );

  it(
    "resolves zoomed-out and off-center framed photos via multi-crop fallback with high confidence",
    async () => {
      for (const item of FIXTURES) {
        const refBytes = await fsp.readFile(
          path.join(FIXTURE_DIR, item.referenceImage)
        );
        // Simulate standing far back with off-center framing: artwork is ~39% of 512x512
        const inner = await sharp(refBytes)
          .rotate()
          .resize(200, 200, { fit: "inside" })
          .toBuffer();
        const zoomedOut = await sharp({
          create: {
            width: 512,
            height: 512,
            channels: 3,
            background: { r: 210, g: 205, b: 198 },
          },
        })
          .composite([{ input: inner, left: 190, top: 100 }])
          .jpeg({ quality: 82 })
          .toBuffer();

        const scanForm = new FormData();
        scanForm.append(
          "image",
          new Blob([zoomedOut], { type: "image/jpeg" }),
          `zoomed-out-${item.referenceImage}`
        );

        const scanRes = await app.request("/api/scan", {
          method: "POST",
          body: scanForm,
        });
        expect(scanRes.status).toBe(200);
        const scanJson = (await scanRes.json()) as {
          confidence: string;
          matches: Array<{ slug: string; score: number }>;
        };
        expect(scanJson.matches[0].slug).toBe(item.slug);
        expect(scanJson.confidence).toBe("high");
      }
    },
    60_000
  );
});
