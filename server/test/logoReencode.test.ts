import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { DevLocalEmbeddingProvider } from "../src/providers/devLocal.js";
import { DisabledTieBreakerProvider } from "../src/providers/openaiCompatTieBreaker.js";
import type { SiteConfig } from "../src/siteConfigTypes.js";
import { VectorIndex } from "../src/vectorIndex.js";
import { makeTempDir } from "./helpers.js";

/**
 * Logo uploads are decoded and re-encoded server-side: polyglot,
 * corrupt, spoofed and oversized images are rejected, metadata is
 * stripped, and stored bytes are never the upload verbatim.
 */

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTestContext() {
  const tmpDir = makeTempDir();
  tempDirs.push(tmpDir);
  const config = loadConfig(
    {
      DATA_DIR: tmpDir,
      ADMIN_PASSWORD: "test-password",
      SESSION_SECRET: "test-secret",
    },
    { embedding: { provider: "dev-local" } }
  );
  const db = openDatabase(config.dbPath);
  const app = createApp({
    config,
    db,
    vectorIndex: new VectorIndex(),
    embeddingProvider: new DevLocalEmbeddingProvider(),
    tieBreakerProvider: new DisabledTieBreakerProvider(),
  });
  return { config, db, app };
}

async function loginAdmin(app: ReturnType<typeof createApp>) {
  const res = await app.request("/api/admin/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "test-password" }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0];
}

function solid(width: number, height: number) {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 199, g: 62, b: 44, alpha: 1 },
    },
  });
}

describe("logo re-encode hardening", () => {
  it("accepts PNG/JPG/WebP, strips EXIF, and never stores upload bytes verbatim", async () => {
    const { app, db } = createTestContext();
    const cookie = await loginAdmin(app);
    const upload = async (buf: Buffer, name: string) => {
      const form = new FormData();
      form.append("logo", new File([new Uint8Array(buf)], name));
      return app.request("/api/admin/site/logo", {
        method: "POST",
        headers: { Cookie: cookie },
        body: form,
      });
    };

    const exifJpeg = await solid(8, 8)
      .withMetadata({ exif: { IFD0: { Copyright: "secret-marker" } } })
      .jpeg()
      .toBuffer();
    expect(exifJpeg.includes("secret-marker")).toBe(true);
    const jpgRes = await upload(exifJpeg, "logo.jpg");
    expect(jpgRes.status).toBe(200);
    const jpgUrl = ((await jpgRes.json()) as { config: SiteConfig }).config
      .identity.logoUrl!;
    expect(jpgUrl).toMatch(/\.jpg$/);
    const servedJpg = Buffer.from(
      await (await app.request(jpgUrl)).arrayBuffer()
    );
    expect(servedJpg.includes("secret-marker")).toBe(false);
    expect((await sharp(servedJpg).metadata()).format).toBe("jpeg");

    for (const [format, ext] of [
      ["png", ".png"],
      ["webp", ".webp"],
    ] as const) {
      const buf = await solid(8, 8).toFormat(format).toBuffer();
      const res = await upload(buf, `logo${ext}`);
      expect(res.status).toBe(200);
      const url = ((await res.json()) as { config: SiteConfig }).config
        .identity.logoUrl!;
      expect(url.endsWith(ext)).toBe(true);
      const served = Buffer.from(await (await app.request(url)).arrayBuffer());
      expect((await sharp(served).metadata()).format).toBe(format);
    }
    db.close();
  });

  it("rejects corrupt, truncated, polyglot and spoofed uploads", async () => {
    const { app, db } = createTestContext();
    const cookie = await loginAdmin(app);
    const upload = async (buf: Buffer, name: string) => {
      const form = new FormData();
      form.append("logo", new File([new Uint8Array(buf)], name));
      return app.request("/api/admin/site/logo", {
        method: "POST",
        headers: { Cookie: cookie },
        body: form,
      });
    };

    const realPng = await solid(8, 8).png().toBuffer();
    const cases: Array<[string, Buffer, string]> = [
      [
        "magic bytes only",
        Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          Buffer.alloc(64, 1),
        ]),
        "logo.png",
      ],
      ["truncated png", realPng.subarray(0, 40), "logo.png"],
      [
        "png header with html payload",
        Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          Buffer.from("<script>alert(1)</script>"),
        ]),
        "logo.png",
      ],
      [
        "svg",
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
        "logo.svg",
      ],
    ];
    for (const [label, buf, name] of cases) {
      const res = await upload(buf, name);
      expect(res.status, label).toBe(400);
    }

    // Trailing payload after a valid image is dropped by re-encode.
    const polyglot = Buffer.concat([
      realPng,
      Buffer.from("<script>alert(1)</script>"),
    ]);
    const ok = await upload(polyglot, "logo.png");
    expect(ok.status).toBe(200);
    const url = ((await ok.json()) as { config: SiteConfig }).config.identity
      .logoUrl!;
    const served = Buffer.from(await (await app.request(url)).arrayBuffer());
    expect(served.includes("<script>")).toBe(false);
    db.close();
  });

  it("rejects logos beyond dimension and pixel caps", async () => {
    const { app, db } = createTestContext();
    const cookie = await loginAdmin(app);
    const upload = async (buf: Buffer) => {
      const form = new FormData();
      form.append("logo", new File([new Uint8Array(buf)], "logo.png"));
      return app.request("/api/admin/site/logo", {
        method: "POST",
        headers: { Cookie: cookie },
        body: form,
      });
    };

    const tooWide = await solid(4097, 4).png().toBuffer();
    expect((await upload(tooWide)).status).toBe(400);

    const atCap = await solid(4096, 4).png().toBuffer();
    expect((await upload(atCap)).status).toBe(200);
    db.close();
  });
});
