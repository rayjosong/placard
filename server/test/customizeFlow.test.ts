import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { DevLocalEmbeddingProvider } from "../src/providers/devLocal.js";
import { DisabledTieBreakerProvider } from "../src/providers/openaiCompatTieBreaker.js";
import {
  THEME_PRESETS,
  type SiteConfig,
  type SiteConfigResponse,
} from "../src/siteConfigTypes.js";
import { VectorIndex } from "../src/vectorIndex.js";
import { makeTempDir } from "./helpers.js";

/**
 * End-to-end Customize flow at the API level: an admin PATCHes
 * /api/admin/site (the Customize tab's save), and every public surface
 * must reflect it without a rebuild — GET /api/site (labels, theme,
 * feature toggles the SPA renders from), the served page head (title,
 * meta, theme CSS vars), and /manifest.webmanifest.
 *
 * Gallery-off note: there is no server-side gallery gate — /api/artworks
 * stays available and the SPA hides gallery UI from
 * features.gallery in /api/site. So the API-level contract asserted
 * here is that the toggle round-trips faithfully; the rendering side
 * is covered by the web tests.
 */

// Identity env seeds must not leak into the "before" state.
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

/** Shell resembling the built web/dist/index.html. */
const SHELL = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="description" content="Placard: scan a physical artwork." />
    <meta property="og:site_name" content="Placard" />
    <meta property="og:title" content="Placard" />
    <meta name="theme-color" content="#FAF7F0" />
    <link id="placard-fonts" href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans&display=swap" rel="stylesheet" />
    <link rel="icon" type="image/svg+xml" href="/icon.svg" />
    <link rel="manifest" href="/manifest.webmanifest" />
    <title>Placard</title>
    <link rel="stylesheet" crossorigin href="/assets/index-abc123.css" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" crossorigin src="/assets/index-abc123.js"></script>
  </body>
</html>`;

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

function createTestContext() {
  const tmpDir = makeTempDir();
  tempDirs.push(tmpDir);
  const webDistDir = path.join(tmpDir, "web-dist");
  fs.mkdirSync(webDistDir, { recursive: true });
  fs.writeFileSync(path.join(webDistDir, "index.html"), SHELL);

  const config = loadConfig(
    {
      DATA_DIR: tmpDir,
      ADMIN_PASSWORD: "test-password",
      SESSION_SECRET: "test-session-secret",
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
  return { app, db };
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

async function patchSite(
  app: ReturnType<typeof createApp>,
  cookie: string,
  patch: unknown
): Promise<SiteConfigResponse> {
  const res = await app.request("/api/admin/site", {
    method: "PATCH",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as SiteConfigResponse;
}

describe("Customize flow (PATCH /api/admin/site -> public surfaces)", () => {
  it("reflects identity, labels, theme and toggles in /api/site, page head and manifest", async () => {
    const { app, db } = createTestContext();
    try {
      const cookie = await loginAdmin(app);

      const { config: saved, warnings } = await patchSite(app, cookie, {
        identity: {
          displayName: "Deb Tan",
          exhibitionTitle: "Paper Gardens",
          tagline: "Small prints, long stories",
        },
        theme: {
          preset: "darkroom",
          fontPair: "inter-serif",
          radius: "soft",
        },
        labels: {
          itemSingular: "piece",
          itemPlural: "pieces",
          scanCta: "Scan a piece",
          browseCta: "Browse every piece",
          galleryTitle: "Every piece",
          storyLabel: "Behind the piece",
        },
        features: { gallery: false, share: false },
      });
      expect(warnings).toEqual([]);
      expect(saved.theme.colors).toEqual(THEME_PRESETS.darkroom);

      // Public config the SPA renders labels/toggles/theme from.
      const siteRes = await app.request("/api/site");
      expect(siteRes.status).toBe(200);
      expect(siteRes.headers.get("cache-control")).toBe("no-cache");
      const site = (await siteRes.json()) as SiteConfig;
      expect(site).toEqual(saved);
      expect(site.identity.displayName).toBe("Deb Tan");
      expect(site.labels.itemSingular).toBe("piece");
      expect(site.labels.galleryTitle).toBe("Every piece");
      expect(site.labels.storyLabel).toBe("Behind the piece");
      expect(site.features.gallery).toBe(false);
      expect(site.features.share).toBe(false);
      // Untouched toggles keep their defaults.
      expect(site.features.about).toBe(true);
      expect(site.features.placardCredit).toBe(true);

      // Served page head carries identity + theme without a rebuild.
      const pageRes = await app.request("/");
      expect(pageRes.status).toBe(200);
      expect(pageRes.headers.get("content-type")).toContain("text/html");
      expect(pageRes.headers.get("cache-control")).toBe("no-cache");
      const html = await pageRes.text();
      expect(html).toContain("<title>Deb Tan — Paper Gardens</title>");
      expect(html).toContain(
        '<meta property="og:site_name" content="Deb Tan" />'
      );
      expect(html).toContain(
        '<meta name="description" content="Small prints, long stories" />'
      );
      expect(html).toContain(
        `<meta name="theme-color" content="${THEME_PRESETS.darkroom.background}" />`
      );
      expect(html).toContain(`--paper:${THEME_PRESETS.darkroom.background};`);
      expect(html).toContain(`--ink:${THEME_PRESETS.darkroom.ink};`);
      expect(html).toContain("--radius-card:12px;");
      expect(html).toContain("family=Inter");
      expect(html).not.toContain("Plus+Jakarta+Sans");
      expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
      expect(html).not.toContain("<title>Placard</title>");

      // SPA deep links get the same rewritten head.
      const deepRes = await app.request("/gallery");
      expect(deepRes.status).toBe(200);
      expect(await deepRes.text()).toContain(
        "<title>Deb Tan — Paper Gardens</title>"
      );

      // Manifest follows name + theme colours, revalidatable.
      const manifestRes = await app.request("/manifest.webmanifest");
      expect(manifestRes.status).toBe(200);
      expect(manifestRes.headers.get("cache-control")).toBe("no-cache");
      const manifest = (await manifestRes.json()) as {
        name: string;
        short_name: string;
        background_color: string;
        theme_color: string;
      };
      expect(manifest.name).toBe("Deb Tan");
      expect(manifest.short_name).toBe("Deb Tan");
      expect(manifest.background_color).toBe(
        THEME_PRESETS.darkroom.background
      );
      expect(manifest.theme_color).toBe(THEME_PRESETS.darkroom.background);
    } finally {
      db.close();
    }
  });

  it("a later partial PATCH (gallery back on) does not clobber earlier customization", async () => {
    const { app, db } = createTestContext();
    try {
      const cookie = await loginAdmin(app);
      await patchSite(app, cookie, {
        identity: { displayName: "Deb Tan" },
        labels: { galleryTitle: "Every piece" },
        features: { gallery: false },
      });

      const { config: saved } = await patchSite(app, cookie, {
        features: { gallery: true },
      });
      expect(saved.features.gallery).toBe(true);
      expect(saved.identity.displayName).toBe("Deb Tan");
      expect(saved.labels.galleryTitle).toBe("Every piece");

      const site = (await (await app.request("/api/site")).json()) as SiteConfig;
      expect(site).toEqual(saved);

      const html = await (await app.request("/")).text();
      expect(html).toContain("<title>Deb Tan</title>");
    } finally {
      db.close();
    }
  });
});
