import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import ScanPage from "../src/pages/ScanPage";
import * as cameraLib from "../src/lib/camera";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createMockStream() {
  const track = {
    readyState: "live",
    stop: vi.fn(function (this: { readyState: string }) {
      this.readyState = "ended";
    }),
  };
  const stream = {
    getTracks: () => [track],
    getVideoTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

function setMediaDevices(
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>,
) {
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: getUserMedia ? { getUserMedia } : undefined,
  });
}

async function renderCandidateSheet(confidence: "low" | "medium") {
  const streamMock = createMockStream();
  setMediaDevices(vi.fn().mockResolvedValue(streamMock.stream));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(cameraLib, "captureGuideCropFromVideo").mockResolvedValue({
    blob: new Blob(["jpg"], { type: "image/jpeg" }),
    dataUrl: "data:image/jpeg;base64,frozen",
    width: 512,
    height: 512,
  });

  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/scan") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            confidence,
            usedTieBreaker: true,
            latencyMs: 650,
            provider: "qwen3-vl",
            matches: [
              {
                artworkId: "a1",
                slug: "sky-one",
                title: "Sky One",
                thumbUrl: "/media/s1.webp",
                imageUrl: "/media/s1d.webp",
                teaser: "Cloud notes",
                story: "Story 1",
                externalUrl: null,
                seriesName: "Skies",
                score: 0.42,
              },
              {
                artworkId: "a2",
                slug: "sky-two",
                title: "Sky Two",
                thumbUrl: null,
                imageUrl: null,
                teaser: "More notes",
                story: "Story 2",
                externalUrl: null,
                score: 0.39,
              },
            ],
          }),
          { status: 200 },
        ),
      );
    }
    if (url === "/api/artworks/a2/confirm-scan") {
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, scanCount: 1 }), {
          status: 200,
        }),
      );
    }
    return Promise.reject(new Error(`Unexpected fetch: ${url}`));
  });
  vi.stubGlobal("fetch", fetchMock);

  const onNavigate = vi.fn();
  render(<ScanPage onNavigate={onNavigate} />);

  const video = document.querySelector("video") as HTMLVideoElement;
  fireEvent.playing(video);
  fireEvent.click(await screen.findByRole("button", { name: /^Scan$/i }));

  return { onNavigate, streamMock };
}

