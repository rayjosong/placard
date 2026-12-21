import { useCallback, useEffect, useState } from "react";
import type { ScanMatch } from "../api";

export interface PreloadedArtwork {
  id: string;
  slug: string;
  title: string;
  story?: string;
  imageUrl: string | null;
  thumbUrl: string | null;
  externalUrl: string | null;
  seriesName?: string | null;
  seriesSlug?: string | null;
  seriesDescription?: string | null;
  medium?: string;
  location?: string;
  timelapseUrl?: string | null;
  referencePhotoUrl?: string | null;
  referencePhotoCaption?: string;
}

export interface RouteState {
  preloadedArtwork?: PreloadedArtwork;
  trackView?: boolean;
  scanCandidates?: ScanMatch[];
  fromScan?: boolean;
  storySource?: "scan" | "gallery" | "home" | "direct";
  scanId?: number | null;
}

export type AppRoute =
  | { name: "home" }
  | { name: "scan" }
  | { name: "story"; slug: string }
  | { name: "gallery"; seriesSlug: string | null }
  | { name: "about" }
  | { name: "admin" }
  | { name: "not-found"; pathname: string };

export function parseRoute(pathname: string, search = ""): AppRoute {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (clean === "" || clean === "/") {
    return { name: "home" };
  }
  if (clean === "/scan") {
    return { name: "scan" };
  }
  if (clean === "/gallery") {
    const params = new URLSearchParams(search);
    const series = params.get("series")?.trim() || null;
    return { name: "gallery", seriesSlug: series };
  }
  if (clean === "/about") {
    return { name: "about" };
  }
  if (clean === "/admin") {
    return { name: "admin" };
  }
  if (clean.startsWith("/art/")) {
    try {
      const slug = decodeURIComponent(clean.slice("/art/".length));
      if (slug && !slug.includes("/")) {
        return { name: "story", slug };
      }
    } catch {
      return { name: "not-found", pathname };
    }
  }
  return { name: "not-found", pathname };
}

function readHistoryState(): RouteState {
  const s = window.history.state;
  if (s && typeof s === "object") {
    return s as RouteState;
  }
  return {};
}

export function useRouter() {
  const [locationState, setLocationState] = useState<{
    pathname: string;
    search: string;
    state: RouteState;
  }>(() => ({
    pathname: window.location.pathname,
    search: window.location.search,
    state: readHistoryState(),
  }));

  useEffect(() => {
    const onPopState = () => {
      setLocationState({
        pathname: window.location.pathname,
        search: window.location.search,
        state: readHistoryState(),
      });
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigate = useCallback(
    (to: string, options?: { replace?: boolean; state?: RouteState }) => {
      const nextState = options?.state ?? {};
      if (options?.replace) {
        window.history.replaceState(nextState, "", to);
      } else {
        window.history.pushState(nextState, "", to);
      }
      const parsed = new URL(to, window.location.origin);
      setLocationState({
        pathname: parsed.pathname,
        search: parsed.search,
        state: nextState,
      });
      window.scrollTo(0, 0);
    },
    [],
  );

  return {
    route: parseRoute(locationState.pathname, locationState.search),
    state: locationState.state,
    navigate,
  };
}
