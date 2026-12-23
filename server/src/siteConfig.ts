/**
 * Site config document (Placard P0, issue 1): resolution, validation,
 * deep-merge writes and persistence for the `site_config` key in
 * `site_settings`, plus the legacy About compatibility shim data.
 *
 * Schema and defaults live in the frozen contract (siteConfigTypes.ts).
 * Resolution order for reads: stored `site_config`, else synthesised from
 * the legacy `about` document and env fallbacks, else built-in defaults.
 * Every write persists both `site_config` and the legacy `about` subset so
 * the two documents never drift during the transition.
 */
import type Database from "better-sqlite3";
import { getSiteSetting, setSiteSetting } from "./db.js";
import {
  DEFAULT_SITE_CONFIG,
  THEME_PRESETS,
  type FontPair,
  type RadiusStyle,
  type SiteConfig,
  type SiteConfigResponse,
  type ThemePreset,
} from "./siteConfigTypes.js";

export const SITE_CONFIG_KEY = "site_config";
export const ABOUT_SETTINGS_KEY = "about";

/** logoUrl values this server will honour: only files the logo upload
 * endpoint wrote under uploads/branding/. Anything else reads as null. */
export const LOGO_URL_PATTERN = /^\/media\/branding\/[a-zA-Z0-9._-]+$/;

export class SiteConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SiteConfigValidationError";
  }
}

/** Legacy About document shape (GET /api/about, /api/admin/settings). */
export interface AboutSettingsDoc {
  artistName: string;
  exhibitionTitle: string;
  bio: string;
  howToUse: string;
  links: Array<{ label: string; url: string }>;
}

const PRESETS: readonly ThemePreset[] = ["paper", "gallery", "darkroom", "custom"];
const FONT_PAIRS: readonly FontPair[] = [
  "jakarta-serif",
  "inter-serif",
  "fraunces-sans",
];
const RADIUS_STYLES: readonly RadiusStyle[] = ["sharp", "soft", "round"];

const HEX_COLOR_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const MAX_LINKS = 20;
const MAX_LINK_LABEL_LENGTH = 60;
const MAX_LINK_URL_LENGTH = 2048;

/** String length caps per spec: names 80, tagline 140, labels 60,
 * homeIntro/howToUse 500, bio 2000. */
const IDENTITY_CAPS = {
  displayName: 80,
  exhibitionTitle: 80,
  tagline: 140,
  bio: 2000,
  howToUse: 500,
} as const;

const LABEL_CAPS = {
  itemSingular: 60,
  itemPlural: 60,
  homeMeta: 60,
  homeIntro: 500,
  scanCta: 60,
  browseCta: 60,
  galleryTitle: 60,
  storyLabel: 60,
  seriesLabel: 60,
} as const;

type IdentityStringField = keyof typeof IDENTITY_CAPS;
type LabelField = keyof typeof LABEL_CAPS;
type ColorField = keyof SiteConfig["theme"]["colors"];
type FeatureField = keyof SiteConfig["features"];

const COLOR_FIELDS: readonly ColorField[] = [
  "background",
  "surface",
  "ink",
  "accent",
];
const FEATURE_FIELDS: readonly FeatureField[] = [
  "gallery",
  "about",
  "share",
  "placardCredit",
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneDefaults(): SiteConfig {
  return structuredClone(DEFAULT_SITE_CONFIG);
}

/** "#AbC" -> "#aabbcc"; "#AABBCC" -> "#aabbcc". Null when not hex. */
export function normalizeHexColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!HEX_COLOR_PATTERN.test(trimmed)) return null;
  const hex = trimmed.slice(1).toLowerCase();
  if (hex.length === 3) {
    return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
  }
  return `#${hex}`;
}

/**
 * A link URL is only honoured when it is an absolute http(s) URL with
 * no embedded credentials and no whitespace/control characters (the URL
 * parser silently strips tabs/newlines, so "https://exa\tmple.com"
 * would otherwise be stored in a form other consumers may read
 * differently). Shared by the write path and every read path.
 */
