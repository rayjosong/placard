import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import StoryPage from "../src/pages/StoryPage";
import * as analytics from "../src/lib/analytics";
import {
  DEFAULT_SITE_CONFIG,
  SiteConfigContext,
  type SiteConfig,
} from "../src/siteConfig";

function configWithHowToUse(howToUse: string): SiteConfig {
  return {
    ...DEFAULT_SITE_CONFIG,
    identity: { ...DEFAULT_SITE_CONFIG.identity, howToUse },
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("StoryPage", () => {
  it("renders preloaded artwork immediately, refreshes without double-tracking, and blocks unsafe URLs", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          artwork: {
            id: "art-1",
            slug: "midnight-sun",
            title: "Midnight Sun",
            story: "Paragraph one.\n\n<script>alert(1)</script>Paragraph two.",
            imageUrl: "/media/m-display.webp",
            thumbUrl: "/media/m-thumb.webp",
            externalUrl: "javascript:alert(1)",
            series: null,
            medium: "Oil pastel",
            location: "Iceland",
            timelapseUrl: null,
            viewCount: 14,
            scanCount: 5,
          },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <StoryPage
        slug="midnight-sun"
        trackView={false}
        preloaded={{
          id: "art-1",
          slug: "midnight-sun",
          title: "Midnight Sun",
          story: "Paragraph one.",
          imageUrl: "/media/m-display.webp",
          thumbUrl: "/media/m-thumb.webp",
          externalUrl: null,
        }}
        onNavigate={vi.fn()}
      />,
    );

    // Preloaded content is visible synchronously on first render
    expect(screen.getAllByText("Midnight Sun").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Paragraph one.")).toBeTruthy();
    expect(screen.queryByText(/loading story/i)).toBeNull();

    // Background fetch updates artwork with track=0, renders raw text safely, and hides view count from visitors
    expect(
      await screen.findByText(/<script>alert\(1\)<\/script>Paragraph two\./),
    ).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/artworks/midnight-sun?track=0",
      expect.anything(),
    );
    expect(screen.queryByText(/14 views/i)).toBeNull();
    expect(screen.queryByText(/visit artist link/i)).toBeNull();

    // Placard (and outro colophon) displays Medium and Location
    expect(screen.getAllByText("Oil pastel").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Iceland").length).toBeGreaterThanOrEqual(1);

    // Without series description, timelapse, or reference photo, deck has 4 chapters (Art, Story, How to use this, Notes)
    const dashes = document.querySelectorAll(".deck-dash-btn");
    expect(dashes).toHaveLength(4);
  });

  it("shows 7-dash deck with reference photo for skies vs 5-dash deck without timelapse or ref photo", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            artwork: {
              id: "1",
              slug: "july",
              title: "July",
              story: "In April 2026...",
              imageUrl: "/media/1.webp",
              thumbUrl: "/media/1t.webp",
              externalUrl: "https://artist.example.com/lighthouse",
              series: {
                id: "s1",
                slug: "small-guy-big-sky",
                name: "Small Guy, Big Sky",
                description: "A 12-piece collection of skies.",
              },
              medium: "Digital art",
              location: "Philippines",
              timelapseUrl: "https://cdn.example.com/july.mp4",
              referencePhotoUrl: "/media/sky-ref.webp",
              referencePhotoCaption: "Evening sky, April 2026",
              viewCount: 1,
              scanCount: 0,
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            artwork: {
              id: "2",
              slug: "geometric-sun",
              title: "Geometric Sun",
              story: "Maze story.",
              imageUrl: "/media/2.webp",
              thumbUrl: "/media/2t.webp",
              externalUrl: null,
              series: {
                id: "s2",
                slug: "test-series",
                name: "Test Series",
                description: "Promises collection.",
              },
              medium: "Digital art",
              location: "",
              timelapseUrl: null,
              referencePhotoUrl: null,
              referencePhotoCaption: "",
              viewCount: 3,
              scanCount: 2,
            },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const config = configWithHowToUse(
      "Frame this print or slip it into a journal.",
    );
    const { rerender } = render(
      <SiteConfigContext.Provider value={config}>
        <StoryPage slug="july" onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );

    expect(await screen.findByText("In April 2026...")).toBeTruthy();
    expect(screen.queryByText(/1 view/i)).toBeNull();
    // 7 dashes: Cover -> About the series -> Timelapse -> Reference photo -> The story -> How to use this -> Notes
    expect(document.querySelectorAll(".deck-dash-btn")).toHaveLength(7);
    expect(screen.getByText("01 / 07")).toBeTruthy();

    // Video is NOT mounted on Slide 1 or inside .story-slide
    expect(document.querySelector("video")).toBeNull();

    // Footer timelapse dot renders the Play triangle indicator
    const timelapseDotBtn = screen.getByRole("button", {
      name: /chapter 3: timelapse/i,
    });
    expect(timelapseDotBtn.querySelector(".deck-dot-play")).toBeTruthy();

    // Tapping Chapter 3 dash jumps to Timelapse poster plate (still no <video> in slide)
    fireEvent.click(timelapseDotBtn);
    expect(screen.getByText("03 / 07")).toBeTruthy();
    expect(document.querySelector(".story-slide video")).toBeNull();
    const posterBtn = screen.getByRole("button", {
      name: /watch timelapse for july/i,
    });
    expect(posterBtn).toBeTruthy();

    // Tapping poster opens warm-ink theater with <video>
    fireEvent.click(posterBtn);
    const theater = screen.getByRole("dialog", {
      name: /timelapse: july/i,
    });
    expect(theater).toBeTruthy();
    const video = theater.querySelector("video") as HTMLVideoElement | null;
    expect(video).toBeTruthy();
    expect(video?.src).toBe("https://cdn.example.com/july.mp4");
    expect(video?.playsInline).toBe(true);
    expect(video?.muted).toBe(true);
    expect(video?.poster).toContain("/media/1.webp");

    // Close theater before flipping to Chapter 4
    fireEvent.click(screen.getByRole("button", { name: /close timelapse/i }));
    expect(screen.queryByRole("dialog", { name: /timelapse:/i })).toBeNull();

    // Chapter 4 is Reference photo (skies only)
    fireEvent.click(
      screen.getByRole("button", { name: /chapter 4: reference photo/i }),
    );
    expect(screen.getByText("04 / 07")).toBeTruthy();
    expect(screen.getByText("Evening sky, April 2026")).toBeTruthy();

    // Flip to Chapter 5 (The story) to verify safe external link
    fireEvent.click(
      screen.getByRole("button", { name: /chapter 5: the story/i }),
    );
    const link = screen.getByRole("link", {
      name: /visit artist link/i,
    }) as HTMLAnchorElement;
    expect(link.href).toBe("https://artist.example.com/lighthouse");

    // Chapter 6 is How to use this
    fireEvent.click(
      screen.getByRole("button", { name: /chapter 6: how to use this/i }),
    );
    expect(
      screen.getByText("Frame this print or slip it into a journal."),
    ).toBeTruthy();

    // Piece without timelapseUrl or referencePhotoUrl shows 5 dashes
    rerender(
      <SiteConfigContext.Provider value={config}>
        <StoryPage slug="geometric-sun" onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );
    expect(await screen.findByText("Maze story.")).toBeTruthy();
    expect(screen.queryByText(/3 views/i)).toBeNull();
    expect(document.querySelectorAll(".deck-dash-btn")).toHaveLength(5);
    expect(screen.getByText("01 / 05")).toBeTruthy();
    expect(document.querySelector("video")).toBeNull();
  });

  it("opens 'Not this piece?' bottom sheet when fromScan is true and supports Outro Share + More-from-series", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            artwork: {
              id: "art-1",
              slug: "july",
              title: "July",
              story: "Story text.",
              imageUrl: "/media/1.webp",
              thumbUrl: "/media/1t.webp",
              externalUrl: null,
              series: {
                id: "s1",
                slug: "small-guy-big-sky",
                name: "Small Guy, Big Sky",
                description: "Sky series.",
              },
              medium: "Digital",
              location: "",
              timelapseUrl: null,
              viewCount: 1,
              scanCount: 1,
            },
          }),
          { status: 200 },
        ),
      ),
    );

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const onNavigate = vi.fn();
    render(
      <StoryPage
        slug="july"
        trackView={false}
        fromScan={true}
        scanCandidates={[
          {
            artworkId: "art-1",
            slug: "july",
            title: "July",
            thumbUrl: "/media/1t.webp",
            imageUrl: "/media/1.webp",
            teaser: "Sky",
            story: "Story text.",
            externalUrl: null,
            score: 0.92,
          },
          {
            artworkId: "art-2",
            slug: "quiet-horizon",
            title: "Quiet Horizon",
            thumbUrl: "/media/2t.webp",
            imageUrl: "/media/2.webp",
            teaser: "Another sky",
            story: "Horizon story.",
            externalUrl: null,
            seriesName: "Small Guy, Big Sky",
            score: 0.68,
          },
        ]}
        onNavigate={onNavigate}
      />,
    );

    // "Not this piece?" opens runners-up sheet
    const notThisBtn = await screen.findByRole("button", {
      name: /not this piece/i,
    });
    fireEvent.click(notThisBtn);
    expect(screen.getByText("Quiet Horizon")).toBeTruthy();
    expect(screen.getByRole("button", { name: /scan again/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /close/i }));

    // Flip to Notes (Outro) to test Outro actions: More from series + Share this piece
    fireEvent.click(
      screen.getByRole("button", { name: /chapter 5: notes/i }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: /more from small guy, big sky/i }),
    );
    expect(onNavigate).toHaveBeenCalledWith(
      "/gallery?series=small-guy-big-sky",
    );

    fireEvent.click(screen.getByRole("button", { name: /share this piece/i }));
    expect(await screen.findByText(/link copied/i)).toBeTruthy();
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("keeps long stories on a single scrollable category page and flips pages on dot click or horizontal swipe", async () => {
    const paraA = "A".repeat(260);
    const paraB = "B".repeat(260);
    const longStory = `${paraA}\n\n${paraB}`;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            artwork: {
              id: "art-1",
              slug: "july",
              title: "July",
              story: longStory,
              imageUrl: "/media/1.webp",
              thumbUrl: "/media/1t.webp",
              externalUrl: null,
              series: null,
              medium: "Digital",
              location: "",
              timelapseUrl: null,
              viewCount: 2,
              scanCount: 0,
            },
          }),
          { status: 200 },
        ),
      ),
    );

    const onNavigate = vi.fn();
    render(
      <StoryPage
        slug="july"
        trackView={false}
        preloaded={{
          id: "art-1",
          slug: "july",
          title: "July",
          story: longStory,
          imageUrl: "/media/1.webp",
          thumbUrl: "/media/1t.webp",
          externalUrl: null,
        }}
        onNavigate={onNavigate}
      />,
    );

    const deck = document.querySelector(".story-deck") as HTMLDivElement;
    Object.defineProperty(deck, "clientWidth", {
      configurable: true,
      value: 390,
    });

    // Cover + Story + How to use this + Notes = 4 pages
    const slides = document.querySelectorAll(".story-slide");
    expect(slides).toHaveLength(4);
    expect(screen.getByText("01 / 04")).toBeTruthy();
    expect(screen.getByText(paraA)).toBeTruthy();
    expect(screen.getByText(paraB)).toBeTruthy();

    // Tapping Chapter 2 dot triggers 3D book page flip to Story
    fireEvent.click(
      screen.getByRole("button", { name: /chapter 2: the story/i }),
    );
    expect(screen.getByText("02 / 04")).toBeTruthy();
    expect(slides[0].classList.contains("is-turning-out")).toBe(true);
    expect(slides[1].classList.contains("is-revealed-under")).toBe(true);

    // Vertical scroll gesture inside the story page does NOT flip pages
    fireEvent.pointerDown(deck, {
      pointerId: 1,
      button: 0,
      pointerType: "touch",
      clientX: 200,
      clientY: 300,
    });
    fireEvent.pointerMove(deck, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 196,
      clientY: 160,
    });
    fireEvent.pointerUp(deck, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 196,
      clientY: 160,
    });
    expect(screen.getByText("02 / 04")).toBeTruthy();

    // Horizontal swipe left flips to How to use this (page 3), then Notes (page 4)
    fireEvent.pointerDown(deck, {
      pointerId: 2,
      button: 0,
      pointerType: "touch",
      clientX: 300,
      clientY: 300,
    });
    fireEvent.pointerMove(deck, {
      pointerId: 2,
      pointerType: "touch",
      clientX: 160,
      clientY: 304,
    });
    fireEvent.pointerUp(deck, {
      pointerId: 2,
      pointerType: "touch",
      clientX: 160,
      clientY: 304,
    });
    expect(screen.getByText("03 / 04")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: /chapter 4: notes/i }),
    );
    expect(screen.getByText("04 / 04")).toBeTruthy();

    // Outro replaces the footer "Scan another piece" link with "End of story" and uses the primary CTA
    expect(screen.getByText(/end of story/i)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /scan another piece/i }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: /scan another print/i }),
    );
    expect(onNavigate).toHaveBeenCalledWith("/scan");
  });

  it("angles the page curl from where the user grabs (top vs bottom, edge vs middle)", () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 404 })));

    render(
      <StoryPage
        slug="july"
        trackView={false}
        preloaded={{
          id: "art-1",
          slug: "july",
          title: "July",
          story: "Story text.",
          imageUrl: "/media/1.webp",
          thumbUrl: "/media/1t.webp",
          externalUrl: null,
        }}
        onNavigate={vi.fn()}
      />,
    );

    const deck = document.querySelector(".story-deck") as HTMLDivElement;
    deck.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 390,
        height: 600,
        right: 390,
        bottom: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    // 1. Drag from bottom-right corner: bottom edge leads (bottomX < topX, positive fold-rot)
    fireEvent.pointerDown(deck, {
      pointerId: 10,
      button: 0,
      pointerType: "touch",
      clientX: 360,
      clientY: 540,
    });
    fireEvent.pointerMove(deck, {
      pointerId: 10,
      pointerType: "touch",
      clientX: 240,
      clientY: 540,
    });

    expect(document.querySelector(".flip-curl")).toBeTruthy();
    const bottomGrabTopX = parseFloat(deck.style.getPropertyValue("--fold-top-x"));
    const bottomGrabBottomX = parseFloat(deck.style.getPropertyValue("--fold-bottom-x"));
    const bottomGrabRot = parseFloat(deck.style.getPropertyValue("--fold-rot"));
    const bottomGrabOpen = parseFloat(deck.style.getPropertyValue("--flip-open"));
    expect(bottomGrabBottomX).toBeLessThan(bottomGrabTopX);
    expect(bottomGrabRot).toBeGreaterThan(0);

    fireEvent.pointerCancel(deck, { pointerId: 10, pointerType: "touch" });

    // 2. Drag from top-right corner: top edge leads (topX < bottomX, negative fold-rot)
    fireEvent.pointerDown(deck, {
      pointerId: 11,
      button: 0,
      pointerType: "touch",
      clientX: 360,
      clientY: 60,
    });
    fireEvent.pointerMove(deck, {
      pointerId: 11,
      pointerType: "touch",
      clientX: 240,
      clientY: 60,
    });

    const topGrabTopX = parseFloat(deck.style.getPropertyValue("--fold-top-x"));
    const topGrabBottomX = parseFloat(deck.style.getPropertyValue("--fold-bottom-x"));
    const topGrabRot = parseFloat(deck.style.getPropertyValue("--fold-rot"));
    expect(topGrabTopX).toBeLessThan(topGrabBottomX);
    expect(topGrabRot).toBeLessThan(0);

    fireEvent.pointerCancel(deck, { pointerId: 11, pointerType: "touch" });

    // 3. Dragging 120px from the middle (x=200) progresses further than 120px from the right edge (x=360)
    fireEvent.pointerDown(deck, {
      pointerId: 12,
      button: 0,
      pointerType: "touch",
      clientX: 200,
      clientY: 300,
    });
    fireEvent.pointerMove(deck, {
      pointerId: 12,
      pointerType: "touch",
      clientX: 80,
      clientY: 300,
    });
    const midGrabOpen = parseFloat(deck.style.getPropertyValue("--flip-open"));
    expect(midGrabOpen).toBeGreaterThan(bottomGrabOpen);
    fireEvent.pointerCancel(deck, { pointerId: 12, pointerType: "touch" });
  });

  it("curls on diagonal corner drags on non-scrollable slides and marks images non-draggable", () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 404 })));

    render(
      <StoryPage
        slug="july"
        trackView={false}
        preloaded={{
          id: "art-1",
          slug: "july",
          title: "July",
          story: "Story text.",
          imageUrl: "/media/1.webp",
          thumbUrl: "/media/1t.webp",
          externalUrl: null,
        }}
        onNavigate={vi.fn()}
      />,
    );

    const coverImg = document.querySelector(".artwork-mat-img") as HTMLImageElement;
    expect(coverImg).toBeTruthy();
    expect(coverImg.getAttribute("draggable")).toBe("false");

    const deck = document.querySelector(".story-deck") as HTMLDivElement;
    deck.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 390,
        height: 600,
        right: 390,
        bottom: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    // Initial movement has larger vertical delta (dy=-14, dx=-4), then continues diagonally (-90, -40)
    fireEvent.pointerDown(deck, {
      pointerId: 20,
      button: 0,
      pointerType: "touch",
      clientX: 350,
      clientY: 540,
    });
    fireEvent.pointerMove(deck, {
      pointerId: 20,
      pointerType: "touch",
      clientX: 346,
      clientY: 526,
    });
    fireEvent.pointerMove(deck, {
      pointerId: 20,
      pointerType: "touch",
      clientX: 260,
      clientY: 500,
    });

    expect(document.querySelector(".flip-curl")).toBeTruthy();
    expect(parseFloat(deck.style.getPropertyValue("--flip-open"))).toBeGreaterThan(0);
    fireEvent.pointerCancel(deck, { pointerId: 20, pointerType: "touch" });
  });

  it("renders a two-page book spread on wide viewports and steps by pairs", async () => {
    const listeners: Array<(e: MediaQueryListEvent) => void> = [];
    const mql = {
      matches: true,
      media: "(min-width: 800px) and (min-height: 460px)",
      onchange: null,
      addEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => {
        listeners.push(cb);
      },
      removeEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => {
        const idx = listeners.indexOf(cb);
        if (idx >= 0) listeners.splice(idx, 1);
      },
      dispatchEvent: () => true,
    };
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn().mockImplementation((q: string) =>
        q.includes("min-width: 800px")
          ? mql
          : {
              matches: false,
              media: q,
              addEventListener: vi.fn(),
              removeEventListener: vi.fn(),
            },
      ),
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            artwork: {
              id: "1",
              slug: "spread-piece",
              title: "Spread Piece",
              story: "Story body.",
              imageUrl: "/media/1.webp",
              thumbUrl: "/media/1t.webp",
              externalUrl: null,
              series: {
                id: "s1",
                slug: "sky",
                name: "Sky",
                description: "Series note.",
              },
              medium: "Ink",
              location: "",
              timelapseUrl: "https://cdn.example.com/t.mp4",
              referencePhotoUrl: "/media/sky-ref.webp",
              referencePhotoCaption: "Cloud study sky",
              viewCount: 0,
              scanCount: 0,
            },
          }),
          { status: 200 },
        ),
      ),
    );

    try {
      render(<StoryPage slug="spread-piece" trackView={false} onNavigate={vi.fn()} />);
      expect(await screen.findByText("Story body.")).toBeTruthy();

      expect(document.querySelector(".story-shell.is-spread")).toBeTruthy();
      expect(screen.getByText("01–02 / 07")).toBeTruthy();
      expect(document.querySelectorAll(".is-spread-left")).toHaveLength(1);
      expect(document.querySelectorAll(".is-spread-right")).toHaveLength(1);

      // Dragging horizontally drives the center-spine 3D turn animation
      const deck = document.querySelector(".story-deck") as HTMLDivElement;
      deck.getBoundingClientRect = () =>
        ({
          left: 0,
          top: 0,
          width: 900,
          height: 540,
          right: 900,
          bottom: 540,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
      fireEvent.pointerDown(deck, {
        pointerId: 30,
        button: 0,
        pointerType: "touch",
        clientX: 760,
        clientY: 280,
      });
      fireEvent.pointerMove(deck, {
        pointerId: 30,
        pointerType: "touch",
        clientX: 560,
        clientY: 280,
      });
      expect(document.querySelector(".is-spread-turn-front")).toBeTruthy();
      expect(document.querySelector(".is-spread-turn-back")).toBeTruthy();
      expect(parseFloat(deck.style.getPropertyValue("--spread-q"))).toBeGreaterThan(0);
      fireEvent.pointerUp(deck, { pointerId: 30, pointerType: "touch" });
      expect(screen.getByText("03–04 / 07")).toBeTruthy();
      expect(document.querySelector(".story-slide video")).toBeNull();
      expect(
        screen.getByRole("button", { name: /watch timelapse for spread piece/i }),
      ).toBeTruthy();
      expect(screen.getByText("Cloud study sky")).toBeTruthy();

      // Advance to 05-06 (The story + How to use this) then solo 07 / 07 (Notes + Endpaper)
      const shell = document.querySelector(".story-shell") as HTMLDivElement;
      fireEvent.keyDown(shell, { key: "ArrowRight" });
      expect(screen.getByText("05–06 / 07")).toBeTruthy();
      fireEvent.keyDown(shell, { key: "ArrowRight" });
      expect(screen.getByText("07 / 07")).toBeTruthy();
      expect(document.querySelector(".story-spread-endpaper")).toBeTruthy();
      expect(screen.getByText("End of story")).toBeTruthy();

      // Previous peel cue steps back to 05-06, then 03-04
      fireEvent.click(screen.getByRole("button", { name: /previous: the story/i }));
      expect(screen.getByText("05–06 / 07")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /previous: timelapse/i }));
      expect(screen.getByText("03–04 / 07")).toBeTruthy();

      // Rotating back to portrait leaves spread mode cleanly
      act(() => {
        mql.matches = false;
        listeners.forEach((cb) => cb({ matches: false } as MediaQueryListEvent));
      });
      expect(document.querySelector(".story-shell.is-spread")).toBeNull();
      expect(screen.getByText("03 / 07")).toBeTruthy();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: origMatchMedia,
      });
    }
  });

  it("hides 'The story' slide cleanly when an artwork has no story yet", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            artwork: {
              id: "art-empty",
              slug: "untitled-sketch",
              title: "Untitled Sketch",
              story: "",
              imageUrl: "/media/1.webp",
              thumbUrl: "/media/1t.webp",
              externalUrl: "https://artist.example.com/sketch",
              series: {
                id: "s1",
                slug: "sketches",
                name: "Sketches",
                description: "Quick booth studies.",
              },
              medium: "Pencil",
              location: "",
              timelapseUrl: null,
              referencePhotoUrl: null,
              referencePhotoCaption: "",
              viewCount: 1,
              scanCount: 0,
            },
          }),
          { status: 200 },
        ),
      ),
    );

    render(
      <SiteConfigContext.Provider
        value={configWithHowToUse("Pin it on a corkboard.")}
      >
        <StoryPage slug="untitled-sketch" trackView={false} onNavigate={vi.fn()} />
      </SiteConfigContext.Provider>,
    );

    expect(await screen.findByText("Quick booth studies.")).toBeTruthy();
    // How-to-use chapter copy comes from site config identity.
    expect(screen.getByText("Pin it on a corkboard.")).toBeTruthy();
    // Cover -> About the series -> How to use this -> Notes (no empty "The story" slide)
    expect(document.querySelectorAll(".deck-dash-btn")).toHaveLength(4);
    expect(screen.queryByRole("button", { name: /the story/i })).toBeNull();
    expect(screen.queryByText(/no story written/i)).toBeNull();

    // Artist external link falls back cleanly onto Outro
    fireEvent.click(screen.getByRole("button", { name: /chapter 4: notes/i }));
    const link = screen.getByRole("link", {
      name: /visit artist link/i,
    }) as HTMLAnchorElement;
    expect(link.href).toBe("https://artist.example.com/sketch");
  });

  it("supports poster tap-vs-swipe, warm-ink theater controls, analytics, resume, and ended navigation", async () => {
    const trackSpy = vi.spyOn(analytics, "track").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            artwork: {
              id: "art-tl",
              slug: "timelapse-piece",
              title: "Timelapse Piece",
              story: "Story body.",
              imageUrl: "/media/tl.webp",
              thumbUrl: "/media/tl-t.webp",
              externalUrl: null,
              series: {
                id: "s1",
                slug: "sky",
                name: "Sky",
                description: "Series note.",
              },
              medium: "Ink",
              location: "Booth",
              timelapseUrl: "/media/process.mp4",
              referencePhotoUrl: null,
              referencePhotoCaption: "",
              viewCount: 0,
              scanCount: 0,
            },
          }),
          { status: 200 },
        ),
      ),
    );

    render(
      <StoryPage slug="timelapse-piece" trackView={false} onNavigate={vi.fn()} />,
    );

    expect(await screen.findByText("Story body.")).toBeTruthy();

    // Chapter 3 is Timelapse (Cover -> About the series -> Timelapse -> The story -> How to use this -> Notes)
    const timelapseDot = screen.getByRole("button", {
      name: /chapter 3: timelapse/i,
    });
    expect(timelapseDot.querySelector(".deck-dot-play")).toBeTruthy();
    fireEvent.click(timelapseDot);
    expect(screen.getByText("03 / 06")).toBeTruthy();
    expect(document.querySelector(".story-slide video")).toBeNull();
    expect(screen.queryByText("MUTED")).toBeNull();
    expect(screen.getByText("PROCESS")).toBeTruthy();
    expect(screen.getByText("From first sketch to final print")).toBeTruthy();

    const deck = document.querySelector(".story-deck") as HTMLDivElement;
    deck.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 390,
        height: 600,
        right: 390,
        bottom: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    const posterTrigger = screen.getByRole("button", {
      name: /watch timelapse for timelapse piece/i,
    });

    // Horizontal swipe starting directly on the poster flips the page without opening theater
    fireEvent.pointerDown(posterTrigger, {
      pointerId: 50,
      button: 0,
      pointerType: "touch",
      clientX: 300,
      clientY: 280,
    });
    fireEvent.pointerMove(deck, {
      pointerId: 50,
      pointerType: "touch",
      clientX: 160,
      clientY: 282,
    });
    fireEvent.pointerUp(deck, {
      pointerId: 50,
      pointerType: "touch",
      clientX: 160,
      clientY: 282,
    });
    fireEvent.click(posterTrigger);

    expect(screen.queryByRole("dialog", { name: /timelapse:/i })).toBeNull();
    expect(screen.getByText("04 / 06")).toBeTruthy();

    // Return to Timelapse chapter and tap poster to open theater (without flipping page)
    fireEvent.click(timelapseDot);
    expect(screen.getByText("03 / 06")).toBeTruthy();

    fireEvent.pointerDown(posterTrigger, {
      pointerId: 51,
      button: 0,
      pointerType: "touch",
      clientX: 200,
      clientY: 280,
    });
    fireEvent.pointerUp(posterTrigger, {
      pointerId: 51,
      pointerType: "touch",
      clientX: 201,
      clientY: 280,
    });
    fireEvent.click(posterTrigger);

    expect(screen.getByText("03 / 06")).toBeTruthy();
    const dialog = screen.getByRole("dialog", {
      name: /timelapse: timelapse piece/i,
    });
    expect(screen.getByText("Timelapse · 03 / 06")).toBeTruthy();

    const video = dialog.querySelector("video") as HTMLVideoElement;
    expect(video).toBeTruthy();
    expect(video.src).toContain("/media/process.mp4");
    expect(video.playsInline).toBe(true);
    expect(video.muted).toBe(true);
    expect(video.poster).toContain("/media/tl.webp");
    expect(video.hasAttribute("controls")).toBe(false);

    // timelapse_play fires only once per slug mount even across multiple play events
    fireEvent.play(video);
    fireEvent.play(video);
    const playTracks = trackSpy.mock.calls.filter(
      (call) => call[0] === "timelapse_play",
    );
    expect(playTracks).toHaveLength(1);

    // ArrowRight while theater is open does NOT flip pages underneath
    const shell = document.querySelector(".story-shell") as HTMLDivElement;
    fireEvent.keyDown(shell, { key: "ArrowRight" });
    expect(screen.getByText("03 / 06")).toBeTruthy();

    // Controls: Play/Pause, Space toggle, Speed cycle; no mute button since videos have no audio
    expect(screen.queryByRole("button", { name: /unmute timelapse/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /mute timelapse/i })).toBeNull();

    const pauseBtn = screen.getByRole("button", { name: /pause timelapse/i });
    fireEvent.click(pauseBtn);
    expect(
      screen.getByRole("button", { name: /play timelapse/i }),
    ).toBeTruthy();

    // Space key resumes playback
    fireEvent.keyDown(window, { key: " " });
    expect(
      screen.getByRole("button", { name: /pause timelapse/i }),
    ).toBeTruthy();

    const speedBtn = screen.getByRole("button", { name: /playback speed/i });
    expect(speedBtn.textContent).toContain("1×");
    fireEvent.click(speedBtn);
    expect(speedBtn.textContent).toContain("1.5×");
    expect(video.playbackRate).toBe(1.5);
    fireEvent.click(speedBtn);
    expect(speedBtn.textContent).toContain("2×");
    expect(video.playbackRate).toBe(2);

    // Mid-playback close via Escape records resumeTime and shows Resume · 0:11 on poster
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      writable: true,
      value: 11.4,
    });
    fireEvent.timeUpdate(video);
    fireEvent.keyDown(window, { key: "Escape" });

    expect(
      screen.queryByRole("dialog", { name: /timelapse: timelapse piece/i }),
    ).toBeNull();
    expect(screen.getByText("Resume · 0:11")).toBeTruthy();

    // Reopen theater and simulate ended state -> Replay + Next chapter button
    fireEvent.click(
      screen.getByRole("button", { name: /resume timelapse for timelapse piece/i }),
    );
    const reopenedDialog = screen.getByRole("dialog", {
      name: /timelapse: timelapse piece/i,
    });
    const reopenedVideo = reopenedDialog.querySelector("video") as HTMLVideoElement;
    fireEvent.ended(reopenedVideo);

    expect(within(reopenedDialog).getByText("FINAL PIECE")).toBeTruthy();
    expect(
      within(reopenedDialog).getByRole("button", { name: /replay timelapse/i }),
    ).toBeTruthy();
    const nextBtn = within(reopenedDialog).getByRole("button", {
      name: /next: the story/i,
    });
    expect(nextBtn).toBeTruthy();

    // Clicking Next closes theater and advances to Chapter 4 (The story)
    fireEvent.click(nextBtn);
    expect(
      screen.queryByRole("dialog", { name: /timelapse: timelapse piece/i }),
    ).toBeNull();
    expect(screen.getByText("04 / 06")).toBeTruthy();
  });

  it("handles theater error/retry, visibility pause, swipe-down dismiss, and metadata probe", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            artwork: {
              id: "art-err",
              slug: "retry-piece",
              title: "Retry Piece",
              story: "Story.",
              imageUrl: null,
              thumbUrl: null,
              externalUrl: null,
              series: null,
              medium: "Ink",
              location: "",
              timelapseUrl: "/media/retry.mp4",
              referencePhotoUrl: null,
              referencePhotoCaption: "",
              viewCount: 0,
              scanCount: 0,
            },
          }),
          { status: 200 },
        ),
      ),
    );

    const createdVideos: HTMLVideoElement[] = [];
    const origCreateElement = document.createElement.bind(document);
    const createSpy = vi
      .spyOn(document, "createElement")
      .mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
        const el = origCreateElement(tagName, options);
        if (tagName.toLowerCase() === "video") {
          createdVideos.push(el as HTMLVideoElement);
        }
        return el;
      }) as typeof document.createElement);

    try {
      render(
        <StoryPage slug="retry-piece" trackView={false} onNavigate={vi.fn()} />,
      );

      expect(await screen.findByText("Story.")).toBeTruthy();

      // Chapter 2 is Timelapse (Cover -> Timelapse -> Story -> How to use -> Notes)
      // At index 0, distance to index 1 is 1 so offscreen metadata probe is created
      await waitFor(() => {
        expect(createdVideos.length).toBeGreaterThanOrEqual(1);
      });
      const probeVideo = createdVideos[0];
      Object.defineProperty(probeVideo, "duration", {
        configurable: true,
        value: 24,
      });
      Object.defineProperty(probeVideo, "videoWidth", {
        configurable: true,
        value: 1080,
      });
      Object.defineProperty(probeVideo, "videoHeight", {
        configurable: true,
        value: 1920,
      });
      act(() => {
        probeVideo.dispatchEvent(new Event("loadedmetadata"));
      });

      fireEvent.click(
        screen.getByRole("button", { name: /chapter 2: timelapse/i }),
      );
      expect(screen.getByText("0:24 · PROCESS")).toBeTruthy();
      // Fallback poster renders when artwork has no imageUrl/thumbUrl
      expect(screen.getByText("PROCESS FILM")).toBeTruthy();

      // Open theater
      fireEvent.click(
        screen.getByRole("button", { name: /watch timelapse for retry piece/i }),
      );
      const dialog = screen.getByRole("dialog", {
        name: /timelapse: retry piece/i,
      });
      const video = dialog.querySelector("video") as HTMLVideoElement;

      // Error state and Retry recovery
      fireEvent.error(video);
      expect(within(dialog).getByText("Could not load timelapse")).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: /retry/i }));
      expect(
        within(dialog).queryByText("Could not load timelapse"),
      ).toBeNull();

      // visibilitychange pauses video when document becomes hidden
      const newVideo = dialog.querySelector("video") as HTMLVideoElement;
      const pauseSpy = vi.spyOn(newVideo, "pause").mockImplementation(() => {});
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: true,
      });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(pauseSpy).toHaveBeenCalled();
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: false,
      });

      // Vertical swipe down (> 80px) dismisses theater
      fireEvent.pointerDown(dialog, {
        pointerId: 77,
        button: 0,
        pointerType: "touch",
        clientX: 200,
        clientY: 120,
      });
      fireEvent.pointerMove(dialog, {
        pointerId: 77,
        pointerType: "touch",
        clientX: 200,
        clientY: 230,
      });
      fireEvent.pointerUp(dialog, {
        pointerId: 77,
        pointerType: "touch",
        clientX: 200,
        clientY: 230,
      });
      expect(
        screen.queryByRole("dialog", { name: /timelapse: retry piece/i }),
      ).toBeNull();
    } finally {
      createSpy.mockRestore();
    }
  });

  it("commits a fast horizontal flick ending in pointerCancel without opening the timelapse poster on cancel", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("{}", { status: 404 })),
    );

    render(
      <StoryPage
        slug="geometric-sun"
        trackView={false}
        preloaded={{
          id: "art-hf",
          slug: "geometric-sun",
          title: "Geometric Sun",
          story: "Short story.",
          imageUrl: "/media/hf.jpg",
          thumbUrl: "/media/hf-thumb.jpg",
          externalUrl: null,
          seriesName: "Test Series",
          seriesSlug: "test-series",
          seriesDescription: "Series notes paragraph.",
          timelapseUrl: "https://cdn.example.com/hf.mp4",
        }}
        onNavigate={vi.fn()}
      />,
    );

    // Jump to page 2 (About the series)
    fireEvent.click(
      screen.getByRole("button", { name: /chapter 2: about the series/i }),
    );
    expect(screen.getByText("02 / 06")).toBeTruthy();

    const deck = document.querySelector(".story-deck") as HTMLDivElement;
    // Fast horizontal flick left that ends in pointerCancel (iOS Safari on pan-y scrollable page)
    fireEvent.pointerDown(deck, {
      pointerId: 91,
      button: 0,
      pointerType: "touch",
      clientX: 300,
      clientY: 320,
    });
    fireEvent.pointerMove(deck, {
      pointerId: 91,
      pointerType: "touch",
      clientX: 180,
      clientY: 330,
    });
    fireEvent.pointerCancel(deck, {
      pointerId: 91,
      pointerType: "touch",
    });

    expect(screen.getByText("03 / 06")).toBeTruthy();

    // Cancelled touch without movement on the timelapse poster must NOT open the theater
    const poster = document.querySelector(
      "[data-timelapse-trigger='true']",
    ) as HTMLDivElement;
    fireEvent.pointerDown(poster, {
      pointerId: 92,
      button: 0,
      pointerType: "touch",
      clientX: 180,
      clientY: 300,
    });
    fireEvent.pointerCancel(deck, {
      pointerId: 92,
      pointerType: "touch",
    });
    expect(
      screen.queryByRole("dialog", { name: /timelapse: geometric sun/i }),
    ).toBeNull();
  });
});
