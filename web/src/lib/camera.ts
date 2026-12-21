export interface CapturedImage {
  blob: Blob;
  dataUrl: string;
  width: number;
  height: number;
}

const DEFAULT_MAX_EDGE = 768;
const DEFAULT_QUALITY = 0.8;
export const DEFAULT_MARGIN_RATIO = 0.3; // 15% extra on each side (~30% wider/taller)
export const MIN_CAMERA_ZOOM = 1;
export const DEFAULT_MAX_DIGITAL_ZOOM = 2.5;
export const DEFAULT_MAX_HARDWARE_ZOOM = 4;
export const SOFT_CROP_WARNING_PX = 200;
export const MAX_DIRECT_UPLOAD_BYTES = 4 * 1024 * 1024; // Matches server 4 MB limit

export interface TrackZoomCapabilities {
  supported: boolean;
  min: number;
  max: number;
  step: number;
}

interface ZoomRangeCapability {
  min?: number;
  max?: number;
  step?: number;
}

interface MediaTrackWithZoom extends Omit<MediaStreamTrack, "getCapabilities"> {
  getCapabilities?: () => MediaTrackCapabilities & { zoom?: ZoomRangeCapability };
}

export function clampZoom(
  zoom: number,
  min = MIN_CAMERA_ZOOM,
  max = DEFAULT_MAX_DIGITAL_ZOOM,
): number {
  if (!Number.isFinite(zoom)) return min;
  return Math.min(max, Math.max(min, zoom));
}

