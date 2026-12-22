import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { track } from "./lib/analytics";
import { useRouter } from "./lib/router";
import {
  DEFAULT_SITE_CONFIG,
  SiteConfigContext,
  type SiteConfig,
} from "./siteConfig";
import { getSiteConfig } from "./siteApi";
import AdminPreviewBar from "./components/AdminPreviewBar";
import HomePage from "./pages/HomePage";
import ScanPage from "./pages/ScanPage";
import StoryPage from "./pages/StoryPage";

const GalleryPage = lazy(() => import("./pages/GalleryPage"));
const AboutPage = lazy(() => import("./pages/AboutPage"));
const AdminPage = lazy(() => import("./pages/AdminPage"));

function RouteFallback() {
  return (
    <main className="page">
      <div className="card">
        <p className="muted-text">Loading…</p>
      </div>
    </main>
  );
}

/**
 * Merge a fetched config over the built-in defaults, section by section,
 * so a partial or malformed document can never blank out copy. The
 * server contract returns the full document; this is only a guard.
 */
function mergeSiteConfig(fetched: SiteConfig): SiteConfig {
  if (!fetched || typeof fetched !== "object") return DEFAULT_SITE_CONFIG;
  return {
    ...DEFAULT_SITE_CONFIG,
    ...fetched,
    identity: { ...DEFAULT_SITE_CONFIG.identity, ...fetched.identity },
    theme: {
      ...DEFAULT_SITE_CONFIG.theme,
      ...fetched.theme,
      colors: {
        ...DEFAULT_SITE_CONFIG.theme.colors,
        ...fetched.theme?.colors,
      },
    },
    labels: { ...DEFAULT_SITE_CONFIG.labels, ...fetched.labels },
    features: { ...DEFAULT_SITE_CONFIG.features, ...fetched.features },
  };
}

function NotFoundPage({
  pathname,
  onNavigate,
}: {
  pathname: string;
  onNavigate: (to: string) => void;
}) {
  return (
    <main className="page">
      <div className="card empty-state">
        <h1>Page not found</h1>
        <p className="muted-text">No page exists at {pathname}.</p>
        <button
          type="button"
          className="btn btn-primary btn-block"
          onClick={() => onNavigate("/")}
        >
          Back to home
        </button>
      </div>
    </main>
  );
}

export default function App() {
  const { route, state, navigate } = useRouter();
  const [previewExpanded, setPreviewExpanded] = useState(false);
  // Render with built-in defaults immediately, then swap in the fetched
  // config. On failure the defaults stay, matching today's behaviour
  // when /api/about was unavailable.
  const [siteConfig, setSiteConfig] =
    useState<SiteConfig>(DEFAULT_SITE_CONFIG);
  const lastPageViewRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getSiteConfig()
      .then((config) => {
        if (cancelled) return;
        setSiteConfig(mergeSiteConfig(config));
      })
      .catch(() => {
        // Keep built-in defaults if /api/site is unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (route.name === "admin") return;
    const key =
      route.name === "story"
        ? `story:${route.slug}`
        : route.name === "gallery"
          ? `gallery:${route.seriesSlug ?? ""}`
          : route.name;
    // StrictMode double-invokes effects in dev; count each view once.
    if (lastPageViewRef.current === key) return;
    lastPageViewRef.current = key;
    track("page_view", {
      route: route.name,
      slug: route.name === "story" ? route.slug : null,
      seriesSlug: route.name === "gallery" ? route.seriesSlug : null,
    });
  }, [route]);

  let page: React.ReactNode;

  if (route.name === "home") {
    page = <HomePage onNavigate={navigate} />;
  } else if (route.name === "scan") {
    page = <ScanPage onNavigate={navigate} />;
  } else if (route.name === "story") {
    page = (
      <StoryPage
        key={route.slug}
        slug={route.slug}
        preloaded={state.preloadedArtwork}
        trackView={state.trackView}
        fromScan={state.fromScan}
        scanCandidates={state.scanCandidates}
        storySource={state.storySource}
        scanId={state.scanId}
        onNavigate={navigate}
      />
    );
  } else if (route.name === "gallery") {
    page = siteConfig.features.gallery ? (
      <Suspense fallback={<RouteFallback />}>
        <GalleryPage
          initialSeriesSlug={route.seriesSlug}
          onNavigate={navigate}
        />
      </Suspense>
    ) : (
      <NotFoundPage pathname="/gallery" onNavigate={navigate} />
    );
  } else if (route.name === "about") {
    page = siteConfig.features.about ? (
      <Suspense fallback={<RouteFallback />}>
        <AboutPage onNavigate={navigate} />
      </Suspense>
    ) : (
      <NotFoundPage pathname="/about" onNavigate={navigate} />
    );
  } else if (route.name === "admin") {
    page = (
      <Suspense fallback={<RouteFallback />}>
        <AdminPage onNavigate={navigate} />
      </Suspense>
    );
  } else {
    page = <NotFoundPage pathname={route.pathname} onNavigate={navigate} />;
  }

  if (route.name === "admin") {
    return (
      <SiteConfigContext.Provider value={siteConfig}>
        {page}
      </SiteConfigContext.Provider>
    );
  }

  return (
    <SiteConfigContext.Provider value={siteConfig}>
      <div className={previewExpanded ? "has-admin-preview" : undefined}>
        <AdminPreviewBar
          routeName={route.name}
          onNavigate={navigate}
          onExpandedChange={setPreviewExpanded}
        />
        {page}
      </div>
    </SiteConfigContext.Provider>
  );
}
