import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import App from "../src/App";
import HomePage from "../src/pages/HomePage";
import GalleryPage from "../src/pages/GalleryPage";
import AboutPage from "../src/pages/AboutPage";
import ScanPage from "../src/pages/ScanPage";
import StoryPage from "../src/pages/StoryPage";
import {
  DEFAULT_SITE_CONFIG,
  SiteConfigContext,
  type SiteConfig,
} from "../src/siteConfig";
import { itemCountLabel } from "../src/labelCopy";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
});

function makeConfig(patch: {
  identity?: Partial<SiteConfig["identity"]>;
  labels?: Partial<SiteConfig["labels"]>;
  features?: Partial<SiteConfig["features"]>;
}): SiteConfig {
  return {
    ...DEFAULT_SITE_CONFIG,
    identity: { ...DEFAULT_SITE_CONFIG.identity, ...patch.identity },
    labels: { ...DEFAULT_SITE_CONFIG.labels, ...patch.labels },
    features: { ...DEFAULT_SITE_CONFIG.features, ...patch.features },
  };
}

const RENAMED = makeConfig({
  identity: { displayName: "Mina", exhibitionTitle: "Spring Booth" },
  labels: {
    itemSingular: "poster",
    itemPlural: "posters",
    homeMeta: "Table posters",
    homeIntro: "Point your camera at any poster to read its story.",
    scanCta: "Scan a poster",
    browseCta: "Browse all posters",
    galleryTitle: "All posters",
    storyLabel: "Behind the work",
    seriesLabel: "About this collection",
  },
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** Fetch mock for App-level tests: /api/site plus the artwork catalogue. */
function mockAppFetch(site: SiteConfig | "fail") {
  const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/site")) {
      return site === "fail"
        ? Promise.resolve(json({ error: "boom" }, 500))
        : Promise.resolve(json(site));
    }
    if (url.includes("/api/artworks")) {
      return Promise.resolve(json({ artworks: [], series: [] }));
    }
    return Promise.resolve(json({ authenticated: false }));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("itemCountLabel", () => {
  it("keeps piece/pieces with default labels and uses renamed nouns after", () => {
    const defaults = DEFAULT_SITE_CONFIG.labels;
    expect(itemCountLabel(0, defaults)).toBe("0 pieces");
    expect(itemCountLabel(1, defaults)).toBe("1 piece");
    expect(itemCountLabel(7, defaults)).toBe("7 pieces");

    expect(itemCountLabel(1, RENAMED.labels)).toBe("1 poster");
    expect(itemCountLabel(7, RENAMED.labels)).toBe("7 posters");

    // Renaming only one noun leaves the other at its legacy wording.
    const singularOnly = { ...defaults, itemSingular: "poster" };
    expect(itemCountLabel(1, singularOnly)).toBe("1 poster");
    expect(itemCountLabel(7, singularOnly)).toBe("7 pieces");
    const pluralOnly = { ...defaults, itemPlural: "posters" };
    expect(itemCountLabel(1, pluralOnly)).toBe("1 piece");
    expect(itemCountLabel(7, pluralOnly)).toBe("7 posters");
  });
});

describe("App site config wiring", () => {
  it("fetches /api/site once and renders renamed identity and labels on Home", async () => {
    const fetchMock = mockAppFetch(RENAMED);
    window.history.replaceState({}, "", "/");
    render(<App />);

    expect(await screen.findByText("Mina")).toBeTruthy();
    expect(screen.getByText("Table posters")).toBeTruthy();
    expect(
      screen.getByText("Point your camera at any poster to read its story."),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /scan a poster/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /browse all posters/i }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /^about$/i })).toBeTruthy();

    const siteCalls = fetchMock.mock.calls.filter(([input]) =>
      String(input).includes("/api/site"),
    );
    expect(siteCalls).toHaveLength(1);
  });

  it("renders built-in defaults when /api/site fails", async () => {
    mockAppFetch("fail");
    window.history.replaceState({}, "", "/");
    render(<App />);

    expect(
      await screen.findByRole("button", { name: /scan an artwork/i }),
    ).toBeTruthy();
    expect(screen.getByText("Your Name")).toBeTruthy();
    expect(screen.getByText("Table prints")).toBeTruthy();
    expect(
      screen.getByText(
        "Point your camera at any print on the table to read the story behind it.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /browse all prints/i }),
    ).toBeTruthy();
  });

  it("hides browse and About controls on Home when those features are off", async () => {
    mockAppFetch(
      makeConfig({ features: { gallery: false, about: false } }),
    );
    window.history.replaceState({}, "", "/");
    render(<App />);

    expect(
      await screen.findByRole("button", { name: /scan an artwork/i }),
    ).toBeTruthy();
    // Wait for the config swap: browse/About start visible under defaults.
    await vi.waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /browse all prints/i }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: /^about$/i })).toBeNull();
    });
  });

  it("renders not-found for /gallery when the gallery feature is off", async () => {
    mockAppFetch(makeConfig({ features: { gallery: false } }));
    window.history.replaceState({}, "", "/gallery");
    render(<App />);

    expect(
      await screen.findByRole("heading", { name: "Page not found" }),
    ).toBeTruthy();
    expect(screen.getByText("No page exists at /gallery.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "All prints" })).toBeNull();
  });

  it("renders not-found for /about when the about feature is off", async () => {
    mockAppFetch(makeConfig({ features: { about: false } }));
    window.history.replaceState({}, "", "/about");
    render(<App />);

    expect(
      await screen.findByRole("heading", { name: "Page not found" }),
    ).toBeTruthy();
    expect(screen.getByText("No page exists at /about.")).toBeTruthy();
  });
});

