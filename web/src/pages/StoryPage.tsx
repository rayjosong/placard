import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Camera,
  ChevronRight,
  Home,
  LayoutGrid,
  Maximize2,
  Play,
  Share2,
  X,
} from "lucide-react";
import {
  confirmArtworkScan,
  getArtworkBySlug,
  type ArtworkDetail,
  type ScanMatch,
} from "../api";
import TimelapseTheater, {
  formatTimelapseTime,
} from "../components/TimelapseTheater";
import { track } from "../lib/analytics";
import { useSiteConfig } from "../siteConfig";
import { capitalised, singularNoun } from "../labelCopy";
import type { PreloadedArtwork, RouteState } from "../lib/router";

interface StoryPageProps {
  slug: string;
  preloaded?: PreloadedArtwork;
  trackView?: boolean;
  fromScan?: boolean;
  scanCandidates?: ScanMatch[];
  storySource?: "scan" | "gallery" | "home" | "direct";
  scanId?: number | null;
  onNavigate: (
    to: string,
    options?: { replace?: boolean; state?: RouteState },
  ) => void;
}

interface FlipState {
  dir: "next" | "prev";
  /** "drag": finger is driving the leaf. "settle": released and animating. */
  phase: "drag" | "settle";
  /** The sheet that hinges on the spine. */
  leaf: number;
  /** The sheet revealed beneath it. */
  under: number;
}

/** Slow lift off the page, fast sweep over the spine, soft landing. */
const easeInOutFlip = (t: number) =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
/** Release keeps the speed of the finger and decelerates. */
const easeOutFlip = (t: number) => 1 - Math.pow(1 - t, 3);
const clamp = (v: number, min: number, max: number) =>
  Math.min(max, Math.max(min, v));

const SPREAD_MEDIA_QUERY = "(min-width: 800px) and (min-height: 460px)";

function matchesSpread(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(SPREAD_MEDIA_QUERY).matches
  );
}

interface DeckChapter {
  key: string;
  id:
    | "art"
    | "series"
    | "timelapse"
    | "reference"
    | "story"
    | "how_to_use"
    | "outro";
  label: string;
  paragraphs?: string[];
}

function getSafeExternalUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, window.location.origin);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function getSafeTimelapseUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (/^\/media\/[a-zA-Z0-9._-]+$/.test(trimmed)) {
    return trimmed;
  }
  return getSafeExternalUrl(trimmed);
}