export function formatZoomLabel(zoom: number): string {
  const rounded = Math.round(zoom * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}×` : `${rounded.toFixed(1)}×`;
}

/**
 * Keeps the loose 30% safety margin at 1× so casually framed cards still match,
 * then tapers it down to 10% by 1.5× so zoomed scans exclude neighboring prints.
 */
export function computeMarginRatioForZoom(zoom: number): number {
  if (zoom <= 1) return DEFAULT_MARGIN_RATIO;
  const t = Math.min(1, (zoom - 1) / 0.5);
  return Number((DEFAULT_MARGIN_RATIO - t * 0.2).toFixed(4));
}

export function getTrackZoomCapabilities(
  stream: MediaStream | null,
): TrackZoomCapabilities {
  const fallback: TrackZoomCapabilities = {
    supported: false,
    min: MIN_CAMERA_ZOOM,
    max: DEFAULT_MAX_DIGITAL_ZOOM,
    step: 0.1,
  };
  if (!stream) return fallback;

  const track = stream.getVideoTracks?.()[0] as MediaTrackWithZoom | undefined;
  if (!track || typeof track.getCapabilities !== "function") return fallback;

  try {
    const caps = track.getCapabilities();
    const zoomCap = caps?.zoom;
    if (
      !zoomCap ||
      typeof zoomCap.max !== "number" ||
      !Number.isFinite(zoomCap.max)
    ) {
      return fallback;
    }
    const rawMin =
      typeof zoomCap.min === "number" && Number.isFinite(zoomCap.min)
        ? zoomCap.min
        : MIN_CAMERA_ZOOM;
    const min = Math.max(MIN_CAMERA_ZOOM, rawMin);
    const max = Math.min(DEFAULT_MAX_HARDWARE_ZOOM, zoomCap.max);
    if (max <= min + 0.05) return fallback;

    const step =
      typeof zoomCap.step === "number" && zoomCap.step > 0
        ? zoomCap.step
        : 0.1;
    return { supported: true, min, max, step };
  } catch {
    return fallback;
  }
}

export async function applyTrackZoom(
  stream: MediaStream | null,
  zoom: number,
): Promise<boolean> {
  if (!stream) return false;
  const track = stream.getVideoTracks?.()[0];
  if (!track || typeof track.applyConstraints !== "function") return false;

  try {
    await track.applyConstraints({
      advanced: [{ zoom } as MediaTrackConstraintSet],
    });
    return true;
  } catch {
    return false;
  }
}

export function estimateRawGuideCropSize(params: {
  videoWidth: number;
  videoHeight: number;
  stageWidth: number;
  stageHeight: number;
  guideWidth: number;
  guideHeight: number;
  digitalZoom?: number;
}): { width: number; height: number } {
  const {
    videoWidth,
    videoHeight,
    stageWidth,
    stageHeight,
    guideWidth,
    guideHeight,
  } = params;
  const digitalZoom = Math.max(1, params.digitalZoom ?? 1);
  if (videoWidth <= 0 || videoHeight <= 0 || stageWidth <= 0 || stageHeight <= 0) {
    return { width: 0, height: 0 };
  }
  const coverScale = Math.max(
    stageWidth / videoWidth,
    stageHeight / videoHeight,
  );
  const effectiveScale = coverScale * digitalZoom;
  return {
    width: Math.max(1, Math.round(guideWidth / effectiveScale)),
    height: Math.max(1, Math.round(guideHeight / effectiveScale)),
  };
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () =>
      reject(new Error("Failed to read encoded JPEG frame"));
    reader.readAsDataURL(blob);
  });
}

function canvasToJpeg(
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<{ blob: Blob; dataUrl: string }> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("Failed to encode JPEG frame"));
          return;
        }
        // Derive the preview data URL from the encoded blob (single encode).
        readBlobAsDataUrl(blob).then(
          (dataUrl) => resolve({ blob, dataUrl }),
          reject,
        );
      },
      "image/jpeg",
      quality,
    );
  });
}

function computeScaledDimensions(
  sourceWidth: number,
  sourceHeight: number,
  maxEdge: number,
): { width: number; height: number } {
  const longest = Math.max(sourceWidth, sourceHeight);
  if (longest <= maxEdge) {
    return {
      width: Math.max(1, Math.round(sourceWidth)),
      height: Math.max(1, Math.round(sourceHeight)),
    };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(sourceWidth * scale)),
    height: Math.max(1, Math.round(sourceHeight * scale)),
  };
}

/**
 * Maps the visible framing guide rectangle into exact raw video coordinates
 * (video.videoWidth x video.videoHeight), accounting for object-fit: cover
 * scaling and aspect-ratio clipping, with a ~30% safety margin.
 *
 * The guide is a loose, shape-neutral hint rather than an exact crop, so the
 * margin keeps artwork that spills past the frame. The padded rectangle may
 * reach past the visible viewfinder into the clipped part of the raw frame.
 */
export async function captureGuideCropFromVideo(
  video: HTMLVideoElement,
  guideElement: HTMLElement,
  options?: {
    marginRatio?: number;
    maxEdge?: number;
    quality?: number;
    digitalZoom?: number;
    stageElement?: HTMLElement | null;
  },
): Promise<CapturedImage> {
  const videoWidth = video.videoWidth;
  const videoHeight = video.videoHeight;
  if (!videoWidth || !videoHeight) {
    throw new Error("Camera stream is not ready yet");
  }

  const digitalZoom = Math.max(1, options?.digitalZoom ?? 1);
  const stageRect =
    digitalZoom > 1
      ? (options?.stageElement ?? video.parentElement)?.getBoundingClientRect()
      : null;
  const baseRect =
    stageRect && stageRect.width > 0 && stageRect.height > 0
      ? stageRect
      : video.getBoundingClientRect();
  const guideRect = guideElement.getBoundingClientRect();
  if (baseRect.width <= 0 || baseRect.height <= 0) {
    throw new Error("Video viewfinder has zero size");
  }

  // object-fit: cover scales the raw video uniformly so it fills the element,
  // and centered digitalZoom multiplies that scale without changing layout size.
  const coverScale = Math.max(
    baseRect.width / videoWidth,
    baseRect.height / videoHeight,
  );
  const effectiveScale = coverScale * digitalZoom;
  const renderedWidth = videoWidth * effectiveScale;
  const renderedHeight = videoHeight * effectiveScale;

  // object-position defaults to 50% 50%, clipping equally on overflowed sides.
  const clipLeft = (renderedWidth - baseRect.width) / 2;
  const clipTop = (renderedHeight - baseRect.height) / 2;

  const relLeft = guideRect.left - baseRect.left;
  const relTop = guideRect.top - baseRect.top;

  const rawX = (relLeft + clipLeft) / effectiveScale;
  const rawY = (relTop + clipTop) / effectiveScale;
  const rawW = guideRect.width / effectiveScale;
  const rawH = guideRect.height / effectiveScale;

  const marginRatio = options?.marginRatio ?? DEFAULT_MARGIN_RATIO;
  const padX = rawW * (marginRatio / 2);
  const padY = rawH * (marginRatio / 2);

  const sx = Math.max(0, Math.floor(rawX - padX));
  const sy = Math.max(0, Math.floor(rawY - padY));
  const ex = Math.min(videoWidth, Math.ceil(rawX + rawW + padX));
  const ey = Math.min(videoHeight, Math.ceil(rawY + rawH + padY));

  const sw = Math.max(1, ex - sx);
  const sh = Math.max(1, ey - sy);

  const maxEdge = options?.maxEdge ?? DEFAULT_MAX_EDGE;
  const quality = options?.quality ?? DEFAULT_QUALITY;
  const out = computeScaledDimensions(sw, sh, maxEdge);

  const canvas = document.createElement("canvas");
  canvas.width = out.width;
  canvas.height = out.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Canvas 2D context unavailable");
  }

  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, out.width, out.height);
  const { blob, dataUrl } = await canvasToJpeg(canvas, quality);
  return { blob, dataUrl, width: out.width, height: out.height };
}

function loadImageElement(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not decode the selected image"));
    };
    img.src = url;
  });
}

/**
 * Best-effort check for embedded in-app browsers (WeChat, Instagram, LINE,
 * Facebook, TikTok, etc.) where live getUserMedia is often blocked or absent.
 */
export function isLikelyInAppBrowser(
  userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "",
): boolean {
  return /\b(MicroMessenger|Instagram|FBAN|FBAV|Line|BytedanceWebview|musical_ly|TikTok|Snapchat)\b/i.test(
    userAgent,
  );
}

/**
 * Resizes a user-selected image File (from <input type="file">) to max 768px
 * JPEG (quality 0.80) client-side before uploading to POST /api/scan.
 *
 * Falls back to uploading the raw file directly (if <= 4 MB) when the browser
 * cannot decode it (e.g. HEIC on Android) or runs out of canvas memory, so
 * the server's sharp pipeline can decode it instead.
 */
export async function resizeImageFileToJpeg(
  file: File,
  options?: { maxEdge?: number; quality?: number },
): Promise<CapturedImage> {
  const maxEdge = options?.maxEdge ?? DEFAULT_MAX_EDGE;
  const quality = options?.quality ?? DEFAULT_QUALITY;

  let bitmap: ImageBitmap | null = null;
  try {
    let source: CanvasImageSource;
    let sourceWidth: number;
    let sourceHeight: number;

    if (typeof createImageBitmap === "function") {
      try {
        if (file.size > 1_500_000) {
          try {
            bitmap = await createImageBitmap(file, {
              resizeWidth: maxEdge * 2,
              resizeQuality: "medium",
            } as ImageBitmapOptions);
          } catch {
            bitmap = await createImageBitmap(file);
          }
        } else {
          bitmap = await createImageBitmap(file);
        }
        source = bitmap;
        sourceWidth = bitmap.width;
        sourceHeight = bitmap.height;
      } catch {
        const img = await loadImageElement(file);
        source = img;
        sourceWidth = img.naturalWidth;
        sourceHeight = img.naturalHeight;
      }
    } else {
      const img = await loadImageElement(file);
      source = img;
      sourceWidth = img.naturalWidth;
      sourceHeight = img.naturalHeight;
    }

    const out = computeScaledDimensions(sourceWidth, sourceHeight, maxEdge);
    const canvas = document.createElement("canvas");
    canvas.width = out.width;
    canvas.height = out.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Canvas 2D context unavailable");
    }
    ctx.drawImage(source, 0, 0, out.width, out.height);
    const { blob, dataUrl } = await canvasToJpeg(canvas, quality);
    return { blob, dataUrl, width: out.width, height: out.height };
  } catch (err) {
    if (file.size > 0 && file.size <= MAX_DIRECT_UPLOAD_BYTES) {
      const dataUrl = await readBlobAsDataUrl(file);
      return { blob: file, dataUrl, width: 0, height: 0 };
    }
    throw err;
  } finally {
    bitmap?.close();
  }
}

export function stopMediaStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-stopped tracks
    }
  }
}
