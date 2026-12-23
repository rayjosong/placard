import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import CustomizeTab from "../src/components/admin/CustomizeTab";
import {
  DEFAULT_SITE_CONFIG,
  type SiteConfig,
} from "../src/siteConfig";
import {
  buildSiteConfigExport,
  parseSiteConfigImport,
  serializeSiteConfigExport,
} from "../src/siteConfigTransfer";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  // The export test stubs these on URL. Remove them so nothing leaks
  // into other test files sharing a worker.
  Reflect.deleteProperty(URL, "createObjectURL");
  Reflect.deleteProperty(URL, "revokeObjectURL");
});

function configWith(overrides: (config: SiteConfig) => void): SiteConfig {
  const config = structuredClone(DEFAULT_SITE_CONFIG);
  overrides(config);
  return config;
}

function savedConfig(): SiteConfig {
  return configWith((config) => {
    config.identity.displayName = "Deb Example";
    config.identity.tagline = "Prints with stories";
    config.identity.logoUrl = "/media/branding/logo.png";
    config.identity.links = [
      { label: "Instagram", url: "https://instagram.example/deb" },
    ];
    config.labels.scanCta = "Scan a print";
  });
}

describe("site config export", () => {
  it("exports version 1 with every section and no logo reference", () => {
    const saved = savedConfig();
    const exported = buildSiteConfigExport(saved);

    expect(exported.version).toBe(1);
    expect(Object.keys(exported)).toEqual([
      "version",
      "identity",
      "theme",
      "labels",
      "features",
    ]);
    expect(exported.identity).not.toHaveProperty("logoUrl");
    expect(exported.identity.displayName).toBe("Deb Example");
    expect(exported.theme).toEqual(saved.theme);
    expect(exported.labels).toEqual(saved.labels);
    expect(exported.features).toEqual(saved.features);

    // The serialised file round trips to the same document.
    expect(JSON.parse(serializeSiteConfigExport(saved))).toEqual(exported);
  });

  it("export is a deep copy, so editing it cannot change the saved config", () => {
    const saved = savedConfig();
    const exported = buildSiteConfigExport(saved);
    exported.identity.links[0].label = "Changed";
    exported.theme.colors.accent = "#000000";
    expect(saved.identity.links[0].label).toBe("Instagram");
    expect(saved.theme.colors.accent).toBe(
      DEFAULT_SITE_CONFIG.theme.colors.accent,
    );
  });
});