function splitParagraphs(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  return trimmed
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function renderParagraphList(paragraphs: string[], emptyFallback: string) {
  if (paragraphs.length === 0) {
    return <p className="muted-text">{emptyFallback}</p>;
  }

  return paragraphs.map((paragraph, pIdx) => {
    const lines = paragraph.split(/\r?\n/);
    return (
      <p key={pIdx}>
        {lines.map((line, lIdx) => (
          <Fragment key={lIdx}>
            {lIdx > 0 && <br />}
            {line}
          </Fragment>
        ))}
      </p>
    );
  });
}

function buildInitialArtwork(
  slug: string,
  preloaded?: PreloadedArtwork,
): ArtworkDetail | null {
  if (!preloaded || preloaded.slug !== slug) return null;
  return {
    id: preloaded.id,
    slug: preloaded.slug,
    title: preloaded.title,
    story: preloaded.story ?? "",
    imageUrl: preloaded.imageUrl,
    thumbUrl: preloaded.thumbUrl,
    externalUrl: preloaded.externalUrl,
    series: preloaded.seriesName
      ? {
          id: "",
          slug: preloaded.seriesSlug ?? "",
          name: preloaded.seriesName,
          description: preloaded.seriesDescription ?? "",
        }
      : null,
    medium: preloaded.medium ?? "",
    location: preloaded.location ?? "",
    timelapseUrl: preloaded.timelapseUrl ?? null,
    referencePhotoUrl: preloaded.referencePhotoUrl ?? null,
    referencePhotoCaption: preloaded.referencePhotoCaption ?? "",
    viewCount: 0,
    scanCount: 0,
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

export default function StoryPage({
  slug,
  preloaded,
  trackView = true,
  fromScan = false,
  scanCandidates = [],
  storySource,
  scanId = null,
  onNavigate,
}: StoryPageProps) {
  const { identity, labels, features } = useSiteConfig();
  // Latest labels for async error copy, without retriggering the
  // artwork fetch (and deck reset) when config swaps in after mount.
  const labelsRef = useRef(labels);
  labelsRef.current = labels;
  const [artwork, setArtwork] = useState<ArtworkDetail | null>(() =>
    buildInitialArtwork(slug, preloaded),
  );
  const [loading, setLoading] = useState(!buildInitialArtwork(slug, preloaded));
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [showAlternatives, setShowAlternatives] = useState(false);
  const [shareNote, setShareNote] = useState<string | null>(null);
  const [videoUnlocked, setVideoUnlocked] = useState(false);
  const [theaterOpen, setTheaterOpen] = useState(false);
  const [videoDuration, setVideoDuration] = useState<number | null>(null);
  const [videoAspectRatio, setVideoAspectRatio] = useState<number | null>(null);
  const [resumeTime, setResumeTime] = useState(0);
  const [flip, setFlip] = useState<FlipState | null>(null);
  const [isSpread, setIsSpread] = useState(matchesSpread);

  const deckRef = useRef<HTMLDivElement | null>(null);
  const timelapsePosterRef = useRef<HTMLDivElement | null>(null);
  const suppressPosterClickRef = useRef(false);
  const trackedSlugRef = useRef<string | null>(null);
  const storyViewTrackedRef = useRef<string | null>(null);
  const deepestChapterRef = useRef(0);
  const storyStartRef = useRef<number>(Date.now());
  const dwellSentRef = useRef(false);
  const timelapseTrackedRef = useRef(false);
  const flipRef = useRef<FlipState | null>(null);
  const qRef = useRef(0);
  const yNormRef = useRef(0.68);
  const rafRef = useRef<number | null>(null);
  const settleRef = useRef<{ target: 0 | 1; done: () => void } | null>(null);
  const activeRef = useRef(0);
  const isSpreadRef = useRef(isSpread);
  const gestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    localStartX: number;
    startTime: number;
    canScrollY: boolean;
    lock: "horizontal" | "vertical" | null;
    dx: number;
    dy: number;
    maxDist: number;
    pull: number;
    startedOnTimelapse: boolean;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const shouldTrack = trackView && trackedSlugRef.current !== slug;
    if (shouldTrack) {
      trackedSlugRef.current = slug;
    }

    const matchedPreload = buildInitialArtwork(slug, preloaded);
    if (matchedPreload) {
      setArtwork(matchedPreload);
      setLoading(false);
    } else {
      setArtwork((prev) => (prev && prev.slug === slug ? prev : null));
      setLoading(true);
    }
    setError(null);
    setActiveIndex(0);
    setShowAlternatives(false);
    setShareNote(null);
    setVideoUnlocked(false);
    setTheaterOpen(false);
    setVideoDuration(null);
    setVideoAspectRatio(null);
    setResumeTime(0);
    activeRef.current = 0;
    cancelFlipRef.current();

    getArtworkBySlug(slug, { track: shouldTrack })
      .then((res) => {
        if (cancelled) return;
        setArtwork(res.artwork);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        if (!matchedPreload) {
          setError(
            err instanceof Error
              ? err.message
              : `Could not load ${labelsRef.current.itemSingular}.`,
          );
        }
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [slug, preloaded, trackView]);

  const resolvedSource =
    storySource ?? (fromScan ? "scan" : "direct");

  useEffect(() => {
    if (storyViewTrackedRef.current === slug) return;
    storyViewTrackedRef.current = slug;
    deepestChapterRef.current = 0;
    storyStartRef.current = Date.now();
    dwellSentRef.current = false;
    timelapseTrackedRef.current = false;
    track(
      "story_view",
      { source: resolvedSource, slug },
      { artworkId: preloaded?.id ?? null, scanId },
    );
    // One story_view per slug mount; source is fixed at navigation time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);

  useEffect(() => {
    const sendDwell = () => {
      if (dwellSentRef.current) return;
      dwellSentRef.current = true;
      track(
        "story_dwell",
        {
          source: resolvedSource,
          slug,
          dwellMs: Date.now() - storyStartRef.current,
          chapterIndex: deepestChapterRef.current,
        },
        { artworkId: preloaded?.id ?? null, scanId },
      );
    };
    window.addEventListener("pagehide", sendDwell);
    return () => {
      window.removeEventListener("pagehide", sendDwell);
      sendDwell();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);

  const seriesDescription = artwork?.series?.description?.trim() ?? "";
  const safeTimelapseUrl = getSafeTimelapseUrl(artwork?.timelapseUrl);
  const safeReferencePhotoUrl = getSafeTimelapseUrl(artwork?.referencePhotoUrl);
  const referencePhotoCaption = artwork?.referencePhotoCaption?.trim() ?? "";
  const storyText = artwork?.story ?? "";

  const chapters = useMemo<DeckChapter[]>(() => {
    const list: DeckChapter[] = [{ key: "art", id: "art", label: "Cover" }];
    if (seriesDescription) {
      list.push({
        key: "series",
        id: "series",
        label: labels.seriesLabel,
      });
    }
    if (safeTimelapseUrl) {
      list.push({
        key: "timelapse",
        id: "timelapse",
        label: "Timelapse",
      });
    }
    if (safeReferencePhotoUrl) {
      list.push({
        key: "reference",
        id: "reference",
        label: "Reference photo",
      });
    }

    const storyParagraphs = splitParagraphs(storyText);
    if (storyParagraphs.length > 0) {
      list.push({
        key: "story",
        id: "story",
        label: labels.storyLabel,
        paragraphs: storyParagraphs,
      });
    }

    const howToUseParagraphs = splitParagraphs(identity.howToUse);
    if (howToUseParagraphs.length > 0) {
      list.push({
        key: "how_to_use",
        id: "how_to_use",
        label: "How to use this",
        paragraphs: howToUseParagraphs,
      });
    }

    list.push({ key: "outro", id: "outro", label: "Notes" });
    return list;
  }, [
    seriesDescription,
    safeTimelapseUrl,
    safeReferencePhotoUrl,
    storyText,
    identity.howToUse,
    labels.seriesLabel,
    labels.storyLabel,
  ]);

  const timelapseIndex = chapters.findIndex((c) => c.id === "timelapse");

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mql = window.matchMedia(SPREAD_MEDIA_QUERY);
    const onChange = (e: MediaQueryListEvent) => {
      setIsSpread(e.matches);
      cancelFlipRef.current();
      if (e.matches) {
        setActiveIndex((prev) => prev - (prev % 2));
      }
    };
    setIsSpread(mql.matches);
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, []);

  const step = isSpread ? 2 : 1;
  const maxStartIndex = isSpread
    ? Math.max(0, chapters.length - 1 - ((chapters.length - 1) % 2))
    : Math.max(0, chapters.length - 1);
  const leftIndex = isSpread
    ? Math.min(maxStartIndex, activeIndex - (activeIndex % 2))
    : activeIndex;
  const rightIndex =
    isSpread && leftIndex + 1 < chapters.length ? leftIndex + 1 : null;
  const visibleEndIndex = rightIndex ?? leftIndex;
  const isLastView = visibleEndIndex >= chapters.length - 1;
  const isSlideVisible = (idx: number) =>
    idx === leftIndex || (rightIndex !== null && idx === rightIndex);

  useEffect(() => {
    const unlockDist = isSpread ? 2 : 1;
    if (
      timelapseIndex >= 0 &&
      Math.abs(leftIndex - timelapseIndex) <= unlockDist
    ) {
      setVideoUnlocked(true);
    }
  }, [leftIndex, timelapseIndex, isSpread]);

  useEffect(() => {
    if (!videoUnlocked || !safeTimelapseUrl) return;
    const nav =
      typeof navigator !== "undefined"
        ? (navigator as Navigator & { connection?: { saveData?: boolean } })
        : undefined;
    if (nav?.connection?.saveData) return;

    let active = true;
    const probe = document.createElement("video");
    probe.preload = "metadata";
    probe.muted = true;
    probe.playsInline = true;

    const onLoadedMetadata = () => {
      if (!active) return;
      if (Number.isFinite(probe.duration) && probe.duration > 0) {
        setVideoDuration(probe.duration);
      }
      if (probe.videoWidth > 0 && probe.videoHeight > 0) {
        setVideoAspectRatio(
          clamp(probe.videoWidth / probe.videoHeight, 3 / 4, 16 / 9),
        );
      }
    };

    probe.addEventListener("loadedmetadata", onLoadedMetadata);
    probe.src = safeTimelapseUrl;

    return () => {
      active = false;
      probe.removeEventListener("loadedmetadata", onLoadedMetadata);
      probe.removeAttribute("src");
    };
  }, [videoUnlocked, safeTimelapseUrl]);

  useEffect(() => {
    if (!theaterOpen) return;
    if (timelapseIndex < 0 || !isSlideVisible(timelapseIndex)) {
      setTheaterOpen(false);
    }
  }, [theaterOpen, timelapseIndex, leftIndex, rightIndex]);

  useEffect(() => {
    if (visibleEndIndex <= deepestChapterRef.current) return;
    deepestChapterRef.current = visibleEndIndex;
    const chapter = chapters[visibleEndIndex];
    if (!chapter) return;
    track(
      "story_chapter_reached",
      {
        slug,
        chapter: chapter.id,
        chapterIndex: visibleEndIndex,
        chapterCount: chapters.length,
      },
      { artworkId: artwork?.id ?? preloaded?.id ?? null, scanId },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleEndIndex, chapters.length]);

  useEffect(() => {
    if (activeIndex > maxStartIndex) {
      setActiveIndex(maxStartIndex);
    }
  }, [activeIndex, maxStartIndex]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  activeRef.current = leftIndex;
  isSpreadRef.current = isSpread;

  /** Push the flip progress (0 = flat, 1 = turned away) and grab height into CSS variables. */
  const applyQ = (q: number, yNorm = yNormRef.current) => {
    qRef.current = q;
    yNormRef.current = yNorm;
    const deck = deckRef.current;
    if (!deck) return;
    const st = deck.style;

    if (isSpreadRef.current) {
      const clampedQ = clamp(q, 0, 1);
      const frontDeg = -180 * clampedQ;
      const backDeg = 180 * (1 - clampedQ);
      const showFront = clampedQ <= 0.5;
      const frontShade = 0.22 * clamp(clampedQ * 2, 0, 1);
      const backShade = 0.22 * clamp((1 - clampedQ) * 2, 0, 1);
      const underRightDim = 0.18 * clamp(1 - clampedQ * 2, 0, 1);
      const underLeftDim = 0.18 * clamp((clampedQ - 0.5) * 2, 0, 1);
      st.setProperty("--spread-q", clampedQ.toFixed(4));
      st.setProperty("--spread-front-deg", `${frontDeg.toFixed(2)}deg`);
      st.setProperty("--spread-back-deg", `${backDeg.toFixed(2)}deg`);
      st.setProperty("--spread-front-o", showFront ? "1" : "0");
      st.setProperty("--spread-back-o", showFront ? "0" : "1");
      st.setProperty("--spread-front-shade", frontShade.toFixed(3));
      st.setProperty("--spread-back-shade", backShade.toFixed(3));
      st.setProperty("--spread-under-right-dim", underRightDim.toFixed(3));
      st.setProperty("--spread-under-left-dim", underLeftDim.toFixed(3));
      st.setProperty("--flip-open", clampedQ.toFixed(4));
      return;
    }

    const width = deck.clientWidth || 390;
    const height = deck.clientHeight || 640;
    const baseX = width * (1 - q);
    const skew = clamp((0.5 - yNorm) * 2, -1, 1);
    const sinQ = Math.sin(Math.PI * q);
    const deltaX = width * 0.24 * skew * sinQ;
    const topX = baseX - deltaX;
    const bottomX = baseX + deltaX;
    const dxFold = topX - bottomX;
    const curlLen = Math.hypot(dxFold, height);
    const foldRot = (Math.atan2(dxFold, height) * 180) / Math.PI;
    const curlW = Math.min(72, width * 0.19) * Math.pow(sinQ, 0.75);
    st.setProperty("--fold-top-x", `${topX.toFixed(1)}px`);
    st.setProperty("--fold-bottom-x", `${bottomX.toFixed(1)}px`);
    st.setProperty("--fold-rot", `${foldRot.toFixed(3)}deg`);
    st.setProperty("--curl-len", `${curlLen.toFixed(1)}px`);
    st.setProperty("--curl-w", `${curlW.toFixed(1)}px`);
    st.setProperty("--curl-o", clamp(curlW / 8, 0, 1).toFixed(3));
    st.setProperty("--cast-w", `${(28 + 90 * sinQ).toFixed(1)}px`);
    st.setProperty("--cast-a", (0.28 * sinQ).toFixed(3));
    st.setProperty("--under-dim", (0.14 * (1 - q)).toFixed(3));
    st.setProperty("--leaf-shade", (0.12 * sinQ).toFixed(3));
    st.setProperty("--flip-open", q.toFixed(4));
  };

  const stopRaf = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  };

  /** Jump any in-flight settle animation straight to its end. */
  const finishFlipNow = () => {
    stopRaf();
    const pending = settleRef.current;
    if (pending) {
      applyQ(pending.target);
      pending.done();
    } else if (flipRef.current) {
      // Abandoned mid-drag: snap back, nothing committed.
      flipRef.current = null;
      setFlip(null);
    }
  };

  const cancelFlip = () => {
    stopRaf();
    settleRef.current = null;
    flipRef.current = null;
    setFlip(null);
  };
  const cancelFlipRef = useRef(cancelFlip);
  cancelFlipRef.current = cancelFlip;

  const reducedMotion = () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /** Animate the active flip to `target`, committing the page change if it completes the turn. */
  const settleFlip = (target: 0 | 1, ease: "release" | "tap") => {
    const current = flipRef.current;
    if (!current) return;
    const from = qRef.current;
    const distance = Math.abs(target - from);
    const commits =
      (current.dir === "next" && target === 1) ||
      (current.dir === "prev" && target === 0);
    const duration = reducedMotion()
      ? 120
      : ease === "tap"
        ? 280 + 420 * distance
        : 160 + 320 * distance;
    const curve = ease === "tap" ? easeInOutFlip : easeOutFlip;

    const settling: FlipState = { ...current, phase: "settle" };
    flipRef.current = settling;
    setFlip(settling);

    if (commits) {
      const dest = current.dir === "next" ? current.under : current.leaf;
      activeRef.current = dest;
      setActiveIndex(dest);
    }

    const done = () => {
      stopRaf();
      settleRef.current = null;
      flipRef.current = null;
      setFlip(null);
    };
    settleRef.current = { target, done };

    if (distance < 0.001) {
      applyQ(target);
      done();
      return;
    }

    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      applyQ(from + (target - from) * curve(t));
      if (t < 1) {
        rafRef.current = requestAnimationFrame(step);
      } else {
        applyQ(target);
        done();
      }
    };
    rafRef.current = requestAnimationFrame(step);
  };

  const openFlip = (dir: "next" | "prev", from: number, to: number) => {
    const next: FlipState = {
      dir,
      phase: "drag",
      leaf: dir === "next" ? from : to,
      under: dir === "next" ? to : from,
    };
    flipRef.current = next;
    setFlip(next);
  };

  const goToSlide = (index: number, originY = 0.68) => {
    const clamped = isSpread
      ? Math.max(0, Math.min(maxStartIndex, index - (index % 2)))
      : Math.max(0, Math.min(chapters.length - 1, index));
    finishFlipNow();
    const from = activeRef.current;
    if (clamped === from) return;

    const dir = clamped > from ? "next" : "prev";
    openFlip(dir, from, clamped);
    const startQ = dir === "next" ? 0 : 1;
    applyQ(startQ, clamp(originY, 0, 1));
    settleFlip(dir === "next" ? 1 : 0, "tap");
  };

  const openTimelapseTheater = () => {
    if (!safeTimelapseUrl) return;
    finishFlipNow();
    setTheaterOpen(true);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const target = e.target as HTMLElement | null;
    const interactive = target?.closest(
      "button, a, video, input, select, textarea, [role='button']",
    );
    if (interactive && !interactive.hasAttribute("data-allow-flip")) {
      return;
    }
    suppressPosterClickRef.current = false;
    finishFlipNow();
    const scrollBox = target?.closest(".book-page-inner") as HTMLElement | null;
    const canScrollY = Boolean(
      scrollBox && scrollBox.scrollHeight > scrollBox.clientHeight + 1,
    );
    const rect = deckRef.current?.getBoundingClientRect();
    const width = rect?.width || deckRef.current?.clientWidth || 390;
    const localStartX = rect ? clamp(e.clientX - rect.left, 0, width) : width * 0.5;
    gestureRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      localStartX,
      startTime: Date.now(),
      canScrollY,
      lock: null,
      dx: 0,
      dy: 0,
      maxDist: 0,
      pull: 0,
      startedOnTimelapse: Boolean(
        target?.closest("[data-timelapse-trigger='true']"),
      ),
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== e.pointerId) return;

    const dx = e.clientX - gesture.startX;
    const dy = e.clientY - gesture.startY;
    gesture.dx = dx;
    gesture.dy = dy;
    gesture.maxDist = Math.max(gesture.maxDist, Math.hypot(dx, dy));

    if (gesture.lock === null) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      // On non-scrollable slides (cover, outro, short prose), diagonal drags
      // from a corner should still curl the page rather than locking out.
      const isHorizontal = gesture.canScrollY
        ? Math.abs(dx) > Math.abs(dy) * 1.15
        : Math.abs(dx) >= 6;
      if (isHorizontal) {
        gesture.lock = "horizontal";
        try {
          e.currentTarget.setPointerCapture?.(e.pointerId);
        } catch {
          // Capture is a nicety; the gesture still works without it.
        }
      } else if (gesture.canScrollY) {
        gesture.lock = "vertical";
        return;
      } else {
        return;
      }
    }

    if (gesture.lock !== "horizontal") return;

    const active = activeRef.current;
    const deck = deckRef.current;
    const rect = deck?.getBoundingClientRect();
    const width = rect?.width || deck?.clientWidth || 390;
    const height = rect?.height || deck?.clientHeight || 640;
    const dir = dx < 0 ? "next" : "prev";
    const available =
      dir === "next" ? active < maxStartIndex : active > 0;

    if (!available) {
      if (flipRef.current) {
        flipRef.current = null;
        setFlip(null);
      }
      return;
    }

    // Track where on the page the user is flipping from (both X span and Y corner/edge).
    const rawSpan =
      dir === "next"
        ? Math.max(width * 0.35, gesture.localStartX)
        : Math.max(width * 0.35, width - gesture.localStartX);
    const span = isSpread ? Math.min(width * 0.55, rawSpan) : rawSpan;
    const pull = clamp(Math.abs(dx) / span, 0, 1);
    gesture.pull = pull;

    const yNorm = rect
      ? clamp((e.clientY - rect.top) / height, 0, 1)
      : yNormRef.current;

    if (!flipRef.current || flipRef.current.dir !== dir) {
      const targetIdx =
        dir === "next"
          ? Math.min(maxStartIndex, active + step)
          : Math.max(0, active - step);
      openFlip(dir, active, targetIdx);
    }
    applyQ(dir === "next" ? pull : 1 - pull, yNorm);
  };

  const finishGesture = (
    e: React.PointerEvent<HTMLDivElement>,
    cancelled = false,
  ) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== e.pointerId) return;
    gestureRef.current = null;

    const dist = Math.hypot(
      e.clientX - gesture.startX,
      e.clientY - gesture.startY,
    );
    const isTap =
      !cancelled && gesture.lock === null && dist < 8 && gesture.maxDist < 8;

    if (isTap && gesture.startedOnTimelapse) {
      suppressPosterClickRef.current = true;
      setTimeout(() => {
        suppressPosterClickRef.current = false;
      }, 0);
      openTimelapseTheater();
      return;
    }

    if (!isTap) {
      suppressPosterClickRef.current = true;
      setTimeout(() => {
        suppressPosterClickRef.current = false;
      }, 0);
    }

    if (gesture.lock !== "horizontal") {
      return;
    }

    const current = flipRef.current;
    if (!current) return;

    // Intentionally evaluate pull/velocity even on `pointercancel`: iOS Safari
    // frequently cancels the pointer on horizontal flicks over scrollable
    // `touch-action: pan-y` pages (`cancelled` only suppresses poster taps).
    const dx = gesture.dx;
    const elapsed = Math.max(1, Date.now() - gesture.startTime);
    const velocity = Math.abs(dx) / elapsed;
    const shouldFlip =
      gesture.pull > 0.25 || (Math.abs(dx) > 28 && velocity > 0.35);

    if (shouldFlip) {
      settleFlip(current.dir === "next" ? 1 : 0, "release");
    } else {
      settleFlip(current.dir === "next" ? 0 : 1, "release");
    }
  };

  if (loading && !artwork) {
    return (
      <main className="page story-page">
        <header className="top-bar">
          <button
            type="button"
            className="btn-link"
            onClick={() =>
              onNavigate(
                fromScan ? "/scan" : features.gallery ? "/gallery" : "/",
              )
            }
          >
            <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
            {fromScan ? "Match" : features.gallery ? labels.galleryTitle : "Home"}
          </button>
          <button
            type="button"
            className="btn-link"
            onClick={() => onNavigate("/")}
          >
            Home
          </button>
        </header>
        <div className="card">
          <p className="muted-text">Loading story…</p>
        </div>
      </main>
    );
  }

  if (error || !artwork) {
    return (
      <main className="page story-page">
        <header className="top-bar">
          <button
            type="button"
            className="btn-link"
            onClick={() => onNavigate("/")}
          >
            <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
            Home
          </button>
          {features.gallery && (
            <button
              type="button"
              className="btn-link"
              onClick={() => onNavigate("/gallery")}
            >
              Browse all
            </button>
          )}
        </header>
        <div className="card empty-state">
          <h1>{capitalised(labels.itemSingular)} not found</h1>
          <p className="muted-text">
            {error ??
              `This ${labels.itemSingular} may have been moved or removed.`}
          </p>
          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={() => onNavigate("/scan")}
          >
            {labels.scanCta}
          </button>
        </div>
      </main>
    );
  }

  const safeExternalUrl = getSafeExternalUrl(artwork.externalUrl);
  const hasStoryChapter = chapters.some((c) => c.id === "story");
  const runnersUp = scanCandidates
    .filter((c) => c.slug !== artwork.slug)
    .slice(0, 2);
  const showNotThisPiece = fromScan || runnersUp.length > 0;
  const pad2 = (n: number) => String(n).padStart(2, "0");

  const renderArtistLinkButton = (source: "story" | "outro") => {
    if (!safeExternalUrl) return null;
    return (
      <a
        href={safeExternalUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="btn btn-secondary btn-block"
        onClick={() => {
          try {
            track(
              "external_link_click",
              {
                source,
                slug,
                host: new URL(safeExternalUrl).host,
              },
              { artworkId: artwork.id, scanId },
            );
          } catch {
            track(
              "external_link_click",
              { source, slug },
              { artworkId: artwork.id, scanId },
            );
          }
        }}
      >
        Visit artist link
        <ArrowUpRight size={18} strokeWidth={1.75} aria-hidden="true" />
      </a>
    );
  };

  const handleSelectCandidate = (match: ScanMatch) => {
    const rank =
      scanCandidates.findIndex((c) => c.artworkId === match.artworkId) + 1;
    void confirmArtworkScan(match.artworkId, {
      scanId,
      rank: rank >= 1 ? rank : undefined,
    }).catch(() => {});
    setShowAlternatives(false);
    onNavigate(`/art/${encodeURIComponent(match.slug)}`, {
      state: {
        trackView: false,
        fromScan: true,
        storySource: "scan",
        scanId,
        scanCandidates,
        preloadedArtwork: {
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
        },
      },
    });
  };

  const handleShare = async () => {
    track("share_click", { slug }, { artworkId: artwork.id, scanId });
    const shareUrl = window.location.href;
    const shareTitle = artwork.title;
    try {
      if (
        typeof navigator !== "undefined" &&
        typeof navigator.share === "function"
      ) {
        await navigator.share({
          title: shareTitle,
          url: shareUrl,
        });
        return;
      }
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareUrl);
        setShareNote("Link copied");
        return;
      }
      setShareNote(shareUrl);
    } catch {
      // Ignore user cancellation of native share sheet
    }
  };

  const renderPeelCue = (idx: number) => {
    if (isSpread) {
      if (idx === leftIndex && leftIndex > 0) {
        return (
          <button
            type="button"
            aria-label={`Previous: ${chapters[leftIndex - 2].label}`}
            className="sheet-corner-peel sheet-corner-peel-prev"
            onClick={() => goToSlide(leftIndex - 2)}
          >
            <span className="sheet-corner-fold" aria-hidden="true" />
          </button>
        );
      }
      if (idx === rightIndex && rightIndex < chapters.length - 1) {
        return (
          <button
            type="button"
            aria-label={`Next: ${chapters[rightIndex + 1].label}`}
            className="sheet-corner-peel"
            onClick={() => goToSlide(leftIndex + 2)}
          >
            <span className="sheet-corner-fold" aria-hidden="true" />
          </button>
        );
      }
      return null;
    }

    if (idx >= chapters.length - 1) return null;
    return (
      <button
        type="button"
        aria-label={`Next: ${chapters[idx + 1].label}`}
        className="sheet-corner-peel"
        onClick={() => goToSlide(idx + 1, 0.92)}
      >
        <span className="sheet-corner-fold" aria-hidden="true" />
      </button>
    );
  };

  return (
    <div
      className={`story-shell${isSpread ? " is-spread" : ""}`}
      onKeyDown={(e) => {
        if (theaterOpen) return;
        if (e.key === "ArrowRight") {
          goToSlide(leftIndex + step);
        } else if (e.key === "ArrowLeft") {
          goToSlide(leftIndex - step);
        }
      }}
    >
      <header className="story-top-header">
        <button
          type="button"
          className="btn-link story-back-link"
          onClick={() =>
            onNavigate(
              fromScan ? "/scan" : features.gallery ? "/gallery" : "/",
            )
          }
        >
          <ArrowLeft size={15} strokeWidth={1.75} aria-hidden="true" />
          <span>
            {fromScan ? "Match" : features.gallery ? labels.galleryTitle : "Home"}
          </span>
        </button>

        <div className="story-folio-group">
          <span className="story-counter-active">
            {rightIndex !== null
              ? `${pad2(leftIndex + 1)}–${pad2(rightIndex + 1)}`
              : pad2(leftIndex + 1)}{" "}
            / {pad2(chapters.length)}
          </span>
        </div>

        {leftIndex === 0 && showNotThisPiece ? (
          <button
            type="button"
            className="btn-link-quiet"
            onClick={() => {
              track(
                "not_this_piece",
                { slug, candidateCount: scanCandidates.length },
                { artworkId: artwork.id, scanId },
              );
              setShowAlternatives(true);
            }}
          >
            Not this {singularNoun(labels, "piece")}?
          </button>
        ) : fromScan && features.gallery ? (
          <button
            type="button"
            className="btn-link btn-link-underline"
            onClick={() => onNavigate("/gallery")}
          >
            Browse all
          </button>
        ) : (
          <span aria-hidden="true" />
        )}

        <div className="story-progress" aria-hidden="true">
          {chapters.map((chapter, idx) => (
            <span
              key={chapter.key}
              className={`story-progress-seg${
                idx < leftIndex ? " is-done" : ""
              }${isSlideVisible(idx) ? " is-current" : ""}`}
            />
          ))}
        </div>
      </header>

      <div
        ref={deckRef}
        className={`story-deck${flip ? " is-flipping" : ""}${isSpread ? " is-spread" : ""}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishGesture(e, false)}
        onPointerCancel={(e) => finishGesture(e, true)}
      >
        {chapters.map((chapter, idx) => {
          const getSlideMotion = (
            extraClass: string,
          ): { className: string; style?: React.CSSProperties } => {
            if (isSpread) {
              if (flip) {
                if (idx === flip.leaf) {
                  return {
                    className: `story-slide ${extraClass} is-active is-spread-left is-spread-base-left`,
                  };
                }
                if (idx === flip.leaf + 1) {
                  return {
                    className: `story-slide ${extraClass} is-active is-spread-right is-spread-turn-front`,
                  };
                }
                if (idx === flip.under) {
                  return {
                    className: `story-slide ${extraClass} is-active is-spread-left is-spread-turn-back`,
                  };
                }
                if (idx === flip.under + 1) {
                  return {
                    className: `story-slide ${extraClass} is-active is-spread-right is-spread-base-right`,
                  };
                }
                if (idx < flip.leaf) {
                  return { className: `story-slide ${extraClass} is-past` };
                }
                return { className: `story-slide ${extraClass} is-future` };
              }

              if (idx === leftIndex) {
                return {
                  className: `story-slide ${extraClass} is-active is-spread-left`,
                };
              }
              if (idx === rightIndex) {
                return {
                  className: `story-slide ${extraClass} is-active is-spread-right`,
                };
              }
              if (idx < leftIndex) {
                return { className: `story-slide ${extraClass} is-past` };
              }
              return { className: `story-slide ${extraClass} is-future` };
            }

            if (flip) {
              const dragging = flip.phase === "drag";
              if (idx === flip.leaf) {
                const phaseClass = dragging
                  ? "is-dragging-leaf"
                  : flip.dir === "next"
                    ? "is-turning-out"
                    : "is-turning-in";
                return {
                  className: `story-slide ${extraClass} is-flip-leaf ${phaseClass}`,
                };
              }
              if (idx === flip.under) {
                const phaseClass = dragging
                  ? "is-dragging-under"
                  : flip.dir === "next"
                    ? "is-revealed-under"
                    : "is-covered-under";
                return {
                  className: `story-slide ${extraClass} is-flip-under ${phaseClass}`,
                };
              }
            }

            if (idx === activeIndex) {
              return { className: `story-slide ${extraClass} is-active` };
            }
            if (idx < activeIndex) {
              return { className: `story-slide ${extraClass} is-past` };
            }
            return { className: `story-slide ${extraClass} is-future` };
          };

          const renderFolioHeader = (kicker: string, heading: string) => (
            <div className="book-page-header">
              {(artwork.thumbUrl || artwork.imageUrl) && (
                <img
                  src={artwork.thumbUrl ?? artwork.imageUrl ?? undefined}
                  alt=""
                  draggable={false}
                  className="book-page-thumb"
                />
              )}
              <div className="book-page-titles">
                <span className="mono-meta book-page-kicker">{kicker}</span>
                <h2 className="chapter-heading">{heading}</h2>
              </div>
            </div>
          );

          if (chapter.id === "art") {
            const hasMedium = Boolean(artwork.medium?.trim());
            const hasLocation = Boolean(artwork.location?.trim());
            const motion = getSlideMotion("story-slide-cover");
            return (
              <section
                key={chapter.key}
                className={motion.className}
                style={motion.style}
                aria-label={`${capitalised(labels.itemSingular)} cover`}
                aria-hidden={!isSlideVisible(idx)}
              >
                <div className="cover-page-inner">
                  {(artwork.imageUrl || artwork.thumbUrl) && (
                    <div className="artwork-mat">
                      <img
                        src={artwork.imageUrl ?? artwork.thumbUrl ?? undefined}
                        alt={artwork.title}
                        draggable={false}
                        className="artwork-mat-img"
                      />
                    </div>
                  )}

                  <div className="artwork-cover-meta">
                    {(artwork.series?.name || fromScan) && (
                      <div className="artwork-cover-kicker-row">
                        <span className="mono-meta muted-text">
                          {artwork.series?.name ??
                            `Table ${capitalised(singularNoun(labels, "print"))}`}
                        </span>
                        {fromScan && (
                          <span className="matched-stamp">MATCHED</span>
                        )}
                      </div>
                    )}

                    <h1 className="artwork-cover-title">{artwork.title}</h1>

                    {(hasMedium || hasLocation) && (
                      <p className="mono-meta muted-text" style={{ margin: 0 }}>
                        {hasMedium && <span>{artwork.medium}</span>}
                        {hasMedium && hasLocation && <span> · </span>}
                        {hasLocation && <span>{artwork.location}</span>}
                      </p>
                    )}
                  </div>
                </div>
                {renderPeelCue(idx)}
              </section>
            );
          }

          if (chapter.id === "series") {
            const motion = getSlideMotion("story-slide-book");
            return (
              <section
                key={chapter.key}
                className={motion.className}
                style={motion.style}
                aria-label={labels.seriesLabel}
                aria-hidden={!isSlideVisible(idx)}
              >
                <div className="book-page-inner">
                  {renderFolioHeader(
                    artwork.series?.name ?? "Series notes",
                    labels.seriesLabel,
                  )}
                  <div className="reading-prose">
                    {renderParagraphList(
                      splitParagraphs(seriesDescription),
                      "No series notes added yet.",
                    )}
                  </div>
                </div>
                {renderPeelCue(idx)}
              </section>
            );
          }

          if (chapter.id === "timelapse") {
            const motion = getSlideMotion("story-slide-book");
            const posterUrl = artwork.imageUrl ?? artwork.thumbUrl ?? null;
            const formattedDuration =
              videoDuration !== null
                ? formatTimelapseTime(videoDuration)
                : null;
            const durationChipLabel =
              resumeTime > 1
                ? `Resume · ${formatTimelapseTime(resumeTime)}`
                : formattedDuration
                  ? `${formattedDuration} · PROCESS`
                  : "PROCESS";
            const posterStyle = videoAspectRatio
              ? ({
                  "--timelapse-ratio": String(videoAspectRatio),
                } as React.CSSProperties)
              : undefined;

            return (
              <section
                key={chapter.key}
                className={motion.className}
                style={motion.style}
                aria-label="Timelapse"
                aria-hidden={!isSlideVisible(idx)}
              >
                <div className="book-page-inner timelapse-page-inner">
                  {renderFolioHeader(
                    artwork.series?.name ?? "Process",
                    "Timelapse",
                  )}
                  <div className="timelapse-stage">
                    <div className="timelapse-mat">
                      <div
                        ref={timelapsePosterRef}
                        className="timelapse-poster-trigger"
                        style={posterStyle}
                        role="button"
                        tabIndex={0}
                        data-allow-flip="true"
                        data-timelapse-trigger="true"
                        aria-label={
                          resumeTime > 1
                            ? `Resume timelapse for ${artwork.title} from ${formatTimelapseTime(resumeTime)}`
                            : `Watch timelapse for ${artwork.title}`
                        }
                        onClick={() => {
                          if (suppressPosterClickRef.current) {
                            suppressPosterClickRef.current = false;
                            return;
                          }
                          openTimelapseTheater();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            openTimelapseTheater();
                          }
                        }}
                      >
                        {posterUrl ? (
                          <img
                            src={posterUrl}
                            alt={`${artwork.title} timelapse poster`}
                            draggable={false}
                            className="timelapse-poster-img"
                          />
                        ) : (
                          <div
                            className="timelapse-poster-fallback"
                            aria-hidden="true"
                          >
                            <span className="mono-meta">PROCESS FILM</span>
                            <span className="timelapse-poster-fallback-title">
                              {artwork.title}
                            </span>
                          </div>
                        )}
                        <div
                          className="timelapse-poster-scrim"
                          aria-hidden="true"
                        />
                        <span
                          className="timelapse-play-badge"
                          aria-hidden="true"
                        >
                          <Play
                            size={22}
                            strokeWidth={1.75}
                            fill="currentColor"
                          />
                        </span>
                        <span className="timelapse-chip timelapse-chip-br mono-meta">
                          {durationChipLabel}
                        </span>
                      </div>
                    </div>
                    <div className="timelapse-caption-row">
                      <span className="mono-meta muted-text">
                        From first sketch to final{" "}
                        {singularNoun(labels, "print")}
                      </span>
                      <span
                        className="timelapse-watch-cue mono-meta"
                        aria-hidden="true"
                      >
                        <span>Watch</span>
                        <Maximize2 size={13} strokeWidth={1.75} />
                      </span>
                    </div>
                  </div>
                </div>
                {renderPeelCue(idx)}
              </section>
            );
          }

          if (chapter.id === "reference") {
            const motion = getSlideMotion("story-slide-book");
            return (
              <section
                key={chapter.key}
                className={motion.className}
                style={motion.style}
                aria-label="Reference photo"
                aria-hidden={!isSlideVisible(idx)}
              >
                <div className="book-page-inner">
                  {renderFolioHeader(
                    artwork.series?.name ?? "Sky reference",
                    "Reference photo",
                  )}
                  {safeReferencePhotoUrl && (
                    <figure className="reference-photo-figure">
                      <div className="reference-photo-mat">
                        <img
                          src={safeReferencePhotoUrl}
                          alt={
                            referencePhotoCaption ||
                            `Reference photo for ${artwork.title}`
                          }
                          draggable={false}
                          className="reference-photo-img"
                        />
                      </div>
                      {referencePhotoCaption && (
                        <figcaption className="reference-photo-caption mono-meta">
                          {referencePhotoCaption}
                        </figcaption>
                      )}
                    </figure>
                  )}
                </div>
                {renderPeelCue(idx)}
              </section>
            );
          }

          if (chapter.id === "story") {
            const motion = getSlideMotion("story-slide-book");
            return (
              <section
                key={chapter.key}
                className={motion.className}
                style={motion.style}
                aria-label={labels.storyLabel}
                aria-hidden={!isSlideVisible(idx)}
              >
                <div className="book-page-inner">
                  {renderFolioHeader(
                    artwork.series?.name ?? artwork.title,
                    labels.storyLabel,
                  )}
                  <div className="reading-prose">
                    {renderParagraphList(
                      chapter.paragraphs ?? [],
                      loading
                        ? "Loading story…"
                        : `No story written for this ${singularNoun(labels, "piece")} yet.`,
                    )}
                  </div>

                  {safeExternalUrl && (
                    <div className="book-bottom-action">
                      {renderArtistLinkButton("story")}
                    </div>
                  )}
                </div>
                {renderPeelCue(idx)}
              </section>
            );
          }

          if (chapter.id === "how_to_use") {
            const motion = getSlideMotion("story-slide-book");
            return (
              <section
                key={chapter.key}
                className={motion.className}
                style={motion.style}
                aria-label="How to use this"
                aria-hidden={!isSlideVisible(idx)}
              >
                <div className="book-page-inner">
                  {renderFolioHeader(
                    artwork.series?.name ?? "Care & ideas",
                    "How to use this",
                  )}
                  <div className="reading-prose">
                    {renderParagraphList(chapter.paragraphs ?? [], "")}
                  </div>
                </div>
                {renderPeelCue(idx)}
              </section>
            );
          }

          const outroMotion = getSlideMotion("story-slide-book");
          const hasOutroMedium = Boolean(artwork.medium?.trim());
          const hasOutroLocation = Boolean(artwork.location?.trim());
          return (
            <section
              key={chapter.key}
              className={outroMotion.className}
              style={outroMotion.style}
              aria-label="Next steps"
              aria-hidden={!isSlideVisible(idx)}
            >
              <div className="book-page-inner outro-page-inner">
                {renderFolioHeader(
                  artwork.series?.name ?? "Specs & Notes",
                  artwork.title,
                )}

                <div className="outro-colophon">
                  <div className="outro-colophon-row">
                    <span className="mono-meta muted-text">
                      {capitalised(singularNoun(labels, "piece"))}
                    </span>
                    <span className="outro-colophon-val">{artwork.title}</span>
                  </div>
                  {artwork.series?.name && (
                    <div className="outro-colophon-row">
                      <span className="mono-meta muted-text">Series</span>
                      <span className="outro-colophon-val">
                        {artwork.series.name}
                      </span>
                    </div>
                  )}
                  {hasOutroMedium && (
                    <div className="outro-colophon-row">
                      <span className="mono-meta muted-text">Medium</span>
                      <span className="outro-colophon-val">{artwork.medium}</span>
                    </div>
                  )}
                  {hasOutroLocation && (
                    <div className="outro-colophon-row">
                      <span className="mono-meta muted-text">Location</span>
                      <span className="outro-colophon-val">
                        {artwork.location}
                      </span>
                    </div>
                  )}
                  <p className="outro-colophon-note">
                    Point your camera at another{" "}
                    {singularNoun(labels, "print")} on the table to read its
                    story.
                  </p>
                </div>

                <div className="outro-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-block"
                    onClick={() => onNavigate("/scan")}
                  >
                    <Camera
                      size={18}
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    Scan another {singularNoun(labels, "print")}
                  </button>

                  {features.gallery && artwork.series?.slug && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-block"
                      onClick={() =>
                        onNavigate(
                          `/gallery?series=${encodeURIComponent(artwork.series!.slug)}`,
                        )
                      }
                    >
                      <LayoutGrid
                        size={18}
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      More from {artwork.series.name}
                    </button>
                  )}

                  {!hasStoryChapter && renderArtistLinkButton("outro")}

                  {showNotThisPiece && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-block"
                      onClick={() => {
                        track(
                          "not_this_piece",
                          { slug, candidateCount: scanCandidates.length },
                          { artworkId: artwork.id, scanId },
                        );
                        setShowAlternatives(true);
                      }}
                    >
                      Other scan matches
                    </button>
                  )}

                  <div className="outro-utility-row">
                    {features.share && (
                      <button
                        type="button"
                        className="btn btn-ghost outro-utility-btn"
                        onClick={() => void handleShare()}
                      >
                        <Share2
                          size={16}
                          strokeWidth={1.75}
                          aria-hidden="true"
                        />
                        Share this {singularNoun(labels, "piece")}
                      </button>
                    )}

                    <button
                      type="button"
                      className="btn btn-ghost outro-utility-btn"
                      onClick={() => onNavigate("/")}
                    >
                      <Home
                        size={16}
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      Back to home
                    </button>
                  </div>

                  {features.share && shareNote && (
                    <p className="share-toast" role="status">
                      {shareNote}
                    </p>
                  )}
                </div>

                {features.placardCredit && (
                  <p className="mono-meta muted-text" style={{ margin: 0 }}>
                    Powered by Placard
                  </p>
                )}
              </div>
              {isSpread && renderPeelCue(idx)}
            </section>
          );
        })}
        {isSpread &&
          (flip ? flip.under + 1 >= chapters.length : rightIndex === null) && (
            <div
              className={`story-slide is-spread-right${
                flip ? " is-spread-base-right" : ""
              } story-spread-endpaper`}
              aria-hidden="true"
            />
          )}
        {!isSpread && flip && <div className="flip-curl" aria-hidden="true" />}
      </div>

      <footer className="deck-footer-compact">
        <nav className="deck-dots" aria-label="Story chapters">
          {chapters.map((chapter, idx) => (
            <button
              key={chapter.key}
              type="button"
              className={`deck-dash-btn${isSlideVisible(idx) ? " is-active" : ""}`}
              aria-label={`Chapter ${idx + 1}: ${chapter.label}`}
              aria-current={idx === leftIndex ? "step" : undefined}
              onClick={() => goToSlide(idx)}
            >
              {chapter.id === "timelapse" ? (
                <Play
                  size={8}
                  strokeWidth={1.75}
                  fill="currentColor"
                  className="deck-dot-play"
                  aria-hidden="true"
                />
              ) : (
                <span className="deck-dot" />
              )}
            </button>
          ))}
        </nav>

        {!isLastView ? (
          <button
            type="button"
            className="btn-link btn-link-underline deck-scan-link"
            onClick={() => onNavigate("/scan")}
          >
            Scan another {singularNoun(labels, "piece")}
          </button>
        ) : (
          <span className="mono-meta muted-text">End of story</span>
        )}
      </footer>

      {showAlternatives && (
        <div
          className="sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Other scan candidates"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setShowAlternatives(false);
            }
          }}
        >
          <div className="sheet-panel">
            <div className="sheet-handle" aria-hidden="true" />
            <div className="sheet-header">
              <h2 className="sheet-title">
                Not this {singularNoun(labels, "piece")}?
              </h2>
              <button
                type="button"
                className="btn-link"
                aria-label="Close"
                onClick={() => setShowAlternatives(false)}
              >
                <X size={20} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>

            {runnersUp.length > 0 ? (
              <div className="runners-list">
                {runnersUp.map((candidate) => {
                  const meta = formatCandidateMeta(candidate);
                  return (
                    <button
                      key={candidate.artworkId}
                      type="button"
                      className="runner-card"
                      onClick={() => handleSelectCandidate(candidate)}
                    >
                      {candidate.thumbUrl && (
                        <img
                          src={candidate.thumbUrl}
                          alt={candidate.title}
                          className="runner-thumb"
                        />
                      )}
                      <span className="runner-info">
                        <span className="runner-title">{candidate.title}</span>
                        {meta && <span className="runner-meta">{meta}</span>}
                      </span>
                      <ChevronRight
                        size={20}
                        strokeWidth={1.75}
                        className="runner-chevron"
                        aria-hidden="true"
                      />
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="sheet-subtitle">
                No closer matches were found in that frame.
              </p>
            )}

            <div className="sheet-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => onNavigate("/scan")}
              >
                <Camera size={18} strokeWidth={1.75} aria-hidden="true" />
                Scan again
              </button>
              {features.gallery && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => onNavigate("/gallery")}
                >
                  Browse all
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {theaterOpen && safeTimelapseUrl && timelapseIndex >= 0 && (
        <TimelapseTheater
          src={safeTimelapseUrl}
          poster={artwork.imageUrl ?? artwork.thumbUrl ?? null}
          title={artwork.title}
          chapterFolio={`${pad2(timelapseIndex + 1)} / ${pad2(chapters.length)}`}
          initialTime={resumeTime}
          nextChapter={
            timelapseIndex + 1 < chapters.length
              ? {
                  label: chapters[timelapseIndex + 1].label,
                  folio: `${pad2(timelapseIndex + 2)} / ${pad2(chapters.length)}`,
                }
              : null
          }
          onTrackPlay={() => {
            if (timelapseTrackedRef.current) return;
            timelapseTrackedRef.current = true;
            track(
              "timelapse_play",
              { slug },
              { artworkId: artwork.id, scanId },
            );
          }}
          onClose={(savedTime) => {
            setResumeTime(savedTime);
            setTheaterOpen(false);
            requestAnimationFrame(() => {
              timelapsePosterRef.current?.focus();
            });
          }}
          onAdvanceNext={() => {
            setResumeTime(0);
            setTheaterOpen(false);
            goToSlide(timelapseIndex + 1);
          }}
        />
      )}
    </div>
  );
}