function isSafeLinkUrl(url: string): boolean {
  if (/[\s\u0000-\u001f\u007f]/.test(url)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  return !parsed.username && !parsed.password;
}

/**
 * Read-path link sanitisation: stored, legacy and env-seeded links get
 * the same scheme/credential rules as the PATCH write path, so a
 * hand-edited or pre-P0 document can never surface a javascript:/data:
 * href through /api/site or /api/about. Count is capped at the
 * write-path maximum; label/url lengths are left alone so legacy
 * values survive a round-trip.
 */
function sanitizeLinks(raw: unknown): Array<{ label: string; url: string }> {
  if (!Array.isArray(raw)) return [];
  const links: Array<{ label: string; url: string }> = [];
  for (const item of raw) {
    if (links.length >= MAX_LINKS) break;
    if (!isPlainObject(item)) continue;
    if (typeof item.label !== "string" || typeof item.url !== "string") {
      continue;
    }
    const label = item.label.trim();
    const url = item.url.trim();
    if (!label || !isSafeLinkUrl(url)) continue;
    links.push({ label, url });
  }
  return links;
}

/**
 * Overlay a stored (possibly hand-edited or partial) document onto the
 * defaults, keeping only values of the right shape. Invalid colours/enums
 * and empty label/name strings fall back to defaults; string lengths are
 * not truncated here (caps are enforced on the PATCH write path, and legacy
 * About/env values carried into the document must survive a round-trip).
 */
function sanitizeStoredConfig(parsed: Record<string, unknown>): SiteConfig {
  const config = cloneDefaults();
  const defaults = DEFAULT_SITE_CONFIG;

  if (isPlainObject(parsed.identity)) {
    const identity = parsed.identity;
    for (const field of Object.keys(IDENTITY_CAPS) as IdentityStringField[]) {
      const value = identity[field];
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (trimmed) {
        config.identity[field] = trimmed;
      } else if (field === "tagline" || field === "howToUse") {
        // These two may legitimately be empty (tagline default is "",
        // legacy About allowed clearing howToUse).
        config.identity[field] = "";
      } else {
        config.identity[field] = defaults.identity[field];
      }
    }
    config.identity.logoUrl =
      typeof identity.logoUrl === "string" &&
      LOGO_URL_PATTERN.test(identity.logoUrl)
        ? identity.logoUrl
        : null;
    config.identity.links = sanitizeLinks(identity.links);
  }

  if (isPlainObject(parsed.theme)) {
    const theme = parsed.theme;
    if (
      typeof theme.preset === "string" &&
      (PRESETS as readonly string[]).includes(theme.preset)
    ) {
      config.theme.preset = theme.preset as ThemePreset;
    }
    if (
      typeof theme.fontPair === "string" &&
      (FONT_PAIRS as readonly string[]).includes(theme.fontPair)
    ) {
      config.theme.fontPair = theme.fontPair as FontPair;
    }
    if (
      typeof theme.radius === "string" &&
      (RADIUS_STYLES as readonly string[]).includes(theme.radius)
    ) {
      config.theme.radius = theme.radius as RadiusStyle;
    }
    if (isPlainObject(theme.colors)) {
      for (const field of COLOR_FIELDS) {
        const normalized = normalizeHexColor(theme.colors[field]);
        if (normalized) config.theme.colors[field] = normalized;
      }
    }
  }

  if (isPlainObject(parsed.labels)) {
    for (const field of Object.keys(LABEL_CAPS) as LabelField[]) {
      const value = parsed.labels[field];
      if (typeof value === "string" && value.trim()) {
        config.labels[field] = value.trim();
      }
    }
  }

  if (isPlainObject(parsed.features)) {
    for (const field of FEATURE_FIELDS) {
      const value = parsed.features[field];
      if (typeof value === "boolean") config.features[field] = value;
    }
  }

  return config;
}

function envTrimmed(name: string): string {
  return process.env[name]?.trim() ?? "";
}

/**
 * Identity synthesised from the legacy `about` document plus env fallbacks,
 * matching the pre-P0 readAboutSettings behaviour field for field: a stored
 * non-empty value wins, then env, then the default. howToUse is the one
 * field where a stored empty string is honoured (it could be cleared).
 * Links come from the stored document when present, else from the
 * ARTIST_INSTAGRAM / ARTIST_WEBSITE env vars.
 */
function synthesizeIdentity(db: Database.Database): SiteConfig["identity"] {
  const defaults = DEFAULT_SITE_CONFIG.identity;
  const raw = getSiteSetting(db, ABOUT_SETTINGS_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isPlainObject(parsed)) {
        const pick = (
          value: unknown,
          envName: string,
          fallback: string
        ): string =>
          typeof value === "string" && value.trim()
            ? value
            : envTrimmed(envName) || fallback;
        return {
          displayName: pick(parsed.artistName, "ARTIST_NAME", defaults.displayName),
          exhibitionTitle: pick(
            parsed.exhibitionTitle,
            "EXHIBITION_TITLE",
            defaults.exhibitionTitle
          ),
          tagline: "",
          bio: pick(parsed.bio, "ARTIST_BIO", defaults.bio),
          howToUse:
            typeof parsed.howToUse === "string"
              ? parsed.howToUse
              : envTrimmed("HOW_TO_USE_TEXT") || defaults.howToUse,
          logoUrl: null,
          links: sanitizeLinks(parsed.links),
        };
      }
    } catch {
      // Malformed legacy document: fall through to env/defaults.
    }
  }

  const links = sanitizeLinks([
    ...(envTrimmed("ARTIST_INSTAGRAM")
      ? [{ label: "Instagram", url: envTrimmed("ARTIST_INSTAGRAM") }]
      : []),
    ...(envTrimmed("ARTIST_WEBSITE")
      ? [{ label: "Website", url: envTrimmed("ARTIST_WEBSITE") }]
      : []),
  ]);

  return {
    displayName: envTrimmed("ARTIST_NAME") || defaults.displayName,
    exhibitionTitle:
      envTrimmed("EXHIBITION_TITLE") || defaults.exhibitionTitle,
    tagline: "",
    bio: envTrimmed("ARTIST_BIO") || defaults.bio,
    howToUse: envTrimmed("HOW_TO_USE_TEXT") || defaults.howToUse,
    logoUrl: null,
    links,
  };
}

