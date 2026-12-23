/**
 * Export and import for the versioned site_config document.
 *
 * Client only by design: export serialises the saved config the admin
 * already loaded, and import loads a file into the Customize draft.
 * Saving that draft goes through the existing PATCH /api/admin/site,
 * so the server stays the authority on validation and deep merge.
 * The checks here mirror the server rules (server/src/siteConfig.ts)
 * so a bad file is rejected before it can reach the draft or preview,
 * instead of only failing later at Save.
 *
 * Logo handling: the export omits identity.logoUrl entirely because
 * the logo file itself is not in the JSON. Import never applies a
 * logoUrl from a file, so an imported config can never point at a
 * logo file that does not exist on this instance. The current logo
 * stays in place and a logo is uploaded separately when needed.
 */
import {
  DEFAULT_SITE_CONFIG,
  THEME_PRESETS,
  type FontPair,
  type RadiusStyle,
  type SiteConfig,
  type SiteIdentity,
  type ThemePreset,
} from "./siteConfig";

export const SITE_CONFIG_EXPORT_FILENAME = "placard_site_config.json";

/** A real config is a few kilobytes. Cap import files well above that. */
export const MAX_SITE_CONFIG_IMPORT_BYTES = 256 * 1024;

export interface SiteConfigExport {
  version: 1;
  identity: Omit<SiteIdentity, "logoUrl">;
  theme: SiteConfig["theme"];
  labels: SiteConfig["labels"];
  features: SiteConfig["features"];
}

export interface SiteConfigImportResult {
  config: SiteConfig;
  /** Plain language notes the admin should see, for example about the logo. */
  notices: string[];
}

export class SiteConfigImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SiteConfigImportError";
  }
}

/** The saved config as an export document, with no logo reference. */
export function buildSiteConfigExport(saved: SiteConfig): SiteConfigExport {
  const { logoUrl: _logoUrl, ...identity } = saved.identity;
  return structuredClone({
    version: 1,
    identity,
    theme: saved.theme,
    labels: saved.labels,
    features: saved.features,
  });
}

export function serializeSiteConfigExport(saved: SiteConfig): string {
  return `${JSON.stringify(buildSiteConfigExport(saved), null, 2)}\n`;
}

/* ------------------------------------------------------------------ */
/* Import validation, mirroring the server PATCH rules.                */
/* ------------------------------------------------------------------ */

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

function fail(message: string): never {
  throw new SiteConfigImportError(message);
}

function rejectUnknownFields(
  section: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
): void {
  for (const key of Object.keys(section)) {
    if (!allowed.includes(key)) {
      fail(`${prefix}${key} is not a recognised field. Nothing was imported.`);
    }
  }
}

function validateStringField(
  value: unknown,
  fieldPath: string,
  maxLength: number,
): string {
  if (typeof value !== "string") {
    fail(`${fieldPath} must be text. Nothing was imported.`);
  }
  const trimmed = (value as string).trim();
  if (trimmed.length > maxLength) {
    fail(
      `${fieldPath} must be at most ${maxLength} characters. Nothing was imported.`,
    );
  }
  return trimmed;
}

function normalizeHexColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!HEX_COLOR_PATTERN.test(trimmed)) return null;
  const hex = trimmed.slice(1).toLowerCase();
  if (hex.length === 3) {
    return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
  }
  return `#${hex}`;
}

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

function validateLinks(
  value: unknown,
): Array<{ label: string; url: string }> {
  if (!Array.isArray(value)) {
    fail("identity.links must be a list. Nothing was imported.");
  }
  if (value.length > MAX_LINKS) {
    fail(
      `identity.links must contain at most ${MAX_LINKS} links. Nothing was imported.`,
    );
  }
  return value.map((item, index) => {
    const path = `identity.links[${index}]`;
    if (!isPlainObject(item)) {
      fail(`${path} must be an object with label and url. Nothing was imported.`);
    }
    rejectUnknownFields(item, ["label", "url"], `${path}.`);
    const label = validateStringField(
      item.label,
      `${path}.label`,
      MAX_LINK_LABEL_LENGTH,
    );
    if (!label) {
      fail(`${path}.label must not be empty. Nothing was imported.`);
    }
    const url = validateStringField(
      item.url,
      `${path}.url`,
      MAX_LINK_URL_LENGTH,
    );
    if (!isSafeLinkUrl(url)) {
      fail(
        `${path}.url must be a valid http:// or https:// URL. Nothing was imported.`,
      );
    }
    return { label, url };
  });
}

function colorsEqual(
  a: SiteConfig["theme"]["colors"],
  b: SiteConfig["theme"]["colors"],
): boolean {
  return COLOR_FIELDS.every((field) => a[field] === b[field]);
}

/**
 * Parse an import file and deep merge it onto the current draft, using
 * the same rules the server applies on PATCH: unknown fields are
 * rejected, empty name, title, bio and label values fall back to the
 * defaults, a named preset fills its colours before any colours in
 * the file overlay them, and the preset becomes custom when the
 * colours no longer match it.
 *
 * Fields missing from the file keep their current draft values, so a
 * partial file is a patch and a full export restores every field it
 * carries. The current logo is always kept. Validation is all or
 * nothing: on any error the draft is left untouched.
 */
