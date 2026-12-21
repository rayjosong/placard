import { useCallback, useEffect, useRef, useState } from "react";
import {
  Maximize2,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  X,
} from "lucide-react";

export function formatTimelapseTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return "0:00";
  }
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export interface TimelapseTheaterProps {
  src: string;
  poster?: string | null;
  title: string;
  chapterFolio: string;
  initialTime?: number;
  nextChapter?: { label: string; folio: string } | null;
  onTrackPlay: () => void;
  onClose: (resumeTime: number) => void;
  onAdvanceNext?: () => void;
}

const SPEED_OPTIONS = [1, 1.5, 2] as const;

export default function TimelapseTheater({
  src,
  poster,
  title,
  chapterFolio,
  initialTime = 0,
  nextChapter = null,
  onTrackPlay,
  onClose,
  onAdvanceNext,
}: TimelapseTheaterProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const didSeekInitialRef = useRef(false);
  const currentTimeRef = useRef(initialTime > 1 ? initialTime : 0);
  const endedRef = useRef(false);
  const didDragRef = useRef(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    dy: number;
  } | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<(typeof SPEED_OPTIONS)[number]>(1);
  const [isLoop, setIsLoop] = useState(false);
  const [currentTime, setCurrentTime] = useState(
    initialTime > 1 ? initialTime : 0,
  );
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [isBuffering, setIsBuffering] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [isEnded, setIsEnded] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [dragY, setDragY] = useState(0);

  const handleClose = useCallback(() => {
    const video = videoRef.current;
    const t = video ? video.currentTime : currentTimeRef.current;
    const ended = video ? video.ended || endedRef.current : endedRef.current;
    if (video) {
      try {
        video.pause();
      } catch {
        // Ignore pause errors on unmounted or stubbed video elements
      }
    }
    const nextResume = t > 1 && !ended ? t : 0;
    onClose(nextResume);
  }, [onClose]);

  useEffect(() => {
    closeBtnRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [handleClose]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (!document.hidden) return;
      const video = videoRef.current;
      if (!video) return;
      try {
        video.pause();
      } catch {
        // Ignore pause errors
      }
      setIsPlaying(false);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = true;
  }, [retryNonce]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.playbackRate = playbackRate;
  }, [playbackRate, retryNonce]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    try {
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(() => {
          setIsPlaying(false);
        });
      }
    } catch {
      setIsPlaying(false);
    }
  }, [retryNonce]);

  const handleReplay = () => {
    const video = videoRef.current;
    setIsEnded(false);
    endedRef.current = false;
    setCurrentTime(0);
    currentTimeRef.current = 0;
    if (!video) return;
    video.currentTime = 0;
    setIsPlaying(true);
    try {
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(() => setIsPlaying(false));
      }
    } catch {
      setIsPlaying(false);
    }
  };

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video || hasError) return;
    if (isEnded) {
      handleReplay();
      return;
    }
    if (isPlaying) {
      try {
        video.pause();
      } catch {
        // ignore
      }
      setIsPlaying(false);
    } else {
      setIsPlaying(true);
      try {
        const playPromise = video.play();
        if (playPromise && typeof playPromise.catch === "function") {
          playPromise.catch(() => setIsPlaying(false));
        }
      } catch {
        setIsPlaying(false);
      }
    }
  }, [hasError, isEnded, isPlaying]);

  useEffect(() => {
    const onSpaceKey = (e: KeyboardEvent) => {
      if (e.key !== " ") return;
      const target = e.target;
      if (
        target instanceof Element &&
        target.closest("button, input, a, textarea, select")
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      togglePlay();
    };
    window.addEventListener("keydown", onSpaceKey, true);
    return () => window.removeEventListener("keydown", onSpaceKey, true);
  }, [togglePlay]);

  const cycleSpeed = () => {
    const idx = SPEED_OPTIONS.indexOf(playbackRate);
    const next = SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length];
    setPlaybackRate(next);
    if (videoRef.current) {
      videoRef.current.playbackRate = next;
    }
  };

  const toggleLoop = () => {
    setIsLoop((prev) => {
      const next = !prev;
      if (next && isEnded) {
        setIsEnded(false);
        endedRef.current = false;
      }
      return next;
    });
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextTime = Number(e.target.value);
    setCurrentTime(nextTime);
    currentTimeRef.current = nextTime;
    if (isEnded) {
      setIsEnded(false);
      endedRef.current = false;
    }
    if (videoRef.current) {
      videoRef.current.currentTime = nextTime;
    }
  };

  const handleFullscreen = () => {
    const video = videoRef.current as
      | (HTMLVideoElement & { webkitEnterFullscreen?: () => void })
      | null;
    if (!video) return;
    try {
      if (typeof video.requestFullscreen === "function") {
        void video.requestFullscreen().catch(() => {});
      } else if (typeof video.webkitEnterFullscreen === "function") {
        video.webkitEnterFullscreen();
      }
    } catch {
      // Ignore fullscreen failures
    }
  };

  const handleRetry = () => {
    setHasError(false);
    setIsBuffering(true);
    setIsEnded(false);
    endedRef.current = false;
    setRetryNonce((n) => n + 1);
    const video = videoRef.current;
    if (video) {
      try {
        video.load();
      } catch {
        // ignore
      }
    }
  };

  const handleBackdropPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, input, a")) return;
    didDragRef.current = false;
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dy: 0,
    };
  };

  const handleBackdropPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    drag.dy = dy;
    if (dy > 8 && dy > Math.abs(dx)) {
      didDragRef.current = true;
      setDragY(Math.min(220, dy));
    }
  };

  const handleBackdropPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dy = e.clientY - drag.startY;
    dragRef.current = null;
    setDragY(0);
    if (dy > 80) {
      handleClose();
    }
  };

  const progressPct =
    duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;
  const bufferedPct =
    duration > 0 ? Math.min(100, Math.max(0, (bufferedEnd / duration) * 100)) : 0;

  return (
    <div
      className="theater-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Timelapse: ${title}`}
      onPointerDown={handleBackdropPointerDown}
      onPointerMove={handleBackdropPointerMove}
      onPointerUp={handleBackdropPointerUp}
      onPointerCancel={handleBackdropPointerUp}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.stopPropagation();
        }
      }}
    >
      <div
        className="theater-shell"
        style={
          dragY > 0
            ? { transform: `translateY(${dragY}px)` }
            : undefined
        }
      >
        <header className="theater-top-bar">
          <div className="theater-title-group">
            <span className="mono-meta theater-kicker">
              Timelapse · {chapterFolio}
            </span>
            <h2 className="theater-title">{title}</h2>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="theater-close-btn"
            aria-label="Close timelapse"
            onClick={handleClose}
          >
            <X size={20} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </header>

        <div className="theater-stage">
          <div className="theater-video-frame">
            <video
              key={retryNonce}
              ref={videoRef}
              className="theater-video"
              src={src}
              poster={poster ?? undefined}
              playsInline
              muted
              autoPlay
              preload="auto"
              loop={isLoop}
              onClick={() => {
                if (didDragRef.current) {
                  didDragRef.current = false;
                  return;
                }
                togglePlay();
              }}
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                if (Number.isFinite(v.duration) && v.duration > 0) {
                  setDuration(v.duration);
                }
                if (!didSeekInitialRef.current && initialTime > 1) {
                  didSeekInitialRef.current = true;
                  const target =
                    Number.isFinite(v.duration) && v.duration > 0
                      ? Math.min(initialTime, Math.max(0, v.duration - 0.1))
                      : initialTime;
                  v.currentTime = target;
                  setCurrentTime(target);
                  currentTimeRef.current = target;
                }
              }}
              onDurationChange={(e) => {
                const v = e.currentTarget;
                if (Number.isFinite(v.duration) && v.duration > 0) {
                  setDuration(v.duration);
                }
              }}
              onLoadedData={() => {
                setIsBuffering(false);
                setHasError(false);
              }}
              onCanPlay={() => {
                setIsBuffering(false);
                setHasError(false);
              }}
              onCanPlayThrough={() => {
                setIsBuffering(false);
              }}
              onWaiting={() => {
                setIsBuffering(true);
              }}
              onPlaying={() => {
                setIsBuffering(false);
                setIsPlaying(true);
                setIsEnded(false);
                endedRef.current = false;
              }}
              onPlay={() => {
                setIsPlaying(true);
                setIsEnded(false);
                endedRef.current = false;
                onTrackPlay();
              }}
              onPause={() => {
                setIsPlaying(false);
              }}
              onTimeUpdate={(e) => {
                const v = e.currentTarget;
                const t = v.currentTime || 0;
                setCurrentTime(t);
                currentTimeRef.current = t;
                if (v.buffered && v.buffered.length > 0) {
                  setBufferedEnd(v.buffered.end(v.buffered.length - 1));
                }
              }}
              onProgress={(e) => {
                const v = e.currentTarget;
                if (v.buffered && v.buffered.length > 0) {
                  setBufferedEnd(v.buffered.end(v.buffered.length - 1));
                }
              }}
              onEnded={() => {
                setIsPlaying(false);
                if (!isLoop) {
                  setIsEnded(true);
                  endedRef.current = true;
                }
              }}
              onError={() => {
                setIsBuffering(false);
                setIsPlaying(false);
                setHasError(true);
              }}
            />

            {isBuffering && !hasError && !isEnded && (
              <div className="theater-status-overlay" role="status">
                <span className="theater-spinner" aria-hidden="true" />
                <span className="mono-meta">Loading timelapse…</span>
              </div>
            )}

            {hasError && (
              <div className="theater-error-overlay" role="alert">
                <p className="theater-error-text">Could not load timelapse</p>
                <button
                  type="button"
                  className="btn theater-retry-btn"
                  onClick={handleRetry}
                >
                  <RotateCcw size={16} strokeWidth={1.75} aria-hidden="true" />
                  Retry
                </button>
              </div>
            )}

            {!isPlaying && !isBuffering && !hasError && !isEnded && (
              <div className="theater-paused-overlay" aria-hidden="true">
                <span className="theater-paused-badge">
                  <Play size={26} strokeWidth={1.75} fill="currentColor" />
                </span>
              </div>
            )}

            {isEnded && !isLoop && !hasError && (
              <div className="theater-ended-overlay">
                <span className="mono-meta theater-ended-kicker">
                  FINAL PIECE
                </span>
                <button
                  type="button"
                  className="btn theater-replay-btn"
                  onClick={handleReplay}
                >
                  <RotateCcw size={16} strokeWidth={1.75} aria-hidden="true" />
                  Replay timelapse
                </button>
              </div>
            )}
          </div>
        </div>

        <footer className="theater-bottom">
          {isEnded && !isLoop && nextChapter && onAdvanceNext && (
            <button
              type="button"
              className="btn theater-next-btn"
              onClick={() => {
                if (videoRef.current) {
                  try {
                    videoRef.current.pause();
                  } catch {
                    // ignore
                  }
                }
                onAdvanceNext();
              }}
            >
              <span className="theater-next-folio mono-meta">
                {nextChapter.folio}
              </span>
              <span>Next: {nextChapter.label} →</span>
            </button>
          )}

          <div className="theater-dock">
            <div className="theater-scrubber-wrap">
              <div className="theater-scrubber-track" aria-hidden="true">
                <div
                  className="theater-scrubber-buffered"
                  style={{ width: `${bufferedPct}%` }}
                />
                <div
                  className="theater-scrubber-fill"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              <input
                type="range"
                className="theater-scrubber-input"
                aria-label="Seek timelapse"
                min={0}
                max={duration > 0 ? duration : 100}
                step={0.1}
                value={duration > 0 ? Math.min(currentTime, duration) : 0}
                disabled={duration <= 0 || hasError}
                onChange={handleSeek}
              />
            </div>

            <div className="theater-controls-row">
              <div className="theater-controls-left">
                <button
                  type="button"
                  className="theater-play-btn"
                  aria-label={isPlaying ? "Pause timelapse" : "Play timelapse"}
                  onClick={togglePlay}
                >
                  {isPlaying ? (
                    <Pause size={18} strokeWidth={2} fill="currentColor" aria-hidden="true" />
                  ) : (
                    <Play size={18} strokeWidth={2} fill="currentColor" aria-hidden="true" />
                  )}
                </button>
                <span className="mono-meta theater-timecode" aria-live="off">
                  <span className="theater-timecode-current">
                    {formatTimelapseTime(currentTime)}
                  </span>
                  <span className="theater-timecode-sep" aria-hidden="true">
                    /
                  </span>
                  <span className="theater-timecode-total">
                    {duration > 0 ? formatTimelapseTime(duration) : "--:--"}
                  </span>
                </span>
              </div>

              <div className="theater-controls-right">
                <button
                  type="button"
                  className={`theater-pill-btn mono-meta${playbackRate !== 1 ? " is-active" : ""}`}
                  aria-label={`Playback speed ${playbackRate}x`}
                  onClick={cycleSpeed}
                >
                  {playbackRate}×
                </button>
                <button
                  type="button"
                  className={`theater-icon-btn${isLoop ? " is-active" : ""}`}
                  aria-label="Toggle loop"
                  aria-pressed={isLoop}
                  onClick={toggleLoop}
                >
                  <Repeat size={16} strokeWidth={1.75} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="theater-icon-btn"
                  aria-label="Fullscreen"
                  onClick={handleFullscreen}
                >
                  <Maximize2 size={16} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}
