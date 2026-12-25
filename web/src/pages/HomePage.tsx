import { useEffect, useState } from "react";
import { Camera, LayoutGrid } from "lucide-react";
import { listArtworks, type GalleryArtwork } from "../api";
import { DEFAULT_SITE_CONFIG, useSiteConfig } from "../siteConfig";
import { capitalised, singularNoun } from "../labelCopy";
import type { RouteState } from "../lib/router";

interface HomePageProps {
  onNavigate: (
    to: string,
    options?: { replace?: boolean; state?: RouteState },
  ) => void;
}

export default function HomePage({ onNavigate }: HomePageProps) {
  const [featured, setFeatured] = useState<GalleryArtwork[]>([]);
  const { identity, labels, features } = useSiteConfig();
  const brandTitle =
    identity.displayName.trim() || DEFAULT_SITE_CONFIG.identity.displayName;
  const tagline = identity.tagline.trim();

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
          <span className="brand-title">{brandTitle}</span>
          {tagline && <span className="home-tagline">{tagline}</span>}
          <span className="home-event-meta mono-meta">
            {labels.homeMeta}
          </span>
        </div>
        {features.about && (
          <button
            type="button"
            className="btn-link btn-link-underline"
            onClick={() => onNavigate("/about")}
          >
            About
          </button>
        )}
      </header>

      <section className="home-main">
        <div
          className="home-collage"
          aria-label={`Featured exhibition ${labels.itemPlural}`}
        >
          {stackOrder.map(({ slotIndex, art, className }) => {
            const isHero = slotIndex === 0;
            if (!art) {
              return (
                <div key={slotIndex} className={className} aria-hidden="true">
                  <div className="home-mat-frame">
                    <div className="home-mat-placeholder">
                      {capitalised(singularNoun(labels, "print"))}{" "}
                      {slotIndex + 1}
                    </div>
                  </div>
                  {isHero && (
                    <div className="home-hero-caption">
                      <span className="home-hero-title">
                        Table {singularNoun(labels, "print")}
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
            const heroMedium = art.medium?.trim() ?? "";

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
                    {heroMedium && (
                      <span className="home-hero-dims mono-meta">
                        {heroMedium}
                      </span>
                    )}
                  </div>
                )}
              </a>
            );
          })}
        </div>

        <p className="home-intro">{labels.homeIntro}</p>

        <div className="home-actions">
          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={() => onNavigate("/scan")}
          >
            <Camera size={18} strokeWidth={1.75} aria-hidden="true" />
            {labels.scanCta}
          </button>
          {features.gallery && (
            <button
              type="button"
              className="btn btn-ghost btn-block home-secondary-action"
              onClick={() => onNavigate("/gallery")}
            >
              <LayoutGrid size={18} strokeWidth={1.75} aria-hidden="true" />
              {labels.browseCta}
            </button>
          )}
        </div>
      </section>
    </main>
  );
}
