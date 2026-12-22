import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, Camera } from "lucide-react";
import {
  listArtworks,
  type GalleryArtwork,
  type PublicSeries,
} from "../api";
import { track } from "../lib/analytics";
import { useSiteConfig } from "../siteConfig";
import { itemCountLabel, pluralNoun } from "../labelCopy";
import type { RouteState } from "../lib/router";

interface GalleryPageProps {
  initialSeriesSlug?: string | null;
  onNavigate: (
    to: string,
    options?: { replace?: boolean; state?: RouteState },
  ) => void;
}

export default function GalleryPage({
  initialSeriesSlug = null,
  onNavigate,
}: GalleryPageProps) {
  const [artworks, setArtworks] = useState<GalleryArtwork[]>([]);
  const [seriesList, setSeriesList] = useState<PublicSeries[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [selectedSeries, setSelectedSeries] = useState<string | null>(
    initialSeriesSlug,
  );
  const { labels } = useSiteConfig();

  useEffect(() => {
    setSelectedSeries(initialSeriesSlug ?? null);
  }, [initialSeriesSlug]);

  useEffect(() => {
    track("gallery_view", { seriesSlug: initialSeriesSlug ?? null });
    // Mount only: series changes are series_filter events.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    listArtworks()
      .then((res) => {
        if (cancelled) return;
        setArtworks(res.artworks);
        setSeriesList(res.series ?? []);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(
          err instanceof Error
            ? err.message
            : `Failed to load ${pluralNoun(labels, "artworks")}.`,
        );
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // labels only shapes the fallback error copy; refetching the
    // catalogue when config swaps in would be wasteful.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSelectSeries = (slug: string | null) => {
    track("series_filter", { seriesSlug: slug });
    setSelectedSeries(slug);
    if (slug) {
      onNavigate(`/gallery?series=${encodeURIComponent(slug)}`, {
        replace: true,
      });
    } else {
      onNavigate("/gallery", { replace: true });
    }
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return artworks.filter((a) => {
      if (selectedSeries && a.seriesSlug !== selectedSeries) {
        return false;
      }
      if (!q) return true;
      return (
        a.title.toLowerCase().includes(q) ||
        a.slug.toLowerCase().includes(q) ||
        (a.seriesName?.toLowerCase().includes(q) ?? false) ||
        a.teaser.toLowerCase().includes(q)
      );
    });
  }, [artworks, selectedSeries, query]);

  return (
    <main className="page gallery-page">
      <header className="top-bar">
        <button
          type="button"
          className="btn-link"
          onClick={() => onNavigate("/")}
        >
          <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
          Home
        </button>
        <button
          type="button"
          className="btn-link btn-link-underline"
          onClick={() => onNavigate("/scan")}
        >
          <Camera size={16} strokeWidth={1.75} aria-hidden="true" />
          Scan
        </button>
      </header>

      <div className="gallery-controls">
        <div className="gallery-title-row">
          <h1>{labels.galleryTitle}</h1>
          <span className="muted-text mono-meta small-note">
            {itemCountLabel(filtered.length, labels)}
          </span>
        </div>

        {seriesList.length > 0 && (
          <div
            className="series-chips-row"
            role="tablist"
            aria-label="Filter by series"
          >
            <button
              type="button"
              role="tab"
              aria-selected={selectedSeries === null}
              className={`series-chip${selectedSeries === null ? " is-active" : ""}`}
              onClick={() => handleSelectSeries(null)}
            >
              All
            </button>
            {seriesList.map((s) => (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={selectedSeries === s.slug}
                className={`series-chip${selectedSeries === s.slug ? " is-active" : ""}`}
                onClick={() => handleSelectSeries(s.slug)}
              >
                {s.name}
              </button>
            ))}
          </div>
        )}

        <input
          type="search"
          className="input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={`Search ${labels.itemPlural} by title or series…`}
          aria-label={`Search ${labels.itemPlural}`}
        />
      </div>

      {loading && (
        <div className="card">
          <p className="muted-text">Loading gallery…</p>
        </div>
      )}

      {error && (
        <div className="alert alert-error" role="alert">
          <p>{error}</p>
        </div>
      )}

      {!loading && !error && filtered.length === 0 && (
        <div className="card empty-state">
          <p className="muted-text">
            {artworks.length === 0
              ? `No ${pluralNoun(labels, "artworks")} uploaded yet.`
              : `No ${labels.itemPlural} match your filter.`}
          </p>
        </div>
      )}

      {!loading && !error && filtered.length > 0 && (
        <div className="gallery-grid">
          {filtered.map((art) => {
            const href = `/art/${encodeURIComponent(art.slug)}`;
            return (
              <a
                key={art.id}
                href={href}
                className="gallery-card"
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                  e.preventDefault();
                  onNavigate(href, {
                    state: {
                      storySource: "gallery",
                      preloadedArtwork: {
                        id: art.id,
                        slug: art.slug,
                        title: art.title,
                        imageUrl: art.imageUrl,
                        thumbUrl: art.thumbUrl,
                        externalUrl: art.externalUrl,
                        seriesName: art.seriesName,
                        seriesSlug: art.seriesSlug,
                        medium: art.medium,
                        location: art.location,
                      },
                    },
                  });
                }}
              >
                <div className="gallery-thumb-wrap">
                  {(art.thumbUrl || art.imageUrl) && (
                    <img
                      src={art.thumbUrl ?? art.imageUrl ?? undefined}
                      alt={art.title}
                      loading="lazy"
                      className="gallery-thumb"
                    />
                  )}
                </div>
                <div className="gallery-card-body">
                  {art.seriesName && (
                    <p className="gallery-card-series">{art.seriesName}</p>
                  )}
                  <h2 className="gallery-card-title">{art.title}</h2>
                </div>
              </a>
            );
          })}
        </div>
      )}
    </main>
  );
}
