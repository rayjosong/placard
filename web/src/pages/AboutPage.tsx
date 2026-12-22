import { Fragment } from "react";
import { ArrowLeft, ArrowUpRight, Camera, LayoutGrid } from "lucide-react";
import { track } from "../lib/analytics";
import { useSiteConfig } from "../siteConfig";
import type { RouteState } from "../lib/router";

interface AboutPageProps {
  onNavigate: (
    to: string,
    options?: { replace?: boolean; state?: RouteState },
  ) => void;
}

function getSafeUrl(url: string): string | null {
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

export default function AboutPage({ onNavigate }: AboutPageProps) {
  const { identity, labels, features } = useSiteConfig();

  const paragraphs = identity.bio.trim().split(/\r?\n\s*\r?\n/);

  return (
    <main className="page about-page">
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

      <article className="about-article">
        <span aria-hidden="true" className="crop-mark-tl" />
        {identity.logoUrl && (
          <img
            src={identity.logoUrl}
            alt={`${identity.displayName} logo`}
            className="about-logo"
            style={{
              maxWidth: "160px",
              maxHeight: "80px",
              objectFit: "contain",
              alignSelf: "flex-start",
            }}
          />
        )}
        <p className="series-kicker">{identity.exhibitionTitle}</p>
        <h1 className="about-title">{identity.displayName}</h1>
        {identity.tagline.trim() && (
          <p className="muted-text" style={{ margin: 0 }}>
            {identity.tagline}
          </p>
        )}

        <div className="reading-prose">
          {paragraphs.map((paragraph, pIdx) => {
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
          })}
        </div>

        {identity.links.length > 0 && (
          <nav className="about-links-list" aria-label="Artist links">
            {identity.links.map((link, idx) => {
              const safeHref = getSafeUrl(link.url);
              if (!safeHref) return null;
              return (
                <a
                  key={idx}
                  href={safeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="about-link-row"
                  onClick={() => {
                    try {
                      track("external_link_click", {
                        source: "about",
                        host: new URL(safeHref).host,
                      });
                    } catch {
                      track("external_link_click", { source: "about" });
                    }
                  }}
                >
                  <span>{link.label}</span>
                  <ArrowUpRight size={16} strokeWidth={1.5} aria-hidden="true" />
                </a>
              );
            })}
          </nav>
        )}

        <div className="home-actions">
          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={() => onNavigate("/scan")}
          >
            <Camera size={18} strokeWidth={1.5} aria-hidden="true" />
            {labels.scanCta}
          </button>
          {features.gallery && (
            <button
              type="button"
              className="btn btn-secondary btn-block"
              onClick={() => onNavigate("/gallery")}
            >
              <LayoutGrid size={18} strokeWidth={1.5} aria-hidden="true" />
              {labels.browseCta}
            </button>
          )}
        </div>

        {features.placardCredit && (
          <p className="mono-meta muted-text" style={{ margin: 0 }}>
            Powered by Placard
          </p>
        )}
      </article>
    </main>
  );
}
