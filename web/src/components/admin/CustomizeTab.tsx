import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Eye, ImageOff, Trash2 } from "lucide-react";
import {
  deleteSiteLogo,
  getSiteConfig,
  patchSiteConfig,
  uploadSiteLogo,
} from "../../siteApi";
import {
  DEFAULT_SITE_CONFIG,
  FONT_PAIRS,
  SiteConfigContext,
  THEME_PRESETS,
  themeCssVars,
  type FontPair,
  type RadiusStyle,
  type SiteConfig,
  type SiteFeatures,
  type SiteIdentity,
  type SiteLabels,
  type SiteTheme,
  type ThemePreset,
} from "../../siteConfig";
import HomePage from "../../pages/HomePage";
import QrSign from "./QrSign";
import SiteConfigTransfer from "./SiteConfigTransfer";
import "./customize.css";
import type { RouteState } from "../../lib/router";

interface CustomizeTabProps {
  onNavigate?: (
    to: string,
    options?: { replace?: boolean; state?: RouteState },
  ) => void;
  onUnauthorized: () => void;
  /** Lets AdminPage guard tab switches while the draft is dirty. */
  onDirtyChange?: (dirty: boolean) => void;
}

type SectionKey = "identity" | "theme" | "labels" | "features";
type ColorKey = keyof SiteTheme["colors"];

const PRESET_META: Array<{
  preset: Exclude<ThemePreset, "custom">;
  label: string;
  description: string;
}> = [
  { preset: "paper", label: "Paper", description: "Warm paper, vermilion accent" },
  { preset: "gallery", label: "Gallery", description: "White walls, black ink" },
  { preset: "darkroom", label: "Darkroom", description: "Dark ground, ochre accent" },
];

const COLOR_FIELDS: Array<{ key: ColorKey; label: string }> = [
  { key: "background", label: "Background" },
  { key: "surface", label: "Surface" },
  { key: "ink", label: "Ink (text)" },
  { key: "accent", label: "Accent" },
];

const LABEL_FIELDS: Array<{
  key: keyof SiteLabels;
  label: string;
  hint?: string;
  multiline?: boolean;
}> = [
  { key: "itemSingular", label: "Item name (singular)", hint: "For example artwork, print, piece" },
  { key: "itemPlural", label: "Item name (plural)" },
  { key: "homeMeta", label: "Home header note" },
  { key: "homeIntro", label: "Home intro", multiline: true },
  { key: "scanCta", label: "Scan call to action" },
  { key: "browseCta", label: "Browse call to action" },
  { key: "galleryTitle", label: "Gallery title" },
  { key: "storyLabel", label: "Story chapter label" },
  { key: "seriesLabel", label: "Series chapter label" },
];

const FEATURE_FIELDS: Array<{
  key: keyof SiteFeatures;
  label: string;
  description: string;
}> = [
  { key: "gallery", label: "Gallery", description: "Browse-all page and buttons" },
  { key: "about", label: "About page", description: "Public about page and links to it" },
  { key: "share", label: "Share button", description: "Share control on story pages" },
  { key: "placardCredit", label: "Placard credit", description: "Small Powered by Placard line" },
];

/**
 * Honest dirty count (V2 borrow): changed leaf fields vs the saved config.
 * - Identity/labels text fields, theme colours, font pair, corner radius
 *   and feature toggles each count 1 when they differ.
 * - Links count per row: a row added, removed, or with label/url changed
 *   (compared by position) is 1 edit, not 2.
 * - theme.preset is a derived label for the colour set, so a preset tap
 *   counts as its colour changes (up to 4), never double-counted. It
 *   counts 1 on its own only when the colours already match (e.g. naming
 *   a custom set that happens to equal a preset).
 * - identity.logoUrl is excluded: logo upload/remove applies immediately
 *   through its own endpoints and is synced into both copies.
 */