describe("ScanPage mobile camera & confirmation flows", () => {
  it("falls back immediately to native Take Photo / Upload when live camera is unavailable", async () => {
    setMediaDevices(undefined);
    const onNavigate = vi.fn();

    render(<ScanPage onNavigate={onNavigate} />);

    expect(
      await screen.findByText(/live camera is unavailable/i),
    ).toBeTruthy();
    const fileInput = document.querySelector(
      'input[type="file"][capture="environment"]',
    );
    expect(fileInput).toBeTruthy();
  });

  it("falls back cleanly when camera permission is denied and shows site-settings hint on retry", async () => {
    const getUserMedia = vi
      .fn()
      .mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    setMediaDevices(getUserMedia);
    const onNavigate = vi.fn();

    render(<ScanPage onNavigate={onNavigate} />);

    expect(
      await screen.findByText(/camera permission is blocked in this browser/i),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /try live camera/i }));

    expect(
      await screen.findByText(/won’t re-prompt until camera is allowed/i),
    ).toBeTruthy();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it("surfaces specific camera hardware/in-use errors and recovers on retry", async () => {
    const first = createMockStream();
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(new DOMException("Busy", "NotReadableError"))
      .mockResolvedValueOnce(first.stream);
    setMediaDevices(getUserMedia);
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();

    render(<ScanPage onNavigate={vi.fn()} />);

    expect(
      await screen.findByText(/camera is in use by another app/i),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /try live camera/i }));

    await waitFor(() =>
      expect(screen.queryByText(/camera is in use/i)).toBeNull(),
    );
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it("navigates directly on high-confidence scan with scanCandidates in router state, and handles visibilitychange", async () => {
    const first = createMockStream();
    const second = createMockStream();
    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(first.stream)
      .mockResolvedValueOnce(second.stream);
    setMediaDevices(getUserMedia);

    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    const captureSpy = vi
      .spyOn(cameraLib, "captureGuideCropFromVideo")
      .mockResolvedValue({
        blob: new Blob(["jpg"], { type: "image/jpeg" }),
        dataUrl: "data:image/jpeg;base64,frozen",
        width: 512,
        height: 512,
      });

    const matches = [
      {
        artworkId: "art-1",
        slug: "drifting-above",
        title: "Drifting Above",
        thumbUrl: "/media/t1.webp",
        imageUrl: "/media/d1.webp",
        teaser: "Painted after a quiet Sunday...",
        story: "Full story about drifting above the clouds.",
        externalUrl: null,
        seriesName: "Small Guy, Big Sky",
        seriesSlug: "small-guy-big-sky",
        seriesDescription: "Twelve skies.",
        medium: "Digital painting",
        location: "Philippines",
        timelapseUrl: null,
        score: 0.94,
      },
      {
        artworkId: "art-2",
        slug: "paper-wings",
        title: "Paper Wings",
        thumbUrl: "/media/t2.webp",
        imageUrl: "/media/d2.webp",
        teaser: "Folded from a receipt...",
        story: "Second story.",
        externalUrl: null,
        score: 0.72,
      },
    ];

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === "/api/scan") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              confidence: "high",
              usedTieBreaker: false,
              latencyMs: 42,
              provider: "dev-local",
              matches,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url === "/api/artworks/art-1/confirm-scan") {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, scanCount: 1 }), {
            status: 200,
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    const onNavigate = vi.fn();
    render(<ScanPage onNavigate={onNavigate} />);

    // Verify iOS Safari critical <video> attributes
    const video = document.querySelector("video") as HTMLVideoElement;
    expect(video).toBeTruthy();
    expect(video.playsInline).toBe(true);
    expect(video.muted).toBe(true);
    expect(video.autoplay).toBe(true);

    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    expect(getUserMedia).toHaveBeenCalledWith({
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
      audio: false,
    });

    Object.defineProperty(video, "videoWidth", { configurable: true, value: 1280 });
    Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
    fireEvent.loadedMetadata(video);

    // Hide tab -> stops tracks; show tab -> re-acquires camera
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    fireEvent(document, new Event("visibilitychange"));
    expect(first.track.stop).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));

    fireEvent.playing(video);

    const scanBtn = await screen.findByRole("button", { name: /^Scan$/i });
    expect((scanBtn as HTMLButtonElement).disabled).toBe(false);
    const guide = document.querySelector(".framing-guide");
    expect(guide).toBeTruthy();
    fireEvent.click(scanBtn);

    expect(captureSpy).toHaveBeenCalledWith(
      video,
      guide,
      expect.objectContaining({ digitalZoom: 1, marginRatio: 0.3 }),
    );

    // High confidence navigates directly to /art/:slug with scanCandidates
    await waitFor(() =>
      expect(onNavigate).toHaveBeenCalledWith("/art/drifting-above", {
        state: {
          trackView: false,
          fromScan: true,
          storySource: "scan",
          scanId: null,
          scanCandidates: matches,
          preloadedArtwork: expect.objectContaining({
            id: "art-1",
            slug: "drifting-above",
            title: "Drifting Above",
            seriesName: "Small Guy, Big Sky",
            medium: "Digital painting",
            location: "Philippines",
          }),
        },
      }),
    );
    expect(second.track.stop).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/artworks/art-1/confirm-scan",
      expect.objectContaining({ method: "POST", keepalive: true }),
    );
  });

  it("opens candidate bottom sheet on low confidence without claiming a match, and handles Scan again + candidate selection", async () => {
    const { onNavigate, streamMock } = await renderCandidateSheet("low");

    // Bottom sheet appears over frozen preview, honest about not recognising it
    expect(
      await screen.findByText(/couldn’t recognise this print/i),
    ).toBeTruthy();
    expect(
      screen.getByText(/only the closest prints in the catalogue/i),
    ).toBeTruthy();
    expect(screen.queryByText(/is it one of these/i)).toBeNull();
    expect(screen.queryByText("MATCHED")).toBeNull();
    expect(screen.getByText("Sky One")).toBeTruthy();
    expect(screen.getByText("Sky Two")).toBeTruthy();

    // Tapping Scan again returns to camera and resets readiness
    fireEvent.click(screen.getByRole("button", { name: /scan again/i }));
    const reattachedVideo = await waitFor(() => {
      const v = document.querySelector("video") as HTMLVideoElement | null;
      expect(v).toBeTruthy();
      return v!;
    });
    expect(reattachedVideo.srcObject).toBe(streamMock.stream);
    const startingBtn = screen.getByRole("button", {
      name: /starting camera/i,
    }) as HTMLButtonElement;
    expect(startingBtn.disabled).toBe(true);

    // Scan again and pick Sky Two from sheet
    fireEvent.playing(reattachedVideo);
    fireEvent.click(await screen.findByRole("button", { name: /^Scan$/i }));
    fireEvent.click(await screen.findByText("Sky Two"));

    expect(onNavigate).toHaveBeenCalledWith("/art/sky-two", {
      state: expect.objectContaining({
        trackView: false,
        fromScan: true,
      }),
    });
  });

  it("keeps \"Is it one of these?\" on medium confidence, with no MATCHED stamp", async () => {
    await renderCandidateSheet("medium");

    expect(await screen.findByText(/is it one of these/i)).toBeTruthy();
    expect(screen.queryByText(/couldn’t recognise this print/i)).toBeNull();
    expect(screen.queryByText("MATCHED")).toBeNull();
    expect(screen.getByText("Sky One")).toBeTruthy();
  });

  it("shows one shape-neutral framing guide with no frame shape picker", async () => {
    const mock = createMockStream();
    setMediaDevices(vi.fn().mockResolvedValue(mock.stream));
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();

    render(<ScanPage onNavigate={vi.fn()} />);

    expect(document.querySelectorAll(".framing-guide").length).toBe(1);
    expect(screen.getByText("Fit one artwork inside the frame")).toBeTruthy();
    expect(screen.queryByRole("group", { name: /frame shape/i })).toBeNull();
    for (const label of ["Tall", "Square", "Wide", "Full"]) {
      expect(screen.queryByRole("button", { name: label })).toBeNull();
    }
  });

  it("offers Retry this photo on scan failure without forcing a retake", async () => {
    const streamMock = createMockStream();
    setMediaDevices(vi.fn().mockResolvedValue(streamMock.stream));
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(cameraLib, "captureGuideCropFromVideo").mockResolvedValue({
      blob: new Blob(["jpg"], { type: "image/jpeg" }),
      dataUrl: "data:image/jpeg;base64,frozen",
      width: 512,
      height: 512,
    });

    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("Slow wifi timeout"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            confidence: "high",
            usedTieBreaker: false,
            latencyMs: 120,
            provider: "dev-local",
            matches: [
              {
                artworkId: "art-1",
                slug: "drifting-above",
                title: "Drifting Above",
                thumbUrl: "/media/t1.webp",
                imageUrl: "/media/d1.webp",
                teaser: "Cloud notes",
                story: "Full story.",
                externalUrl: null,
                score: 0.95,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, scanCount: 1 }), {
          status: 200,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const onNavigate = vi.fn();
    render(<ScanPage onNavigate={onNavigate} />);

    const video = document.querySelector("video") as HTMLVideoElement;
    fireEvent.playing(video);
    fireEvent.click(await screen.findByRole("button", { name: /^Scan$/i }));

    expect(await screen.findByText(/slow wifi timeout/i)).toBeTruthy();
    const retryBtn = screen.getByRole("button", { name: /retry this photo/i });
    fireEvent.click(retryBtn);

    await waitFor(() =>
      expect(onNavigate).toHaveBeenCalledWith(
        "/art/drifting-above",
        expect.anything(),
      ),
    );
  });

  it("retries with relaxed constraints on OverconstrainedError and recovers", async () => {
    const streamMock = createMockStream();
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(
        new DOMException("Resolution not supported", "OverconstrainedError"),
      )
      .mockResolvedValueOnce(streamMock.stream);
    setMediaDevices(getUserMedia);
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();

    render(<ScanPage onNavigate={vi.fn()} />);

    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    expect(getUserMedia.mock.calls[1][0]).toEqual({
      video: { facingMode: "environment" },
      audio: false,
    });
    expect(screen.queryByText(/could not start the rear camera/i)).toBeNull();
  });

  it("offers both Take Photo (capture) and Choose from Library in fallback mode", async () => {
    setMediaDevices(undefined);
    render(<ScanPage onNavigate={vi.fn()} />);

    expect(
      await screen.findByText(/live camera is unavailable/i),
    ).toBeTruthy();

    const captureInput = document.querySelector(
      'input[type="file"][capture="environment"]',
    );
    const libraryInput = document.querySelector(
      'input[type="file"]:not([capture])',
    );
    expect(captureInput).toBeTruthy();
    expect(libraryInput).toBeTruthy();
  });

  it("toggles digital zoom badge, passes zoom + tapered margin to capture, and preserves zoom on Scan again", async () => {
    const streamMock = createMockStream();
    const getUserMedia = vi.fn().mockResolvedValue(streamMock.stream);
    setMediaDevices(getUserMedia);
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const captureSpy = vi
      .spyOn(cameraLib, "captureGuideCropFromVideo")
      .mockResolvedValue({
        blob: new Blob(["jpg"], { type: "image/jpeg" }),
        dataUrl: "data:image/jpeg;base64,frozen",
        width: 512,
        height: 512,
      });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            confidence: "low",
            usedTieBreaker: false,
            latencyMs: 100,
            provider: "local-dinov2",
            matches: [],
          }),
          { status: 200 },
        ),
      ),
    );

    render(<ScanPage onNavigate={vi.fn()} />);

    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    expect(getUserMedia.mock.calls[0][0]).toEqual({
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
      audio: false,
    });

    const video = document.querySelector("video") as HTMLVideoElement;
    fireEvent.playing(video);

    const badge = await screen.findByRole("button", { name: /zoom 1×/i });
    fireEvent.click(badge);

    expect(video.style.transform).toBe("scale(2)");
    expect(screen.getByRole("button", { name: /zoom 2×/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^Scan$/i }));
    await waitFor(() => expect(captureSpy).toHaveBeenCalledTimes(1));
    expect(captureSpy.mock.calls[0][2]).toEqual(
      expect.objectContaining({
        digitalZoom: 2,
        marginRatio: 0.1,
      }),
    );

    fireEvent.click(await screen.findByRole("button", { name: /scan again/i }));
    expect(await screen.findByRole("button", { name: /zoom 2×/i })).toBeTruthy();
  });

  it("avoids hardware applyConstraints zoom (preventing mobile stream freezes) and supports two-finger touch pinch", async () => {
    const applyConstraints = vi.fn().mockResolvedValue(undefined);
    const track = {
      readyState: "live",
      stop: vi.fn(),
      getCapabilities: () => ({ zoom: { min: 1, max: 5, step: 0.1 } }),
      applyConstraints,
    };
    const stream = {
      getTracks: () => [track],
      getVideoTracks: () => [track],
    } as unknown as MediaStream;
    setMediaDevices(vi.fn().mockResolvedValue(stream));
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const captureSpy = vi
      .spyOn(cameraLib, "captureGuideCropFromVideo")
      .mockResolvedValue({
        blob: new Blob(["jpg"], { type: "image/jpeg" }),
        dataUrl: "data:image/jpeg;base64,frozen",
        width: 512,
        height: 512,
      });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            confidence: "low",
            usedTieBreaker: false,
            latencyMs: 100,
            provider: "local-dinov2",
            matches: [],
          }),
          { status: 200 },
        ),
      ),
    );

    render(<ScanPage onNavigate={vi.fn()} />);

    const video = document.querySelector("video") as HTMLVideoElement;
    const stage = document.querySelector(".scanner-stage") as HTMLDivElement;
    fireEvent.playing(video);

    // Two-finger pinch spread: 100px -> 160px => 1.6×
    fireEvent.touchStart(stage, {
      touches: [
        { clientX: 100, clientY: 200 },
        { clientX: 200, clientY: 200 },
      ],
    });
    fireEvent.touchMove(stage, {
      touches: [
        { clientX: 70, clientY: 200 },
        { clientX: 230, clientY: 200 },
      ],
    });
    fireEvent.touchEnd(stage, { touches: [] });

    expect(applyConstraints).not.toHaveBeenCalled();
    expect(video.style.transform).toBe("scale(1.6)");
    expect(screen.getByRole("button", { name: /zoom 1\.6×/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^Scan$/i }));
    await waitFor(() => expect(captureSpy).toHaveBeenCalledTimes(1));
    expect(captureSpy.mock.calls[0][2]).toEqual(
      expect.objectContaining({
        digitalZoom: 1.6,
        marginRatio: 0.1,
      }),
    );
  });
});
