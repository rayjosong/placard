import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import AdminPage from "../src/pages/AdminPage";
import { DEFAULT_SITE_CONFIG } from "../src/siteConfig";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AdminPage login, artwork metadata, bulk import, and re-index UI", () => {
  it("login screen links home but has no Gallery button", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ authenticated: false }), { status: 200 })
      )
    );
    render(<AdminPage onNavigate={vi.fn()} />);
    expect(await screen.findByLabelText(/password/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Home" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Gallery" })).toBeNull();
  });

  it("authenticates admin, creates artwork with series/medium/location/timelapse, imports ZIP, and re-indexes", async () => {
    let loggedIn = false;
    let createPayload: FormData | null = null;

    const artworksList = [
      {
        id: "a1",
        slug: "drifting-above",
        title: "Drifting Above",
        story: "Sky story",
        externalUrl: null,
        primaryImageId: "img1",
        seriesId: "s1",
        seriesSlug: "small-guy-big-sky",
        seriesName: "Small Guy, Big Sky",
        seriesDescription: "12 skies.",
        medium: "Digital",
        location: "Philippines",
        timelapseUrl: null,
        thumbUrl: "/media/t.webp",
        imageUrl: "/media/d.webp",
        scanCount: 4,
        viewCount: 9,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        referenceImages: [
          {
            id: "img1",
            thumbUrl: "/media/t.webp",
            imageUrl: "/media/d.webp",
            embeddingModel: "dev-local",
            isStale: true,
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      },
    ];

    const seriesList = [
      {
        id: "s1",
        slug: "small-guy-big-sky",
        name: "Small Guy, Big Sky",
        description: "12 skies.",
        artworkCount: 1,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ];

    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/api/admin/me") {
        return Promise.resolve(
          new Response(JSON.stringify({ authenticated: loggedIn }), { status: 200 }),
        );
      }
      if (url === "/api/admin/login") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { password?: string };
        if (body.password === "good-pass") {
          loggedIn = true;
          return Promise.resolve(
            new Response(JSON.stringify({ ok: true }), { status: 200 }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Invalid password" }), { status: 401 }),
        );
      }
      if (url === "/api/admin/artworks" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              activeProvider: "qwen3-vl-embedding",
              series: seriesList,
              artworks: artworksList,
            }),
            { status: 200 },
          ),
        );
      }
      if (url === "/api/admin/artworks" && init?.method === "POST") {
        createPayload = init.body as FormData;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              artwork: {
                id: "a2",
                slug: "paper-wings",
                title: "Paper Wings",
                story: "Receipt sketch.",
                externalUrl: null,
                primaryImageId: "img2",
                seriesId: "s2",
                seriesSlug: "test-series",
                seriesName: "Test Series",
                seriesDescription: "Promises.",
                medium: "Ink",
                location: "Studio",
                timelapseUrl: "https://cdn.example.com/wings.mp4",
                thumbUrl: "/media/t2.webp",
                imageUrl: "/media/d2.webp",
                scanCount: 0,
                viewCount: 0,
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
                referenceImages: [],
              },
            }),
            { status: 201 },
          ),
        );
      }
      if (url === "/api/admin/bulk-import") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              totalRows: 2,
              imported: 1,
              updated: 0,
              imagesAdded: 2,
              errors: [
                { row: 2, slug: "broken", message: 'Image not found in archive: "missing.png"' },
              ],
            }),
            { status: 200 },
          ),
        );
      }
      if (url === "/api/admin/stats") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              totalArtworks: 1,
              totalReferenceImages: 1,
              staleImageCount: 1,
              totalViews: 9,
              totalConfirmedScans: 4,
              totalScanRequests: 6,
              avgLatencyMs: 412,
              p95LatencyMs: 520,
              tieBreakerRate: 0.1667,
              activeProvider: "qwen3-vl-embedding",
              tieBreakerProvider: "openai-compat",
              topArtworks: [
                {
                  id: "a1",
                  slug: "drifting-above",
                  title: "Drifting Above",
                  viewCount: 9,
                  scanCount: 4,
                },
              ],
            }),
            { status: 200 },
          ),
        );
      }
      if (url === "/api/admin/reindex") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              reindexed: 1,
              failed: 0,
              provider: "qwen3-vl-embedding",
              errors: [],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<AdminPage onNavigate={vi.fn()} />);

    // Login screen appears first
    const pwInput = await screen.findByLabelText(/password/i);
    fireEvent.change(pwInput, { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: /log in/i }));
    expect(await screen.findByText(/invalid password/i)).toBeTruthy();

    // Valid login loads artworks tab
    fireEvent.change(pwInput, { target: { value: "good-pass" } });
    fireEvent.click(screen.getByRole("button", { name: /log in/i }));
    expect(await screen.findByText("Drifting Above")).toBeTruthy();

    // Open Add Artwork form and create with new series, medium, location, and timelapse URL
    fireEvent.click(screen.getByRole("button", { name: /\+ add artwork/i }));
    fireEvent.change(screen.getByLabelText(/title \*/i), {
      target: { value: "Paper Wings" },
    });
    fireEvent.change(screen.getByLabelText(/^series$/i), {
      target: { value: "__new__" },
    });
    fireEvent.change(screen.getByLabelText(/new series name \*/i), {
      target: { value: "Test Series" },
    });
    fireEvent.change(screen.getByLabelText(/about the series/i), {
      target: { value: "Promises." },
    });
    fireEvent.change(screen.getByLabelText(/medium \(optional\)/i), {
      target: { value: "Ink" },
    });
    fireEvent.change(screen.getByLabelText(/location \(optional\)/i), {
      target: { value: "Studio" },
    });
    fireEvent.change(screen.getByLabelText(/timelapse url \(optional\)/i), {
      target: { value: "https://cdn.example.com/wings.mp4" },
    });
    fireEvent.change(screen.getByLabelText(/reference images/i), {
      target: {
        files: [new File(["img"], "wings.png", { type: "image/png" })],
      },
    });
    fireEvent.click(screen.getByRole("button", { name: /create artwork/i }));

    await waitFor(() => expect(createPayload).not.toBeNull());
    expect(createPayload!.get("title")).toBe("Paper Wings");
    expect(createPayload!.get("seriesName")).toBe("Test Series");
    expect(createPayload!.get("seriesDescription")).toBe("Promises.");
    expect(createPayload!.get("medium")).toBe("Ink");
    expect(createPayload!.get("location")).toBe("Studio");
    expect(createPayload!.get("timelapseUrl")).toBe(
      "https://cdn.example.com/wings.mp4",
    );

    // Switch to Bulk Upload tab and upload a ZIP archive
    fireEvent.click(screen.getByRole("button", { name: /bulk upload/i }));
    const zipInput = screen.getByLabelText(/select zip archive/i);
    fireEvent.change(zipInput, {
      target: {
        files: [new File(["PK"], "bundle.zip", { type: "application/zip" })],
      },
    });
    fireEvent.click(screen.getByRole("button", { name: /upload & import zip/i }));

    expect(
      await screen.findByText(/processed 2 row\(s\): 1 imported/i),
    ).toBeTruthy();
    expect(
      screen.getByText(/Row 2 \(broken\): Image not found in archive/i),
    ).toBeTruthy();

    // Switch to Stats & Indexing tab and run Re-index Stale Only
    fireEvent.click(screen.getByRole("button", { name: /stats/i }));
    const reindexBtn = await screen.findByRole("button", {
      name: /re-index stale only \(1\)/i,
    });
    fireEvent.click(reindexBtn);

    expect(
      await screen.findByText(/re-indexed 1 image\(s\) with qwen3-vl-embedding/i),
    ).toBeTruthy();
  });

  it("previews and edits existing artworks, media assets, reference images, series, and customize tab", async () => {
    let artworkPatch: Record<string, unknown> | null = null;
    let seriesPatch: Record<string, unknown> | null = null;
    let createdSeries: Record<string, unknown> | null = null;
    let deletedSeriesId: string | null = null;

    let artworksList = [
      {
        id: "a1",
        slug: "drifting-above",
        title: "Drifting Above",
        story: "Sky story",
        externalUrl: "https://example.com/print",
        primaryImageId: "img1",
        seriesId: "s1",
        seriesSlug: "small-guy-big-sky",
        seriesName: "Small Guy, Big Sky",
        seriesDescription: "12 skies.",
        medium: "Digital",
        location: "Philippines",
        timelapseUrl: "/media/tl-1.mp4",
        referencePhotoUrl: "/media/sky-1.webp",
        referencePhotoCaption: "Evening sky over Manila",
        thumbUrl: "/media/t.webp",
        imageUrl: "/media/d.webp",
        scanCount: 4,
        viewCount: 9,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        referenceImages: [
          {
            id: "img1",
            thumbUrl: "/media/t.webp",
            imageUrl: "/media/d.webp",
            embeddingModel: "local-dinov2",
            isStale: false,
            createdAt: "2026-01-01T00:00:00Z",
          },
          {
            id: "img2",
            thumbUrl: "/media/t2.webp",
            imageUrl: "/media/d2.webp",
            embeddingModel: "local-dinov2",
            isStale: true,
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      },
    ];

    let seriesList = [
      {
        id: "s1",
        slug: "small-guy-big-sky",
        name: "Small Guy, Big Sky",
        description: "12 skies.",
        artworkCount: 1,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ];

    vi.spyOn(window, "confirm").mockReturnValue(true);

    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/api/admin/me") {
        return Promise.resolve(
          new Response(JSON.stringify({ authenticated: true }), { status: 200 }),
        );
      }
      if (url === "/api/admin/artworks" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              activeProvider: "local-dinov2",
              series: seriesList,
              artworks: artworksList,
            }),
            { status: 200 },
          ),
        );
      }
      if (url === "/api/admin/artworks/a1" && init?.method === "PATCH") {
        artworkPatch = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        artworksList = artworksList.map((art) =>
          art.id === "a1"
            ? {
                ...art,
                title: String(artworkPatch?.title ?? art.title),
                timelapseUrl:
                  artworkPatch?.timelapseUrl === undefined
                    ? art.timelapseUrl
                    : (artworkPatch.timelapseUrl as string | null),
                referencePhotoUrl:
                  artworkPatch?.referencePhotoUrl === undefined
                    ? art.referencePhotoUrl
                    : (artworkPatch.referencePhotoUrl as string | null),
                primaryImageId:
                  artworkPatch?.primaryImageId === undefined
                    ? art.primaryImageId
                    : String(artworkPatch.primaryImageId),
              }
            : art,
        );
        return Promise.resolve(
          new Response(JSON.stringify({ artwork: artworksList[0] }), { status: 200 }),
        );
      }
      if (url === "/api/admin/series/s1" && init?.method === "PATCH") {
        seriesPatch = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        seriesList = seriesList.map((s) =>
          s.id === "s1"
            ? {
                ...s,
                name: String(seriesPatch?.name ?? s.name),
                slug: String(seriesPatch?.slug ?? s.slug),
                description: String(seriesPatch?.description ?? s.description),
              }
            : s,
        );
        return Promise.resolve(
          new Response(JSON.stringify({ series: seriesList[0] }), { status: 200 }),
        );
      }
      if (url === "/api/admin/series" && init?.method === "POST") {
        createdSeries = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        const added = {
          id: "s2",
          slug: "new-series",
          name: String(createdSeries.name),
          description: String(createdSeries.description ?? ""),
          artworkCount: 0,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        };
        seriesList = [...seriesList, added];
        return Promise.resolve(
          new Response(JSON.stringify({ series: added }), { status: 201 }),
        );
      }
      if (url === "/api/admin/series/s2" && init?.method === "DELETE") {
        deletedSeriesId = "s2";
        seriesList = seriesList.filter((s) => s.id !== "s2");
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true }), { status: 200 }),
        );
      }
      if (url === "/api/site") {
        return Promise.resolve(
          new Response(JSON.stringify(DEFAULT_SITE_CONFIG), { status: 200 }),
        );
      }
      if (url.startsWith("/api/artworks")) {
        return Promise.resolve(
          new Response(JSON.stringify({ artworks: [] }), { status: 200 }),
        );
      }
      if (url === "/api/about") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              artistName: "Your Name",
              exhibitionTitle: "Art Booth Companion",
              bio: "Bio",
              howToUse: "",
              links: [],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    const onNavigate = vi.fn();
    render(<AdminPage onNavigate={onNavigate} />);

    expect(await screen.findByText("Drifting Above")).toBeTruthy();

    // Row shows attached media indicators
    expect(screen.getByText("Timelapse")).toBeTruthy();
    expect(screen.getByText("Ref photo")).toBeTruthy();
    expect(screen.getByText("Link")).toBeTruthy();

    // Preview button navigates to story without incrementing view count
    fireEvent.click(screen.getByRole("button", { name: /^preview drifting above$/i }));
    expect(onNavigate).toHaveBeenCalledWith("/art/drifting-above", {
      state: { trackView: false, storySource: "direct" },
    });

    // Cover thumbnail opens lightbox modal and Escape closes it
    fireEvent.click(
      screen.getByRole("button", { name: /preview drifting above cover image/i }),
    );
    expect(screen.getByRole("dialog", { name: /preview drifting above/i })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    // Open editor and check inline media previews
    fireEvent.click(screen.getByRole("button", { name: /edit drifting above/i }));
    const videoEl = document.querySelector("video.admin-asset-video");
    expect(videoEl?.getAttribute("src")).toBe("/media/tl-1.mp4");
    const refPhotoEl = screen.getByAltText("Evening sky over Manila");
    expect(refPhotoEl.getAttribute("src")).toBe("/media/sky-1.webp");

    // Reference image lightbox modal can set primary
    fireEvent.click(
      screen.getByRole("button", { name: /preview reference image 2 for drifting above/i }),
    );
    const refDialog = screen.getByRole("dialog", {
      name: /preview drifting above — reference 2/i,
    });
    expect(refDialog).toBeTruthy();
    const modalSetPrimary = refDialog.querySelector(".admin-modal-actions button");
    expect(modalSetPrimary?.textContent).toMatch(/set primary/i);
    fireEvent.click(modalSetPrimary!);
    await waitFor(() => expect(artworkPatch?.primaryImageId).toBe("img2"));

    // Clear media URLs, check dirty state, reset, then edit and save
    fireEvent.click(screen.getByRole("button", { name: /clear timelapse url/i }));
    expect(screen.getByText(/unsaved changes/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^reset$/i }));
    expect(screen.queryByText(/unsaved changes/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /clear timelapse url/i }));
    fireEvent.click(screen.getByRole("button", { name: /clear reference photo url/i }));
    fireEvent.change(screen.getByLabelText(/^title$/i), {
      target: { value: "Drifting Higher" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));

    await waitFor(() =>
      expect(artworkPatch).toMatchObject({
        title: "Drifting Higher",
        timelapseUrl: null,
        referencePhotoUrl: null,
      }),
    );
    expect(await screen.findByText(/saved artwork details/i)).toBeTruthy();

    // Series manager CRUD
    fireEvent.click(screen.getByRole("button", { name: /series \(1\)/i }));
    const seriesRowEdit = screen.getAllByRole("button", { name: /^edit$/i })[0];
    fireEvent.click(seriesRowEdit);
    fireEvent.change(screen.getByLabelText(/series name/i), {
      target: { value: "Big Skies" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save series/i }));
    await waitFor(() =>
      expect(seriesPatch).toMatchObject({ name: "Big Skies" }),
    );

    fireEvent.change(screen.getByLabelText(/^name \*$/i), {
      target: { value: "New Series" },
    });
    fireEvent.click(screen.getByRole("button", { name: /create series/i }));
    await waitFor(() =>
      expect(createdSeries).toMatchObject({ name: "New Series" }),
    );

    await waitFor(() =>
      expect(
        document.querySelector(".admin-series-list")?.textContent,
      ).toContain("New Series"),
    );
    const seriesDeleteBtns = document.querySelectorAll(".admin-series-row .btn-danger");
    fireEvent.click(seriesDeleteBtns[1]);
    await waitFor(() => expect(deletedSeriesId).toBe("s2"));

    // About tab is gone; its fields live under Customize > Identity, and
    // the preview-about-page button still navigates to /about.
    expect(screen.queryByRole("button", { name: /about page/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^customize$/i }));
    expect(await screen.findByDisplayValue("Your Name")).toBeTruthy();
    fireEvent.click(
      await screen.findByRole("button", { name: /preview about page/i }),
    );
    expect(onNavigate).toHaveBeenCalledWith("/about");
  });

  it("guards tab switches away from Customize with unsaved changes", async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      const json = (body: unknown) =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      if (url === "/api/admin/me") return json({ authenticated: true });
      if (url === "/api/admin/artworks") {
        return json({ activeProvider: "local", series: [], artworks: [] });
      }
      if (url === "/api/site") return json(DEFAULT_SITE_CONFIG);
      if (url.startsWith("/api/artworks")) return json({ artworks: [] });
      if (url === "/api/about") {
        return json({
          artistName: "Your Name",
          exhibitionTitle: "Exhibition",
          bio: "",
          howToUse: "",
          links: [],
        });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);

    render(<AdminPage onNavigate={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /^customize$/i }));
    const scanCta = await screen.findByLabelText(/scan call to action/i);
    fireEvent.change(scanCta, { target: { value: "Scan a poster" } });
    expect(screen.getByText(/unsaved draft · \d+ edits?/i)).toBeTruthy();

    // Declining the discard confirmation keeps the draft on screen.
    fireEvent.click(screen.getByRole("button", { name: /^artworks/i }));
    expect(confirmSpy).toHaveBeenCalled();
    expect(screen.getByDisplayValue("Scan a poster")).toBeTruthy();

    // Accepting discards and switches.
    confirmSpy.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: /^artworks/i }));
    await waitFor(() =>
      expect(screen.queryByDisplayValue("Scan a poster")).toBeNull(),
    );
  });
});