export function countConfigEdits(saved: SiteConfig, draft: SiteConfig): number {
  let count = 0;
  const leaf = (a: unknown, b: unknown) => {
    if (a !== b) count += 1;
  };
  leaf(saved.identity.displayName, draft.identity.displayName);
  leaf(saved.identity.exhibitionTitle, draft.identity.exhibitionTitle);
  leaf(saved.identity.tagline, draft.identity.tagline);
  leaf(saved.identity.bio, draft.identity.bio);
  leaf(saved.identity.howToUse, draft.identity.howToUse);
  const linkRows = Math.max(saved.identity.links.length, draft.identity.links.length);
  for (let i = 0; i < linkRows; i += 1) {
    const a = saved.identity.links[i];
    const b = draft.identity.links[i];
    if (!a || !b || a.label !== b.label || a.url !== b.url) count += 1;
  }
  let colorEdits = 0;
  for (const key of Object.keys(saved.theme.colors) as ColorKey[]) {
    if (saved.theme.colors[key] !== draft.theme.colors[key]) colorEdits += 1;
  }
  count += colorEdits;
  if (colorEdits === 0) leaf(saved.theme.preset, draft.theme.preset);
  leaf(saved.theme.fontPair, draft.theme.fontPair);
  leaf(saved.theme.radius, draft.theme.radius);
  for (const key of Object.keys(saved.labels) as Array<keyof SiteLabels>) {
    leaf(saved.labels[key], draft.labels[key]);
  }
  for (const key of Object.keys(saved.features) as Array<keyof SiteFeatures>) {
    leaf(saved.features[key], draft.features[key]);
  }
  return count;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isUnauthorized(err: unknown): boolean {
  return err instanceof Error && /unauthor|401/i.test(err.message);
}

/* Client-side contrast check, mirroring the server's WCAG AA warning so
   owners see the problem while picking colours, not only after saving. */
function parseHex(value: string): [number, number, number] | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  if (!match) return null;
  const hex =
    match[1].length === 3
      ? match[1].split("").map((c) => c + c).join("")
      : match[1];
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
  ];
}

