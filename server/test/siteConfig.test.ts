import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { readAboutSettings } from "../src/context.js";
import { getSiteSetting, openDatabase, setSiteSetting } from "../src/db.js";
import { DevLocalEmbeddingProvider } from "../src/providers/devLocal.js";
import { DisabledTieBreakerProvider } from "../src/providers/openaiCompatTieBreaker.js";
import {
  applyAboutSettings,
  contrastWarnings,
  readSiteConfig,
  SiteConfigValidationError,
  writeSiteConfig,
} from "../src/siteConfig.js";
import {
  DEFAULT_SITE_CONFIG,
  THEME_PRESETS,
  type SiteConfig,
} from "../src/siteConfigTypes.js";
import { VectorIndex } from "../src/vectorIndex.js";
import { makeTempDir } from "./helpers.js";

const ENV_KEYS = [
  "ARTIST_NAME",
  "EXHIBITION_TITLE",
  "ARTIST_BIO",
  "HOW_TO_USE_TEXT",
  "ARTIST_INSTAGRAM",
  "ARTIST_WEBSITE",
] as const;

const savedEnv = new Map<string, string | undefined>();
const tempDirs: string[] = [];

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function freshDb() {
  return openDatabase(":memory:");
}

describe("readSiteConfig resolution", () => {
  it("returns the default document on a fresh database", () => {
    const db = freshDb();
    expect(readSiteConfig(db)).toEqual(DEFAULT_SITE_CONFIG);
    expect(contrastWarnings(readSiteConfig(db))).toEqual([]);
    db.close();
  });

  it("carries identity over from a legacy about document", () => {
    const db = freshDb();
    setSiteSetting(
      db,
      "about",
      JSON.stringify({
        artistName: "Deb Example",
        exhibitionTitle: "Paper Trails",
        bio: "Works on paper.",
        howToUse: "Scan a print.",
        links: [{ label: "Instagram", url: "https://instagram.com/example" }],
      })
    );
    const config = readSiteConfig(db);
    expect(config.identity).toEqual({
      displayName: "Deb Example",
      exhibitionTitle: "Paper Trails",
      tagline: "",
      bio: "Works on paper.",
      howToUse: "Scan a print.",
      logoUrl: null,
      links: [{ label: "Instagram", url: "https://instagram.com/example" }],
    });
    expect(config.theme).toEqual(DEFAULT_SITE_CONFIG.theme);
    expect(config.labels).toEqual(DEFAULT_SITE_CONFIG.labels);
    expect(config.features).toEqual(DEFAULT_SITE_CONFIG.features);
    db.close();
  });

  it("seeds identity from env vars when nothing is stored", () => {
    process.env.ARTIST_NAME = "Env Artist";
    process.env.EXHIBITION_TITLE = "Env Show";
    process.env.ARTIST_BIO = "Env bio.";
    process.env.HOW_TO_USE_TEXT = "Env how to.";
    process.env.ARTIST_INSTAGRAM = "https://instagram.com/env";
    process.env.ARTIST_WEBSITE = "https://example.com";
    const db = freshDb();
    const config = readSiteConfig(db);
    expect(config.identity.displayName).toBe("Env Artist");
    expect(config.identity.exhibitionTitle).toBe("Env Show");
    expect(config.identity.bio).toBe("Env bio.");
    expect(config.identity.howToUse).toBe("Env how to.");
    expect(config.identity.links).toEqual([
      { label: "Instagram", url: "https://instagram.com/env" },
      { label: "Website", url: "https://example.com" },
    ]);
    db.close();
  });

  it("saved site_config wins over env afterwards", () => {
    process.env.ARTIST_NAME = "Env Artist";
    const db = freshDb();
    writeSiteConfig(db, { labels: { itemSingular: "print" } });
    process.env.ARTIST_NAME = "Changed Env";
    const config = readSiteConfig(db);
    expect(config.identity.displayName).toBe("Env Artist");
    expect(config.labels.itemSingular).toBe("print");
    db.close();
  });

  it("falls back safely when stored site_config is malformed", () => {
    const db = freshDb();
    setSiteSetting(
      db,
      "about",
      JSON.stringify({ artistName: "Legacy Name", links: [] })
    );
    setSiteSetting(db, "site_config", "{not json");
    expect(readSiteConfig(db).identity.displayName).toBe("Legacy Name");

    setSiteSetting(db, "site_config", JSON.stringify("a string"));
    expect(readSiteConfig(db).identity.displayName).toBe("Legacy Name");

    setSiteSetting(db, "about", "{also not json");
    setSiteSetting(db, "site_config", "{not json");
    expect(readSiteConfig(db)).toEqual(DEFAULT_SITE_CONFIG);
    db.close();
  });

  it("sanitises invalid stored values back to defaults", () => {
    const db = freshDb();
    setSiteSetting(
      db,
      "site_config",
      JSON.stringify({
        version: 1,
        identity: {
          displayName: "  Kept Name  ",
          logoUrl: "https://evil.example/logo.png",
          links: [{ label: "Site", url: "https://example.com" }, { bad: true }],
        },
        theme: {
          preset: "neon",
          fontPair: "comic-sans",
          radius: "blobby",
          colors: { background: "red", accent: "#ABC" },
        },
        labels: { itemSingular: "   ", scanCta: "Scan it" },
        features: { gallery: "yes", share: false },
      })
    );
    const config = readSiteConfig(db);
    expect(config.identity.displayName).toBe("Kept Name");
    expect(config.identity.logoUrl).toBeNull();
    expect(config.identity.links).toEqual([
      { label: "Site", url: "https://example.com" },
    ]);
    expect(config.theme.preset).toBe(DEFAULT_SITE_CONFIG.theme.preset);
    expect(config.theme.fontPair).toBe(DEFAULT_SITE_CONFIG.theme.fontPair);
    expect(config.theme.radius).toBe(DEFAULT_SITE_CONFIG.theme.radius);
    expect(config.theme.colors.background).toBe(
      DEFAULT_SITE_CONFIG.theme.colors.background
    );
    expect(config.theme.colors.accent).toBe("#aabbcc");
    expect(config.labels.itemSingular).toBe(
      DEFAULT_SITE_CONFIG.labels.itemSingular
    );
    expect(config.labels.scanCta).toBe("Scan it");
    expect(config.features.gallery).toBe(true);
    expect(config.features.share).toBe(false);
    db.close();
  });
});