/**
 * Read the effective site config: stored `site_config` if present and
 * parseable, else defaults with identity synthesised from the legacy
 * `about` document and env fallbacks. A malformed stored document falls
 * back safely instead of throwing. Once `site_config` is saved it wins
 * over env.
 */
export function readSiteConfig(db: Database.Database): SiteConfig {
  const raw = getSiteSetting(db, SITE_CONFIG_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isPlainObject(parsed)) {
        return sanitizeStoredConfig(parsed);
      }
    } catch {
      // Malformed stored JSON: fall through to legacy/env synthesis.
    }
  }
  const config = cloneDefaults();
  config.identity = synthesizeIdentity(db);
  return config;
}

/** The legacy About subset of a config document. */
export function aboutFromSiteConfig(config: SiteConfig): AboutSettingsDoc {
  return {
    artistName: config.identity.displayName,
    exhibitionTitle: config.identity.exhibitionTitle,
    bio: config.identity.bio,
    howToUse: config.identity.howToUse,
    links: config.identity.links.map((link) => ({ ...link })),
  };
}

/** Persist both documents together so the About shim never drifts. */
function persistSiteConfig(db: Database.Database, config: SiteConfig): void {
  const write = db.transaction(() => {
    setSiteSetting(db, SITE_CONFIG_KEY, JSON.stringify(config));
    setSiteSetting(
      db,
      ABOUT_SETTINGS_KEY,
      JSON.stringify(aboutFromSiteConfig(config))
    );
  });
  write();
}

/**
 * Apply a legacy About write (PATCH /api/admin/settings) to the identity
 * subset, preserving every other section. Lenient by design: the caller
 * already applied the legacy validation rules, and legacy values (for
 * example env-seeded links) must not be re-validated here.
 */
export function applyAboutSettings(
  db: Database.Database,
  about: AboutSettingsDoc
): SiteConfig {
  const config = readSiteConfig(db);
  config.identity.displayName = about.artistName;
  config.identity.exhibitionTitle = about.exhibitionTitle;
  config.identity.bio = about.bio;
  config.identity.howToUse = about.howToUse;
  config.identity.links = about.links.map((link) => ({ ...link }));
  persistSiteConfig(db, config);
  return config;
}

/** Set or clear the logo URL (logo upload/delete endpoints only). */
export function setSiteLogoUrl(
  db: Database.Database,
  logoUrl: string | null
): SiteConfig {
  const config = readSiteConfig(db);
  config.identity.logoUrl = logoUrl;
  persistSiteConfig(db, config);
  return config;
}

