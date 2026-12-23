import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase, setSiteSetting } from "../src/db.js";
import { DevLocalEmbeddingProvider } from "../src/providers/devLocal.js";
import { DisabledTieBreakerProvider } from "../src/providers/openaiCompatTieBreaker.js";
import {
  contrastRatio,
  readSiteConfig,
  SiteConfigValidationError,
  writeSiteConfig,
} from "../src/siteConfig.js";
import {
  DEFAULT_SITE_CONFIG,
  type SiteConfig,
} from "../src/siteConfigTypes.js";
import { applySiteConfigToHtml } from "../src/themeHead.js";
import { VectorIndex } from "../src/vectorIndex.js";
import { makeTempDir } from "./helpers.js";

/**
 * P0 hardening audit regressions (fix/p0-hardening): stored-value
 * injection, read-path link sanitisation, legacy shim caps, request
 * body limits, and security headers for the new customisation surface.
 */

const SHELL = `<!doctype html>
<html lang="en">
  <head>
    <meta name="description" content="Placard" />
    <meta property="og:site_name" content="Placard" />
    <meta property="og:title" content="Placard" />
    <link rel="icon" type="image/svg+xml" href="/icon.svg" />
    <title>Placard</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/assets/index.js"></script>
  </body>
</html>`;

function configWith(identity: Partial<SiteConfig["identity"]>): SiteConfig {
  const config = structuredClone(DEFAULT_SITE_CONFIG);
  Object.assign(config.identity, identity);
  return config;
}

describe("theme head: String.replace $-pattern injection", () => {
  it("does not expand $&, $', $` or $$ in identity fields", () => {
    const config = configWith({
      displayName: "$& onmouseover=alert(1) x=",
      exhibitionTitle: "$' $$",
      tagline: "$` $&",
    });
    const html = applySiteConfigToHtml(config, SHELL);
    // The literal (escaped) values survive; no matched-text expansion,
    // no duplicated document, no attribute breakout.
    expect(html).toContain(
      "<title>$&amp; onmouseover=alert(1) x= — $' $$</title>"
    );
    expect(html).toContain(
      '<meta property="og:site_name" content="$&amp; onmouseover=alert(1) x=" />'
    );
    expect(html).toContain(
      '<meta name="description" content="$` $&amp;" />'
    );
    expect(html.match(/<title>/g)).toHaveLength(1);
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html.match(/<\/head>/g)).toHaveLength(1);
    expect(html).not.toContain('content="content=');
  });

  it("does not expand $-patterns in inserted head elements", () => {
    // Minimal shell: every meta/title/style goes through the insertion
    // block, whose replacement string must not interpret $ patterns.
    const config = configWith({
      displayName: "$& $'",
      tagline: "$`",
    });
    const html = applySiteConfigToHtml(
      config,
      "<!doctype html><html><head><title>x</title></head><body>SPA</body></html>"
    );
    expect(html).toContain("<title>$&amp; $'</title>");
    expect(html).toContain('content="$`"');
    expect(html.match(/<head>/g)).toHaveLength(1);
    expect(html.match(/<\/head>/g)).toHaveLength(1);
    expect(html).not.toContain("</head>amp;");
  });
});

describe("identity links: read-path sanitisation", () => {
  const ENV_KEYS = ["ARTIST_INSTAGRAM", "ARTIST_WEBSITE"] as const;
  const saved = new Map<string, string | undefined>();
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("drops non-http(s), credentialed and malformed stored links", () => {
    const db = openDatabase(":memory:");
    setSiteSetting(
      db,
      "site_config",
      JSON.stringify({
        identity: {
          links: [
            { label: "Good", url: "https://example.com" },
            { label: "JS", url: "javascript:alert(1)" },
            { label: "Data", url: "data:text/html,<h1>x</h1>" },
            { label: "Relative", url: "/about" },
            { label: "ProtoRel", url: "//evil.example" },
            { label: "Creds", url: "https://user:pass@example.com" },
            { label: "Tab", url: "https://exa\tmple.com" },
            { label: "  ", url: "https://example.com/blank-label" },
            { label: " Padded ", url: "  https://example.com/padded  " },
          ],
        },
      })
    );
    expect(readSiteConfig(db).identity.links).toEqual([
      { label: "Good", url: "https://example.com" },
      { label: "Padded", url: "https://example.com/padded" },
    ]);
    db.close();
  });

  it("caps stored links at the write-path maximum", () => {
    const db = openDatabase(":memory:");
    setSiteSetting(
      db,
      "site_config",
      JSON.stringify({
        identity: {
          links: Array.from({ length: 50 }, (_, i) => ({
            label: `Link ${i}`,
            url: `https://example.com/${i}`,
          })),
        },
      })
    );
    expect(readSiteConfig(db).identity.links).toHaveLength(20);
    db.close();
  });

  it("sanitises legacy about and env-seeded links the same way", () => {
    const db = openDatabase(":memory:");
    setSiteSetting(
      db,
      "about",
      JSON.stringify({
        artistName: "Legacy",
        links: [
          { label: "JS", url: "javascript:alert(1)" },
          { label: "Site", url: "https://example.com" },
        ],
      })
    );
    expect(readSiteConfig(db).identity.links).toEqual([
      { label: "Site", url: "https://example.com" },
    ]);
    db.close();

    process.env.ARTIST_INSTAGRAM = "javascript:alert(1)";
    process.env.ARTIST_WEBSITE = "https://example.com";
    const db2 = openDatabase(":memory:");
    expect(readSiteConfig(db2).identity.links).toEqual([
      { label: "Website", url: "https://example.com" },
    ]);
    db2.close();
  });

  it("write path rejects credentialed and whitespace-bearing link URLs", () => {
    const db = openDatabase(":memory:");
    for (const url of [
      "https://user:pass@example.com",
      "https://user@example.com",
      "https://exa\tmple.com",
      "https://example.com/a b",
      "https://example.com/\npath",
    ]) {
      expect(() =>
        writeSiteConfig(db, { identity: { links: [{ label: "X", url }] } })
      ).toThrow(SiteConfigValidationError);
    }
    expect(readSiteConfig(db).identity.links).toEqual([]);
    db.close();
  });
});

