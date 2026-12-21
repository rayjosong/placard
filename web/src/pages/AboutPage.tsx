import { Fragment, useEffect, useState } from "react";
import { ArrowLeft, ArrowUpRight, Camera, LayoutGrid } from "lucide-react";
import { getAboutSettings, type AboutSettings } from "../api";
import { track } from "../lib/analytics";
import type { RouteState } from "../lib/router";

interface AboutPageProps {
  onNavigate: (
    to: string,
    options?: { replace?: boolean; state?: RouteState },
  ) => void;
}

const DEFAULT_ABOUT: AboutSettings = {
  artistName: "Your Name",
  exhibitionTitle: "Exhibition",
  bio: "Every piece on display carries a small story. Scan any work or browse the archive to read along.",
  links: [],
};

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
  const [about, setAbout] = useState<AboutSettings>(DEFAULT_ABOUT);

  useEffect(() => {
    let cancelled = false;
    getAboutSettings()
      .then((res) => {
        if (cancelled) return;
        setAbout(res);
      })
      .catch(() => {
        // Retain clean default copy if /api/about is unavailable
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const paragraphs = about.bio.trim().split(/\r?\n\s*\r?\n/);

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
        <p className="series-kicker">{about.exhibitionTitle}</p>
        <h1 className="about-title">{about.artistName}</h1>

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

        {about.links.length > 0 && (
          <nav className="about-links-list" aria-label="Artist links">
            {about.links.map((link, idx) => {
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
            Scan an artwork
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-block"
            onClick={() => onNavigate("/gallery")}
          >
            <LayoutGrid size={18} strokeWidth={1.5} aria-hidden="true" />
            Browse all prints
          </button>
        </div>
      </article>
    </main>
  );
}