export function parseSiteConfigImport(
  text: string,
  currentDraft: SiteConfig,
): SiteConfigImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail(
      "That file is not valid JSON. Choose a settings file exported from Placard. Nothing was imported.",
    );
  }
  if (!isPlainObject(parsed)) {
    fail(
      "That file does not contain a settings object. Choose a settings file exported from Placard. Nothing was imported.",
    );
  }
  rejectUnknownFields(
    parsed,
    ["version", "identity", "theme", "labels", "features"],
    "",
  );
  if (parsed.version !== 1) {
    fail(
      "This settings file has an unsupported version. This Placard supports version 1. Nothing was imported.",
    );
  }

  const config = structuredClone(currentDraft);
  const defaults = DEFAULT_SITE_CONFIG;
  const notices: string[] = [];
  let importedFields = 0;

  if (parsed.identity !== undefined) {
    if (!isPlainObject(parsed.identity)) {
      fail("identity must be an object. Nothing was imported.");
    }
    const identity = parsed.identity;
    rejectUnknownFields(
      identity,
      [...Object.keys(IDENTITY_CAPS), "links", "logoUrl"],
      "identity.",
    );
    if ("logoUrl" in identity) {
      notices.push(
        "The logo reference in the file was ignored because the logo file itself is not included. Your current logo stays in place. Upload a logo separately if you need a different one.",
      );
    }
    for (const field of Object.keys(IDENTITY_CAPS) as IdentityStringField[]) {
      if (identity[field] === undefined) continue;
      importedFields += 1;
      const value = validateStringField(
        identity[field],
        `identity.${field}`,
        IDENTITY_CAPS[field],
      );
      if (value) {
        config.identity[field] = value;
      } else if (field === "tagline" || field === "howToUse") {
        config.identity[field] = "";
      } else {
        config.identity[field] = defaults.identity[field];
      }
    }
    if (identity.links !== undefined) {
      importedFields += 1;
      config.identity.links = validateLinks(identity.links);
    }
    // config.identity.logoUrl is deliberately untouched: the current
    // logo stays, whatever the file says.
  }

  if (parsed.theme !== undefined) {
    if (!isPlainObject(parsed.theme)) {
      fail("theme must be an object. Nothing was imported.");
    }
    const theme = parsed.theme;
    rejectUnknownFields(
      theme,
      ["preset", "colors", "fontPair", "radius"],
      "theme.",
    );

    let namedPreset: ThemePreset | null = null;
    if (theme.preset !== undefined) {
      importedFields += 1;
      if (
        typeof theme.preset !== "string" ||
        !(PRESETS as readonly string[]).includes(theme.preset)
      ) {
        fail("theme.preset is not a supported value. Nothing was imported.");
      }
      namedPreset = theme.preset as ThemePreset;
    }
    if (theme.fontPair !== undefined) {
      importedFields += 1;
      if (
        typeof theme.fontPair !== "string" ||
        !(FONT_PAIRS as readonly string[]).includes(theme.fontPair)
      ) {
        fail("theme.fontPair is not a supported value. Nothing was imported.");
      }
      config.theme.fontPair = theme.fontPair as FontPair;
    }
    if (theme.radius !== undefined) {
      importedFields += 1;
      if (
        typeof theme.radius !== "string" ||
        !(RADIUS_STYLES as readonly string[]).includes(theme.radius)
      ) {
        fail("theme.radius is not a supported value. Nothing was imported.");
      }
      config.theme.radius = theme.radius as RadiusStyle;
    }

    const colorPatch: Partial<SiteConfig["theme"]["colors"]> = {};
    if (theme.colors !== undefined) {
      if (!isPlainObject(theme.colors)) {
        fail("theme.colors must be an object. Nothing was imported.");
      }
      rejectUnknownFields(theme.colors, COLOR_FIELDS, "theme.colors.");
      for (const field of COLOR_FIELDS) {
        if (theme.colors[field] === undefined) continue;
        importedFields += 1;
        const normalized = normalizeHexColor(theme.colors[field]);
        if (!normalized) {
          fail(
            `theme.colors.${field} must be a hex colour like #rgb or #rrggbb. Nothing was imported.`,
          );
        }
        colorPatch[field] = normalized;
      }
    }

    if (namedPreset !== null && namedPreset !== "custom") {
      config.theme.colors = { ...THEME_PRESETS[namedPreset], ...colorPatch };
      config.theme.preset = colorsEqual(
        config.theme.colors,
        THEME_PRESETS[namedPreset],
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

  if (parsed.labels !== undefined) {
    if (!isPlainObject(parsed.labels)) {
      fail("labels must be an object. Nothing was imported.");
    }
    rejectUnknownFields(parsed.labels, Object.keys(LABEL_CAPS), "labels.");
    for (const field of Object.keys(LABEL_CAPS) as LabelField[]) {
      if (parsed.labels[field] === undefined) continue;
      importedFields += 1;
      const value = validateStringField(
        parsed.labels[field],
        `labels.${field}`,
        LABEL_CAPS[field],
      );
      config.labels[field] = value || defaults.labels[field];
    }
  }

  if (parsed.features !== undefined) {
    if (!isPlainObject(parsed.features)) {
      fail("features must be an object. Nothing was imported.");
    }
    rejectUnknownFields(parsed.features, FEATURE_FIELDS, "features.");
    for (const field of FEATURE_FIELDS) {
      if (parsed.features[field] === undefined) continue;
      importedFields += 1;
      if (typeof parsed.features[field] !== "boolean") {
        fail(`features.${field} must be true or false. Nothing was imported.`);
      }
      config.features[field] = parsed.features[field] as boolean;
    }
  }

  if (importedFields === 0) {
    fail("That file contains no settings to import. Nothing was imported.");
  }

  return { config, notices };
}
