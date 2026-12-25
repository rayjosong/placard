import fs from "node:fs";
import AdmZip from "adm-zip";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { getClientIp, LoginRateLimiter, ScanRateLimiter } from "../src/auth.js";
import { hasDefaultSecrets, loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { DevLocalEmbeddingProvider } from "../src/providers/devLocal.js";
import { DisabledTieBreakerProvider } from "../src/providers/openaiCompatTieBreaker.js";
import {
  MAX_IMAGE_BYTES,
  MAX_ZIP_BYTES,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_UNCOMPRESSED_BYTES,
} from "../src/routes/admin.js";
import { VectorIndex } from "../src/vectorIndex.js";
import { createSyntheticArtwork, makeTempDir } from "./helpers.js";

const tempDirs: string[] = [];

function createTestContext(overrides?: {
  scanRateLimitMax?: number;
  scanRateLimitWindowMs?: number;
  trustProxy?: boolean;
}) {
  const tmpDir = makeTempDir();
  tempDirs.push(tmpDir);

  const config = loadConfig(
    {
      DATA_DIR: tmpDir,
      ADMIN_PASSWORD: "secret-booth-password",
      SESSION_SECRET: "test-session-secret-long-enough",
      TRUST_PROXY:
        overrides?.trustProxy === undefined
          ? "true"
          : String(overrides.trustProxy),
    },
    {
      embedding: { provider: "dev-local" },
      rateLimits: {
        scan: {
          max: overrides?.scanRateLimitMax ?? 120,
          windowMs: overrides?.scanRateLimitWindowMs ?? 60000,
        },
      },
    }
  );

  const db = openDatabase(config.dbPath);
  const vectorIndex = new VectorIndex();
  const embeddingProvider = new DevLocalEmbeddingProvider();
  const tieBreakerProvider = new DisabledTieBreakerProvider();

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
  ip = "10.0.0.1"
): Promise<string> {
  const res = await app.request("/api/admin/login", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": ip,
    },
    body: JSON.stringify({ password: "secret-booth-password" }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0];
}

function scanForm(png: Buffer): FormData {
  const form = new FormData();
  form.append("image", new File([png], "scan.png", { type: "image/png" }));
  return form;
}

function countScanLogs(db: ReturnType<typeof openDatabase>): number {
  // Processed scans only: rejected attempts are logged with a failure
  // outcome for analytics but must not count as scans.
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM scan_logs
         WHERE outcome IS NULL OR outcome IN ('matched', 'no_match')`
      )
      .get() as { cnt: number }
  ).cnt;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Security & Hardening", () => {
  describe("hasDefaultSecrets", () => {
    it("detects default admin password and session secret", () => {
      const tmpDir = makeTempDir();
      tempDirs.push(tmpDir);

      const allDefaults = loadConfig({ DATA_DIR: tmpDir });
      expect(hasDefaultSecrets(allDefaults)).toEqual({
        defaultAdminPassword: true,
        defaultSessionSecret: true,
      });

      const customPassword = loadConfig({
        DATA_DIR: tmpDir,
        ADMIN_PASSWORD: "custom-password",
      });
      expect(hasDefaultSecrets(customPassword)).toEqual({
        defaultAdminPassword: false,
        defaultSessionSecret: true,
      });

      const customSession = loadConfig({
        DATA_DIR: tmpDir,
        SESSION_SECRET: "custom-session-secret",
      });
      expect(hasDefaultSecrets(customSession)).toEqual({
        defaultAdminPassword: true,
        defaultSessionSecret: false,
      });

      const allCustom = loadConfig({
        DATA_DIR: tmpDir,
        ADMIN_PASSWORD: "custom-password",
        SESSION_SECRET: "custom-session-secret",
      });
      expect(hasDefaultSecrets(allCustom)).toEqual({
        defaultAdminPassword: false,
        defaultSessionSecret: false,
      });
    });
  });

  describe("Login rate limiting", () => {
    it("blocks after 10 failed attempts per IP with 429 and Retry-After", async () => {
      const { app, db } = createTestContext();

      try {
        for (let i = 0; i < 10; i += 1) {
          const res = await app.request("/api/admin/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-forwarded-for": "203.0.113.10, 10.0.0.1",
            },
            body: JSON.stringify({ password: "wrong-password" }),
          });
          expect(res.status).toBe(401);
        }

        // 11th attempt from same IP is rate limited even with the right password
        const blockedRes = await app.request("/api/admin/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": "203.0.113.10",
          },
          body: JSON.stringify({ password: "secret-booth-password" }),
        });
        expect(blockedRes.status).toBe(429);
        expect(await blockedRes.json()).toEqual({
          error: "Too many login attempts. Please try again later.",
        });
        const retryAfter = Number(blockedRes.headers.get("retry-after"));
        expect(Number.isFinite(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThan(0);

        // Different IP is unaffected
        const otherIpRes = await app.request("/api/admin/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-real-ip": "203.0.113.99",
          },
          body: JSON.stringify({ password: "secret-booth-password" }),
        });
        expect(otherIpRes.status).toBe(200);
      } finally {
        db.close();
      }
    });

    it("clears the failure counter on a successful login", async () => {
      const { app, db } = createTestContext();

      try {
        const ip = "198.51.100.42";
        for (let i = 0; i < 6; i += 1) {
          const res = await app.request("/api/admin/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-forwarded-for": ip,
            },
            body: JSON.stringify({ password: "wrong" }),
          });
          expect(res.status).toBe(401);
        }

        await loginAdmin(app, ip);

        // Should now have a full 10-attempt budget again
        for (let i = 0; i < 10; i += 1) {
          const res = await app.request("/api/admin/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-forwarded-for": ip,
            },
            body: JSON.stringify({ password: "wrong" }),
          });
          expect(res.status).toBe(401);
        }

        const blockedRes = await app.request("/api/admin/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": ip,
          },
          body: JSON.stringify({ password: "wrong" }),
        });
        expect(blockedRes.status).toBe(429);
      } finally {
        db.close();
      }
    });

    it("resets the rate limit window after 15 minutes", () => {
      let nowMs = 1_000_000;
      const limiter = new LoginRateLimiter({
        maxAttempts: 10,
        windowMs: 15 * 60 * 1000,
        now: () => nowMs,
      });

      for (let i = 0; i < 10; i += 1) {
        limiter.recordFailure("1.2.3.4");
      }
      expect(limiter.check("1.2.3.4").allowed).toBe(false);

      nowMs += 15 * 60 * 1000;
      expect(limiter.check("1.2.3.4").allowed).toBe(true);
    });

    it("ignores spoofed proxy headers when trustProxy is false and honors them when true", async () => {
      const app = new Hono();
      app.get("/default", (c) => c.json({ ip: getClientIp(c) }));
      app.get("/untrusted", (c) =>
        c.json({ ip: getClientIp(c, { trustProxy: false }) })
      );
      app.get("/trusted", (c) =>
        c.json({ ip: getClientIp(c, { trustProxy: true }) })
      );

      const headers = {
        "cf-connecting-ip": "203.0.113.1",
        "x-forwarded-for": "203.0.113.2, 10.0.0.1",
        "x-real-ip": "203.0.113.3",
      };
      const socketEnv = {
        incoming: { socket: { remoteAddress: "198.51.100.7" } },
      };

      const defaultRes = await app.request("/default", { headers }, socketEnv);
      expect(await defaultRes.json()).toEqual({ ip: "198.51.100.7" });

      const untrustedRes = await app.request(
        "/untrusted",
        { headers },
        socketEnv
      );
      expect(await untrustedRes.json()).toEqual({ ip: "198.51.100.7" });

      const untrustedNoSocket = await app.request("/untrusted", { headers });
      expect(await untrustedNoSocket.json()).toEqual({ ip: "unknown" });

      const trustedCf = await app.request("/trusted", { headers }, socketEnv);
      expect(await trustedCf.json()).toEqual({ ip: "203.0.113.1" });

      const trustedXff = await app.request(
        "/trusted",
        { headers: { "x-forwarded-for": "203.0.113.2, 10.0.0.1" } },
        socketEnv
      );
      expect(await trustedXff.json()).toEqual({ ip: "203.0.113.2" });

      const trustedReal = await app.request(
        "/trusted",
        { headers: { "x-real-ip": "203.0.113.3" } },
        socketEnv
      );
      expect(await trustedReal.json()).toEqual({ ip: "203.0.113.3" });
    });

    it("prevents rotating spoofed headers from bypassing login/scan limits when trustProxy is false", async () => {
      const { app, db } = createTestContext({
        scanRateLimitMax: 1,
        scanRateLimitWindowMs: 60000,
        trustProxy: false,
      });

      try {
        for (let i = 0; i < 10; i += 1) {
          const res = await app.request("/api/admin/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-forwarded-for": `203.0.113.${i}`,
              "cf-connecting-ip": `198.51.100.${i}`,
            },
            body: JSON.stringify({ password: "wrong-password" }),
          });
          expect(res.status).toBe(401);
        }

        const blockedLogin = await app.request("/api/admin/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": "203.0.113.250",
            "cf-connecting-ip": "198.51.100.250",
          },
          body: JSON.stringify({ password: "secret-booth-password" }),
        });
        expect(blockedLogin.status).toBe(429);

        const png = await createSyntheticArtwork("sunset");
        const firstScan = await app.request("/api/scan", {
          method: "POST",
          headers: { "cf-connecting-ip": "203.0.113.1" },
          body: scanForm(png),
        });
        expect(firstScan.status).toBe(200);

        const blockedScan = await app.request("/api/scan", {
          method: "POST",
          headers: { "cf-connecting-ip": "203.0.113.2" },
          body: scanForm(png),
        });
        expect(blockedScan.status).toBe(429);
      } finally {
        db.close();
      }
    });

    it("enforces maxEntries cap by pruning expired entries first and evicting oldest", () => {
      let nowMs = 1_000_000;
      const limiter = new LoginRateLimiter({
        maxAttempts: 1,
        windowMs: 60_000,
        maxEntries: 2,
        now: () => nowMs,
      });

      limiter.recordFailure("ip-1");
      nowMs += 10_000;
      limiter.recordFailure("ip-2");
      expect(limiter.check("ip-1").allowed).toBe(false);
      expect(limiter.check("ip-2").allowed).toBe(false);

      // Inserting ip-3 later evicts oldest live entry (ip-1)
      nowMs += 10_000;
      limiter.recordFailure("ip-3");
      expect(limiter.check("ip-1").allowed).toBe(true);
      expect(limiter.check("ip-2").allowed).toBe(false);
      expect(limiter.check("ip-3").allowed).toBe(false);

      // Advance so ip-2 expires while ip-3 is still active
      nowMs += 50_000;
      limiter.recordFailure("ip-4");
      expect(limiter.check("ip-2").allowed).toBe(true);
      expect(limiter.check("ip-3").allowed).toBe(false);
      expect(limiter.check("ip-4").allowed).toBe(false);
    });
  });

  describe("Scan rate limiting", () => {
    it("allows scans up to the limit then returns 429 with Retry-After without counting a processed scan", async () => {
      const { app, db } = createTestContext({
        scanRateLimitMax: 2,
        scanRateLimitWindowMs: 60000,
      });

      try {
        const png = await createSyntheticArtwork("sunset");
        const headers = { "cf-connecting-ip": "203.0.113.50" };

        for (let i = 0; i < 2; i += 1) {
          const res = await app.request("/api/scan", {
            method: "POST",
            headers,
            body: scanForm(png),
          });
          expect(res.status).toBe(200);
        }
        expect(countScanLogs(db)).toBe(2);

        const blockedRes = await app.request("/api/scan", {
          method: "POST",
          headers,
          body: scanForm(png),
        });
        expect(blockedRes.status).toBe(429);
        expect(await blockedRes.json()).toEqual({
          error: "Too many scans. Please wait a moment and try again.",
        });
        const retryAfter = Number(blockedRes.headers.get("retry-after"));
        expect(Number.isFinite(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThan(0);

        // Rejected request must not reach the embedding provider or count as a processed scan
        expect(countScanLogs(db)).toBe(2);
      } finally {
        db.close();
      }
    });

    it("allows scans again after the rate limit window elapses", async () => {
      const { app, db } = createTestContext({
        scanRateLimitMax: 1,
        scanRateLimitWindowMs: 250,
      });

      try {
        const png = await createSyntheticArtwork("ocean");
        const headers = { "cf-connecting-ip": "203.0.113.51" };

        const firstRes = await app.request("/api/scan", {
          method: "POST",
          headers,
          body: scanForm(png),
        });
        expect(firstRes.status).toBe(200);

        const blockedRes = await app.request("/api/scan", {
          method: "POST",
          headers,
          body: scanForm(png),
        });
        expect(blockedRes.status).toBe(429);

        // 250 ms window; setTimeout guarantees at least the requested delay
        await new Promise((resolve) => setTimeout(resolve, 280));

        const againRes = await app.request("/api/scan", {
          method: "POST",
          headers,
          body: scanForm(png),
        });
        expect(againRes.status).toBe(200);
        expect(countScanLogs(db)).toBe(2);
      } finally {
        db.close();
      }
    });

    it("tracks scan rate limits per client IP independently", async () => {
      const { app, db } = createTestContext({
        scanRateLimitMax: 1,
        scanRateLimitWindowMs: 60000,
      });

      try {
        const png = await createSyntheticArtwork("forest");

        const firstRes = await app.request("/api/scan", {
          method: "POST",
          headers: { "cf-connecting-ip": "203.0.113.60" },
          body: scanForm(png),
        });
        expect(firstRes.status).toBe(200);

        // Same IP via a different header is still rate limited
        const blockedRes = await app.request("/api/scan", {
          method: "POST",
          headers: { "x-forwarded-for": "203.0.113.60, 10.0.0.1" },
          body: scanForm(png),
        });
        expect(blockedRes.status).toBe(429);

        const otherIpRes = await app.request("/api/scan", {
          method: "POST",
          headers: { "x-forwarded-for": "203.0.113.61" },
          body: scanForm(png),
        });
        expect(otherIpRes.status).toBe(200);
        expect(countScanLogs(db)).toBe(2);
      } finally {
        db.close();
      }
    });

    it("resets the scan rate limit window once it elapses", () => {
      let nowMs = 2_000_000;
      const limiter = new ScanRateLimiter({
        maxRequests: 2,
        windowMs: 60 * 1000,
        now: () => nowMs,
      });

      limiter.record("1.2.3.4");
      limiter.record("1.2.3.4");
      expect(limiter.check("1.2.3.4").allowed).toBe(false);
      expect(limiter.check("1.2.3.4").retryAfterSeconds).toBeGreaterThan(0);

      nowMs += 60 * 1000;
      expect(limiter.check("1.2.3.4").allowed).toBe(true);
    });

    it("enforces maxEntries cap by pruning expired entries first and evicting oldest", () => {
      let nowMs = 2_000_000;
      const limiter = new ScanRateLimiter({
        maxRequests: 1,
        windowMs: 60_000,
        maxEntries: 2,
        now: () => nowMs,
      });

      limiter.record("ip-1");
      nowMs += 10_000;
      limiter.record("ip-2");
      expect(limiter.check("ip-1").allowed).toBe(false);
      expect(limiter.check("ip-2").allowed).toBe(false);

      // Inserting ip-3 later evicts oldest live entry (ip-1)
      nowMs += 10_000;
      limiter.record("ip-3");
      expect(limiter.check("ip-1").allowed).toBe(true);
      expect(limiter.check("ip-2").allowed).toBe(false);
      expect(limiter.check("ip-3").allowed).toBe(false);

      // Advance so ip-2 expires while ip-3 is still active
      nowMs += 50_000;
      limiter.record("ip-4");
      expect(limiter.check("ip-2").allowed).toBe(true);
      expect(limiter.check("ip-3").allowed).toBe(false);
      expect(limiter.check("ip-4").allowed).toBe(false);
    });
  });

  describe("Admin upload & ZIP bomb limits", () => {
    it("rejects single-artwork and reference-image uploads larger than 10 MB with 413", async () => {
      const { app, db } = createTestContext();

      try {
        const cookie = await loginAdmin(app);
        const oversized = new Uint8Array(MAX_IMAGE_BYTES + 1);

        const createForm = new FormData();
        createForm.set("title", "Too Big");
        createForm.append(
          "images",
          new File([oversized], "huge.png", { type: "image/png" })
        );

        const createRes = await app.request("/api/admin/artworks", {
          method: "POST",
          headers: { Cookie: cookie },
          body: createForm,
        });
        expect(createRes.status).toBe(413);

        // Create a valid artwork, then try adding an oversized reference image
        const validPng = await createSyntheticArtwork("sunset");
        const validForm = new FormData();
        validForm.set("title", "Valid Art");
        validForm.append(
          "images",
          new File([validPng], "sunset.png", { type: "image/png" })
        );
        const okRes = await app.request("/api/admin/artworks", {
          method: "POST",
          headers: { Cookie: cookie },
          body: validForm,
        });
        expect(okRes.status).toBe(201);
        const { artwork } = (await okRes.json()) as { artwork: { id: string } };

        const addForm = new FormData();
        addForm.append(
          "images",
          new File([oversized], "huge-ref.png", { type: "image/png" })
        );
        const addRes = await app.request(`/api/admin/artworks/${artwork.id}/images`, {
          method: "POST",
          headers: { Cookie: cookie },
          body: addForm,
        });
        expect(addRes.status).toBe(413);
      } finally {
        db.close();
      }
    });

    // Generous per-test timeout: allocating/parsing a 100 MB payload is
    // CPU-bound and slow on small shared machines; the 413 assertion and
    // payload size are unchanged (see worker cap in vitest.config.ts).
    it("rejects bulk-import ZIP archives exceeding 100 MB with 413", { timeout: 60_000 }, async () => {
      const { app, db } = createTestContext();

      try {
        const cookie = await loginAdmin(app);
        const oversizedZip = new Uint8Array(MAX_ZIP_BYTES + 1);
        const form = new FormData();
        form.set(
          "archive",
          new File([oversizedZip], "huge.zip", { type: "application/zip" })
        );

        const res = await app.request("/api/admin/bulk-import", {
          method: "POST",
          headers: { Cookie: cookie },
          body: form,
        });
        expect(res.status).toBe(413);
      } finally {
        db.close();
      }
    });

    it("rejects bulk-import ZIP archives with more than 500 entries with 400", async () => {
      const { app, db } = createTestContext();

      try {
        const cookie = await loginAdmin(app);
        const zip = new AdmZip();
        zip.addFile("manifest.json", Buffer.from("[]", "utf8"));
        for (let i = 0; i < MAX_ZIP_ENTRIES; i += 1) {
          zip.addFile(`extra-${i}.txt`, Buffer.from("x", "utf8"));
        }

        const form = new FormData();
        form.set(
          "archive",
          new File([zip.toBuffer()], "many-entries.zip", {
            type: "application/zip",
          })
        );

        const res = await app.request("/api/admin/bulk-import", {
          method: "POST",
          headers: { Cookie: cookie },
          body: form,
        });
        expect(res.status).toBe(400);
        const json = (await res.json()) as { error: string };
        expect(json.error).toContain("500");
      } finally {
        db.close();
      }
    });

    // Generous per-test timeout: deflating a 250 MB zero-filled buffer is
    // CPU-bound and timed out under default parallelism on a 1.5-CPU VM
    // while passing solo. Payload and assertions are unchanged so the
    // uncompressed-size guard is still exercised at full scale (see also
    // the worker cap in vitest.config.ts).
    it("rejects bulk-import ZIP archives exceeding 250 MB uncompressed with 400", { timeout: 60_000 }, async () => {
      const { app, db } = createTestContext();

      try {
        const cookie = await loginAdmin(app);
        const zip = new AdmZip();
        zip.addFile("manifest.json", Buffer.from("[]", "utf8"));
        // Zero-filled buffer compresses to < 300 KB but declares > 250 MB uncompressed
        const bombChunk = Buffer.alloc(MAX_ZIP_UNCOMPRESSED_BYTES + 1024);
        zip.addFile("bomb.bin", bombChunk);

        const form = new FormData();
        form.set(
          "archive",
          new File([zip.toBuffer()], "zip-bomb.zip", {
            type: "application/zip",
          })
        );

        const res = await app.request("/api/admin/bulk-import", {
          method: "POST",
          headers: { Cookie: cookie },
          body: form,
        });
        expect(res.status).toBe(400);
        const json = (await res.json()) as { error: string };
        expect(json.error).toContain("250 MB");
      } finally {
        db.close();
      }
    });

    it("records a row error in bulk-import when an image entry exceeds 10 MB", async () => {
      const { app, db } = createTestContext();

      try {
        const cookie = await loginAdmin(app);
        const zip = new AdmZip();
        zip.addFile(
          "manifest.json",
          Buffer.from(
            JSON.stringify([
              {
                slug: "oversized-entry",
                title: "Oversized Entry",
                story: "Should fail",
                images: ["images/huge.png"],
              },
            ]),
            "utf8"
          )
        );
        zip.addFile("images/huge.png", Buffer.alloc(MAX_IMAGE_BYTES + 1));

        const form = new FormData();
        form.set(
          "archive",
          new File([zip.toBuffer()], "oversized-image.zip", {
            type: "application/zip",
          })
        );

        const res = await app.request("/api/admin/bulk-import", {
          method: "POST",
          headers: { Cookie: cookie },
          body: form,
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as {
          imported: number;
          errors: Array<{ row: number; message: string }>;
        };
        expect(json.imported).toBe(0);
        expect(json.errors).toHaveLength(1);
        expect(json.errors[0].message).toContain("10 MB");
      } finally {
        db.close();
      }
    });
  });

  describe("Input validation & reference image invariants", () => {
    it("rejects unsafe externalUrl schemes on create/patch and prevents deleting the last reference image", async () => {
      const { app, db } = createTestContext();

      try {
        const cookie = await loginAdmin(app);
        const png = await createSyntheticArtwork("sunrise");

        const badCreate = new FormData();
        badCreate.set("title", "Unsafe URL Art");
        badCreate.set("externalUrl", "javascript:alert(1)");
        badCreate.append("images", new File([png], "sun.png", { type: "image/png" }));

        const badCreateRes = await app.request("/api/admin/artworks", {
          method: "POST",
          headers: { Cookie: cookie },
          body: badCreate,
        });
        expect(badCreateRes.status).toBe(400);

        const goodCreate = new FormData();
        goodCreate.set("title", "Safe URL Art");
        goodCreate.set("externalUrl", "https://example.com/art");
        goodCreate.append("images", new File([png], "sun.png", { type: "image/png" }));

        const goodCreateRes = await app.request("/api/admin/artworks", {
          method: "POST",
          headers: { Cookie: cookie },
          body: goodCreate,
        });
        expect(goodCreateRes.status).toBe(201);
        const created = (await goodCreateRes.json()) as {
          artwork: { id: string; referenceImages: Array<{ id: string }> };
        };

        const badPatchRes = await app.request(
          `/api/admin/artworks/${created.artwork.id}`,
          {
            method: "PATCH",
            headers: {
              Cookie: cookie,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ externalUrl: "data:text/html,<h1>x</h1>" }),
          }
        );
        expect(badPatchRes.status).toBe(400);

        const lastImgId = created.artwork.referenceImages[0].id;
        const delLastRes = await app.request(`/api/admin/images/${lastImgId}`, {
          method: "DELETE",
          headers: { Cookie: cookie },
        });
        expect(delLastRes.status).toBe(400);
      } finally {
        db.close();
      }
    });

    it("returns 400 on malformed multipart body for /api/scan", async () => {
      const { app, db } = createTestContext();

      try {
        const res = await app.request("/api/scan", {
          method: "POST",
          headers: { "Content-Type": "multipart/form-data; boundary=broken" },
          body: "not-a-valid-multipart-payload",
        });
        expect(res.status).toBe(400);
      } finally {
        db.close();
      }
    });
  });
});
