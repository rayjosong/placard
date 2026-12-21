import { describe, expect, it, vi, type Mock } from "vitest";
import {
  applyTrackZoom,
  captureGuideCropFromVideo,
  clampZoom,
  computeMarginRatioForZoom,
  estimateRawGuideCropSize,
  formatZoomLabel,
  getTrackZoomCapabilities,
  isLikelyInAppBrowser,
  resizeImageFileToJpeg,
  stopMediaStream,
} from "../src/lib/camera";

function mockRect(
  left: number,
  top: number,
  width: number,
  height: number,
): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

// Stubs <canvas> so drawImage captures the source crop; returns the drawImage mock.
function stubCanvas(): Mock {
  const drawImage = vi.fn();
  const blob = new Blob(["jpeg"], { type: "image/jpeg" });
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ({ drawImage })),
    toBlob: vi.fn((cb: (b: Blob | null) => void) => cb(blob)),
  } as unknown as HTMLCanvasElement;
  const origCreate = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation((tag: string) =>
    tag === "canvas" ? canvas : origCreate(tag),
  );
  return drawImage;
}

function mockVideoAndGuide(
  videoRect: DOMRect,
  guideRect: DOMRect,
): { video: HTMLVideoElement; guide: HTMLDivElement } {
  const video = document.createElement("video");
  Object.defineProperty(video, "videoWidth", { value: 1280 });
  Object.defineProperty(video, "videoHeight", { value: 720 });
  vi.spyOn(video, "getBoundingClientRect").mockReturnValue(videoRect);

  const guide = document.createElement("div");
  vi.spyOn(guide, "getBoundingClientRect").mockReturnValue(guideRect);
  return { video, guide };
}

