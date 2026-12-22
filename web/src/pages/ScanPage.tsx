import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Camera,
  ChevronRight,
  Upload,
} from "lucide-react";
import {
  confirmArtworkScan,
  scanArtwork,
  type ScanMatch,
  type ScanResponse,
} from "../api";
import {
  DEFAULT_MAX_DIGITAL_ZOOM,
  MIN_CAMERA_ZOOM,
  SOFT_CROP_WARNING_PX,
  captureGuideCropFromVideo,
  clampZoom,
  computeMarginRatioForZoom,
  estimateRawGuideCropSize,
  formatZoomLabel,
  isLikelyInAppBrowser,
  resizeImageFileToJpeg,
  stopMediaStream,
} from "../lib/camera";
import { track } from "../lib/analytics";
import { useSiteConfig } from "../siteConfig";
import { capitalised, pluralNoun, singularNoun } from "../labelCopy";
import type { RouteState } from "../lib/router";

interface ScanPageProps {
  onNavigate: (
    to: string,
    options?: { replace?: boolean; state?: RouteState },
  ) => void;
}

type ScanMode = "camera" | "fallback" | "matching" | "sheet";

const CAMERA_ACQUIRE_TIMEOUT_MS = 6000;

const IN_APP_BROWSER_HINT =
  " If you opened this from a QR scanner or social app, tap ⋯ / Share → Open in Safari or Chrome.";

function isConstraintError(err: unknown): boolean {
  const name =
    err && typeof err === "object" && "name" in err
      ? String((err as { name?: unknown }).name ?? "")
      : "";
  return (
    name === "OverconstrainedError" || name === "ConstraintNotSatisfiedError"
  );
}

async function getUserMediaWithTimeout(
  constraints: MediaStreamConstraints,
  timeoutMs = CAMERA_ACQUIRE_TIMEOUT_MS,
): Promise<MediaStream> {
  let timedOut = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;

  const streamPromise = navigator.mediaDevices
    .getUserMedia(constraints)
    .then((stream) => {
      if (timedOut) {
        stopMediaStream(stream);
      }
      return stream;
    });

  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(() => {
      timedOut = true;
      reject(new DOMException("Camera startup timed out", "TimeoutError"));
    }, timeoutMs);
  });

  try {
    return await Promise.race([streamPromise, timeoutPromise]);
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

function computeTouchDistance(t1: Touch, t2: Touch): number {
  return Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
}

async function requestRearCameraStream(): Promise<MediaStream> {
  try {
    return await getUserMediaWithTimeout({
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
      audio: false,
    });
  } catch (err) {
    if (!isConstraintError(err)) {
      throw err;
    }
  }

  try {
    return await getUserMediaWithTimeout({
      video: { facingMode: "environment" },
      audio: false,
    });
  } catch (err) {
    if (!isConstraintError(err)) {
      throw err;
    }
  }

  return getUserMediaWithTimeout({ video: true, audio: false });
}

function describeCameraError(err: unknown): {
  reason: string;
  message: string;
} {
  const name =
    err && typeof err === "object" && "name" in err
      ? String((err as { name?: unknown }).name ?? "")
      : "";
  const detail =
    err instanceof Error && err.message ? err.message.trim() : "";
  const inAppHint = isLikelyInAppBrowser() ? IN_APP_BROWSER_HINT : "";

  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
      return {
        reason: "permission",
        message:
          "Camera permission is blocked in this browser. Allow camera access in site settings (icon next to the URL), or use Take Photo / Upload below." +
          inAppHint,
      };
    case "NotFoundError":
    case "DevicesNotFoundError":
      return {
        reason: "not_found",
        message:
          "No camera was found on this device. Use Take Photo / Upload below.",
      };
    case "NotReadableError":
    case "TrackStartError":
      return {
        reason: "in_use",
        message:
          "Camera is in use by another app or unavailable right now. Close other camera apps and try again, or use Take Photo / Upload below.",
      };
    case "OverconstrainedError":
    case "ConstraintNotSatisfiedError":
      return {
        reason: "constraints",
        message:
          "Could not start the rear camera with the requested settings. Use Take Photo / Upload below.",
      };
    case "SecurityError":
      return {
        reason: "security",
        message:
          "Live camera requires a secure (HTTPS) connection. Use Take Photo / Upload below.",
      };
    case "TimeoutError":
      return {
        reason: "timeout",
        message:
          "Live camera took too long to start. Use Take Photo / Upload below." +
          inAppHint,
      };
    default:
      return {
        reason: "unknown",
        message:
          (detail
            ? `Could not start live camera (${detail}). Use Take Photo / Upload below.`
            : "Could not start live camera. Use Take Photo / Upload below.") +
          inAppHint,
      };
  }
}