describe("site config import parsing", () => {
  it("imports a full export and keeps the current logo", () => {
    const source = savedConfig();
    const target = configWith((config) => {
      config.identity.displayName = "Someone Else";
      config.identity.logoUrl = "/media/branding/current.png";
    });

    const { config, notices } = parseSiteConfigImport(
      serializeSiteConfigExport(source),
      target,
    );

    expect(notices).toEqual([]);
    expect(config.identity.displayName).toBe("Deb Example");
    expect(config.identity.tagline).toBe("Prints with stories");
    expect(config.labels.scanCta).toBe("Scan a print");
    // The source logo is not in the file and the target logo stays.
    expect(config.identity.logoUrl).toBe("/media/branding/current.png");
  });

  it("deep merges a partial file onto the draft", () => {
    const draft = savedConfig();
    const { config } = parseSiteConfigImport(
      JSON.stringify({
        version: 1,
        labels: { scanCta: "Scan a poster" },
        features: { share: false },
      }),
      draft,
    );

    expect(config.labels.scanCta).toBe("Scan a poster");
    expect(config.labels.galleryTitle).toBe(draft.labels.galleryTitle);
    expect(config.features.share).toBe(false);
    expect(config.features.gallery).toBe(true);
    expect(config.identity.displayName).toBe("Deb Example");
    // The draft passed in is not mutated.
    expect(draft.labels.scanCta).toBe("Scan a print");
  });

  it("applies the server merge rules for presets, colours and empty values", () => {
    const draft = savedConfig();
    const { config } = parseSiteConfigImport(
      JSON.stringify({
        version: 1,
        identity: { displayName: "  ", tagline: "" },
        theme: { preset: "gallery", colors: { accent: "#ABC" } },
        labels: { scanCta: "" },
      }),
      draft,
    );

    // Empty name and label fall back to defaults, tagline may clear.
    expect(config.identity.displayName).toBe(
      DEFAULT_SITE_CONFIG.identity.displayName,
    );
    expect(config.identity.tagline).toBe("");
    expect(config.labels.scanCta).toBe(DEFAULT_SITE_CONFIG.labels.scanCta);
    // The preset fills its colours, the file colour overlays and is
    // normalised, and the preset becomes custom because it differs.
    expect(config.theme.colors.background).toBe("#ffffff");
    expect(config.theme.colors.accent).toBe("#aabbcc");
    expect(config.theme.preset).toBe("custom");
  });

  it("ignores a logoUrl in the file with a notice and keeps the current logo", () => {
    const draft = savedConfig();
    const { config, notices } = parseSiteConfigImport(
      JSON.stringify({
        version: 1,
        identity: {
          displayName: "Imported Name",
          logoUrl: "/media/branding/from-another-instance.png",
        },
      }),
      draft,
    );

    expect(config.identity.displayName).toBe("Imported Name");
    expect(config.identity.logoUrl).toBe("/media/branding/logo.png");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/logo reference in the file was ignored/i);
    expect(notices[0]).toMatch(/current logo stays/i);
  });

  it("rejects unknown fields at every level", () => {
    const draft = savedConfig();
    const cases: Array<[unknown, RegExp]> = [
      [{ version: 1, surprise: {} }, /surprise is not a recognised field/],
      [
        { version: 1, identity: { nickname: "Deb" } },
        /identity\.nickname is not a recognised field/,
      ],
      [
        { version: 1, theme: { colors: { border: "#ffffff" } } },
        /theme\.colors\.border is not a recognised field/,
      ],
      [
        {
          version: 1,
          identity: {
            links: [
              { label: "Site", url: "https://example.com", rel: "me" },
            ],
          },
        },
        /identity\.links\[0\]\.rel is not a recognised field/,
      ],
    ];
    for (const [doc, message] of cases) {
      expect(() =>
        parseSiteConfigImport(JSON.stringify(doc), draft),
      ).toThrow(message);
    }
  });

  it("rejects an unsupported or missing version", () => {
    const draft = savedConfig();
    for (const doc of [
      { version: 2, labels: { scanCta: "Scan" } },
      { version: "1", labels: { scanCta: "Scan" } },
      { labels: { scanCta: "Scan" } },
    ]) {
      expect(() =>
        parseSiteConfigImport(JSON.stringify(doc), draft),
      ).toThrow(/unsupported version/i);
    }
  });

  it("rejects malformed JSON and non object documents", () => {
    const draft = savedConfig();
    expect(() => parseSiteConfigImport("{not json", draft)).toThrow(
      /not valid JSON/i,
    );
    expect(() => parseSiteConfigImport("[1, 2]", draft)).toThrow(
      /does not contain a settings object/i,
    );
    expect(() => parseSiteConfigImport('{"version": 1}', draft)).toThrow(
      /no settings to import/i,
    );
  });

  it("rejects invalid values the server would reject at Save", () => {
    const draft = savedConfig();
    const cases: Array<[unknown, RegExp]> = [
      [
        { version: 1, theme: { fontPair: "comic-sans" } },
        /theme\.fontPair is not a supported value/,
      ],
      [
        { version: 1, theme: { colors: { ink: "red" } } },
        /theme\.colors\.ink must be a hex colour/,
      ],
      [
        { version: 1, features: { gallery: "yes" } },
        /features\.gallery must be true or false/,
      ],
      [
        {
          version: 1,
          identity: {
            links: [{ label: "Bad", url: "javascript:alert(1)" }],
          },
        },
        /identity\.links\[0\]\.url must be a valid/,
      ],
      [
        { version: 1, labels: { scanCta: "x".repeat(61) } },
        /labels\.scanCta must be at most 60 characters/,
      ],
    ];
    for (const [doc, message] of cases) {
      expect(() =>
        parseSiteConfigImport(JSON.stringify(doc), draft),
      ).toThrow(message);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Integration through the Customize tab draft and save flow.          */
/* ------------------------------------------------------------------ */

function mockFetch() {
  let current = savedConfig();
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const method = init?.method ?? "GET";
    const json = (body: unknown, status = 200) =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
      );
    if (url === "/api/site") return json(current);
    if (url === "/api/admin/site" && method === "PATCH") {
      const patch = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        Record<string, unknown>
      >;
      current = {
        ...current,
        identity: { ...current.identity, ...patch.identity },
        theme: { ...current.theme, ...patch.theme },
        labels: { ...current.labels, ...patch.labels },
        features: { ...current.features, ...patch.features },
      } as SiteConfig;
      return json({ config: current, warnings: [] });
    }
    if (url.startsWith("/api/artworks")) return json({ artworks: [] });
    if (url === "/api/about") {
      return json({
        artistName: current.identity.displayName,
        exhibitionTitle: current.identity.exhibitionTitle,
        bio: current.identity.bio,
        howToUse: current.identity.howToUse,
        links: current.identity.links,
      });
    }
    return Promise.reject(new Error(`Unexpected fetch: ${method} ${url}`));
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls };
}

async function renderTab() {
  const mock = mockFetch();
  render(<CustomizeTab onUnauthorized={vi.fn()} />);
  expect(await screen.findByDisplayValue("Deb Example")).toBeTruthy();
  return mock;
}

function chooseImportFile(contents: string) {
  fireEvent.change(screen.getByLabelText(/import settings file/i), {
    target: {
      files: [
        new File([contents], "placard_site_config.json", {
          type: "application/json",
        }),
      ],
    },
  });
}

describe("transfer card layout at phone width", () => {
  it("uses shrinkable grid columns so 390px has no horizontal scroll", () => {
    const css = fs.readFileSync(
      path.resolve(
        __dirname,
        "../src/components/admin/siteConfigTransfer.css",
      ),
      "utf8",
    );
    // Bare 1fr columns size to min-content and overflow at 390px.
    expect(css).not.toMatch(/grid-template-columns:\s*1fr\s*;/);
    expect(css).toContain("grid-template-columns: repeat(2, minmax(0, 1fr))");
    expect(css).toContain("grid-template-columns: minmax(0, 1fr)");
    expect(css).toMatch(/\.customize-transfer-card\s*\{[^}]*min-width: 0/);
  });
});

describe("CustomizeTab backup and transfer", () => {
  it("downloads the saved settings, not unsaved draft edits, with no logo", async () => {
    await renderTab();

    // Make an unsaved edit. The download must still be the saved config.
    fireEvent.change(screen.getByLabelText(/^tagline$/i), {
      target: { value: "Unsaved tagline" },
    });
    expect(screen.getByText(/unsaved draft ·/i)).toBeTruthy();
    expect(
      screen.getByText(/save first if they should be in the download/i),
    ).toBeTruthy();

    let downloadedBlob: Blob | null = null;
    const createObjectURL = vi.fn((blob: Blob) => {
      downloadedBlob = blob;
      return "blob:settings";
    });
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
    });
    let downloadName = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
      function (this: HTMLAnchorElement) {
        downloadName = this.download;
      },
    );

    fireEvent.click(
      screen.getByRole("button", { name: /download settings/i }),
    );

    expect(downloadName).toBe("placard_site_config.json");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:settings");
    expect(downloadedBlob).toBeTruthy();
    const parsed = JSON.parse(await downloadedBlob!.text()) as {
      version: number;
      identity: Record<string, unknown>;
    };
    expect(parsed.version).toBe(1);
    expect(parsed.identity.tagline).toBe("Prints with stories");
    expect(parsed.identity).not.toHaveProperty("logoUrl");
    expect(
      screen.getByText(/saved settings downloaded/i),
    ).toBeTruthy();
  });

  it("import loads into the draft, and Save persists it through PATCH", async () => {
    const { calls } = await renderTab();

    chooseImportFile(
      JSON.stringify({
        version: 1,
        identity: { displayName: "Imported Artist" },
        labels: { scanCta: "Scan an imported print" },
      }),
    );

    expect(
      await screen.findByText(/settings loaded into the draft/i),
    ).toBeTruthy();
    expect(screen.getByText(/nothing is live yet/i)).toBeTruthy();
    // Form and preview show the imported draft.
    expect(screen.getByDisplayValue("Imported Artist")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /scan an imported print/i }),
    ).toBeTruthy();
    // Draft only so far: dirty, and nothing has been sent to the server.
    expect(screen.getByText(/unsaved draft ·/i)).toBeTruthy();
    expect(
      calls.some(
        (c) => c.url === "/api/admin/site" && c.init?.method === "PATCH",
      ),
    ).toBe(false);
    // The current logo is still shown.
    expect(screen.getByAltText("Site logo").getAttribute("src")).toBe(
      "/media/branding/logo.png",
    );

    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    expect(await screen.findByText(/all changes saved/i)).toBeTruthy();
    // The stale draft message clears once the save lands.
    await waitFor(() =>
      expect(
        screen.queryByText(/settings loaded into the draft/i),
      ).toBeNull(),
    );

    const patchCall = calls.find(
      (c) => c.url === "/api/admin/site" && c.init?.method === "PATCH",
    );
    const body = JSON.parse(String(patchCall!.init?.body)) as {
      identity: Record<string, unknown>;
      labels: Record<string, unknown>;
    };
    expect(body.identity.displayName).toBe("Imported Artist");
    expect(body.labels.scanCta).toBe("Scan an imported print");
    expect(body.identity).not.toHaveProperty("logoUrl");
  });

  it("a bad import file shows an error and leaves the draft untouched", async () => {
    const { calls } = await renderTab();

    chooseImportFile("{not json");
    expect(await screen.findByText(/not valid JSON/i)).toBeTruthy();

    chooseImportFile(
      JSON.stringify({ version: 2, labels: { scanCta: "Nope" } }),
    );
    expect(await screen.findByText(/unsupported version/i)).toBeTruthy();

    chooseImportFile(
      JSON.stringify({ version: 1, labels: { nope: "Nope" } }),
    );
    expect(
      await screen.findByText(/labels\.nope is not a recognised field/i),
    ).toBeTruthy();

    await waitFor(() =>
      expect(screen.getByText(/all changes saved/i)).toBeTruthy(),
    );
    expect(screen.getByDisplayValue("Deb Example")).toBeTruthy();
    expect(screen.getByDisplayValue("Scan a print")).toBeTruthy();
    expect(
      calls.some(
        (c) => c.url === "/api/admin/site" && c.init?.method === "PATCH",
      ),
    ).toBe(false);
  });
});
