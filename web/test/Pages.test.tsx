import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import App from "../src/App";
import HomePage from "../src/pages/HomePage";
import GalleryPage from "../src/pages/GalleryPage";
import AboutPage from "../src/pages/AboutPage";
import {
  DEFAULT_SITE_CONFIG,
  SiteConfigContext,
  type SiteConfig,
} from "../src/siteConfig";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
});

describe("HomePage, GalleryPage, and AboutPage", () => {
  it("renders HomePage 3-piece collage and navigates to /scan, /gallery, and /about", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            artworks: [
              {
                id: "1",
                slug: "july",
                title: "July",
                thumbUrl: "/media/1t.webp",
                imageUrl: "/media/1.webp",
                teaser: "",
                externalUrl: null,
                seriesName: "Small Guy, Big Sky",
              },
              {
                id: "2",
                slug: "geometric-sun",
                title: "Geometric Sun",
                thumbUrl: "/media/2t.webp",
                imageUrl: "/media/2.webp",
                teaser: "",
                externalUrl: null,
                seriesName: "Test Series",
              },
              {
                id: "3",
                slug: "mountain-lake",
                title: "Mountain Lake",
                thumbUrl: "/media/3t.webp",
                imageUrl: "/media/3.webp",
                teaser: "",
                externalUrl: null,
                seriesName: "Crayon Scribbles",
              },
            ],
            series: [],
          }),
          { status: 200 },
        ),
      ),
    );

    const onNavigate = vi.fn();
    render(<HomePage onNavigate={onNavigate} />);

    expect(await screen.findByAltText("July")).toBeTruthy();
    // Default config copy is byte-identical to the pre-P0 hardcoded copy.
    expect(screen.getByText("Your Name")).toBeTruthy();
    expect(screen.getByText("Table prints")).toBeTruthy();
    expect(
      screen.getByText(
        "Point your camera at any print on the table to read the story behind it.",
      ),
    ).toBeTruthy();
    expect(screen.getByAltText("Geometric Sun")).toBeTruthy();
    expect(screen.getByAltText("Mountain Lake")).toBeTruthy();
    expect(screen.queryByText("60 × 96 mm")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /scan an artwork/i }));
    expect(onNavigate).toHaveBeenCalledWith("/scan");

    fireEvent.click(screen.getByRole("button", { name: /browse all prints/i }));
    expect(onNavigate).toHaveBeenCalledWith("/gallery");

    fireEvent.click(screen.getByRole("button", { name: /^about$/i }));
    expect(onNavigate).toHaveBeenCalledWith("/about");
  });

  it("renders GalleryPage series chips synced with ?series= and filters artworks", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            series: [
              {
                id: "s1",
                slug: "test-series",
                name: "Test Series",
                description: "",
                artworkCount: 1,
              },
              {
                id: "s2",
                slug: "skies",
                name: "Skies",
                description: "",
                artworkCount: 1,
              },
            ],
            artworks: [
              {
                id: "1",
                slug: "geometric-sun",
                title: "Geometric Sun",
                thumbUrl: "/media/1t.webp",
                imageUrl: "/media/1.webp",
                teaser: "",
                externalUrl: null,
                seriesSlug: "test-series",
                seriesName: "Test Series",
              },
              {
                id: "2",
                slug: "big-sky",
                title: "Big Sky",
                thumbUrl: "/media/2t.webp",
                imageUrl: "/media/2.webp",
                teaser: "",
                externalUrl: null,
                seriesSlug: "skies",
                seriesName: "Skies",
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    const onNavigate = vi.fn();
    render(
      <GalleryPage initialSeriesSlug="test-series" onNavigate={onNavigate} />,
    );

    expect(await screen.findByText("Geometric Sun")).toBeTruthy();
    expect(screen.queryByText("Big Sky")).toBeNull();
    expect(screen.getByText("1 piece")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "All prints" })).toBeTruthy();
    expect(
      screen.getByPlaceholderText("Search prints by title or series…"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Skies" }));
    expect(onNavigate).toHaveBeenCalledWith("/gallery?series=skies", {
      replace: true,
    });
    expect(screen.getByText("Big Sky")).toBeTruthy();
    expect(screen.queryByText("Geometric Sun")).toBeNull();
  });

  it("renders AboutPage identity, logo, credit and safe links from site config", async () => {
    const config: SiteConfig = {
      ...DEFAULT_SITE_CONFIG,
      identity: {
        ...DEFAULT_SITE_CONFIG.identity,
        displayName: "Rachel",
        exhibitionTitle: "Autumn Booth",
        bio: "Notes from the studio.",
        logoUrl: "/media/branding/logo.webp",
        links: [
          { label: "Instagram", url: "https://instagram.com/rachel" },
          { label: "Unsafe", url: "javascript:alert(1)" },
        ],
      },
    };

    render(
      <SiteConfigContext.Provider value={config}>
        <AboutPage onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );

    expect(await screen.findByText("Rachel")).toBeTruthy();
    const logo = screen.getByAltText("Rachel logo") as HTMLImageElement;
    expect(logo.src).toContain("/media/branding/logo.webp");
    expect(screen.getByText("Powered by Placard")).toBeTruthy();
    expect(screen.getByText("Autumn Booth")).toBeTruthy();
    expect(screen.getByText("Notes from the studio.")).toBeTruthy();
    const ig = screen.getByRole("link", { name: /instagram/i }) as HTMLAnchorElement;
    expect(ig.href).toBe("https://instagram.com/rachel");
    expect(screen.queryByRole("link", { name: /unsafe/i })).toBeNull();
  });

  it("switches routes directly without route-level page-turn wrappers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/site")) {
          return Promise.resolve(
            new Response(JSON.stringify(DEFAULT_SITE_CONFIG), {
              status: 200,
            }),
          );
        }
        if (url.includes("/api/artworks/july")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                artwork: {
                  id: "art-july",
                  slug: "july",
                  title: "July",
                  story: "Sky story.",
                  imageUrl: "/media/1.webp",
                  thumbUrl: "/media/1t.webp",
                  externalUrl: null,
                  series: null,
                  medium: "Digital",
                  location: "",
                  timelapseUrl: null,
                  viewCount: 1,
                  scanCount: 0,
                },
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              artworks: [
                {
                  id: "art-july",
                  slug: "july",
                  title: "July",
                  thumbUrl: "/media/1t.webp",
                  imageUrl: "/media/1.webp",
                  teaser: "",
                  externalUrl: null,
                  seriesName: "Small Guy, Big Sky",
                },
              ],
              series: [],
            }),
            { status: 200 },
          ),
        );
      }),
    );

    window.history.replaceState({}, "", "/");
    render(<App />);

    const featuredLink = await screen.findByRole("link", {
      name: "July",
    });
    expect(document.querySelector(".book-stage")).toBeNull();
    expect(document.querySelector(".book-leaf")).toBeNull();

    fireEvent.click(featuredLink);

    expect(document.querySelector(".book-stage")).toBeNull();
    expect(document.querySelector(".book-leaf")).toBeNull();
    expect(document.querySelector(".story-deck")).toBeTruthy();
  });
});
