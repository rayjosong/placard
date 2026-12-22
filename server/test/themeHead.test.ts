import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { DevLocalEmbeddingProvider } from "../src/providers/devLocal.js";
import { DisabledTieBreakerProvider } from "../src/providers/openaiCompatTieBreaker.js";
import {
  DEFAULT_SITE_CONFIG,
  THEME_PRESETS,
  type SiteConfig,
} from "../src/siteConfigTypes.js";
import {
  applySiteConfigToHtml,
  buildWebManifest,
  siteDocumentTitle,
  siteMetaDescription,
  themeCssVars,
} from "../src/themeHead.js";
import { VectorIndex } from "../src/vectorIndex.js";
import { makeTempDir } from "./helpers.js";

/** Shell resembling the built web/dist/index.html. */
const SHELL = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="description" content="Placard: scan a physical artwork." />
    <meta property="og:site_name" content="Placard" />
    <meta property="og:title" content="Placard" />
    <meta property="og:description" content="Placard: scan a physical artwork." />
    <meta name="twitter:card" content="summary" />
    <meta name="twitter:title" content="Placard" />
    <meta name="twitter:description" content="Placard: scan a physical artwork." />
    <meta name="theme-color" content="#FAF7F0" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link id="placard-fonts" href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans&display=swap" rel="stylesheet" />
    <link rel="icon" type="image/svg+xml" href="/icon.svg" />
    <link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png" />
    <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
    <link rel="manifest" href="/manifest.webmanifest" />
    <title>Placard</title>
    <link rel="stylesheet" crossorigin href="/assets/index-abc123.css" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" crossorigin src="/assets/index-abc123.js"></script>
  </body>
