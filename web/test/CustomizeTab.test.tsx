import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import CustomizeTab, {
  countConfigEdits,
} from "../src/components/admin/CustomizeTab";
import {
  DEFAULT_SITE_CONFIG,
  type SiteConfig,
} from "../src/siteConfig";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function loadedConfig(): SiteConfig {
  const config = JSON.parse(JSON.stringify(DEFAULT_SITE_CONFIG)) as SiteConfig;
  config.identity.displayName = "Deb Example";
  config.identity.exhibitionTitle = "Small Guy, Big Sky";
  config.identity.tagline = "Prints with stories";
  config.identity.bio = "Bio from the loaded config.";
  config.identity.links = [
    { label: "Instagram", url: "https://instagram.example/deb" },
  ];
  config.labels.scanCta = "Scan a print";
  return config;
}

interface MockOptions {
  config?: SiteConfig;
  patchWarnings?: string[];
  patchError?: string;
  logoError?: string;
}

function mockFetch(options: MockOptions = {}) {
  const base = options.config ?? loadedConfig();
  let current = JSON.parse(JSON.stringify(base)) as SiteConfig;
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
      if (options.patchError) {
        return json({ error: options.patchError }, 400);
      }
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
      return json({ config: current, warnings: options.patchWarnings ?? [] });
    }
    if (url === "/api/admin/site/logo" && method === "POST") {
      if (options.logoError) return json({ error: options.logoError }, 400);
      current = {
        ...current,
        identity: { ...current.identity, logoUrl: "/media/branding/logo.png" },
      };
      return json({ config: current, warnings: [] });
    }
    if (url === "/api/admin/site/logo" && method === "DELETE") {
      current = {
        ...current,
        identity: { ...current.identity, logoUrl: null },
      };
      return json({ config: current, warnings: [] });
    }
    // HomePage preview fetches (issue 3 rewires it to site config).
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
  return { calls, fetchMock };
}

async function renderTab(options: MockOptions = {}) {
  const mock = mockFetch(options);
  const onDirtyChange = vi.fn();
  render(
    <CustomizeTab onUnauthorized={vi.fn()} onDirtyChange={onDirtyChange} />,
  );
  expect(await screen.findByDisplayValue("Deb Example")).toBeTruthy();
  return { ...mock, onDirtyChange };
}