function toPreloadedFromMatch(match: ScanMatch) {
  return {
    id: match.artworkId,
    slug: match.slug,
    title: match.title,
    story: match.story,
    imageUrl: match.imageUrl,
    thumbUrl: match.thumbUrl,
    externalUrl: match.externalUrl,
    seriesName: match.seriesName ?? null,
    seriesSlug: match.seriesSlug ?? null,
    seriesDescription: match.seriesDescription ?? null,
    medium: match.medium ?? "",
    location: match.location ?? "",
    timelapseUrl: match.timelapseUrl ?? null,
    referencePhotoUrl: match.referencePhotoUrl ?? null,
    referencePhotoCaption: match.referencePhotoCaption ?? "",
  };
}

function formatCandidateMeta(candidate: ScanMatch): string {
  const parts = [candidate.seriesName, candidate.medium]
    .map((v) => v?.trim())
    .filter((v): v is string => Boolean(v));
  if (parts.length > 0) {
    return parts.join(" · ");
  }
  return candidate.teaser?.trim() ?? "";
}

export default function ScanPage({ onNavigate }: ScanPageProps) {
  const { labels, features } = useSiteConfig();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const guideRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const acquireTokenRef = useRef(0);
  const isSubmittingRef = useRef(false);
  const lastCaptureRef = useRef<{ blob: Blob; dataUrl: string } | null>(null);
  const cameraErrorTrackedRef = useRef(false);
  const pinchStartRef = useRef<{ distance: number; zoom: number } | null>(null);
  const didPinchRef = useRef(false);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const trackCameraError = useCallback((reason: string) => {
    if (cameraErrorTrackedRef.current) return;
    cameraErrorTrackedRef.current = true;
    track("camera_error", { reason });
  }, []);

  const [mode, setMode] = useState<ScanMode>("camera");
  const modeRef = useRef<ScanMode>(mode);
  modeRef.current = mode;

  const [cameraReady, setCameraReady] = useState(false);
  const [cameraUnavailable, setCameraUnavailable] = useState(false);
  const [cameraMessage, setCameraMessage] = useState<string | null>(null);
  const [retryingCamera, setRetryingCamera] = useState(false);
  const [retryBlockedHint, setRetryBlockedHint] = useState<string | null>(null);

  const [zoom, setZoom] = useState<number>(MIN_CAMERA_ZOOM);
  const zoomRef = useRef<number>(zoom);
  zoomRef.current = zoom;
  const [isPinching, setIsPinching] = useState(false);
  const [isSoftCrop, setIsSoftCrop] = useState(false);

  const [frozenDataUrl, setFrozenDataUrl] = useState<string | null>(null);
  const [scanResult, setScanResult] = useState<ScanResponse | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [matchingSlow, setMatchingSlow] = useState(false);
  const [isOffline, setIsOffline] = useState<boolean>(
    () => typeof navigator !== "undefined" && navigator.onLine === false,
  );

  useEffect(() => {
    if (mode !== "matching") {
      setMatchingSlow(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setMatchingSlow(true);
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [mode]);

  useEffect(() => {
    const onOffline = () => setIsOffline(true);
    const onOnline = () => setIsOffline(false);
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  const stopStream = useCallback(() => {
    acquireTokenRef.current += 1;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    stopMediaStream(streamRef.current);
    streamRef.current = null;
    setCameraReady(false);
  }, []);

  const setZoomLevel = useCallback((nextZoom: number) => {
    const clamped =
      Math.round(
        clampZoom(nextZoom, MIN_CAMERA_ZOOM, DEFAULT_MAX_DIGITAL_ZOOM) * 100,
      ) / 100;
    if (Math.abs(clamped - zoomRef.current) < 0.005) return;
    zoomRef.current = clamped;
    setZoom(clamped);
  }, []);

  const toggleZoomPreset = useCallback(() => {
    const target =
      zoomRef.current < 1.5
        ? Math.min(2, DEFAULT_MAX_DIGITAL_ZOOM)
        : MIN_CAMERA_ZOOM;
    setZoomLevel(target);
  }, [setZoomLevel]);

  useEffect(() => {
    if (!cameraReady || zoom <= 1.05) {
      setIsSoftCrop(false);
      return;
    }
    const video = videoRef.current;
    const stage = stageRef.current;
    const guide = guideRef.current;
    if (!video || !stage || !guide || !video.videoWidth || !video.videoHeight) {
      setIsSoftCrop(false);
      return;
    }
    const stageRect = stage.getBoundingClientRect();
    const guideRect = guide.getBoundingClientRect();
    if (stageRect.width <= 0 || stageRect.height <= 0) {
      setIsSoftCrop(false);
      return;
    }
    const raw = estimateRawGuideCropSize({
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      stageWidth: stageRect.width,
      stageHeight: stageRect.height,
      guideWidth: guideRect.width,
      guideHeight: guideRect.height,
      digitalZoom: zoom,
    });
    setIsSoftCrop(Math.max(raw.width, raw.height) < SOFT_CROP_WARNING_PX);
  }, [cameraReady, zoom]);

  const acquireCamera = useCallback(
    async (options?: { fromRetry?: boolean }) => {
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== "function"
      ) {
        trackCameraError("unsupported");
        setCameraUnavailable(true);
        setCameraMessage(
          "Live camera is unavailable in this browser. Take or upload a photo instead." +
            (isLikelyInAppBrowser() ? IN_APP_BROWSER_HINT : ""),
        );
        setRetryingCamera(false);
        if (options?.fromRetry) {
          setRetryBlockedHint(
            "This browser does not support live camera access here.",
          );
        }
        modeRef.current = "fallback";
        setMode("fallback");
        return;
      }

      const token = ++acquireTokenRef.current;
      setCameraReady(false);

      try {
        const stream = await requestRearCameraStream();

        const stillActive =
          token === acquireTokenRef.current &&
          document.visibilityState !== "hidden" &&
          (modeRef.current === "camera" || Boolean(options?.fromRetry));

        if (!stillActive) {
          stopMediaStream(stream);
          if (token === acquireTokenRef.current) {
            setRetryingCamera(false);
          }
          return;
        }

        stopMediaStream(streamRef.current);
        streamRef.current = stream;

        modeRef.current = "camera";
        setMode("camera");

        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          try {
            await video.play();
          } catch {
            // Some iOS Safari builds resolve play() only after metadata loads
          }
          if (video.readyState >= 2 && video.videoWidth > 0) {
            setCameraReady(true);
          }
        }

        setCameraUnavailable(false);
        setCameraMessage(null);
        setRetryBlockedHint(null);
        setRetryingCamera(false);
      } catch (err) {
        if (token !== acquireTokenRef.current) {
          setRetryingCamera(false);
          return;
        }
        const { reason, message } = describeCameraError(err);
        trackCameraError(reason);
        setCameraUnavailable(true);
        setCameraMessage(message);
        setRetryingCamera(false);
        if (options?.fromRetry && reason === "permission") {
          setRetryBlockedHint(
            "Still blocked — your browser won’t re-prompt until Camera is allowed in site settings (icon next to the URL) or Android App Permissions.",
          );
        } else if (options?.fromRetry) {
          setRetryBlockedHint(null);
        }
        modeRef.current = "fallback";
        setMode("fallback");
      }
    },
    [trackCameraError],
  );

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        stopStream();
      } else if (
        document.visibilityState === "visible" &&
        modeRef.current === "camera" &&
        !streamRef.current
      ) {
        void acquireCamera();
      }
    };

    const handlePageHide = () => {
      stopStream();
    };

    const handlePageShow = () => {
      if (modeRef.current === "camera" && !streamRef.current) {
        void acquireCamera();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("pageshow", handlePageShow);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("pageshow", handlePageShow);
      stopStream();
    };
  }, [acquireCamera, stopStream]);

  const navigateToMatch = useCallback(
    (
      match: ScanMatch,
      candidates: ScanMatch[],
      scanId?: number | null,
    ) => {
      const rank =
        candidates.findIndex((c) => c.artworkId === match.artworkId) + 1;
      void confirmArtworkScan(match.artworkId, {
        scanId: scanId ?? null,
        rank: rank >= 1 ? rank : undefined,
      }).catch(() => {});
      stopStream();
      onNavigate(`/art/${encodeURIComponent(match.slug)}`, {
        state: {
          trackView: false,
          fromScan: true,
          storySource: "scan",
          scanId: scanId ?? null,
          scanCandidates: candidates.slice(0, 3),
          preloadedArtwork: toPreloadedFromMatch(match),
        },
      });
    },
    [onNavigate, stopStream],
  );

  const submitCapturedImage = useCallback(
    async (blob: Blob, previewDataUrl: string) => {
      lastCaptureRef.current = { blob, dataUrl: previewDataUrl };
      setFrozenDataUrl(previewDataUrl);
      setScanError(null);
      setScanResult(null);
      setCameraReady(false);
      setMode("matching");
      videoRef.current?.pause();

      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        setScanError(
          `You appear to be offline. Reconnect to match this ${labels.itemSingular}.`,
        );
        setMode("sheet");
        isSubmittingRef.current = false;
        return;
      }

      try {
        const result = await scanArtwork(blob);
        if (result.confidence === "high" && result.matches.length > 0) {
          navigateToMatch(result.matches[0], result.matches, result.scanId);
          return;
        }
        setScanResult(result);
        setMode("sheet");
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : `Could not match ${labels.itemSingular}. Please try again.`;
        setScanError(message);
        setMode("sheet");
      } finally {
        isSubmittingRef.current = false;
      }
    },
    [navigateToMatch, labels.itemSingular],
  );

  const handleScanTap = async () => {
    if (isSubmittingRef.current) return;
    const video = videoRef.current;
    const guide = guideRef.current;
    if (!video || !guide || !cameraReady) return;

    isSubmittingRef.current = true;
    try {
      const currentZoom = zoomRef.current;
      const captured = await captureGuideCropFromVideo(video, guide, {
        digitalZoom: currentZoom,
        stageElement: stageRef.current,
        marginRatio: computeMarginRatioForZoom(currentZoom),
      });
      await submitCapturedImage(captured.blob, captured.dataUrl);
    } catch (err) {
      isSubmittingRef.current = false;
      setScanError(
        err instanceof Error ? err.message : "Failed to capture camera frame.",
      );
      setMode("sheet");
    }
  };

  useEffect(() => {
    if (mode !== "camera") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        setZoomLevel(zoomRef.current + 0.25);
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        setZoomLevel(zoomRef.current - 0.25);
      } else if (event.key === "0") {
        event.preventDefault();
        setZoomLevel(MIN_CAMERA_ZOOM);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [mode, setZoomLevel]);

  // Non-passive touch & gesture listeners prevent iOS Safari from hijacking
  // two-finger pinch into browser page zoom.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || mode !== "camera") return;

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        event.preventDefault();
        pinchStartRef.current = {
          distance: computeTouchDistance(event.touches[0], event.touches[1]),
          zoom: zoomRef.current,
        };
        didPinchRef.current = true;
        lastTapRef.current = null;
        setIsPinching(true);
      }
    };

    const onTouchMove = (event: TouchEvent) => {
      const start = pinchStartRef.current;
      if (event.touches.length === 2 && start && start.distance > 0) {
        event.preventDefault();
        const dist = computeTouchDistance(event.touches[0], event.touches[1]);
        setZoomLevel(start.zoom * (dist / start.distance));
      }
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) {
        pinchStartRef.current = null;
        setIsPinching(false);
      }
      if (event.touches.length === 0 && didPinchRef.current) {
        // Clear after current event tick so trailing pointerup won't double-tap.
        window.setTimeout(() => {
          didPinchRef.current = false;
        }, 0);
      }
    };

    const preventGesture = (event: Event) => {
      event.preventDefault();
    };

    stage.addEventListener("touchstart", onTouchStart, { passive: false });
    stage.addEventListener("touchmove", onTouchMove, { passive: false });
    stage.addEventListener("touchend", onTouchEnd);
    stage.addEventListener("touchcancel", onTouchEnd);
    stage.addEventListener("gesturestart", preventGesture, { passive: false });
    stage.addEventListener("gesturechange", preventGesture, { passive: false });

    return () => {
      stage.removeEventListener("touchstart", onTouchStart);
      stage.removeEventListener("touchmove", onTouchMove);
      stage.removeEventListener("touchend", onTouchEnd);
      stage.removeEventListener("touchcancel", onTouchEnd);
      stage.removeEventListener("gesturestart", preventGesture);
      stage.removeEventListener("gesturechange", preventGesture);
    };
  }, [mode, setZoomLevel]);

  const handleStagePointerUp = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (mode !== "camera" || didPinchRef.current) return;
    if ((event.target as HTMLElement | null)?.closest("button")) return;

    const now = Date.now();
    const prev = lastTapRef.current;
    if (
      prev &&
      now - prev.time < 300 &&
      Math.hypot(event.clientX - prev.x, event.clientY - prev.y) < 28
    ) {
      lastTapRef.current = null;
      toggleZoomPreset();
    } else {
      lastTapRef.current = { time: now, x: event.clientX, y: event.clientY };
    }
  };

  const handleStageWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (mode !== "camera" || !cameraReady) return;
    if (event.deltaY === 0) return;
    const step = event.deltaY < 0 ? 0.15 : -0.15;
    setZoomLevel(zoomRef.current + step);
  };

  const handleFileChange = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || isSubmittingRef.current) return;

    track("upload_fallback", { fallback: cameraUnavailable });
    isSubmittingRef.current = true;
    try {
      const captured = await resizeImageFileToJpeg(file);
      await submitCapturedImage(captured.blob, captured.dataUrl);
    } catch (err) {
      isSubmittingRef.current = false;
      setScanError(
        err instanceof Error ? err.message : "Failed to process selected photo.",
      );
      setMode("sheet");
    }
  };

  useEffect(() => {
    if (mode !== "camera") return;
    const video = videoRef.current;
    const stream = streamRef.current;
    const hasLiveTrack =
      stream !== null &&
      stream.getVideoTracks().some((t) => t.readyState === "live");

    if (hasLiveTrack && video) {
      if (video.srcObject !== stream) {
        video.srcObject = stream;
      }
      video.play().catch(() => {
        void acquireCamera();
      });
      if (video.readyState >= 2 && video.videoWidth > 0) {
        setCameraReady(true);
      }
    } else if (!stream && !cameraUnavailable) {
      void acquireCamera();
    } else if (!hasLiveTrack && !cameraUnavailable) {
      stopStream();
      void acquireCamera();
    }
  }, [mode, cameraUnavailable, acquireCamera, stopStream]);

  const handleScanAgain = () => {
    if (isSubmittingRef.current) return;
    track("scan_retry", { method: "scan_again" });
    lastCaptureRef.current = null;
    setFrozenDataUrl(null);
    setScanResult(null);
    setScanError(null);
    setCameraReady(false);

    if (cameraUnavailable) {
      modeRef.current = "fallback";
      setMode("fallback");
      return;
    }

    modeRef.current = "camera";
    setMode("camera");
  };

  const handleRetryCamera = () => {
    if (retryingCamera) return;
    setFrozenDataUrl(null);
    setScanResult(null);
    setScanError(null);
    setCameraReady(false);
    setRetryBlockedHint(null);
    setRetryingCamera(true);
    void acquireCamera({ fromRetry: true });
  };

  const handleRetryPhoto = () => {
    const last = lastCaptureRef.current;
    if (!last || isSubmittingRef.current) return;
    track("scan_retry", { method: "retry_photo" });
    isSubmittingRef.current = true;
    void submitCapturedImage(last.blob, last.dataUrl);
  };

  const handleOpenGallery = () => {
    stopStream();
    onNavigate("/gallery");
  };

  const handleOpenHome = () => {
    stopStream();
    onNavigate("/");
  };

  const candidates = scanResult?.matches.slice(0, 3) ?? [];

  return (
    <main className="scanner-viewport">
      <div className={mode === "matching" || mode === "sheet" ? "scanner-capture-shell" : "scanner-shell"}>
        {mode === "camera" && (
          <header className="scanner-top">
            <button
              type="button"
              className="scanner-nav-btn"
              onClick={handleOpenHome}
            >
              <ArrowLeft size={18} strokeWidth={1.75} aria-hidden="true" />
              <span>Home</span>
            </button>
            <span className="scanner-status">
              <span className="scanner-status-dot" aria-hidden="true" />
              <span>{cameraReady ? "Slow wifi · Ready" : "Starting…"}</span>
            </span>
            {features.gallery ? (
              <button
                type="button"
                className="scanner-nav-btn scanner-nav-browse"
                onClick={handleOpenGallery}
              >
                Browse all
              </button>
            ) : (
              <span aria-hidden="true" />
            )}
          </header>
        )}

        <div
          ref={stageRef}
          className={mode === "camera" ? "scanner-stage" : "is-hidden"}
          onPointerUp={handleStagePointerUp}
          onWheel={handleStageWheel}
        >
          <video
            ref={videoRef}
            className={`scanner-video${isPinching ? " is-zoom-pinching" : ""}`}
            style={
              zoom > 1.001
                ? { transform: `scale(${zoom})` }
                : undefined
            }
            playsInline
            muted
            autoPlay
            onLoadedMetadata={() => {
              const v = videoRef.current;
              if (v && v.videoWidth > 0) {
                setCameraReady(true);
              }
            }}
            onPlaying={() => setCameraReady(true)}
          />

          {mode === "camera" && (
            <>
              <button
                type="button"
                className={`zoom-badge-btn${zoom > 1.01 ? " is-zoomed" : ""}`}
                onClick={toggleZoomPreset}
                aria-label={
                  zoom < 1.5
                    ? `Zoom ${formatZoomLabel(zoom)}. Tap to zoom to ${formatZoomLabel(Math.min(2, DEFAULT_MAX_DIGITAL_ZOOM))}.`
                    : `Zoom ${formatZoomLabel(zoom)}. Tap to reset to ${formatZoomLabel(MIN_CAMERA_ZOOM)}.`
                }
                aria-pressed={zoom > 1.01}
              >
                {formatZoomLabel(zoom)}
              </button>

              <div className="guide-wrapper">
                <div
                  ref={guideRef}
                  className={`framing-guide${isSoftCrop ? " is-soft-crop" : ""}`}
                  aria-hidden="true"
                >
                  <span className="corner tl" />
                  <span className="corner tr" />
                  <span className="corner bl" />
                  <span className="corner br" />
                </div>
                <p className={`guide-label${isSoftCrop ? " is-soft-crop" : ""}`}>
                  {isSoftCrop
                    ? "Step closer for a sharper scan"
                    : `Fit one ${labels.itemSingular} inside the frame`}
                </p>
              </div>
            </>
          )}
        </div>

        {mode === "camera" && (
          <footer className="scanner-footer">
            <p className="scanner-privacy-line">
              {isOffline
                ? `You are offline. Reconnect to scan ${pluralNoun(labels, "artworks")}.`
                : `Your photo is only used to find the ${labels.itemSingular}. It is not saved.`}
            </p>

            <div className="scanner-controls-row">
              <label className="upload-link-label">
                <Upload size={18} strokeWidth={1.75} aria-hidden="true" />
                <span>Upload photo</span>
                <input
                  type="file"
                  accept="image/*"
                  className="sr-only"
                  onChange={handleFileChange}
                />
              </label>

              <button
                type="button"
                aria-label={cameraReady ? "Scan" : "Starting camera…"}
                className="scan-shutter-btn"
                onClick={handleScanTap}
                disabled={!cameraReady}
              >
                <span className="scan-shutter-inner" />
              </button>

              <div className="scanner-steady-col">
                <span className="scanner-steady-label">
                  {cameraReady ? "Hold steady" : "Starting…"}
                </span>
              </div>
            </div>
          </footer>
        )}

        {(mode === "matching" || mode === "sheet") && (
          <>
            <div
              className={`frozen-stage${mode === "matching" ? " is-matching-full" : ""}`}
              aria-live="polite"
            >
              {frozenDataUrl && (
                <img
                  src={frozenDataUrl}
                  alt={`Captured ${labels.itemSingular}`}
                  className={
                    mode === "matching"
                      ? "frozen-preview"
                      : "frozen-preview-cover"
                  }
                />
              )}
              <div className="your-photo-tag">Your photo</div>
              {mode === "matching" && (
                <div className="matching-status-card" role="status">
                  <div className="matching-progress-track" aria-hidden="true">
                    <div className="matching-progress-bar" />
                  </div>
                  <p className="matching-status-title">
                    {matchingSlow ? "Still matching." : "Matching…"}
                  </p>
                  <p className="matching-status-sub">
                    {matchingSlow
                      ? "The hall wifi is slow, hang on."
                      : "Slow wifi may take a few seconds"}
                  </p>
                </div>
              )}
            </div>

            {mode === "sheet" && (
              <section
                className="match-sheet-panel"
                role="dialog"
                aria-modal="true"
                aria-label={`${capitalised(labels.itemSingular)} match candidates`}
              >
                <div className="match-sheet-body">
                  {scanError ? (
                    <div className="match-sheet-header">
                      <h2 className="match-sheet-title">
                        Couldn’t match this photo
                      </h2>
                    </div>
                  ) : candidates.length === 0 ? (
                    <div className="match-sheet-header">
                      <h2 className="match-sheet-title">
                        No matching {singularNoun(labels, "piece")} found
                      </h2>
                    </div>
                  ) : (
                    <div className="match-sheet-header">
                      <h2 className="match-sheet-title">
                        {scanResult?.confidence === "low"
                          ? `Couldn’t recognise this ${singularNoun(labels, "print")}`
                          : "Is it one of these?"}
                      </h2>
                    </div>
                  )}

                  {scanError && <p className="sheet-subtitle">{scanError}</p>}

                  {!scanError &&
                    candidates.length > 0 &&
                    scanResult?.confidence === "low" && (
                      <p className="sheet-subtitle">
                        These are only the closest {labels.itemPlural} in the
                        catalogue. If yours isn’t here, scan again closer.
                      </p>
                    )}

                  {!scanError && candidates.length === 0 && (
                    <p className="sheet-subtitle">
                      {features.gallery
                        ? `Try centering one ${singularNoun(labels, "print")} inside the frame or browse all ${labels.itemPlural}.`
                        : `Try centering one ${singularNoun(labels, "print")} inside the frame.`}
                    </p>
                  )}

                  {!scanError && candidates.length > 0 && (
                    <div className="runners-list">
                      {candidates.map((candidate) => {
                        const meta = formatCandidateMeta(candidate);
                        return (
                          <button
                            key={candidate.artworkId}
                            type="button"
                            className="runner-card"
                            onClick={() => navigateToMatch(candidate, candidates, scanResult?.scanId)}
                          >
                            {candidate.thumbUrl && (
                              <img
                                src={candidate.thumbUrl}
                                alt={candidate.title}
                                className="runner-thumb"
                              />
                            )}
                            <span className="runner-info">
                              <span className="runner-title">
                                {candidate.title}
                              </span>
                              {meta && (
                                <span className="runner-meta">{meta}</span>
                              )}
                            </span>
                            <ChevronRight
                              size={22}
                              strokeWidth={1.75}
                              className="runner-chevron"
                              aria-hidden="true"
                            />
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                <footer className="match-sheet-actions">
                  {scanError && lastCaptureRef.current ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={handleRetryPhoto}
                      >
                        Retry this photo
                      </button>
                      <label className="btn btn-secondary">
                        <Upload size={18} strokeWidth={1.75} aria-hidden="true" />
                        <span>Upload photo</span>
                        <input
                          type="file"
                          accept="image/*"
                          className="sr-only"
                          onChange={handleFileChange}
                        />
                      </label>
                      {features.gallery && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={handleOpenGallery}
                        >
                          Browse all
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={handleScanAgain}
                      >
                        <Camera
                          size={18}
                          strokeWidth={1.75}
                          aria-hidden="true"
                        />
                        Scan again
                      </button>
                      {features.gallery && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={handleOpenGallery}
                        >
                          Browse all
                        </button>
                      )}
                    </>
                  )}
                </footer>
              </section>
            )}
          </>
        )}

        {mode === "fallback" && (
          <div className="fallback-screen">
            <div className="fallback-header">
              <button
                type="button"
                className="scanner-nav-btn"
                onClick={handleOpenHome}
              >
                <ArrowLeft size={18} strokeWidth={1.75} aria-hidden="true" />
                <span>Home</span>
              </button>
              {features.gallery ? (
                <button
                  type="button"
                  className="scanner-nav-btn scanner-nav-browse"
                  onClick={handleOpenGallery}
                >
                  Browse all
                </button>
              ) : (
                <span aria-hidden="true" />
              )}
            </div>

            <h1>{labels.scanCta}</h1>

            <div className="fallback-card">
              <p className="fallback-text">
                {cameraMessage ??
                  `Take a clear photo of one ${labels.itemSingular} to read its story.`}
              </p>

              <label className="btn fallback-upload-btn btn-block">
                <Camera size={18} strokeWidth={1.75} aria-hidden="true" />
                Take Photo
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="sr-only"
                  onChange={handleFileChange}
                />
              </label>

              <label className="btn fallback-retry-btn btn-block">
                <Upload size={18} strokeWidth={1.75} aria-hidden="true" />
                Choose from Library
                <input
                  type="file"
                  accept="image/*"
                  className="sr-only"
                  onChange={handleFileChange}
                />
              </label>

              <button
                type="button"
                className="btn fallback-retry-btn btn-block"
                onClick={handleRetryCamera}
                disabled={retryingCamera}
              >
                {retryingCamera ? "Checking camera…" : "Try live camera"}
              </button>

              {retryBlockedHint && (
                <p className="fallback-hint" role="status">
                  {retryBlockedHint}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