function luminance([r, g, b]: [number, number, number]): number {
  const channel = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a: string, b: string): number | null {
  const ca = parseHex(a);
  const cb = parseHex(b);
  if (!ca || !cb) return null;
  const [hi, lo] = [luminance(ca), luminance(cb)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function swatchValue(value: string): string {
  const rgb = parseHex(value);
  if (!rgb) return "#000000";
  return `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

export default function CustomizeTab({
  onNavigate,
  onUnauthorized,
  onDirtyChange,
}: CustomizeTabProps) {
  const [saved, setSaved] = useState<SiteConfig | null>(null);
  const [draft, setDraft] = useState<SiteConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [serverWarnings, setServerWarnings] = useState<string[]>([]);
  const [logoBusy, setLogoBusy] = useState(false);
  const [logoError, setLogoError] = useState<string | null>(null);
  const [logoMsg, setLogoMsg] = useState<string | null>(null);

  const editCount = useMemo(
    () => (saved !== null && draft !== null ? countConfigEdits(saved, draft) : 0),
    [saved, draft],
  );
  const dirty = editCount > 0;

  const dirtyCallbackRef = useRef(onDirtyChange);
  dirtyCallbackRef.current = onDirtyChange;
  useEffect(() => {
    dirtyCallbackRef.current?.(dirty);
  }, [dirty]);
  useEffect(
    () => () => {
      dirtyCallbackRef.current?.(false);
    },
    [],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const config = await getSiteConfig();
      setSaved(clone(config));
      setDraft(clone(config));
      setServerWarnings([]);
    } catch (err) {
      if (isUnauthorized(err)) {
        onUnauthorized();
        return;
      }
      setLoadError(
        err instanceof Error ? err.message : "Failed to load site settings.",
      );
    } finally {
      setLoading(false);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    void load();
  }, [load]);

  // Load the draft font pair so the preview shows real type, not fallbacks.
  const draftFontPair = draft?.theme.fontPair;
  useEffect(() => {
    if (!draftFontPair) return;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = FONT_PAIRS[draftFontPair].googleFontsUrl;
    link.dataset.customizePreviewFont = draftFontPair;
    document.head.appendChild(link);
    return () => {
      link.remove();
    };
  }, [draftFontPair]);

  const previewNavigate = useCallback(() => {
    // Preview is inert: buttons show the layout, they do not leave admin.
  }, []);

  if (loading) {
    return (
      <div className="card">
        <p className="muted-text">Loading site settings…</p>
      </div>
    );
  }

  if (!draft || !saved) {
    return (
      <div className="card admin-form customize-section">
        <div className="alert alert-error" role="alert">
          {loadError ?? "Failed to load site settings."}
        </div>
        <div className="form-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void load()}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  const touch = () => {
    setSavedMsg(null);
    setSaveError(null);
  };

  const setIdentity = (patch: Partial<SiteIdentity>) => {
    touch();
    setDraft((prev) =>
      prev ? { ...prev, identity: { ...prev.identity, ...patch } } : prev,
    );
  };

  const setTheme = (patch: Partial<SiteTheme>) => {
    touch();
    setDraft((prev) =>
      prev ? { ...prev, theme: { ...prev.theme, ...patch } } : prev,
    );
  };

  const choosePreset = (preset: Exclude<ThemePreset, "custom">) => {
    setServerWarnings([]);
    setTheme({ preset, colors: { ...THEME_PRESETS[preset] } });
  };

  const setColor = (key: ColorKey, value: string) => {
    // Server warnings describe the last saved colours; once colours move
    // they are stale. The live client check below takes over.
    setServerWarnings([]);
    touch();
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            theme: {
              ...prev.theme,
              preset: "custom",
              colors: { ...prev.theme.colors, [key]: value },
            },
          }
        : prev,
    );
  };

  const setLabels = (patch: Partial<SiteLabels>) => {
    touch();
    setDraft((prev) =>
      prev ? { ...prev, labels: { ...prev.labels, ...patch } } : prev,
    );
  };

  const setFeatures = (patch: Partial<SiteFeatures>) => {
    touch();
    setDraft((prev) =>
      prev ? { ...prev, features: { ...prev.features, ...patch } } : prev,
    );
  };

  const resetSection = (section: SectionKey) => {
    touch();
    if (section === "theme") setServerWarnings([]);
    setDraft((prev) => {
      if (!prev) return prev;
      const defaults = clone(DEFAULT_SITE_CONFIG);
      if (section === "identity") {
        // Logo changes apply immediately via their own endpoints, so a
        // form reset must not silently clear the saved logo on next save.
        return {
          ...prev,
          identity: { ...defaults.identity, logoUrl: prev.identity.logoUrl },
        };
      }
      return { ...prev, [section]: defaults[section] };
    });
  };

  const applyLogoResult = (config: SiteConfig) => {
    // Logo upload/remove is immediate and outside the draft: sync only
    // logoUrl into both copies so other unsaved edits stay dirty as-is.
    const logoUrl = config.identity.logoUrl;
    setSaved((prev) =>
      prev ? { ...prev, identity: { ...prev.identity, logoUrl } } : prev,
    );
    setDraft((prev) =>
      prev ? { ...prev, identity: { ...prev.identity, logoUrl } } : prev,
    );
  };

  const handleLogoUpload = async (file: File) => {
    setLogoBusy(true);
    setLogoError(null);
    setLogoMsg(null);
    try {
      const res = await uploadSiteLogo(file);
      applyLogoResult(res.config);
      setLogoMsg("Logo updated and live now.");
    } catch (err) {
      if (isUnauthorized(err)) {
        onUnauthorized();
        return;
      }
      setLogoError(err instanceof Error ? err.message : "Logo upload failed.");
    } finally {
      setLogoBusy(false);
    }
  };

  const handleLogoRemove = async () => {
    setLogoBusy(true);
    setLogoError(null);
    setLogoMsg(null);
    try {
      const res = await deleteSiteLogo();
      applyLogoResult(res.config);
      setLogoMsg("Logo removed and live now.");
    } catch (err) {
      if (isUnauthorized(err)) {
        onUnauthorized();
        return;
      }
      setLogoError(err instanceof Error ? err.message : "Logo removal failed.");
    } finally {
      setLogoBusy(false);
    }
  };

  const handleImportConfig = (config: SiteConfig) => {
    // Import loads into the draft only. The preview updates, the
    // dirty count reflects the change, and Save persists through the
    // usual PATCH. Server warnings described the old colours.
    touch();
    setServerWarnings([]);
    setDraft(clone(config));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    setSavedMsg(null);
    try {
      const { identity, theme, labels, features } = draft;
      const res = await patchSiteConfig({
        identity: {
          displayName: identity.displayName,
          exhibitionTitle: identity.exhibitionTitle,
          tagline: identity.tagline,
          bio: identity.bio,
          howToUse: identity.howToUse,
          links: identity.links.filter(
            (l) => l.label.trim() && l.url.trim(),
          ),
          // logoUrl omitted on purpose: the logo endpoints own it.
        },
        theme: clone(theme),
        labels: clone(labels),
        features: clone(features),
      });
      setSaved(clone(res.config));
      setDraft(clone(res.config));
      setServerWarnings(res.warnings ?? []);
      setSavedMsg("Saved. Your public site now uses these settings.");
    } catch (err) {
      if (isUnauthorized(err)) {
        onUnauthorized();
        return;
      }
      setSaveError(
        err instanceof Error ? err.message : "Failed to save site settings.",
      );
    } finally {
      setSaving(false);
    }
  };

  const clientWarnings: Partial<Record<ColorKey, string>> = {};
  for (const key of ["ink", "accent"] as const) {
    const failures: string[] = [];
    for (const ground of ["background", "surface"] as const) {
      const ratio = contrastRatio(
        draft.theme.colors[key],
        draft.theme.colors[ground],
      );
      if (ratio !== null && ratio < 4.5) {
        failures.push(
          `Low contrast on the ${ground} (${ratio.toFixed(1)}:1).`,
        );
      }
    }
    if (failures.length > 0) {
      clientWarnings[key] =
        failures.join(" ") +
        " Aim for at least 4.5:1 so visitors can read it.";
    }
  }

  const sectionHeader = (
    section: SectionKey,
    title: string,
    subtitle: string,
    extra?: React.ReactNode,
  ) => (
    <div className="section-header-row customize-section-head">
      <div className="customize-section-titles">
        <h2>{title}</h2>
        <p className="muted-text small-note">{subtitle}</p>
      </div>
      <div className="customize-section-actions">
        {extra}
        <button
          type="button"
          className="btn btn-secondary btn-sm customize-reset"
          aria-label={`Reset ${title} to defaults`}
          onClick={() => resetSection(section)}
        >
          Reset to defaults
        </button>
      </div>
    </div>
  );

  return (
    <div className="customize-layout customize-v1">
      <form className="customize-form" onSubmit={handleSave}>
        {/* ---------- Identity (includes the old About tab fields) ---------- */}
        <section className="card admin-form customize-section" aria-label="Identity">
          {sectionHeader(
            "identity",
            "Identity",
            "Artist details, exhibition title, and visitor guidance",
            onNavigate ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onNavigate("/about")}
              >
                <Eye size={14} strokeWidth={1.75} aria-hidden="true" />
                Preview about page
              </button>
            ) : undefined,
          )}

          <div className="form-grid-2">
            <label className="field">
              <span>Display name</span>
              <input
                type="text"
                className="input"
                value={draft.identity.displayName}
                onChange={(e) => setIdentity({ displayName: e.target.value })}
              />
            </label>
            <label className="field">
              <span>Exhibition title</span>
              <input
                type="text"
                className="input"
                value={draft.identity.exhibitionTitle}
                onChange={(e) =>
                  setIdentity({ exhibitionTitle: e.target.value })
                }
              />
            </label>
          </div>

          <label className="field">
            <span>Tagline</span>
            <input
              type="text"
              className="input"
              value={draft.identity.tagline}
              onChange={(e) => setIdentity({ tagline: e.target.value })}
            />
          </label>

          <div className="field">
            <span>Logo</span>
            <div className="customize-logo-row">
              {draft.identity.logoUrl ? (
                <img
                  className="customize-logo-preview"
                  src={draft.identity.logoUrl}
                  alt="Site logo"
                />
              ) : (
                <span className="customize-logo-empty" aria-hidden="true">
                  <ImageOff size={18} strokeWidth={1.75} />
                </span>
              )}
              <div className="customize-logo-actions">
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  aria-label="Upload logo"
                  disabled={logoBusy}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void handleLogoUpload(file);
                  }}
                />
                {draft.identity.logoUrl && (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={logoBusy}
                    onClick={() => void handleLogoRemove()}
                  >
                    <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                    Remove logo
                  </button>
                )}
              </div>
            </div>
            <p className="muted-text small-note">
              PNG, JPG or WebP, up to 2 MB. Logo changes apply immediately,
              without waiting for Save.
            </p>
            {logoError && (
              <div className="alert alert-error" role="alert">
                {logoError}
              </div>
            )}
            {logoMsg && (
              <div className="alert alert-ok" role="status">
                {logoMsg}
              </div>
            )}
          </div>

          <label className="field">
            <span>Artist bio</span>
            <textarea
              className="input textarea"
              rows={5}
              value={draft.identity.bio}
              onChange={(e) => setIdentity({ bio: e.target.value })}
            />
          </label>

          <label className="field">
            <span>How to use this (Story deck slide)</span>
            <textarea
              className="input textarea"
              rows={4}
              value={draft.identity.howToUse}
              onChange={(e) => setIdentity({ howToUse: e.target.value })}
              placeholder="Shown after The story in each print's deck. Leave blank to hide."
            />
          </label>

          <div className="field">
            <span>Links</span>
            <div className="drafts-list">
              {draft.identity.links.map((link, idx) => (
                <div key={idx} className="form-grid-2 customize-link-row">
                  <input
                    type="text"
                    className="input"
                    placeholder="Label (e.g. Instagram)"
                    aria-label={`Link ${idx + 1} label`}
                    value={link.label}
                    onChange={(e) =>
                      setIdentity({
                        links: draft.identity.links.map((item, i) =>
                          i === idx ? { ...item, label: e.target.value } : item,
                        ),
                      })
                    }
                  />
                  <div className="admin-toolbar">
                    <input
                      type="url"
                      className="input"
                      placeholder="https://…"
                      aria-label={`Link ${idx + 1} URL`}
                      value={link.url}
                      onChange={(e) =>
                        setIdentity({
                          links: draft.identity.links.map((item, i) =>
                            i === idx ? { ...item, url: e.target.value } : item,
                          ),
                        })
                      }
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        setIdentity({
                          links: draft.identity.links.filter(
                            (_, i) => i !== idx,
                          ),
                        })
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
                  setIdentity({
                    links: [...draft.identity.links, { label: "", url: "" }],
                  })
                }
              >
                + Add link
              </button>
            </div>
          </div>
        </section>

        {/* ---------- Theme ---------- */}
        <section className="card admin-form customize-section" aria-label="Theme">
          {sectionHeader("theme", "Theme", "Whole-card presets, custom palette, typography, and corner radius")}

          <div className="field">
            <span>Preset</span>
            <div className="customize-presets">
              {PRESET_META.map(({ preset, label, description }) => {
                const colors = THEME_PRESETS[preset];
                const active = draft.theme.preset === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    className={`customize-preset${active ? " is-active" : ""}`}
                    aria-pressed={active}
                    aria-label={`${label} preset. ${description}`}
                    onClick={() => choosePreset(preset)}
                  >
                    <span
                      className="customize-preset-mini"
                      aria-hidden="true"
                      style={{ background: colors.background, color: colors.ink }}
                    >
                      <span className="customize-preset-mini-meta">
                        {draft.labels.homeMeta || "Home"}
                      </span>
                      <span className="customize-preset-mini-title">
                        {draft.identity.displayName.trim() || label}
                      </span>
                      <span className="customize-preset-mini-collage">
                        <span
                          className="customize-preset-mini-mat is-back-left"
                          style={{ background: colors.surface }}
                        />
                        <span
                          className="customize-preset-mini-mat is-back-right"
                          style={{ background: colors.surface }}
                        />
                        <span
                          className="customize-preset-mini-mat is-hero"
                          style={{ background: colors.surface }}
                        >
                          <span
                            className="customize-preset-mini-stamp"
                            style={{ background: colors.accent }}
                          />
                        </span>
                      </span>
                      <span
                        className="customize-preset-mini-cta"
                        style={{ background: colors.ink, color: colors.background }}
                      >
                        {draft.labels.scanCta}
                      </span>
                    </span>
                    <span className="customize-preset-foot">
                      <span className="customize-preset-name">{label}</span>
                      {active ? (
                        <span className="customize-preset-selected">Selected</span>
                      ) : (
                        <span className="customize-preset-desc">{description}</span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
            {draft.theme.preset === "custom" && (
              <p className="muted-text small-note" role="status">
                Custom colours. Pick a preset above to start from it again.
              </p>
            )}
          </div>

          <div className="customize-colors">
            {COLOR_FIELDS.map(({ key, label }) => (
              <div key={key} className="field">
                <span>{label}</span>
                <div className="customize-color-row">
                  <input
                    type="color"
                    className="customize-swatch"
                    aria-label={`${label} colour picker`}
                    value={swatchValue(draft.theme.colors[key])}
                    onChange={(e) => setColor(key, e.target.value)}
                  />
                  <input
                    type="text"
                    className="input customize-hex"
                    aria-label={`${label} hex`}
                    value={draft.theme.colors[key]}
                    spellCheck={false}
                    onChange={(e) => setColor(key, e.target.value)}
                  />
                </div>
                {clientWarnings[key] && (
                  <p className="customize-warning" role="status">
                    {clientWarnings[key]}
                  </p>
                )}
              </div>
            ))}
          </div>

          {serverWarnings.length > 0 && (
            <div className="alert alert-warn" role="status">
              <ul className="customize-warning-list">
                {serverWarnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="form-grid-2">
            <label className="field">
              <span>Font pair</span>
              <select
                className="input"
                value={draft.theme.fontPair}
                onChange={(e) =>
                  setTheme({ fontPair: e.target.value as FontPair })
                }
              >
                <option value="jakarta-serif">Plus Jakarta Sans + Source Serif</option>
                <option value="inter-serif">Inter + Source Serif</option>
                <option value="fraunces-sans">Fraunces + Inter</option>
              </select>
            </label>
            <label className="field">
              <span>Corner radius</span>
              <select
                className="input"
                value={draft.theme.radius}
                onChange={(e) =>
                  setTheme({ radius: e.target.value as RadiusStyle })
                }
              >
                <option value="sharp">Sharp</option>
                <option value="soft">Soft</option>
                <option value="round">Round</option>
              </select>
            </label>
          </div>

          {(() => {
            const ratios = {
              inkOnBackground: contrastRatio(
                draft.theme.colors.ink,
                draft.theme.colors.background,
              ),
              accentOnBackground: contrastRatio(
                draft.theme.colors.accent,
                draft.theme.colors.background,
              ),
              inkOnSurface: contrastRatio(
                draft.theme.colors.ink,
                draft.theme.colors.surface,
              ),
              accentOnSurface: contrastRatio(
                draft.theme.colors.accent,
                draft.theme.colors.surface,
              ),
            };
            if (Object.values(ratios).some((r) => r === null)) return null;
            const pass = Object.values(ratios).every(
              (r) => r !== null && r >= 4.5,
            );
            const fmt = (r: number | null) =>
              r === null
                ? ""
                : `${r.toFixed(1)}:1 (AA ${r >= 4.5 ? "Pass" : "Fail"})`;
            return (
              <div
                className={`customize-contrast-bar${pass ? "" : " is-fail"}`}
                role="status"
              >
                <span className="customize-contrast-dot" aria-hidden="true" />
                <span className="customize-contrast-readout">
                  <span>
                    Contrast check: Ink on Background{" "}
                    {fmt(ratios.inkOnBackground)} · Accent{" "}
                    {fmt(ratios.accentOnBackground)}
                  </span>
                  <span>
                    Ink on Surface {fmt(ratios.inkOnSurface)} · Accent{" "}
                    {fmt(ratios.accentOnSurface)}
                  </span>
                </span>
                <span className="customize-contrast-note">
                  {pass ? "No warnings" : "Below 4.5:1"}
                </span>
              </div>
            );
          })()}
        </section>

        {/* ---------- Labels ---------- */}
        <section className="card admin-form customize-section" aria-label="Labels">
          {sectionHeader("labels", "Labels", "Vocabulary and calls to action shown across your public pages")}
          <div className="form-grid-2">
            {LABEL_FIELDS.filter((f) => !f.multiline).map(
              ({ key, label, hint }) => (
                <label key={key} className="field">
                  <span>{label}</span>
                  <input
                    type="text"
                    className="input"
                    value={draft.labels[key]}
                    onChange={(e) => setLabels({ [key]: e.target.value })}
                  />
                  {hint && <span className="muted-text small-note">{hint}</span>}
                </label>
              ),
            )}
          </div>
          {LABEL_FIELDS.filter((f) => f.multiline).map(({ key, label }) => (
            <label key={key} className="field">
              <span>{label}</span>
              <textarea
                className="input textarea"
                rows={3}
                value={draft.labels[key]}
                onChange={(e) => setLabels({ [key]: e.target.value })}
              />
            </label>
          ))}
        </section>

        {/* ---------- Features ---------- */}
        <section className="card admin-form customize-section" aria-label="Features">
          {sectionHeader("features", "Features", "Enable or hide visitor-facing pages and attribution")}
          <div className="customize-toggles">
            {FEATURE_FIELDS.map(({ key, label, description }) => (
              <label key={key} className="customize-toggle">
                <input
                  type="checkbox"
                  checked={draft.features[key]}
                  onChange={(e) =>
                    setFeatures({ [key]: e.target.checked })
                  }
                />
                <span className="customize-toggle-text">
                  <span>{label}</span>
                  <span className="muted-text small-note">{description}</span>
                </span>
              </label>
            ))}
          </div>
        </section>

        {/* ---------- Backup and transfer ---------- */}
        <section
          className="card admin-form customize-section"
          aria-label="Backup and transfer"
        >
          <SiteConfigTransfer
            saved={saved}
            draft={draft}
            dirty={dirty}
            disabled={saving}
            onImport={handleImportConfig}
          />
        </section>

        {/* ---------- QR sign (issue 5) ----------
            Uses the SAVED config, not the draft, so the printed sign
            always matches the live site. */}
        <section
          className="card admin-form customize-section"
          aria-label="QR sign"
          data-testid="qr-sign-slot"
        >
          <QrSign config={saved} />
        </section>

        {/* ---------- Save bar ---------- */}
        <div className="customize-savebar">
          {saveError && (
            <div className="alert alert-error" role="alert">
              {saveError}
            </div>
          )}
          {savedMsg && (
            <div className="alert alert-ok" role="status">
              {savedMsg}
            </div>
          )}
          <div className="customize-savebar-row">
            <span
              className={`customize-savebar-status${dirty ? " is-dirty" : ""}`}
              role="status"
            >
              <span className="customize-savebar-dot" aria-hidden="true" />
              {dirty
                ? `Unsaved draft · ${editCount} edit${editCount === 1 ? "" : "s"}`
                : "All changes saved"}
            </span>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!dirty || saving}
            >
              {saving ? "Saving…" : "Save changes"}
            </button>
          </div>
        </div>
      </form>

      {/* ---------- Live preview ---------- */}
      <aside className="customize-preview-pane" aria-label="Live preview">
        <div className="customize-preview-head">
          <div className="customize-preview-titles">
            <h2>Live Preview</h2>
            <span className="muted-text small-note">
              Home, phone width. Draft changes show here before saving.
            </span>
          </div>
          <span className="customize-preview-meta">
            390 × 844{dirty ? " · draft" : ""}
          </span>
        </div>
        <div className="customize-preview-frame">
          <div
            className="customize-preview"
            style={themeCssVars(draft.theme) as React.CSSProperties}
          >
            <SiteConfigContext.Provider value={draft}>
              <HomePage onNavigate={previewNavigate} />
            </SiteConfigContext.Provider>
          </div>
        </div>
      </aside>
    </div>
  );
}