describe("writeSiteConfig merge and validation", () => {
  it("deep-merges a partial patch without clobbering other sections", () => {
    const db = freshDb();
    writeSiteConfig(db, {
      identity: { displayName: "First Name", tagline: "Prints and stories" },
      features: { gallery: false },
    });
    const { config, warnings } = writeSiteConfig(db, {
      theme: { colors: { accent: "#123456" } },
      labels: { itemSingular: "print", itemPlural: "prints" },
    });
    expect(warnings).toEqual([]);
    expect(config.identity.displayName).toBe("First Name");
    expect(config.identity.tagline).toBe("Prints and stories");
    expect(config.features.gallery).toBe(false);
    expect(config.features.about).toBe(true);
    expect(config.theme.colors.accent).toBe("#123456");
    expect(config.theme.colors.background).toBe(
      DEFAULT_SITE_CONFIG.theme.colors.background
    );
    // Editing a colour away from the preset marks the theme custom.
    expect(config.theme.preset).toBe("custom");
    expect(config.labels.scanCta).toBe(DEFAULT_SITE_CONFIG.labels.scanCta);
    // The legacy about document is kept in sync on every write.
    expect(JSON.parse(getSiteSetting(db, "about")!)).toEqual({
      artistName: "First Name",
      exhibitionTitle: DEFAULT_SITE_CONFIG.identity.exhibitionTitle,
      bio: DEFAULT_SITE_CONFIG.identity.bio,
      howToUse: DEFAULT_SITE_CONFIG.identity.howToUse,
      links: [],
    });
    db.close();
  });

  it("fills colours from a named preset and normalises hex colours", () => {
    const db = freshDb();
    const dark = writeSiteConfig(db, { theme: { preset: "darkroom" } });
    expect(dark.config.theme.preset).toBe("darkroom");
    expect(dark.config.theme.colors).toEqual(THEME_PRESETS.darkroom);

    const tweaked = writeSiteConfig(db, {
      theme: { preset: "gallery", colors: { accent: "#AbC" } },
    });
    expect(tweaked.config.theme.colors.background).toBe(
      THEME_PRESETS.gallery.background
    );
    expect(tweaked.config.theme.colors.accent).toBe("#aabbcc");
    expect(tweaked.config.theme.preset).toBe("custom");
    db.close();
  });

  it("empty labels and names fall back to defaults; tagline/howToUse can clear", () => {
    const db = freshDb();
    writeSiteConfig(db, {
      identity: { displayName: "Someone", tagline: "Hi", howToUse: "Do it" },
      labels: { scanCta: "Scan now" },
    });
    const { config } = writeSiteConfig(db, {
      identity: { displayName: "  ", tagline: "", howToUse: "" },
      labels: { scanCta: "" },
    });
    expect(config.identity.displayName).toBe(
      DEFAULT_SITE_CONFIG.identity.displayName
    );
    expect(config.identity.tagline).toBe("");
    expect(config.identity.howToUse).toBe("");
    expect(config.labels.scanCta).toBe(DEFAULT_SITE_CONFIG.labels.scanCta);
    db.close();
  });

  it("saves a low-contrast theme with warnings instead of an error", () => {
    const db = freshDb();
    const { config, warnings } = writeSiteConfig(db, {
      theme: {
        colors: { background: "#faf7f0", ink: "#f5f0e6", accent: "#efe9db" },
      },
    });
    expect(config.theme.colors.ink).toBe("#f5f0e6");
    // Ink and accent fail on the background and on the default white
    // surface; background warnings keep their original wording and order.
    expect(warnings).toHaveLength(4);
    expect(warnings[0]).toContain("theme.colors.ink");
    expect(warnings[0]).toContain("on theme.colors.background");
    expect(warnings[0]).toContain("4.5:1");
    expect(warnings[1]).toContain("theme.colors.accent");
    expect(warnings[1]).toContain("on theme.colors.background");
    expect(warnings[2]).toContain("theme.colors.ink");
    expect(warnings[2]).toContain("on theme.colors.surface");
    expect(warnings[3]).toContain("theme.colors.accent");
    expect(warnings[3]).toContain("on theme.colors.surface");
    expect(readSiteConfig(db).theme.colors.accent).toBe("#efe9db");
    db.close();
  });

  it("warns when contrast passes on the background but fails on the surface", () => {
    const db = freshDb();
    // Default Paper ink/accent pass on the background; a pale surface
    // drops only the accent below AA there.
    const { warnings } = writeSiteConfig(db, {
      theme: { colors: { surface: "#e8e2d4" } },
    });
    expect(warnings).toEqual([
      "theme.colors.accent on theme.colors.surface contrast is 3.91:1, below the WCAG AA minimum of 4.5:1",
    ]);
    db.close();
  });

  it("no contrast warnings when ink and accent pass on background and surface", () => {
    for (const preset of Object.keys(THEME_PRESETS) as Array<
      keyof typeof THEME_PRESETS
    >) {
      const config: SiteConfig = JSON.parse(
        JSON.stringify(DEFAULT_SITE_CONFIG)
      );
      config.theme.preset = preset;
      config.theme.colors = { ...THEME_PRESETS[preset] };
      expect(contrastWarnings(config)).toEqual([]);
    }
  });

  const invalidPatches: Array<[string, unknown, string]> = [
    ["bad colour name", { theme: { colors: { accent: "red" } } }, "theme.colors.accent"],
    ["bad colour length", { theme: { colors: { ink: "#12345" } } }, "theme.colors.ink"],
    ["colour without hash", { theme: { colors: { ink: "123456" } } }, "theme.colors.ink"],
    ["bad preset", { theme: { preset: "neon" } }, "theme.preset"],
    ["bad fontPair", { theme: { fontPair: "comic-sans" } }, "theme.fontPair"],
    ["bad radius", { theme: { radius: "blobby" } }, "theme.radius"],
    ["oversized displayName", { identity: { displayName: "x".repeat(81) } }, "identity.displayName"],
    ["oversized exhibitionTitle", { identity: { exhibitionTitle: "x".repeat(81) } }, "identity.exhibitionTitle"],
    ["oversized tagline", { identity: { tagline: "x".repeat(141) } }, "identity.tagline"],
    ["oversized bio", { identity: { bio: "x".repeat(2001) } }, "identity.bio"],
    ["oversized howToUse", { identity: { howToUse: "x".repeat(501) } }, "identity.howToUse"],
    ["oversized label", { labels: { scanCta: "x".repeat(61) } }, "labels.scanCta"],
    ["oversized homeIntro", { labels: { homeIntro: "x".repeat(501) } }, "labels.homeIntro"],
    ["non-string label", { labels: { scanCta: 42 } }, "labels.scanCta"],
    ["javascript link", { identity: { links: [{ label: "X", url: "javascript:alert(1)" }] } }, "identity.links[0].url"],
    ["relative link", { identity: { links: [{ label: "X", url: "/about" }] } }, "identity.links[0].url"],
    ["empty link label", { identity: { links: [{ label: " ", url: "https://example.com" }] } }, "identity.links[0].label"],
    ["unknown link field", { identity: { links: [{ label: "X", url: "https://example.com", rel: "me" }] } }, "identity.links[0].rel"],
    ["links not array", { identity: { links: "https://example.com" } }, "identity.links"],
    ["non-boolean feature", { features: { gallery: "no" } }, "features.gallery"],
    ["unknown top-level field", { branding: {} }, "branding"],
    ["version not editable", { version: 1 }, "version"],
    ["unknown identity field", { identity: { nickname: "Deb" } }, "identity.nickname"],
    ["unknown colour field", { theme: { colors: { border: "#000000" } } }, "theme.colors.border"],
    ["logoUrl via PATCH", { identity: { logoUrl: "/media/branding/x.png" } }, "identity.logoUrl"],
    ["identity not object", { identity: "Deb" }, "identity"],
    ["patch not object", "nope", "object"],
    ["patch array", [], "object"],
  ];

  it.each(invalidPatches)(
    "rejects %s naming the field and leaves config unchanged",
    (_name, patch, fieldInMessage) => {
      const db = freshDb();
      writeSiteConfig(db, { identity: { displayName: "Stable Name" } });
      const before = readSiteConfig(db);
      const rawBefore = getSiteSetting(db, "site_config");
      let thrown: unknown = null;
      try {
        writeSiteConfig(db, patch);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(SiteConfigValidationError);
      expect((thrown as Error).message).toContain(fieldInMessage);
      expect(readSiteConfig(db)).toEqual(before);
      expect(getSiteSetting(db, "site_config")).toBe(rawBefore);
      db.close();
    }
  );

  it("accepts boundary-length strings and valid links", () => {
    const db = freshDb();
    const { config } = writeSiteConfig(db, {
      identity: {
        displayName: "x".repeat(80),
        tagline: "y".repeat(140),
        bio: "z".repeat(2000),
        links: [{ label: "Site", url: "http://example.com/path" }],
      },
      labels: { homeIntro: "w".repeat(500), scanCta: "s".repeat(60) },
    });
    expect(config.identity.displayName).toHaveLength(80);
    expect(config.identity.links).toEqual([
      { label: "Site", url: "http://example.com/path" },
    ]);
    db.close();
  });
});

describe("About shim consistency (unit)", () => {
  it("applyAboutSettings preserves non-identity sections", () => {
    const db = freshDb();
    writeSiteConfig(db, {
      theme: { preset: "darkroom" },
      labels: { itemSingular: "print" },
      features: { share: false },
    });
    applyAboutSettings(db, {
      artistName: "Shim Name",
      exhibitionTitle: "Shim Show",
      bio: "Shim bio.",
      howToUse: "",
      links: [{ label: "Web", url: "https://example.com" }],
    });
    const config = readSiteConfig(db);
    expect(config.identity.displayName).toBe("Shim Name");
    expect(config.identity.howToUse).toBe("");
    expect(config.theme.preset).toBe("darkroom");
    expect(config.labels.itemSingular).toBe("print");
    expect(config.features.share).toBe(false);
    expect(readAboutSettings(db)).toEqual({
      artistName: "Shim Name",
      exhibitionTitle: "Shim Show",
      bio: "Shim bio.",
      howToUse: "",
      links: [{ label: "Web", url: "https://example.com" }],
    });
    db.close();
  });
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
  return { tmpDir, config, db, app };
}

async function loginAdmin(
  app: ReturnType<typeof createApp>
): Promise<string> {
  const res = await app.request("/api/admin/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "test-password" }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0];
}

/**
 * Real 2x2 images (the logo endpoint decodes and re-encodes uploads,
 * so magic-bytes-only buffers are rejected).
 */
const TINY_IMAGES = {
  png: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWM4bqfzH4QZYAwATaYIwTE+R1EAAAAASUVORK5CYII=",
  jpeg: "/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCbAGlQf//Z",
  webp: "UklGRjoAAABXRUJQVlA4IC4AAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+7c7f/izkYjs83/2ln6Vj6Vj+FQAA",
} as const;

function tinyImage(format: keyof typeof TINY_IMAGES): Buffer {
  return Buffer.from(TINY_IMAGES[format], "base64");
}

describe("site config API", () => {
  it("serves defaults publicly with no-cache and ETag/304 revalidation", async () => {
    const { app, db } = createTestContext();
    const res = await app.request("/api/site");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-cache");
    const etag = res.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(await res.json()).toEqual(DEFAULT_SITE_CONFIG);

    const revalidated = await app.request("/api/site", {
      headers: { "If-None-Match": etag! },
    });
    expect(revalidated.status).toBe(304);
    expect(await revalidated.text()).toBe("");

    const stale = await app.request("/api/site", {
      headers: { "If-None-Match": '"stale-etag"' },
    });
    expect(stale.status).toBe(200);

    const cookie = await loginAdmin(app);
    const patch = await app.request("/api/admin/site", {
      method: "PATCH",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ labels: { itemSingular: "print" } }),
    });
    expect(patch.status).toBe(200);
    const after = await app.request("/api/site", {
      headers: { "If-None-Match": etag! },
    });
    expect(after.status).toBe(200);
    expect(after.headers.get("etag")).not.toBe(etag);
    db.close();
  });

  it("requires admin auth for site writes and logo endpoints", async () => {
    const { app, db } = createTestContext();
    const patch = await app.request("/api/admin/site", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ labels: { itemSingular: "print" } }),
    });
    expect(patch.status).toBe(401);

    const form = new FormData();
    form.append("logo", new File([tinyImage("png")], "logo.png"));
    const upload = await app.request("/api/admin/site/logo", {
      method: "POST",
      body: form,
    });
    expect(upload.status).toBe(401);

    const del = await app.request("/api/admin/site/logo", {
      method: "DELETE",
    });
    expect(del.status).toBe(401);
    db.close();
  });

  it("PATCH returns config+warnings and stays consistent with the About shim", async () => {
    const { app, db } = createTestContext();
    const cookie = await loginAdmin(app);

    const patch = await app.request("/api/admin/site", {
      method: "PATCH",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        identity: { displayName: "API Artist" },
        theme: { colors: { ink: "#f5f0e6" } },
      }),
    });
    expect(patch.status).toBe(200);
    const patched = (await patch.json()) as {
      config: SiteConfig;
      warnings: string[];
    };
    expect(patched.config.identity.displayName).toBe("API Artist");
    expect(patched.warnings.some((w) => w.includes("theme.colors.ink"))).toBe(
      true
    );

    const about = await app.request("/api/about");
    expect((await about.json()).artistName).toBe("API Artist");

    const settingsPatch = await app.request("/api/admin/settings", {
      method: "PATCH",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ artistName: "Shim Artist", howToUse: "Scan." }),
    });
    expect(settingsPatch.status).toBe(200);
    expect((await settingsPatch.json()).artistName).toBe("Shim Artist");

    const site = await app.request("/api/site");
    const siteConfig = (await site.json()) as SiteConfig;
    expect(siteConfig.identity.displayName).toBe("Shim Artist");
    expect(siteConfig.identity.howToUse).toBe("Scan.");
    // Theme set through the site path survives the shim write.
    expect(siteConfig.theme.colors.ink).toBe("#f5f0e6");

    const settings = await app.request("/api/admin/settings", {
      headers: { Cookie: cookie },
    });
    expect((await settings.json()).artistName).toBe("Shim Artist");
    db.close();
  });

  it("PATCH validation errors are 400 naming the field, config unchanged", async () => {
    const { app, db } = createTestContext();
    const cookie = await loginAdmin(app);
    const res = await app.request("/api/admin/site", {
      method: "PATCH",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ theme: { colors: { accent: "vermilion" } } }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("theme.colors.accent");

    const site = await app.request("/api/site");
    expect(await site.json()).toEqual(DEFAULT_SITE_CONFIG);

    const badJson = await app.request("/api/admin/site", {
      method: "PATCH",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: "{nope",
    });
    expect(badJson.status).toBe(400);
    db.close();
  });

  it("logo upload, replace, serve and delete lifecycle", async () => {
    const { app, db, config } = createTestContext();
    const cookie = await loginAdmin(app);
    const brandingDir = path.join(config.uploadsDir, "branding");

    const upload = async (buf: Buffer, name: string, type: string) => {
      const form = new FormData();
      form.append("logo", new File([new Uint8Array(buf)], name, { type }));
      return app.request("/api/admin/site/logo", {
        method: "POST",
        headers: { Cookie: cookie },
        body: form,
      });
    };

    const png = tinyImage("png");
    const first = await upload(png, "logo.png", "image/png");
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      config: SiteConfig;
      warnings: string[];
    };
    expect(firstBody.warnings).toEqual([]);
    const firstUrl = firstBody.config.identity.logoUrl!;
    expect(firstUrl).toMatch(/^\/media\/branding\/[a-zA-Z0-9-]+\.png$/);
    const firstFile = path.join(brandingDir, path.basename(firstUrl));
    expect(fs.existsSync(firstFile)).toBe(true);

    const served = await app.request(firstUrl);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    const servedBytes = Buffer.from(await served.arrayBuffer());
    // Stored bytes are the server re-encode, not the upload verbatim.
    expect(servedBytes.subarray(0, 8)).toEqual(png.subarray(0, 8));

    // Replace with a JPEG (mislabelled as .png: magic bytes decide).
    const jpg = tinyImage("jpeg");
    const second = await upload(jpg, "logo.png", "image/png");
    expect(second.status).toBe(200);
    const secondUrl = ((await second.json()) as { config: SiteConfig }).config
      .identity.logoUrl!;
    expect(secondUrl).toMatch(/\.jpg$/);
    expect(fs.existsSync(firstFile)).toBe(false);
    const secondFile = path.join(brandingDir, path.basename(secondUrl));
    expect(fs.existsSync(secondFile)).toBe(true);
    expect((await app.request(firstUrl)).status).toBe(404);

    // Replace with WebP.
    const webp = tinyImage("webp");
    const third = await upload(webp, "logo.webp", "image/webp");
    expect(third.status).toBe(200);
    const thirdUrl = ((await third.json()) as { config: SiteConfig }).config
      .identity.logoUrl!;
    expect(thirdUrl).toMatch(/\.webp$/);
    expect(fs.existsSync(secondFile)).toBe(false);

    const del = await app.request("/api/admin/site/logo", {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(del.status).toBe(200);
    const delBody = (await del.json()) as {
      config: SiteConfig;
      warnings: string[];
    };
    expect(delBody.config.identity.logoUrl).toBeNull();
    expect(delBody.warnings).toEqual([]);
    expect(
      fs.existsSync(path.join(brandingDir, path.basename(thirdUrl)))
    ).toBe(false);
    expect((await app.request(thirdUrl)).status).toBe(404);

    // DELETE with no logo is idempotent.
    const delAgain = await app.request("/api/admin/site/logo", {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(delAgain.status).toBe(200);
    db.close();
  });

  it("logo upload rejects SVG, oversized and missing files", async () => {
    const { app, db } = createTestContext();
    const cookie = await loginAdmin(app);

    const svgForm = new FormData();
    svgForm.append(
      "logo",
      new File(
        ['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
        "logo.svg",
        { type: "image/svg+xml" }
      )
    );
    const svg = await app.request("/api/admin/site/logo", {
      method: "POST",
      headers: { Cookie: cookie },
      body: svgForm,
    });
    expect(svg.status).toBe(400);
    expect((await svg.json()).error).toContain("PNG, JPG or WebP");

    const big = Buffer.alloc(2 * 1024 * 1024 + 1);
    (tinyImage("png")).copy(big, 0);
    const bigForm = new FormData();
    bigForm.append(
      "logo",
      new File([new Uint8Array(big)], "logo.png", { type: "image/png" })
    );
    const oversized = await app.request("/api/admin/site/logo", {
      method: "POST",
      headers: { Cookie: cookie },
      body: bigForm,
    });
    expect(oversized.status).toBe(413);

    const wrongField = new FormData();
    wrongField.append(
      "image",
      new File([new Uint8Array(tinyImage("png"))], "logo.png")
    );
    const missing = await app.request("/api/admin/site/logo", {
      method: "POST",
      headers: { Cookie: cookie },
      body: wrongField,
    });
    expect(missing.status).toBe(400);

    const site = await app.request("/api/site");
    expect(((await site.json()) as SiteConfig).identity.logoUrl).toBeNull();
    db.close();
  });

  it("branding media route blocks traversal and non-image files", async () => {
    const { app, db, config } = createTestContext();
    const brandingDir = path.join(config.uploadsDir, "branding");
    fs.mkdirSync(brandingDir, { recursive: true });
    fs.writeFileSync(path.join(brandingDir, "planted.svg"), "<svg/>");
    fs.writeFileSync(path.join(config.uploadsDir, "secret.png"), "secret");

    expect((await app.request("/media/branding/planted.svg")).status).toBe(
      404
    );
    const traversal = await app.request(
      "/media/branding/..%2Fsecret.png"
    );
    expect(traversal.status).not.toBe(200);
    const traversal2 = await app.request("/media/branding/%2e%2e%2fsecret.png");
    expect(traversal2.status).not.toBe(200);
    expect((await app.request("/media/branding/missing.png")).status).toBe(
      404
    );
    db.close();
  });
});