describe("site config patch: prototype pollution and type confusion", () => {
  it("rejects __proto__/constructor keys at every level without polluting", () => {
    const db = openDatabase(":memory:");
    const patches = [
      '{"__proto__":{"polluted":true}}',
      '{"identity":{"__proto__":{"polluted":true}}}',
      '{"theme":{"colors":{"__proto__":"#000000"}}}',
      '{"identity":{"links":[{"label":"X","url":"https://example.com","__proto__":{}}]}}',
      '{"features":{"constructor":true}}',
    ];
    for (const raw of patches) {
      expect(() => writeSiteConfig(db, JSON.parse(raw))).toThrow(
        SiteConfigValidationError
      );
    }
    expect(
      ({} as Record<string, unknown>).polluted
    ).toBeUndefined();
    expect(readSiteConfig(db)).toEqual(DEFAULT_SITE_CONFIG);
    db.close();
  });

  it("rejects null/array/number confusion in every section", () => {
    const db = openDatabase(":memory:");
    const patches: unknown[] = [
      null,
      42,
      { identity: null },
      { identity: [] },
      { identity: { displayName: null } },
      { identity: { links: [null] } },
      { identity: { links: [{ label: "X" }] } },
      { theme: { colors: null } },
      { theme: { colors: { ink: 0 } } },
      { theme: { preset: null } },
      { labels: { scanCta: ["Scan"] } },
      { features: { gallery: 1 } },
      { features: null },
    ];
    for (const patch of patches) {
      expect(() => writeSiteConfig(db, patch)).toThrow(
        SiteConfigValidationError
      );
    }
    expect(readSiteConfig(db)).toEqual(DEFAULT_SITE_CONFIG);
    db.close();
  });
});