describe("camera utilities", () => {
  it("maps CSS framing guide through object-fit: cover on portrait phone screen", async () => {
    // Raw 1280x720 landscape video rendered in a 390x844 portrait phone screen.
    // coverScale = max(390/1280, 844/720) = 844/720 = 1.17222...
    // renderedWidth = 1280 * (844/720) = 1500.44 -> clipLeft = (1500.44 - 390) / 2 = 555.22
    const drawImage = vi.fn();
    const fakeBlob = new Blob(["jpeg-bytes"], { type: "image/jpeg" });

    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage })),
      toBlob: vi.fn((cb: (b: Blob | null) => void) => cb(fakeBlob)),
    } as unknown as HTMLCanvasElement;

    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      if (tag === "canvas") return fakeCanvas;
      return origCreate(tag);
    });

    const video = origCreate("video");
    Object.defineProperty(video, "videoWidth", { value: 1280 });
    Object.defineProperty(video, "videoHeight", { value: 720 });
    vi.spyOn(video, "getBoundingClientRect").mockReturnValue(
      mockRect(0, 0, 390, 844),
    );

    // Centered 260x260 square guide box on the 390x844 screen
    const guide = origCreate("div");
    vi.spyOn(guide, "getBoundingClientRect").mockReturnValue(
      mockRect(65, 292, 260, 260),
    );

    const result = await captureGuideCropFromVideo(video, guide, {
      marginRatio: 0.08,
      maxEdge: 512,
      quality: 0.8,
    });

    expect(result.blob).toBe(fakeBlob);
    // dataUrl is derived from the encoded blob via FileReader.readAsDataURL
    expect(result.dataUrl).toBe("data:image/jpeg;base64,anBlZy1ieXRlcw==");
    expect(drawImage).toHaveBeenCalledTimes(1);

    const [, sx, sy, sw, sh, dx, dy, dw, dh] = drawImage.mock.calls[0];
    expect(dx).toBe(0);
    expect(dy).toBe(0);
    // Centered horizontally on the 1280px wide frame (midpoint ~640)
    expect(Math.abs(sx + sw / 2 - 640)).toBeLessThanOrEqual(2);
    // Centered vertically on the 720px tall frame (midpoint ~360)
    expect(Math.abs(sy + sh / 2 - 360)).toBeLessThanOrEqual(2);
    // Guide box + 8% margin is ~240px in video coordinates (under 512 maxEdge)
    expect(sw).toBeGreaterThan(220);
    expect(sw).toBeLessThan(260);
    expect(dw).toBe(sw);
    expect(dh).toBe(sh);
  });

  it("scales crops larger than 512px down to maxEdge while preserving aspect ratio", async () => {
    const drawImage = vi.fn();
    const fakeBlob = new Blob(["jpeg"], { type: "image/jpeg" });
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage })),
      toBlob: vi.fn((cb: (b: Blob | null) => void) => cb(fakeBlob)),
    } as unknown as HTMLCanvasElement;

    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      if (tag === "canvas") return fakeCanvas;
      return origCreate(tag);
    });

    const video = origCreate("video");
    Object.defineProperty(video, "videoWidth", { value: 1920 });
    Object.defineProperty(video, "videoHeight", { value: 1080 });
    vi.spyOn(video, "getBoundingClientRect").mockReturnValue(
      mockRect(0, 0, 960, 540),
    );

    const guide = origCreate("div");
    vi.spyOn(guide, "getBoundingClientRect").mockReturnValue(
      mockRect(180, 70, 600, 400),
    );

    const result = await captureGuideCropFromVideo(video, guide, {
      marginRatio: 0,
      maxEdge: 512,
    });

    expect(result.width).toBe(512);
    expect(result.height).toBe(Math.round((800 / 1200) * 512));
  });

  it("pads the guide with a 30% safety margin by default", async () => {
    // Same-size element and raw video: coverScale = 1, nothing clipped
    const drawImage = stubCanvas();
    const { video, guide } = mockVideoAndGuide(
      mockRect(0, 0, 1280, 720),
      mockRect(100, 50, 200, 100),
    );

    const result = await captureGuideCropFromVideo(video, guide, {
      maxEdge: 768,
    });

    const [, sx, sy, sw, sh] = drawImage.mock.calls[0];
    // 15% of the guide size on each side
    expect(sx).toBe(70);
    expect(sy).toBe(35);
    expect(sw).toBe(260);
    expect(sh).toBe(130);
    expect(result.width).toBe(260);
    expect(result.height).toBe(130);
  });

  it("clamps the padded crop to the raw video bounds", async () => {
    const drawImage = stubCanvas();
    // Guide touching the top-left corner of the viewfinder
    const { video, guide } = mockVideoAndGuide(
      mockRect(0, 0, 1280, 720),
      mockRect(0, 0, 200, 200),
    );

    await captureGuideCropFromVideo(video, guide, { maxEdge: 768 });

    const [, sx, sy, sw, sh] = drawImage.mock.calls[0];
    expect(sx).toBe(0);
    expect(sy).toBe(0);
    expect(sw).toBe(230);
    expect(sh).toBe(230);
  });

  it("throws when camera video has not produced dimensions yet", async () => {
    const video = document.createElement("video");
    const guide = document.createElement("div");
    await expect(captureGuideCropFromVideo(video, guide)).rejects.toThrow(
      /not ready/i,
    );
  });

  it("stops every MediaStreamTrack safely", () => {
    const stopA = vi.fn();
    const stopB = vi.fn(() => {
      throw new Error("already stopped");
    });
    const fakeStream = {
      getTracks: () => [{ stop: stopA }, { stop: stopB }],
    } as unknown as MediaStream;

    stopMediaStream(fakeStream);
    stopMediaStream(null);
    expect(stopA).toHaveBeenCalledTimes(1);
    expect(stopB).toHaveBeenCalledTimes(1);
  });

  it("falls back to raw file upload when browser cannot decode a <= 4 MB file (e.g. HEIC)", async () => {
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      if (tag === "canvas") {
        throw new Error("Canvas decode not supported");
      }
      return origCreate(tag);
    });
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockRejectedValue(new Error("Unsupported image format")),
    );
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:heic");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    // Trigger img.onerror in jsdom by replacing Image
    const OrigImage = globalThis.Image;
    vi.stubGlobal(
      "Image",
      class {
        onerror: (() => void) | null = null;
        set src(_v: string) {
          queueMicrotask(() => this.onerror?.());
        }
      },
    );

    try {
      const file = new File(["heic-bytes"], "photo.heic", {
        type: "image/heic",
      });
      const result = await resizeImageFileToJpeg(file);
      expect(result.blob).toBe(file);
      expect(result.dataUrl).toMatch(/^data:/);
    } finally {
      vi.stubGlobal("Image", OrigImage);
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("detects common in-app browsers from userAgent", () => {
    expect(
      isLikelyInAppBrowser(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) MicroMessenger/8.0.40",
      ),
    ).toBe(true);
    expect(
      isLikelyInAppBrowser(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Instagram 302.0",
      ),
    ).toBe(true);
    expect(
      isLikelyInAppBrowser(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe(false);
  });

  it("clamps, formats, and tapers safety margin for camera zoom", () => {
    expect(clampZoom(0.2, 1, 2.5)).toBe(1);
    expect(clampZoom(5, 1, 2.5)).toBe(2.5);
    expect(clampZoom(Number.NaN, 1, 2.5)).toBe(1);

    expect(formatZoomLabel(1)).toBe("1×");
    expect(formatZoomLabel(1.5)).toBe("1.5×");
    expect(formatZoomLabel(2.04)).toBe("2×");

    expect(computeMarginRatioForZoom(1)).toBe(0.3);
    expect(computeMarginRatioForZoom(1.25)).toBe(0.2);
    expect(computeMarginRatioForZoom(1.5)).toBe(0.1);
    expect(computeMarginRatioForZoom(3)).toBe(0.1);
  });

  it("detects and clamps hardware zoom capabilities safely", async () => {
    expect(getTrackZoomCapabilities(null).supported).toBe(false);

    const noZoomStream = {
      getVideoTracks: () => [{}],
    } as unknown as MediaStream;
    expect(getTrackZoomCapabilities(noZoomStream).supported).toBe(false);

    const applyConstraints = vi.fn().mockResolvedValue(undefined);
    const zoomStream = {
      getVideoTracks: () => [
        {
          getCapabilities: () => ({ zoom: { min: 0.5, max: 8, step: 0.1 } }),
          applyConstraints,
        },
      ],
    } as unknown as MediaStream;

    expect(getTrackZoomCapabilities(zoomStream)).toEqual({
      supported: true,
      min: 1,
      max: 4,
      step: 0.1,
    });
    expect(await applyTrackZoom(zoomStream, 2)).toBe(true);
    expect(applyConstraints).toHaveBeenCalledWith({
      advanced: [{ zoom: 2 }],
    });

    const failingStream = {
      getVideoTracks: () => [
        {
          applyConstraints: vi.fn().mockRejectedValue(new Error("unsupported")),
        },
      ],
    } as unknown as MediaStream;
    expect(await applyTrackZoom(failingStream, 2)).toBe(false);
  });

  it("maps digitalZoom crops using the unscaled stage rect and estimates raw crop size", async () => {
    const drawImage = stubCanvas();
    const stage = document.createElement("div");
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(
      mockRect(0, 0, 1280, 720),
    );
    const video = document.createElement("video");
    Object.defineProperty(video, "videoWidth", { value: 1280 });
    Object.defineProperty(video, "videoHeight", { value: 720 });
    // Simulate a lagged CSS transform rect on <video>
    vi.spyOn(video, "getBoundingClientRect").mockReturnValue(
      mockRect(-320, -180, 1920, 1080),
    );
    const guide = document.createElement("div");
    vi.spyOn(guide, "getBoundingClientRect").mockReturnValue(
      mockRect(440, 160, 400, 400),
    );

    const est = estimateRawGuideCropSize({
      videoWidth: 1280,
      videoHeight: 720,
      stageWidth: 1280,
      stageHeight: 720,
      guideWidth: 400,
      guideHeight: 400,
      digitalZoom: 2,
    });
    expect(est).toEqual({ width: 200, height: 200 });

    await captureGuideCropFromVideo(video, guide, {
      digitalZoom: 2,
      stageElement: stage,
      marginRatio: 0.1,
      maxEdge: 768,
    });

    const [, sx, sy, sw, sh] = drawImage.mock.calls[0];
    expect(sw).toBe(220);
    expect(sh).toBe(220);
    expect(Math.abs(sx + sw / 2 - 640)).toBeLessThanOrEqual(1);
    expect(Math.abs(sy + sh / 2 - 360)).toBeLessThanOrEqual(1);
  });
});