describe("renamed labels on Gallery, About and Scan", () => {
  it("renders gallery title, count, search and empty states with renamed nouns", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        json({
          series: [],
          artworks: [
            {
              id: "1",
              slug: "july",
              title: "July",
              thumbUrl: null,
              imageUrl: null,
              teaser: "",
              externalUrl: null,
              seriesSlug: null,
              seriesName: null,
            },
            {
              id: "2",
              slug: "august",
              title: "August",
              thumbUrl: null,
              imageUrl: null,
              teaser: "",
              externalUrl: null,
              seriesSlug: null,
              seriesName: null,
            },
          ],
        }),
      ),
    );

    render(
      <SiteConfigContext.Provider value={RENAMED}>
        <GalleryPage onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );

    expect(await screen.findByText("July")).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "All posters" }),
    ).toBeTruthy();
    expect(screen.getByText("2 posters")).toBeTruthy();
    const search = screen.getByPlaceholderText(
      "Search posters by title or series…",
    );
    fireEvent.change(search, { target: { value: "zzz" } });
    expect(screen.getByText("No posters match your filter.")).toBeTruthy();
    expect(screen.getByText("0 posters")).toBeTruthy();
  });

  it("renders the empty-catalogue state with the renamed plural", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json({ series: [], artworks: [] })),
    );

    render(
      <SiteConfigContext.Provider value={RENAMED}>
        <GalleryPage onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );

    expect(
      await screen.findByText("No posters uploaded yet."),
    ).toBeTruthy();
  });

  it("keeps default empty states byte-identical", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json({ series: [], artworks: [] })),
    );

    render(<GalleryPage onNavigate={vi.fn()} />);

    expect(
      await screen.findByText("No artworks uploaded yet."),
    ).toBeTruthy();
    expect(screen.getByText("0 pieces")).toBeTruthy();
  });

  it("hides About browse CTA and credit when toggled off, shows renamed CTAs otherwise", () => {
    const { rerender } = render(
      <SiteConfigContext.Provider value={RENAMED}>
        <AboutPage onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );
    expect(
      screen.getByRole("button", { name: /scan a poster/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /browse all posters/i }),
    ).toBeTruthy();
    expect(screen.getByText("Powered by Placard")).toBeTruthy();

    rerender(
      <SiteConfigContext.Provider
        value={makeConfig({
          labels: RENAMED.labels,
          features: { gallery: false, placardCredit: false },
        })}
      >
        <AboutPage onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );
    expect(
      screen.queryByRole("button", { name: /browse all posters/i }),
    ).toBeNull();
    expect(screen.queryByText("Powered by Placard")).toBeNull();
  });

  it("renders renamed scan CTA and noun on the Scan fallback screen", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: undefined,
    });

    render(
      <SiteConfigContext.Provider value={RENAMED}>
        <ScanPage onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );

    expect(
      await screen.findByRole("heading", { name: "Scan a poster" }),
    ).toBeTruthy();
    // Camera-unavailable message replaces the default instruction line,
    // so assert the fallback heading and browse control instead.
    expect(
      screen.getByRole("button", { name: /browse all/i }),
    ).toBeTruthy();
  });

  it("hides Scan browse controls when the gallery feature is off", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: undefined,
    });

    render(
      <SiteConfigContext.Provider
        value={makeConfig({ features: { gallery: false } })}
      >
        <ScanPage onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );

    expect(
      await screen.findByRole("heading", { name: "Scan an artwork" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /browse all/i })).toBeNull();
  });
});

