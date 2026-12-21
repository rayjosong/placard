import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { track } from "./lib/analytics";
import { useRouter } from "./lib/router";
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

export default function App() {
  const { route, state, navigate } = useRouter();
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const lastPageViewRef = useRef<string | null>(null);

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
    page = (
      <Suspense fallback={<RouteFallback />}>
        <GalleryPage
          initialSeriesSlug={route.seriesSlug}
          onNavigate={navigate}
        />
      </Suspense>
    );
  } else if (route.name === "about") {
    page = (
      <Suspense fallback={<RouteFallback />}>
        <AboutPage onNavigate={navigate} />
      </Suspense>
    );
  } else if (route.name === "admin") {
    page = (
      <Suspense fallback={<RouteFallback />}>
        <AdminPage onNavigate={navigate} />
      </Suspense>
    );
  } else {
    page = (
      <main className="page">
        <div className="card empty-state">
          <h1>Page not found</h1>
          <p className="muted-text">No page exists at {route.pathname}.</p>
          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={() => navigate("/")}
          >
            Back to home
          </button>
        </div>
      </main>
    );
  }

  if (route.name === "admin") {
    return <>{page}</>;
  }

  return (
    <div className={previewExpanded ? "has-admin-preview" : undefined}>
      <AdminPreviewBar
        routeName={route.name}
        onNavigate={navigate}
        onExpandedChange={setPreviewExpanded}
      />
      {page}
    </div>
  );
}