describe("CustomizeTab", () => {
  it("renders Identity, Theme, Labels, Features and preview from loaded config", async () => {
    await renderTab();

    for (const heading of ["Identity", "Theme", "Labels", "Features", "QR sign"]) {
      expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
    }
    // About tab fields preserved under Identity
    expect(screen.getByDisplayValue("Small Guy, Big Sky")).toBeTruthy();
    expect(screen.getByDisplayValue("Prints with stories")).toBeTruthy();
    expect(screen.getByDisplayValue("Bio from the loaded config.")).toBeTruthy();
    expect(screen.getByLabelText(/how to use this/i)).toBeTruthy();
    expect(screen.getByDisplayValue("Instagram")).toBeTruthy();
    expect(
      screen.getByDisplayValue("https://instagram.example/deb"),
    ).toBeTruthy();

    // Theme + labels + features from config
    expect(
      screen.getByRole("button", { name: /^paper/i }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      (screen.getByLabelText(/background hex/i) as HTMLInputElement).value,
    ).toBe("#faf7f0");
    expect(screen.getByDisplayValue("Scan a print")).toBeTruthy();
    expect(
      (screen.getByRole("checkbox", { name: /gallery.*browse-all/i }) as HTMLInputElement).checked,
    ).toBe(true);

    // Live preview pane renders Home at phone width, driven by the draft
    // config (loaded scanCta is "Scan a print", not the default).
    expect(screen.getByLabelText(/live preview/i)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /scan a print/i }),
    ).toBeTruthy();
    expect(screen.getByTestId("qr-sign-slot")).toBeTruthy();
    expect(screen.getByText(/all changes saved/i)).toBeTruthy();
  });

  it("editing a label marks dirty, save PATCHes the draft and shows server warnings", async () => {
    const warning = "Accent colour contrast is below 4.5:1 on the background.";
    const { calls, onDirtyChange } = await renderTab({
      patchWarnings: [warning],
    });

    fireEvent.change(screen.getByLabelText(/scan call to action/i), {
      target: { value: "Scan a poster" },
    });
    expect(screen.getByText(/unsaved draft · 1 edit$/i)).toBeTruthy();
    expect(onDirtyChange).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));

    expect(await screen.findByText(warning)).toBeTruthy();
    expect(screen.getByText(/saved\. your public site/i)).toBeTruthy();
    expect(screen.getByText(/all changes saved/i)).toBeTruthy();

    const patchCall = calls.find(
      (c) => c.url === "/api/admin/site" && c.init?.method === "PATCH",
    );
    expect(patchCall).toBeTruthy();
    const body = JSON.parse(String(patchCall!.init?.body)) as {
      identity: Record<string, unknown>;
      labels: Record<string, unknown>;
      theme: { preset: string };
      features: Record<string, unknown>;
    };
    expect(body.labels.scanCta).toBe("Scan a poster");
    expect(body.identity.displayName).toBe("Deb Example");
    // Logo is owned by the logo endpoints, not the draft PATCH.
    expect(body.identity).not.toHaveProperty("logoUrl");
    expect(body.theme.preset).toBe("paper");
    expect(body.features.gallery).toBe(true);

    // Fixing a colour clears the stale server warning.
    fireEvent.change(screen.getByLabelText(/accent hex/i), {
      target: { value: "#b03024" },
    });
    expect(screen.queryByText(warning)).toBeNull();
  });

  it("preset fills colours and editing a colour flips preset to custom", async () => {
    await renderTab();

    fireEvent.click(screen.getByRole("button", { name: /gallery.*white walls/i }));
    expect(
      (screen.getByLabelText(/background hex/i) as HTMLInputElement).value,
    ).toBe("#ffffff");
    expect(
      (screen.getByLabelText(/accent hex/i) as HTMLInputElement).value,
    ).toBe("#111111");
    expect(
      screen
        .getByRole("button", { name: /gallery.*white walls/i })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    fireEvent.change(screen.getByLabelText(/background hex/i), {
      target: { value: "#fefefe" },
    });
    expect(screen.getByText(/custom colours/i)).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: /gallery.*white walls/i })
        .getAttribute("aria-pressed"),
    ).toBe("false");
  });

  it("shows a live client contrast warning and clears it when fixed", async () => {
    await renderTab();

    fireEvent.change(screen.getByLabelText(/ink \(text\) hex/i), {
      target: { value: "#e8e2d4" },
    });
    expect(screen.getByText(/low contrast on the background/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/ink \(text\) hex/i), {
      target: { value: "#1c1917" },
    });
    expect(screen.queryByText(/low contrast/i)).toBeNull();
  });

  it("contrast readout shows background and surface ratios", async () => {
    await renderTab();

    // Default Paper: ink/accent pass AA on background and on surface.
    expect(document.body.textContent).toContain(
      "Contrast check: Ink on Background 16.3:1 (AA Pass) · Accent 4.7:1 (AA Pass)",
    );
    expect(document.body.textContent).toContain(
      "Ink on Surface 17.5:1 (AA Pass) · Accent 5.1:1 (AA Pass)",
    );
    expect(screen.getByText(/no warnings/i)).toBeTruthy();
  });

  it("warns live when contrast fails on the surface only and clears it when fixed", async () => {
    await renderTab();

    // Pale surface: accent still passes on the background, fails on surface.
    fireEvent.change(screen.getByLabelText(/surface hex/i), {
      target: { value: "#e8e2d4" },
    });
    expect(screen.getByText(/low contrast on the surface \(3\.9:1\)/i)).toBeTruthy();
    expect(screen.queryByText(/low contrast on the background/i)).toBeNull();
    expect(document.body.textContent).toContain(
      "Ink on Surface 13.5:1 (AA Pass) · Accent 3.9:1 (AA Fail)",
    );
    expect(screen.getByText(/below 4\.5:1/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/surface hex/i), {
      target: { value: "#ffffff" },
    });
    expect(screen.queryByText(/low contrast/i)).toBeNull();
    expect(screen.getByText(/no warnings/i)).toBeTruthy();
  });

  it("reset restores section defaults in the form only", async () => {
    await renderTab();

    // Loaded scan CTA differs from the built-in default.
    expect(screen.getByDisplayValue("Scan a print")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: /reset labels to defaults/i }),
    );
    expect(screen.getByDisplayValue("Scan an artwork")).toBeTruthy();
    // Form-only until save: dirty, and identity is untouched.
    expect(screen.getByText(/unsaved draft · 1 edit$/i)).toBeTruthy();
    expect(screen.getByDisplayValue("Deb Example")).toBeTruthy();
  });

  it("logo upload and remove apply immediately without dirtying the draft", async () => {
    const { calls } = await renderTab();

    fireEvent.change(screen.getByLabelText(/upload logo/i), {
      target: {
        files: [new File(["png"], "logo.png", { type: "image/png" })],
      },
    });

    const img = await screen.findByAltText("Site logo");
    expect(img.getAttribute("src")).toBe("/media/branding/logo.png");
    expect(screen.getByText(/logo updated and live now/i)).toBeTruthy();
    expect(screen.getByText(/all changes saved/i)).toBeTruthy();
    const upload = calls.find(
      (c) => c.url === "/api/admin/site/logo" && c.init?.method === "POST",
    );
    expect((upload!.init?.body as FormData).get("logo")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /remove logo/i }));
    await waitFor(() => expect(screen.queryByAltText("Site logo")).toBeNull());
    expect(screen.getByText(/all changes saved/i)).toBeTruthy();
  });

  it("shows logo upload errors", async () => {
    await renderTab({ logoError: "Logo must be PNG, JPG or WebP." });

    fireEvent.change(screen.getByLabelText(/upload logo/i), {
      target: {
        files: [new File(["svg"], "logo.svg", { type: "image/svg+xml" })],
      },
    });
    expect(
      await screen.findByText(/logo must be png, jpg or webp/i),
    ).toBeTruthy();
  });

  it("shows server validation errors and keeps the draft dirty", async () => {
    await renderTab({ patchError: "labels.scanCta is too long" });

    fireEvent.change(screen.getByLabelText(/scan call to action/i), {
      target: { value: "x".repeat(80) },
    });
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));

    expect(await screen.findByText(/labels\.scancta is too long/i)).toBeTruthy();
    expect(screen.getByText(/unsaved draft · 1 edit$/i)).toBeTruthy();
  });
});

