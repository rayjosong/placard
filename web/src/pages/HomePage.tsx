import { useEffect, useState } from "react";
import { Camera, LayoutGrid } from "lucide-react";
import { getAboutSettings, listArtworks, type GalleryArtwork } from "../api";
import type { RouteState } from "../lib/router";

interface HomePageProps {
  onNavigate: (
    to: string,
    options?: { replace?: boolean; state?: RouteState },
  ) => void;
}

export default function HomePage({ onNavigate }: HomePageProps) {
  const [featured, setFeatured] = useState<GalleryArtwork[]>([]);
  const [artistName, setArtistName] = useState("Your Name");

  useEffect(() => {
    let cancelled = false;
    listArtworks()
      .then((res) => {
        if (cancelled) return;
        setFeatured(res.artworks.slice(0, 3));
      })
      .catch(() => {
        // Keep calm empty mats if catalog cannot be loaded yet
      });
    getAboutSettings()
      .then((res) => {
        if (cancelled) return;
        if (res?.artistName?.trim()) {
          setArtistName(res.artistName.trim());
        }
      })
      .catch(() => {
        // Keep default artist name if /api/about is unavailable
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Stack order: two angled square prints behind (1, 2), one tall 60x96mm hero print in front (0)
  const stackOrder: Array<{
    slotIndex: number;
    art: GalleryArtwork | null;
    className: string;
  }> = [
    {
      slotIndex: 1,
      art: featured[1] ?? null,
      className: "home-mat home-mat-back-left",
    },
    {
      slotIndex: 2,
      art: featured[2] ?? null,
      className: "home-mat home-mat-back-right",
    },
    {
      slotIndex: 0,
      art: featured[0] ?? null,
      className: "home-mat home-mat-hero",
    },
  ];

  const openArtwork = (art: GalleryArtwork) => {
    onNavigate(`/art/${encodeURIComponent(art.slug)}`, {
      state: {
        storySource: "home",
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
  };

  return (
    <main className="page home-page">
      <header className="top-bar home-top-bar">
        <div className="home-brand-group">
          <span className="brand-title">{artistName}</span>
          <span className="home-event-meta mono-meta">
            Table prints
          </span>
        </div>
        <button
          type="button"
          className="btn-link btn-link-underline"
          onClick={() => onNavigate("/about")}
        >
          About
        </button>
      </header>

      <section className="home-main">
        <div className="home-collage" aria-label="Featured exhibition prints">
          {stackOrder.map(({ slotIndex, art, className }) => {
            const isHero = slotIndex === 0;
            if (!art) {
              return (
                <div key={slotIndex} className={className} aria-hidden="true">
                  <div className="home-mat-frame">
                    <div className="home-mat-placeholder">
                      Print {slotIndex + 1}
                    </div>
                  </div>
                  {isHero && (
                    <div className="home-hero-caption">
                      <span className="home-hero-title">Table print</span>
                      <span className="home-hero-dims mono-meta">
                        60 × 96 mm
                      </span>
                    </div>
                  )}
                </div>
              );
            }

            const imgSrc = isHero
              ? art.imageUrl ?? art.thumbUrl
              : art.thumbUrl ?? art.imageUrl;
            const href = `/art/${encodeURIComponent(art.slug)}`;

            return (
              <a
                key={art.id}
                href={href}
                className={className}
                aria-label={art.title}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                  e.preventDefault();
                  openArtwork(art);
                }}
              >
                <div className="home-mat-frame">
                  {imgSrc ? (
                    <img
                      src={imgSrc}
                      alt={art.title}
                      className="home-mat-img"
                    />
                  ) : (
                    <div className="home-mat-placeholder">{art.title}</div>
                  )}
                </div>
                {isHero && (
                  <div className="home-hero-caption">
                    <span className="home-hero-title">{art.title}</span>
                    <span className="home-hero-dims mono-meta">
                      {art.medium?.trim() || "60 × 96 mm"}
                    </span>
                  </div>
                )}
              </a>
            );
          })}
        </div>

        <p className="home-intro">
          Point your camera at any print on the table to read the story behind
          it.
        </p>

        <div className="home-actions">
          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={() => onNavigate("/scan")}
          >
            <Camera size={18} strokeWidth={1.75} aria-hidden="true" />
            Scan an artwork
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-block home-secondary-action"
            onClick={() => onNavigate("/gallery")}
          >
            <LayoutGrid size={18} strokeWidth={1.75} aria-hidden="true" />
            Browse all prints
          </button>
        </div>
      </section>
    </main>
  );
}