describe("admin API: legacy shim caps and body limits", () => {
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

  it("legacy settings shim enforces the site_config caps on supplied fields", async () => {
    const { app, db } = createTestContext();
    const cookie = await loginAdmin(app);
    const patch = (body: unknown) =>
      app.request("/api/admin/settings", {
        method: "PATCH",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    for (const [body, field] of [
      [{ artistName: "x".repeat(81) }, "artistName"],
      [{ exhibitionTitle: "x".repeat(81) }, "exhibitionTitle"],
      [{ bio: "x".repeat(2001) }, "bio"],
      [{ howToUse: "x".repeat(501) }, "howToUse"],
      [
        {
          links: Array.from({ length: 21 }, (_, i) => ({
            label: `L${i}`,
            url: "https://example.com",
          })),
        },
        "links",
      ],
      [
        { links: [{ label: "x".repeat(61), url: "https://example.com" }] },
        "links",
      ],
      [
        { links: [{ label: "X", url: `https://example.com/${"a".repeat(2048)}` }] },
        "links",
      ],
      [
        { links: [{ label: "X", url: "https://user:pass@example.com" }] },
        "links",
      ],
    ] as Array<[unknown, string]>) {
      const res = await patch(body);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain(field);
    }

    // Boundary values still save, and the config is untouched by rejects.
    const ok = await patch({
      artistName: "x".repeat(80),
      bio: "y".repeat(2000),
      links: [{ label: "Site", url: "https://example.com" }],
    });
    expect(ok.status).toBe(200);
    expect(readSiteConfig(db).identity.displayName).toBe("x".repeat(80));
    db.close();
  });

  it("rejects oversized site/settings JSON bodies and logo uploads with 413", async () => {
    const { app, db } = createTestContext();
    const cookie = await loginAdmin(app);

    const hugeJson = JSON.stringify({
      identity: { bio: "x".repeat(600 * 1024) },
    });
    const site = await app.request("/api/admin/site", {
      method: "PATCH",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: hugeJson,
    });
    expect(site.status).toBe(413);

    const settings = await app.request("/api/admin/settings", {
      method: "PATCH",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: hugeJson,
    });
    expect(settings.status).toBe(413);

    // A multipart body far beyond the 2 MB logo cap is refused before
    // the handler buffers/parses it as a logo.
    const form = new FormData();
    const big = Buffer.alloc(3 * 1024 * 1024);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(big, 0);
    form.append("logo", new File([new Uint8Array(big)], "logo.png"));
    const logo = await app.request("/api/admin/site/logo", {
      method: "POST",
      headers: { Cookie: cookie },
      body: form,
    });
    expect(logo.status).toBe(413);

    // Normal-sized writes still work after the rejections.
    const ok = await app.request("/api/admin/site", {
      method: "PATCH",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ identity: { displayName: "Still Works" } }),
    });
    expect(ok.status).toBe(200);
    db.close();
  });

  it("serves CSP and Permissions-Policy that keep the scanner working", async () => {
    const { app, db } = createTestContext();
    const res = await app.request("/api/site");
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("script-src-attr 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("manifest-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    const permissions = res.headers.get("permissions-policy") ?? "";
    expect(permissions).toContain("camera=(self)");
    expect(permissions).toContain("microphone=()");
    expect(permissions).toContain("geolocation=()");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    db.close();
  });
});

describe("manifest, logo serving and contrast maths", () => {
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
    return { app, db };
  }

  it("manifest name cannot break JSON and revalidates with no-cache/ETag", async () => {
    const { app, db } = createTestContext();
    const name = 'Deb "$& </script> \\ Co';
    writeSiteConfig(db, { identity: { displayName: name } });

    const res = await app.request("/manifest.webmanifest");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "application/manifest+json; charset=utf-8"
    );
    expect(res.headers.get("cache-control")).toBe("no-cache");
    const manifest = (await res.json()) as { name: string; short_name: string };
    expect(manifest.name).toBe(name);
    expect(manifest.short_name).toBe(name);

    const etag = res.headers.get("etag");
    expect(etag).toBeTruthy();
    const revalidated = await app.request("/manifest.webmanifest", {
      headers: { "If-None-Match": etag! },
    });
    expect(revalidated.status).toBe(304);
    db.close();
  });

  it("logo is served as an image with nosniff and immutable caching", async () => {
    const { app, db } = createTestContext();
    const login = await app.request("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-password" }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];

    // PNG magic bytes plus an HTML payload is not a decodable image:
    // the re-encode step rejects it outright.
    const polyglot = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from("<script>alert(1)</script>", "utf8"),
    ]);
    const badForm = new FormData();
    badForm.append(
      "logo",
      new File([new Uint8Array(polyglot)], "../../evil.html", {
        type: "text/html",
      })
    );
    const rejected = await app.request("/api/admin/site/logo", {
      method: "POST",
      headers: { Cookie: cookie },
      body: badForm,
    });
    expect(rejected.status).toBe(400);

    // A real PNG (mislabelled name/type: content decides) is stored
    // re-encoded and served with anti-sniffing headers.
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWM4bqfzH4QZYAwATaYIwTE+R1EAAAAASUVORK5CYII=",
      "base64"
    );
    const form = new FormData();
    form.append(
      "logo",
      new File([new Uint8Array(png)], "../../evil.html", {
        type: "text/html",
      })
    );
    const upload = await app.request("/api/admin/site/logo", {
      method: "POST",
      headers: { Cookie: cookie },
      body: form,
    });
    expect(upload.status).toBe(200);
    const logoUrl = ((await upload.json()) as { config: SiteConfig }).config
      .identity.logoUrl!;
    expect(logoUrl).toMatch(/^\/media\/branding\/[a-zA-Z0-9-]+\.png$/);

    const served = await app.request(logoUrl);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("cache-control")).toContain("immutable");
    db.close();
  });

  it("contrast ratio matches WCAG reference values", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#ffffff", "#000000")).toBeCloseTo(21, 5);
    expect(contrastRatio("#faf7f0", "#faf7f0")).toBeCloseTo(1, 10);
    // Default paper accent passes AA on the background.
    expect(contrastRatio("#c73e2c", "#faf7f0")).toBeGreaterThan(4.5);
  });
});