function relativeLuminance(hex: string): number {
  const channel = (value: number): number => {
    const srgb = value / 255;
    return srgb <= 0.03928
      ? srgb / 12.92
      : Math.pow((srgb + 0.055) / 1.055, 2.4);
  };
  const r = channel(parseInt(hex.slice(1, 3), 16));
  const g = channel(parseInt(hex.slice(3, 5), 16));
  const b = channel(parseInt(hex.slice(5, 7), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(foreground: string, background: string): number {
  const fg = relativeLuminance(foreground);
  const bg = relativeLuminance(background);
  const lighter = Math.max(fg, bg);
  const darker = Math.min(fg, bg);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * WCAG AA warnings (never errors) for ink/accent on background and on
 * surface. Background warnings come first, in their original wording.
 */
export function contrastWarnings(config: SiteConfig): string[] {
  const warnings: string[] = [];
  const { background, surface, ink, accent } = config.theme.colors;
  const grounds = [
    ["background", background],
    ["surface", surface],
  ] as const;
  const foregrounds = [
    ["ink", ink],
    ["accent", accent],
  ] as const;
  for (const [groundName, ground] of grounds) {
    for (const [foregroundName, foreground] of foregrounds) {
      const ratio = contrastRatio(foreground, ground);
      if (ratio < 4.5) {
        warnings.push(
          `theme.colors.${foregroundName} on theme.colors.${groundName} contrast is ${ratio.toFixed(2)}:1, below the WCAG AA minimum of 4.5:1`
        );
      }
    }
  }
  return warnings;
}

function fail(message: string): never {
  throw new SiteConfigValidationError(message);
}

function rejectUnknownFields(
  section: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string
): void {
  for (const key of Object.keys(section)) {
    if (!allowed.includes(key)) {
      fail(`${prefix}${key} is not a recognised field`);
    }
  }
}

function validateStringField(
  value: unknown,
  fieldPath: string,
  maxLength: number
): string {
  if (typeof value !== "string") {
    fail(`${fieldPath} must be a string`);
  }
  const trimmed = (value as string).trim();
  if (trimmed.length > maxLength) {
    fail(`${fieldPath} must be at most ${maxLength} characters`);
  }
  return trimmed;
}

function validateLinks(value: unknown): Array<{ label: string; url: string }> {
  if (!Array.isArray(value)) {
    fail("identity.links must be an array");
  }
  if (value.length > MAX_LINKS) {
    fail(`identity.links must contain at most ${MAX_LINKS} links`);
  }
  return value.map((item, index) => {
    const path = `identity.links[${index}]`;
    if (!isPlainObject(item)) {
      fail(`${path} must be an object with label and url`);
    }
    rejectUnknownFields(item, ["label", "url"], `${path}.`);
    const label = validateStringField(
      item.label,
      `${path}.label`,
      MAX_LINK_LABEL_LENGTH
    );
    if (!label) {
      fail(`${path}.label must not be empty`);
    }
    const url = validateStringField(item.url, `${path}.url`, MAX_LINK_URL_LENGTH);
    if (!isSafeLinkUrl(url)) {
      fail(`${path}.url must be a valid http:// or https:// URL`);
    }
    return { label, url };
  });
}

function colorsEqual(
  a: SiteConfig["theme"]["colors"],
  b: SiteConfig["theme"]["colors"]
): boolean {
  return COLOR_FIELDS.every((field) => a[field] === b[field]);
}

/**
 * Deep-merge a partial patch onto the current config, validate every
 * supplied field, persist, and return the full document plus contrast
 * warnings. Validation is all-or-nothing: on any field error nothing is
 * written. Unknown fields are rejected, including `version` and
 * `identity.logoUrl` (logo changes go through the logo endpoints).
 *
 * Preset handling: naming a preset fills its colours, then any colours in
 * the same patch overlay them; if the result differs from the named (or
 * current) preset, the stored preset becomes "custom". Stored colours are
 * always the render source of truth.
 */
export function writeSiteConfig(
  db: Database.Database,
  patch: unknown
): SiteConfigResponse {
  if (!isPlainObject(patch)) {
    fail("site config patch must be an object");
  }
  rejectUnknownFields(patch, ["identity", "theme", "labels", "features"], "");

  const config = readSiteConfig(db);
  const defaults = DEFAULT_SITE_CONFIG;

  if (patch.identity !== undefined) {
    if (!isPlainObject(patch.identity)) {
      fail("identity must be an object");
    }
    const identity = patch.identity;
    if ("logoUrl" in identity) {
      fail(
        "identity.logoUrl is not editable via PATCH; use POST or DELETE /api/admin/site/logo"
      );
    }
    rejectUnknownFields(
      identity,
      [...Object.keys(IDENTITY_CAPS), "links"],
      "identity."
    );
    for (const field of Object.keys(IDENTITY_CAPS) as IdentityStringField[]) {
      if (identity[field] === undefined) continue;
      const value = validateStringField(
        identity[field],
        `identity.${field}`,
        IDENTITY_CAPS[field]
      );
      if (value) {
        config.identity[field] = value;
      } else if (field === "tagline" || field === "howToUse") {
        config.identity[field] = "";
      } else {
        // Empty name/title/bio falls back to the default, like labels.
        config.identity[field] = defaults.identity[field];
      }
    }
    if (identity.links !== undefined) {
      config.identity.links = validateLinks(identity.links);
    }
  }

  if (patch.theme !== undefined) {
    if (!isPlainObject(patch.theme)) {
      fail("theme must be an object");
    }
    const theme = patch.theme;
    rejectUnknownFields(
      theme,
      ["preset", "colors", "fontPair", "radius"],
      "theme."
    );

    let namedPreset: ThemePreset | null = null;
    if (theme.preset !== undefined) {
      if (
        typeof theme.preset !== "string" ||
        !(PRESETS as readonly string[]).includes(theme.preset)
      ) {
        fail(`theme.preset must be one of: ${PRESETS.join(", ")}`);
      }
      namedPreset = theme.preset as ThemePreset;
    }
    if (theme.fontPair !== undefined) {
      if (
        typeof theme.fontPair !== "string" ||
        !(FONT_PAIRS as readonly string[]).includes(theme.fontPair)
      ) {
        fail(`theme.fontPair must be one of: ${FONT_PAIRS.join(", ")}`);
      }
      config.theme.fontPair = theme.fontPair as FontPair;
    }
    if (theme.radius !== undefined) {
      if (
        typeof theme.radius !== "string" ||
        !(RADIUS_STYLES as readonly string[]).includes(theme.radius)
      ) {
        fail(`theme.radius must be one of: ${RADIUS_STYLES.join(", ")}`);
      }
      config.theme.radius = theme.radius as RadiusStyle;
    }

    const colorPatch: Partial<SiteConfig["theme"]["colors"]> = {};
    if (theme.colors !== undefined) {
      if (!isPlainObject(theme.colors)) {
        fail("theme.colors must be an object");
      }
      rejectUnknownFields(theme.colors, COLOR_FIELDS, "theme.colors.");
      for (const field of COLOR_FIELDS) {
        if (theme.colors[field] === undefined) continue;
        const normalized = normalizeHexColor(theme.colors[field]);
        if (!normalized) {
          fail(
            `theme.colors.${field} must be a hex colour like #rgb or #rrggbb`
          );
        }
        colorPatch[field] = normalized;
      }
    }

    if (namedPreset !== null && namedPreset !== "custom") {
      config.theme.colors = { ...THEME_PRESETS[namedPreset], ...colorPatch };
      config.theme.preset = colorsEqual(
        config.theme.colors,
        THEME_PRESETS[namedPreset]
      )
        ? namedPreset
        : "custom";
    } else {
      if (namedPreset === "custom") {
        config.theme.preset = "custom";
      }
      config.theme.colors = { ...config.theme.colors, ...colorPatch };
      if (
        config.theme.preset !== "custom" &&
        !colorsEqual(config.theme.colors, THEME_PRESETS[config.theme.preset])
      ) {
        config.theme.preset = "custom";
      }
    }
  }

  if (patch.labels !== undefined) {
    if (!isPlainObject(patch.labels)) {
      fail("labels must be an object");
    }
    rejectUnknownFields(patch.labels, Object.keys(LABEL_CAPS), "labels.");
    for (const field of Object.keys(LABEL_CAPS) as LabelField[]) {
      if (patch.labels[field] === undefined) continue;
      const value = validateStringField(
        patch.labels[field],
        `labels.${field}`,
        LABEL_CAPS[field]
      );
      // Empty label strings fall back to defaults rather than blank UI.
      config.labels[field] = value || defaults.labels[field];
    }
  }

  if (patch.features !== undefined) {
    if (!isPlainObject(patch.features)) {
      fail("features must be an object");
    }
    rejectUnknownFields(patch.features, FEATURE_FIELDS, "features.");
    for (const field of FEATURE_FIELDS) {
      if (patch.features[field] === undefined) continue;
      if (typeof patch.features[field] !== "boolean") {
        fail(`features.${field} must be a boolean`);
      }
      config.features[field] = patch.features[field] as boolean;
    }
  }

  persistSiteConfig(db, config);
  return { config, warnings: contrastWarnings(config) };
}