describe("CustomizeTab dirty count (V2 honest dirty state)", () => {
  it("save is disabled when clean and the count tracks leaf edits", async () => {
    await renderTab();

    const save = screen.getByRole("button", { name: /save changes/i }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(screen.getByText(/all changes saved/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/scan call to action/i), {
      target: { value: "Scan a poster" },
    });
    expect(screen.getByText(/unsaved draft · 1 edit$/i)).toBeTruthy();
    expect(save.disabled).toBe(false);

    fireEvent.change(screen.getByLabelText(/^tagline$/i), {
      target: { value: "New tagline" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: /share button/i }));
    expect(screen.getByText(/unsaved draft · 3 edits$/i)).toBeTruthy();

    // Reverting a field drops it from the count.
    fireEvent.change(screen.getByLabelText(/scan call to action/i), {
      target: { value: "Scan a print" },
    });
    expect(screen.getByText(/unsaved draft · 2 edits$/i)).toBeTruthy();
  });

  it("a preset tap counts its colour changes, not the preset label", async () => {
    await renderTab();
    // Paper -> Gallery: background, surface, ink and accent all differ.
    fireEvent.click(screen.getByRole("button", { name: /gallery.*white walls/i }));
    expect(screen.getByText(/unsaved draft · 4 edits$/i)).toBeTruthy();
    // Back to Paper: clean again, save disabled.
    fireEvent.click(screen.getByRole("button", { name: /^paper/i }));
    expect(screen.getByText(/all changes saved/i)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: /save changes/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("countConfigEdits counts links per row and ignores the logo", () => {
    const saved = loadedConfig();
    const draft = JSON.parse(JSON.stringify(saved)) as SiteConfig;
    expect(countConfigEdits(saved, draft)).toBe(0);

    draft.identity.logoUrl = "/media/branding/logo.png";
    expect(countConfigEdits(saved, draft)).toBe(0);

    // One row changed in both cells still counts once; an added row once.
    draft.identity.links[0] = { label: "Site", url: "https://example.com" };
    draft.identity.links.push({ label: "", url: "" });
    expect(countConfigEdits(saved, draft)).toBe(2);

    // Naming a custom colour set that already equals a preset counts 1.
    const custom = JSON.parse(JSON.stringify(saved)) as SiteConfig;
    custom.theme.preset = "custom";
    expect(countConfigEdits(saved, custom)).toBe(1);
  });
});