describe("Story labels, share toggle and credit", () => {
  function mockStoryFetch() {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        json({
          artwork: {
            id: "art-1",
            slug: "july",
            title: "July",
            story: "Sky story.",
            imageUrl: "/media/1.webp",
            thumbUrl: "/media/1t.webp",
            externalUrl: null,
            series: {
              id: "s1",
              slug: "skies",
              name: "Skies",
              description: "A collection of skies.",
            },
            medium: "Digital",
            location: "",
            timelapseUrl: null,
            viewCount: 1,
            scanCount: 0,
          },
        }),
      ),
    );
  }

  it("uses renamed chapter labels, config how-to-use, and shows share plus credit by default", async () => {
    mockStoryFetch();
    const config = makeConfig({
      identity: { howToUse: "Pin the poster above your desk." },
      labels: RENAMED.labels,
    });

    render(
      <SiteConfigContext.Provider value={config}>
        <StoryPage slug="july" trackView={false} onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );

    expect(await screen.findByText("Sky story.")).toBeTruthy();
    // Cover -> series -> story -> how to use -> Notes
    expect(
      screen.getByRole("button", {
        name: /chapter 2: about this collection/i,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /chapter 3: behind the work/i }),
    ).toBeTruthy();
    expect(screen.getByText("Pin the poster above your desk.")).toBeTruthy();
    expect(screen.getByText("Powered by Placard")).toBeTruthy();
    expect(screen.getByText("All posters")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: /chapter 5: notes/i }),
    );
    expect(
      screen.getByRole("button", { name: /share this poster/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /scan another poster/i }),
    ).toBeTruthy();
  });

  it("hides share and credit when those features are off", async () => {
    mockStoryFetch();
    const config = makeConfig({
      features: { share: false, placardCredit: false },
    });

    render(
      <SiteConfigContext.Provider value={config}>
        <StoryPage slug="july" trackView={false} onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );

    expect(await screen.findByText("Sky story.")).toBeTruthy();
    expect(screen.queryByText("Powered by Placard")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: /chapter 5: notes/i }),
    );
    expect(
      screen.queryByRole("button", { name: /share this piece/i }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: /back to home/i }),
    ).toBeTruthy();
  });
});

describe("HomePage tagline and hero medium", () => {
  it("renders identity.tagline when set and omits it when empty", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json({ artworks: [], series: [] })),
    );

    const { rerender } = render(
      <SiteConfigContext.Provider
        value={makeConfig({ identity: { tagline: "  Coastal riso studio  " } })}
      >
        <HomePage onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );

    expect(await screen.findByText("Coastal riso studio")).toBeTruthy();
    expect(document.querySelector(".home-tagline")).toBeTruthy();
    expect(screen.queryByText("60 × 96 mm")).toBeNull();

    rerender(
      <SiteConfigContext.Provider
        value={makeConfig({ identity: { tagline: "   " } })}
      >
        <HomePage onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );

    expect(document.querySelector(".home-tagline")).toBeNull();
  });

  it("omits the hero medium line when empty and renders it when set", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn()
        .mockResolvedValueOnce(
          json({
            artworks: [
              {
                id: "1",
                slug: "july",
                title: "July",
                thumbUrl: "/media/1t.webp",
                imageUrl: "/media/1.webp",
                teaser: "",
                externalUrl: null,
                medium: "   ",
              },
            ],
            series: [],
          }),
        )
        .mockResolvedValueOnce(
          json({
            artworks: [
              {
                id: "2",
                slug: "august",
                title: "August",
                thumbUrl: "/media/2t.webp",
                imageUrl: "/media/2.webp",
                teaser: "",
                externalUrl: null,
                medium: "Risograph on cotton",
              },
            ],
            series: [],
          }),
        ),
    );

    const { unmount } = render(<HomePage onNavigate={vi.fn()} />);
    expect(await screen.findByAltText("July")).toBeTruthy();
    expect(document.querySelector(".home-hero-dims")).toBeNull();
    expect(screen.queryByText("60 × 96 mm")).toBeNull();
    unmount();

    render(<HomePage onNavigate={vi.fn()} />);
    expect(await screen.findByAltText("August")).toBeTruthy();
    expect(screen.getByText("Risograph on cotton")).toBeTruthy();
  });
});