</html>`;

function configWith(patch: {
  identity?: Partial<SiteConfig["identity"]>;
  theme?: Partial<SiteConfig["theme"]>;
}): SiteConfig {
  const config = structuredClone(DEFAULT_SITE_CONFIG);
  Object.assign(config.identity, patch.identity ?? {});
  Object.assign(config.theme, patch.theme ?? {});
  return config;
}

describe("themeCssVars", () => {
  it("reproduces today's :root values under the default config", () => {
    const vars = themeCssVars(DEFAULT_SITE_CONFIG.theme);
    expect(vars["--paper"]).toBe("#faf7f0");
    expect(vars["--ink"]).toBe("#1c1917");
    expect(vars["--mat"]).toBe("#ffffff");
    expect(vars["--vermilion"]).toBe("#c73e2c");
    expect(vars["--bg"]).toBe("#faf7f0");
    expect(vars["--surface"]).toBe("#ffffff");
    expect(vars["--surface-solid"]).toBe("#ffffff");
    expect(vars["--text"]).toBe("#1c1917");
    expect(vars["--border"]).toBe("#1c1917");
    expect(vars["--border-strong"]).toBe("#1c1917");
    expect(vars["--accent"]).toBe("#c73e2c");
    expect(vars["--btn-primary-bg"]).toBe("#1c1917");
    expect(vars["--btn-primary-text"]).toBe("#faf7f0");
    expect(vars["--radius-card"]).toBe("0px");
    expect(vars["--radius-control"]).toBe("4px");
    expect(vars["--radius-chip"]).toBe("2px");
    expect(vars["--radius-inner"]).toBe("0px");
    expect(vars["--font-sans"]).toContain('"Plus Jakarta Sans"');
    expect(vars["--font-serif"]).toContain('"Source Serif 4"');
    expect(vars["--font-mono"]).toContain('"IBM Plex Mono"');
    // Derived colour-mix variables keep the frozen percentages.
    expect(vars["--surface-raised"]).toBe(
      "color-mix(in srgb, #1c1917 5%, #faf7f0)"
    );
    expect(vars["--text-secondary"]).toBe(
      "color-mix(in srgb, #1c1917 82%, #faf7f0)"
    );
    expect(vars["--muted"]).toBe("color-mix(in srgb, #1c1917 70%, #faf7f0)");
    expect(vars["--border-subtle"]).toBe(
      "color-mix(in srgb, #1c1917 16%, transparent)"
    );
    expect(vars["--accent-soft"]).toBe(
      "color-mix(in srgb, #c73e2c 10%, transparent)"
    );
    // Scanner HUD and ochre are never overridden.
    expect(Object.keys(vars).some((k) => k.startsWith("--scan-"))).toBe(false);
    expect(vars).not.toHaveProperty("--ochre");
  });

  it("maps preset colours, font pair and radius", () => {
    const vars = themeCssVars({
      preset: "darkroom",
      colors: THEME_PRESETS.darkroom,
      fontPair: "fraunces-sans",
      radius: "round",
    });
    expect(vars["--paper"]).toBe("#1c1917");
    expect(vars["--ink"]).toBe("#faf7f0");
    expect(vars["--mat"]).toBe("#26221f");
    expect(vars["--vermilion"]).toBe("#d9a441");
    expect(vars["--btn-primary-bg"]).toBe("#faf7f0");
    expect(vars["--btn-primary-text"]).toBe("#1c1917");
    expect(vars["--radius-card"]).toBe("20px");
    expect(vars["--radius-control"]).toBe("12px");
    expect(vars["--radius-chip"]).toBe("999px");
    expect(vars["--radius-inner"]).toBe("12px");
    expect(vars["--font-serif"]).toContain('"Fraunces"');
    expect(vars["--font-sans"]).toContain('"Inter"');
  });

  it("falls back to defaults for invalid stored values instead of injecting them", () => {
    const vars = themeCssVars({
      preset: "custom",
      colors: {
        background: "red}</style><script>alert(1)</script>",
        surface: "#fff",
        ink: "not-a-colour",
        accent: "#123456",
      },
      fontPair: "comic-sans" as SiteConfig["theme"]["fontPair"],
      radius: "blobby" as SiteConfig["theme"]["radius"],
    });
    expect(vars["--paper"]).toBe("#faf7f0");
    expect(vars["--mat"]).toBe("#fff");
    expect(vars["--ink"]).toBe("#1c1917");
    expect(vars["--accent"]).toBe("#123456");
    expect(vars["--font-sans"]).toContain('"Plus Jakarta Sans"');
    expect(vars["--radius-card"]).toBe("0px");
    expect(JSON.stringify(vars)).not.toContain("<script>");
  });
});

describe("siteDocumentTitle", () => {
  it("is just the display name under the default config", () => {
    expect(siteDocumentTitle(DEFAULT_SITE_CONFIG)).toBe("Your Name");
  });

  it("appends a meaningful exhibition title", () => {
    const config = configWith({
      identity: { displayName: "Deb", exhibitionTitle: "Paper Gardens" },
    });
    expect(siteDocumentTitle(config)).toBe("Deb — Paper Gardens");
  });

  it("omits the default or duplicated exhibition title", () => {
    expect(
      siteDocumentTitle(
        configWith({ identity: { displayName: "Deb", exhibitionTitle: "Exhibition" } })
      )
    ).toBe("Deb");
    expect(
      siteDocumentTitle(
        configWith({ identity: { displayName: "Deb", exhibitionTitle: "deb" } })
      )
    ).toBe("Deb");
    expect(
      siteDocumentTitle(
        configWith({ identity: { displayName: "Deb", exhibitionTitle: "  " } })
      )
    ).toBe("Deb");
  });
});

describe("siteMetaDescription", () => {
  it("prefers tagline, falls back to bio", () => {
    expect(
      siteMetaDescription(
        configWith({ identity: { tagline: "Prints & stories", bio: "Long bio" } })
      )
    ).toBe("Prints & stories");
    expect(siteMetaDescription(DEFAULT_SITE_CONFIG)).toBe(
      DEFAULT_SITE_CONFIG.identity.bio
    );
  });

  it("collapses whitespace and truncates to about 160 chars", () => {
    const config = configWith({
      identity: { tagline: "", bio: `word ${"filler ".repeat(60)}` },
    });
    const description = siteMetaDescription(config);
    expect(description.length).toBeLessThanOrEqual(160);
    expect(description.endsWith("…")).toBe(true);
  });
});

describe("applySiteConfigToHtml", () => {
  it("rewrites the head from the default config and keeps default icons", () => {
    const html = applySiteConfigToHtml(DEFAULT_SITE_CONFIG, SHELL);
    expect(html).toContain("<title>Your Name</title>");
    expect(html).toContain('<meta property="og:site_name" content="Your Name" />');
    expect(html).toContain('<meta property="og:title" content="Your Name" />');
    expect(html).toContain('<meta name="twitter:title" content="Your Name" />');
    expect(html).toContain(
      `<meta name="description" content="${DEFAULT_SITE_CONFIG.identity.bio}" />`
    );
    expect(html).toContain('<meta name="theme-color" content="#faf7f0" />');
    expect(html).toContain("family=Plus+Jakarta+Sans");
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/icon.svg" />');
    expect(html).toContain('href="/apple-touch-icon.png"');
    expect(html).not.toContain("<title>Placard</title>");
    // Theme style is injected after the bundled stylesheet so it wins
    // the :root cascade at equal specificity.
    const styleAt = html.indexOf('<style id="placard-theme">');
    expect(styleAt).toBeGreaterThan(html.indexOf("/assets/index-abc123.css"));
    expect(styleAt).toBeLessThan(html.indexOf("</head>"));
    expect(html).toContain("--paper:#faf7f0;");
    expect(html).toContain("--vermilion:#c73e2c;");
  });

  it("applies a custom identity, theme, font pair, radius and logo", () => {
    const config = configWith({
      identity: {
        displayName: "Deb",
        exhibitionTitle: "Paper Gardens",
        tagline: "Small prints, long stories",
        logoUrl: "/media/branding-logo.png",
      },
      theme: {
        preset: "darkroom",
        colors: THEME_PRESETS.darkroom,
        fontPair: "inter-serif",
        radius: "soft",
      },
    });
    const html = applySiteConfigToHtml(config, SHELL);
    expect(html).toContain("<title>Deb — Paper Gardens</title>");
    expect(html).toContain(
      '<meta property="og:title" content="Deb — Paper Gardens" />'
    );
    expect(html).toContain('<meta property="og:site_name" content="Deb" />');
    expect(html).toContain(
      '<meta name="description" content="Small prints, long stories" />'
    );
    expect(html).toContain(
      '<meta property="og:description" content="Small prints, long stories" />'
    );
    expect(html).toContain('<meta name="theme-color" content="#1c1917" />');
    expect(html).toContain("family=Inter");
    expect(html).not.toContain("Plus+Jakarta+Sans");
    expect(html).toContain("--paper:#1c1917;");
    expect(html).toContain("--ink:#faf7f0;");
    expect(html).toContain("--radius-card:12px;");
    expect(html).toContain('--font-sans:"Inter"');
    // Every icon link points at the logo, stale type/sizes dropped.
    expect(html).not.toContain("/icon.svg");
    expect(html).not.toContain("/icon-192.png");
    expect(html).not.toContain("/apple-touch-icon.png");
    expect(html.match(/href="\/media\/branding-logo\.png"/g)).toHaveLength(3);
    expect(html).not.toContain('type="image/svg+xml"');
  });

  it("escapes quotes and markup in names, titles and descriptions", () => {
    const config = configWith({
      identity: {
        displayName: 'A "quoted" <script>alert(1)</script> & Co',
        exhibitionTitle: "</title><script>alert(2)</script>",
        tagline: 'Say "hi" </script> & <b>bye</b>',
      },
    });
    const html = applySiteConfigToHtml(config, SHELL);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("</title><script>");
    // The only script left is the app bundle.
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain(
      '<title>A "quoted" &lt;script&gt;alert(1)&lt;/script&gt; &amp; Co — ' +
        "&lt;/title&gt;&lt;script&gt;alert(2)&lt;/script&gt;</title>"
    );
    expect(html).toContain(
      'content="A &quot;quoted&quot; &lt;script&gt;alert(1)&lt;/script&gt; &amp; Co"'
    );
    expect(html).toContain(
      'content="Say &quot;hi&quot; &lt;/script&gt; &amp; &lt;b&gt;bye&lt;/b&gt;"'
    );
  });

  it("ignores unsafe logo URLs", () => {
    for (const logoUrl of [
      "javascript:alert(1)",
      "data:image/png;base64,AAAA",
      "//evil.example/logo.png",
      '/media/logo.png" onerror="alert(1)',
    ]) {
      const html = applySiteConfigToHtml(
        configWith({ identity: { logoUrl } }),
        SHELL
      );
      expect(html).toContain('href="/icon.svg"');
      expect(html).not.toContain("onerror");
    }
  });

  it("creates a head for minimal shells and is idempotent", () => {
    const minimal = "<!doctype html><html><body>SPA</body></html>";
    const once = applySiteConfigToHtml(DEFAULT_SITE_CONFIG, minimal);
    expect(once).toContain("<head>");
    expect(once).toContain("<title>Your Name</title>");
    expect(once).toContain('<style id="placard-theme">');
    expect(once).toContain("SPA");
    const twice = applySiteConfigToHtml(DEFAULT_SITE_CONFIG, once);
    expect(twice.match(/id="placard-theme"/g)).toHaveLength(1);
    expect(twice.match(/<title>/g)).toHaveLength(1);
    expect(twice).toBe(once);
  });
});

describe("buildWebManifest", () => {
  it("uses display name, background colour and default icons", () => {
    const manifest = buildWebManifest(DEFAULT_SITE_CONFIG);
    expect(manifest.name).toBe("Your Name");
    expect(manifest.short_name).toBe("Your Name");
    expect(manifest.start_url).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.background_color).toBe("#faf7f0");
    expect(manifest.theme_color).toBe("#faf7f0");
    expect(manifest.icons).toEqual([
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    ]);
  });

  it("uses the logo as the icon when set", () => {
    const manifest = buildWebManifest(
      configWith({
        identity: { displayName: "Deb", logoUrl: "/media/branding-logo.webp" },
        theme: { colors: THEME_PRESETS.gallery },
      })
    );
    expect(manifest.name).toBe("Deb");
    expect(manifest.background_color).toBe("#ffffff");
    expect(manifest.theme_color).toBe("#ffffff");
    expect(manifest.icons).toEqual([
      {
        src: "/media/branding-logo.webp",
        sizes: "any",
        type: "image/webp",
        purpose: "any",
      },
    ]);
  });
});

describe("app integration: themed index and generated manifest", () => {
  const tempDirs: string[] = [];
  const IDENTITY_ENV = [
    "ARTIST_NAME",
    "EXHIBITION_TITLE",
    "ARTIST_BIO",
    "HOW_TO_USE_TEXT",
    "ARTIST_INSTAGRAM",
    "ARTIST_WEBSITE",
  ] as const;

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function createTestApp() {
    const tmpDir = makeTempDir("placard-theme-head-");
    tempDirs.push(tmpDir);
    const webDistDir = path.join(tmpDir, "web-dist");
    fs.mkdirSync(path.join(webDistDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(webDistDir, "index.html"), SHELL);
    fs.writeFileSync(
      path.join(webDistDir, "assets", "app.js"),
      "console.log('booth');"
    );
    // Stale static manifest in dist: the generated route must win.
    fs.writeFileSync(
      path.join(webDistDir, "manifest.webmanifest"),
      '{"name":"Stale Placard"}'
    );
    const config = loadConfig(
      {
        DATA_DIR: tmpDir,
        ADMIN_PASSWORD: "secret-booth-password",
        SESSION_SECRET: "test-session-secret-value",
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

  it("serves rewritten index for root, SPA routes and /index.html with no-cache and ETag", async () => {
    // Identity env vars seed config once issue 1 lands; keep this test
    // about the default document regardless of the host environment.
    const saved = IDENTITY_ENV.map((key) => [key, process.env[key]] as const);
    for (const key of IDENTITY_ENV) delete process.env[key];
    const { app, db } = createTestApp();
    try {
      for (const route of ["/", "/gallery", "/index.html", "/art/some-slug"]) {
        const res = await app.request(route);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/html");
        expect(res.headers.get("cache-control")).toBe("no-cache");
        const body = await res.text();
        expect(body).toContain("<title>Your Name</title>");
        expect(body).toContain('<style id="placard-theme">');
        expect(body).toContain("--paper:#faf7f0;");
        // CSP allows the inline theme style.
        expect(res.headers.get("content-security-policy")).toContain(
          "style-src 'self' 'unsafe-inline'"
        );
      }

      const first = await app.request("/");
      const etag = first.headers.get("etag");
      expect(etag).toBeTruthy();
      await first.text();
      const revalidated = await app.request("/", {
        headers: { "If-None-Match": etag! },
      });
      expect(revalidated.status).toBe(304);
      expect(await revalidated.text()).toBe("");

      const missing = await app.request("/assets/missing.js");
      expect(missing.status).toBe(404);
    } finally {
      db.close();
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("serves the generated manifest over any stale static file", async () => {
    const saved = IDENTITY_ENV.map((key) => [key, process.env[key]] as const);
    for (const key of IDENTITY_ENV) delete process.env[key];
    const { app, db } = createTestApp();
    try {
      const res = await app.request("/manifest.webmanifest");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe(
        "application/manifest+json; charset=utf-8"
      );
      expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
      const manifest = (await res.json()) as ReturnType<typeof buildWebManifest>;
      expect(manifest.name).toBe("Your Name");
      expect(manifest.short_name).toBe("Your Name");
      expect(manifest.background_color).toBe("#faf7f0");
      expect(manifest.theme_color).toBe("#faf7f0");
      expect(manifest.start_url).toBe("/");
      expect(manifest.display).toBe("standalone");
      expect(manifest.icons.map((icon) => icon.src)).toEqual([
        "/icon-192.png",
        "/icon-512.png",
      ]);
    } finally {
      db.close();
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
