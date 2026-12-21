import { useEffect, useState } from "react";
import { ArrowLeft, Eye, EyeOff, ShieldCheck } from "lucide-react";
import { getAdminSession } from "../api";
import {
  clearAdminSessionHint,
  hasAdminSessionHint,
  isAdminPreviewHidden,
  setAdminPreviewHidden,
} from "../lib/adminPreview";
import type { RouteState } from "../lib/router";

interface AdminPreviewBarProps {
  routeName: string;
  onNavigate: (
    to: string,
    options?: { replace?: boolean; state?: RouteState },
  ) => void;
  onExpandedChange: (expanded: boolean) => void;
}

const PAGE_LABELS: Record<string, string> = {
  home: "Home",
  scan: "Scanner",
  gallery: "Gallery",
  story: "Story",
  about: "About",
  "not-found": "Not found",
};

const NAV_LINKS = [
  { routeName: "home", label: "Home", to: "/" },
  { routeName: "scan", label: "Scanner", to: "/scan" },
  { routeName: "gallery", label: "Gallery", to: "/gallery" },
  { routeName: "about", label: "About", to: "/about" },
] as const;

/**
 * Chrome shown only to a signed-in admin previewing the public site.
 * Renders nothing for visitors: without the local hint left by
 * AdminPage it does not even ask the server about the session.
 */
export default function AdminPreviewBar({
  routeName,
  onNavigate,
  onExpandedChange,
}: AdminPreviewBarProps) {
  const [authenticated, setAuthenticated] = useState(false);
  const [hidden, setHidden] = useState(() => isAdminPreviewHidden());

  useEffect(() => {
    if (!hasAdminSessionHint()) {
      setAuthenticated(false);
      return;
    }
    let cancelled = false;
    getAdminSession()
      .then((res) => {
        if (cancelled) return;
        if (!res.authenticated) {
          clearAdminSessionHint();
        }
        setAuthenticated(res.authenticated);
      })
      .catch(() => {
        if (!cancelled) setAuthenticated(false);
      });
    return () => {
      cancelled = true;
    };
  }, [routeName]);

  const expanded = authenticated && !hidden;

  useEffect(() => {
    onExpandedChange(expanded);
    return () => onExpandedChange(false);
  }, [expanded, onExpandedChange]);

  if (!authenticated) {
    return null;
  }

  const toggleHidden = (next: boolean) => {
    setAdminPreviewHidden(next);
    setHidden(next);
  };

  if (hidden) {
    return (
      <button
        type="button"
        className="admin-preview-tab"
        aria-label="Show admin preview bar"
        title="Show admin preview bar"
        onClick={() => toggleHidden(false)}
      >
        <ShieldCheck size={16} strokeWidth={1.75} aria-hidden="true" />
        <Eye size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
    );
  }

  return (
    <div className="admin-preview-bar" role="navigation" aria-label="Admin preview">
      <span className="admin-preview-identity">
        <span className="admin-preview-dot" aria-hidden="true" />
        <strong>Admin preview</strong>
        <span className="admin-preview-page">
          {PAGE_LABELS[routeName] ?? routeName}
        </span>
      </span>

      <span className="admin-preview-links">
        {NAV_LINKS.map((link) => (
          <button
            key={link.routeName}
            type="button"
            className={`admin-preview-link${routeName === link.routeName ? " is-active" : ""}`}
            aria-current={routeName === link.routeName ? "page" : undefined}
            onClick={() => onNavigate(link.to)}
          >
            {link.label}
          </button>
        ))}
      </span>

      <span className="admin-preview-actions">
        <button
          type="button"
          className="admin-preview-back"
          onClick={() => onNavigate("/admin")}
        >
          <ArrowLeft size={15} strokeWidth={1.75} aria-hidden="true" />
          Back to admin
        </button>
        <button
          type="button"
          className="admin-preview-hide"
          aria-label="Hide admin preview bar"
          title="Hide admin preview bar"
          onClick={() => toggleHidden(true)}
        >
          <EyeOff size={15} strokeWidth={1.75} aria-hidden="true" />
          <span>Hide</span>
        </button>
      </span>
    </div>
  );
}
