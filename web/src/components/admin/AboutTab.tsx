import { useCallback, useEffect, useState } from "react";
import { Eye } from "lucide-react";
import {
  ApiError,
  getAdminSettings,
  updateAdminSettings,
  type AboutLink,
} from "../../api";
import type { RouteState } from "../../lib/router";

interface AboutTabProps {
  onNavigate?: (
    to: string,
    options?: { replace?: boolean; state?: RouteState },
  ) => void;
  onUnauthorized: () => void;
}

export default function AboutTab({ onNavigate, onUnauthorized }: AboutTabProps) {
  const [artistName, setArtistName] = useState("");
  const [exhibitionTitle, setExhibitionTitle] = useState("");
  const [bio, setBio] = useState("");
  const [howToUse, setHowToUse] = useState("");
  const [links, setLinks] = useState<AboutLink[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await getAdminSettings();
      setArtistName(data.artistName);
      setExhibitionTitle(data.exhibitionTitle);
      setBio(data.bio);
      setHowToUse(data.howToUse ?? "");
      setLinks(data.links);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load settings.");
    } finally {
      setLoading(false);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSavedMsg(null);
    try {
      const updated = await updateAdminSettings({
        artistName,
        exhibitionTitle,
        bio,
        howToUse,
        links: links.filter((l) => l.label.trim() && l.url.trim()),
      });
      setArtistName(updated.artistName);
      setExhibitionTitle(updated.exhibitionTitle);
      setBio(updated.bio);
      setHowToUse(updated.howToUse ?? "");
      setLinks(updated.links);
      setSavedMsg("Saved exhibition bio and links.");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to save settings.");
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <p className="muted-text">Loading artist bio…</p>
      </div>
    );
  }

  return (
    <section className="admin-section">
      <form className="card admin-form" onSubmit={handleSave}>
        <div className="section-header-row">
          <h2>Exhibition and artist bio</h2>
          {onNavigate && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onNavigate("/about")}
            >
              <Eye size={14} strokeWidth={1.75} aria-hidden="true" />
              Preview about page
            </button>
          )}
        </div>

        {error && (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        )}
        {savedMsg && (
          <div className="alert alert-ok" role="status">
            {savedMsg}
          </div>
        )}

        <div className="form-grid-2">
          <label className="field">
            <span>Artist name</span>
            <input
              type="text"
              className="input"
              value={artistName}
              onChange={(e) => setArtistName(e.target.value)}
            />
          </label>

          <label className="field">
            <span>Exhibition kicker</span>
            <input
              type="text"
              className="input"
              value={exhibitionTitle}
              onChange={(e) => setExhibitionTitle(e.target.value)}
            />
          </label>
        </div>

        <label className="field">
          <span>Artist bio</span>
          <textarea
            className="input textarea"
            rows={5}
            value={bio}
            onChange={(e) => setBio(e.target.value)}
          />
        </label>

        <label className="field">
          <span>How to use this (Story deck slide)</span>
          <textarea
            className="input textarea"
            rows={4}
            value={howToUse}
            onChange={(e) => setHowToUse(e.target.value)}
            placeholder="Shown after The story in each print's deck. Leave blank to hide."
          />
        </label>

        <div className="field">
          <span>Links</span>
          <div className="drafts-list">
            {links.map((link, idx) => (
              <div key={idx} className="form-grid-2">
                <input
                  type="text"
                  className="input"
                  placeholder="Label (e.g. Instagram)"
                  value={link.label}
                  onChange={(e) =>
                    setLinks((prev) =>
                      prev.map((item, i) =>
                        i === idx ? { ...item, label: e.target.value } : item,
                      ),
                    )
                  }
                />
                <div className="admin-toolbar">
                  <input
                    type="url"
                    className="input"
                    placeholder="https://…"
                    value={link.url}
                    onChange={(e) =>
                      setLinks((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, url: e.target.value } : item,
                        ),
                      )
                    }
                  />
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() =>
                      setLinks((prev) => prev.filter((_, i) => i !== idx))
                    }
                  >
                    Remove
                  </button>
                </div>
              </div>
            ))}
          </div>
          <div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() =>
                setLinks((prev) => [...prev, { label: "", url: "" }])
              }
            >
              + Add link
            </button>
          </div>
        </div>

        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? "Saving…" : "Save About Page"}
          </button>
        </div>
      </form>
    </section>
  );
}
