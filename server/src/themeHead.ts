/**
 * Runtime theming of the document head (Placard P0, issue 2).
 *
 * Pure functions: given a SiteConfig and the built index.html string,
 * produce the HTML the server sends for every page load, plus the
 * generated web app manifest. First paint is already branded, so there
 * is no flash of the default theme.
 *
 * The CSS variable mapping mirrors themeCssVars() in web/src/siteConfig.ts
 * (frozen contract) so the server-injected first paint and the admin live
 * preview agree. Scanner HUD variables (--scan-*) and --ochre are
 * deliberately not overridden: the scanner stays dark in every preset.
 */
import {
  DEFAULT_SITE_CONFIG,
  FONT_PAIRS,
  RADIUS_STYLES,
  type SiteConfig,
  type SiteTheme,
} from "./siteConfigTypes.js";

/* ------------------------------------------------------------------ */
/* Escaping and defensive value checks                                 */
/* ------------------------------------------------------------------ */

/** Escape a value interpolated into HTML text content (e.g. <title>). */
export function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Escape a value interpolated into a double-quoted HTML attribute. */
export function escapeHtmlAttr(value: string): string {
  return escapeHtmlText(value)
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/**
 * Colours are validated on write (issue 1), but rendering never trusts
 * stored data blindly: anything that is not a plain hex colour falls
 * back to the default token. This also makes CSS injection through a
 * colour field (e.g. `red}</style><script>…`) impossible.
 */
function safeColor(value: string, fallback: string): string {
  return typeof value === "string" && HEX_COLOR.test(value.trim())
    ? value.trim()
    : fallback;
}

function resolvedColors(theme: SiteTheme): SiteTheme["colors"] {
  const defaults = DEFAULT_SITE_CONFIG.theme.colors;
  const colors = theme?.colors ?? defaults;
  return {
    background: safeColor(colors.background, defaults.background),
    surface: safeColor(colors.surface, defaults.surface),
    ink: safeColor(colors.ink, defaults.ink),
    accent: safeColor(colors.accent, defaults.accent),
  };
}

/**
 * A logo URL is only honoured when it is a same-origin path (the upload
 * route serves `/media/…`) or an absolute http(s) URL, with no
 * whitespace or markup characters. Anything else (javascript:, data:,
 * protocol-relative) is ignored and the default icons stay.
 */
export function safeLogoUrl(logoUrl: string | null): string | null {
  if (!logoUrl) return null;
  const url = logoUrl.trim();
  if (!url || /[\s"'<>\\]/.test(url)) return null;
  if (url.startsWith("/") && !url.startsWith("//")) return url;
  if (/^https?:\/\//i.test(url)) return url;
  return null;
}

/* ------------------------------------------------------------------ */
/* Identity-derived head values                                        */
/* ------------------------------------------------------------------ */

export function siteDisplayName(config: SiteConfig): string {
  return (
    config.identity.displayName?.trim() ||
    DEFAULT_SITE_CONFIG.identity.displayName
  );
}

/**
 * Document title decision: "DisplayName — ExhibitionTitle", but the
 * exhibition part is only appended when it carries information — i.e.
 * it is non-empty, differs from the built-in default ("Exhibition"),
 * and differs from the display name. With the default config the title
 * is therefore just "Your Name"; an owner who sets only their name gets
 * "Deb", and one who also names the show gets "Deb — Paper Gardens".
 */
export function siteDocumentTitle(config: SiteConfig): string {
  const displayName = siteDisplayName(config);
  const exhibitionTitle = config.identity.exhibitionTitle?.trim() ?? "";
  if (
    exhibitionTitle &&
    exhibitionTitle !== DEFAULT_SITE_CONFIG.identity.exhibitionTitle &&
    exhibitionTitle.toLowerCase() !== displayName.toLowerCase()
  ) {
    return `${displayName} — ${exhibitionTitle}`;
  }
  return displayName;
}

const META_DESCRIPTION_MAX = 160;

/** Meta/OG description: tagline when set, otherwise the bio, truncated. */
export function siteMetaDescription(config: SiteConfig): string {
  const raw =
    config.identity.tagline?.trim() ||
    config.identity.bio?.trim() ||
    DEFAULT_SITE_CONFIG.identity.bio;
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= META_DESCRIPTION_MAX) return collapsed;
  const cut = collapsed.slice(0, META_DESCRIPTION_MAX - 1);
  const lastSpace = cut.lastIndexOf(" ");
  const trimmed = (lastSpace > META_DESCRIPTION_MAX / 2
    ? cut.slice(0, lastSpace)
    : cut
  ).trimEnd();
  return `${trimmed}…`;
}

/* ------------------------------------------------------------------ */
/* Theme CSS variables (same mapping as web themeCssVars)              */
/* ------------------------------------------------------------------ */

/**
 * CSS custom properties for a theme, matching the variable names in
 * web/src/styles.css :root and the mapping in web/src/siteConfig.ts
 * themeCssVars(). Keep the two in sync; percentages included.
 */
export function themeCssVars(theme: SiteTheme): Record<string, string> {
  const { background, surface, ink, accent } = resolvedColors(theme);
  const fonts =
    FONT_PAIRS[theme?.fontPair] ??
    FONT_PAIRS[DEFAULT_SITE_CONFIG.theme.fontPair];
  const radius =
    RADIUS_STYLES[theme?.radius] ??
    RADIUS_STYLES[DEFAULT_SITE_CONFIG.theme.radius];
  return {
    "--paper": background,
    "--ink": ink,
    "--mat": surface,
    "--vermilion": accent,
    "--bg": background,
    "--surface": surface,
    "--surface-solid": surface,
    "--surface-raised": `color-mix(in srgb, ${ink} 5%, ${background})`,
    "--text": ink,
    "--text-secondary": `color-mix(in srgb, ${ink} 82%, ${background})`,
    "--muted": `color-mix(in srgb, ${ink} 70%, ${background})`,
    "--border": ink,
    "--border-subtle": `color-mix(in srgb, ${ink} 16%, transparent)`,
    "--border-strong": ink,
    "--accent": accent,
    "--accent-soft": `color-mix(in srgb, ${accent} 10%, transparent)`,
    "--btn-primary-bg": ink,
    "--btn-primary-text": background,
    "--radius-card": radius.card,
    "--radius-control": radius.control,
    "--radius-chip": radius.chip,
    "--radius-inner": radius.inner,
    "--font-sans": fonts.sans,
    "--font-serif": fonts.serif,
    "--font-mono": fonts.mono,
  };
}

/**
 * Inline <style> setting the theme variables on :root. Every value is
 * either a validated hex colour or a constant from the frozen contract
 * (font stacks, radii), so no escaping is needed and a stored config
 * cannot break out of the style element. Inserted last in <head> so it
 * wins over the bundled stylesheet's :root defaults at equal specificity.
 */
export function renderThemeStyle(theme: SiteTheme): string {
  const vars = themeCssVars(theme);
  const declarations = Object.entries(vars)
    .map(([name, value]) => `${name}:${value};`)
    .join("");
  return `<style id="placard-theme">:root{${declarations}}</style>`;
}

function googleFontsUrl(theme: SiteTheme): string {
  return (
    FONT_PAIRS[theme?.fontPair] ??
    FONT_PAIRS[DEFAULT_SITE_CONFIG.theme.fontPair]
  ).googleFontsUrl;
}

/* ------------------------------------------------------------------ */
/* Web app manifest                                                    */
/* ------------------------------------------------------------------ */

export interface WebManifestIcon {
  src: string;
  sizes: string;
  type?: string;
  purpose: string;
}

export interface WebManifest {
  name: string;
  short_name: string;
  description: string;
  start_url: string;
  display: string;
  background_color: string;
  theme_color: string;
  icons: WebManifestIcon[];
}

function logoIconType(logoUrl: string): string | undefined {
  const path = logoUrl.split(/[?#]/)[0].toLowerCase();
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  return undefined;
}

/** Generated GET /manifest.webmanifest body, from config. */
export function buildWebManifest(config: SiteConfig): WebManifest {
  const displayName = siteDisplayName(config);
  const background = resolvedColors(config.theme).background;
  const logoUrl = safeLogoUrl(config.identity.logoUrl);
  const icons: WebManifestIcon[] = logoUrl
    ? [
        {
          src: logoUrl,
          sizes: "any",
          ...(logoIconType(logoUrl)
            ? { type: logoIconType(logoUrl) }
            : {}),
          purpose: "any",
        },
      ]
    : [
        {
          src: "/icon-192.png",
          sizes: "192x192",
          type: "image/png",
          purpose: "any",
        },
        {
          src: "/icon-512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "any",
        },
      ];
  return {
    name: displayName,
    short_name: displayName,
    description: siteMetaDescription(config),
    start_url: "/",
    display: "standalone",
    background_color: background,
    theme_color: background,
    icons,
  };
}

/* ------------------------------------------------------------------ */
/* index.html rewriting                                                */
/* ------------------------------------------------------------------ */

function getAttr(tag: string, name: string): string | null {
  const match = new RegExp(
    `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
    "i"
  ).exec(tag);
  if (!match) return null;
  return match[1] ?? match[2] ?? "";
}

function setAttr(tag: string, name: string, value: string): string {
  const attr = `${name}="${escapeHtmlAttr(value)}"`;
  const existing = new RegExp(`\\b${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`, "i");
  // Replacer functions, never replacement strings: a value containing
  // "$&", "$'" or "$`" would otherwise expand to the matched text or
  // the rest of the document and break out of the attribute/title.
  if (existing.test(tag)) {
    return tag.replace(existing, () => attr);
  }
  return tag.replace(/\s*\/?>$/, () => ` ${attr}>`);
}

function removeAttr(tag: string, name: string): string {
  return tag.replace(
    new RegExp(`\\s+${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`, "i"),
    ""
  );
}

/**
 * Rewrite the built index.html for one request: title, description and
 * Open Graph / Twitter metadata, theme-color, favicon (logo when set),
 * the Google Fonts stylesheet for the configured font pair, and the
 * inline theme <style>. Missing elements are inserted before </head>
 * (or a <head> is created for minimal templates), so the rewrite works
 * on any shell, and applying it twice is a no-op the second time.
 */
export function applySiteConfigToHtml(
  config: SiteConfig,
  html: string
): string {
  const displayName = siteDisplayName(config);
  const title = siteDocumentTitle(config);
  const description = siteMetaDescription(config);
  const background = resolvedColors(config.theme).background;
  const logoUrl = safeLogoUrl(config.identity.logoUrl);
  const fontsUrl = googleFontsUrl(config.theme);

  const insertions: string[] = [];
  let out = html;

  // <title>
  if (/<title\b[^>]*>[\s\S]*?<\/title>/i.test(out)) {
    out = out.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, () =>
      `<title>${escapeHtmlText(title)}</title>`
    );
  } else {
    insertions.push(`<title>${escapeHtmlText(title)}</title>`);
  }

  // <meta> values, identified by name=/property=
  const metaValues: Array<
    [attr: "name" | "property", key: string, value: string]
  > = [
    ["name", "description", description],
    ["property", "og:site_name", displayName],
    ["property", "og:title", title],
    ["property", "og:description", description],
    ["name", "twitter:title", title],
    ["name", "twitter:description", description],
    ["name", "theme-color", background],
  ];
  for (const [attr, key, value] of metaValues) {
    const tagPattern = new RegExp(
      `<meta\\b[^>]*\\b${attr}\\s*=\\s*(?:"${key}"|'${key}')[^>]*>`,
      "i"
    );
    if (tagPattern.test(out)) {
      out = out.replace(tagPattern, (tag) => setAttr(tag, "content", value));
    } else {
      insertions.push(
        `<meta ${attr}="${key}" content="${escapeHtmlAttr(value)}" />`
      );
    }
  }

  // Google Fonts stylesheet for the configured font pair.
  let fontsLinked = false;
  out = out.replace(/<link\b[^>]*>/gi, (tag) => {
    const href = getAttr(tag, "href") ?? "";
    if (/fonts\.googleapis\.com\/css2/i.test(href)) {
      fontsLinked = true;
      return setAttr(tag, "href", fontsUrl);
    }
    return tag;
  });
  if (!fontsLinked) {
    insertions.push(
      `<link rel="stylesheet" href="${escapeHtmlAttr(fontsUrl)}" />`
    );
  }

  // Favicon / touch icon: logo when set, default icons otherwise.
  let iconLinked = false;
  if (logoUrl) {
    out = out.replace(/<link\b[^>]*>/gi, (tag) => {
      const rel = (getAttr(tag, "rel") ?? "").toLowerCase();
      if (
        rel === "icon" ||
        rel === "shortcut icon" ||
        rel === "apple-touch-icon"
      ) {
        iconLinked = true;
        // The logo's real type/size are unknown here; drop the stale
        // declarations that described the default icons.
        return setAttr(
          removeAttr(removeAttr(tag, "type"), "sizes"),
          "href",
          logoUrl
        );
      }
      return tag;
    });
    if (!iconLinked) {
      insertions.push(`<link rel="icon" href="${escapeHtmlAttr(logoUrl)}" />`);
    }
  } else if (!/<link\b[^>]*\brel\s*=\s*(?:"icon"|'icon')[^>]*>/i.test(out)) {
    insertions.push(
      `<link rel="icon" type="image/svg+xml" href="/icon.svg" />`,
      `<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png" />`,
      `<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />`
    );
  }

  // Manifest link (the route is generated; the link stays static).
  if (!/<link\b[^>]*\brel\s*=\s*(?:"manifest"|'manifest')[^>]*>/i.test(out)) {
    insertions.push(`<link rel="manifest" href="/manifest.webmanifest" />`);
  }

  // Theme variables last, so they override the bundled stylesheet.
  const style = renderThemeStyle(config.theme);
  const existingStyle =
    /<style\b[^>]*\bid\s*=\s*(?:"placard-theme"|'placard-theme')[^>]*>[\s\S]*?<\/style>/i;
  if (existingStyle.test(out)) {
    out = out.replace(existingStyle, () => style);
    // Replaced in place: if it sat before the bundled CSS it would lose
    // the cascade, so move it to the end of <head> when there is one.
    if (/<\/head>/i.test(out)) {
      // Remove it with its indentation so re-applying is byte-stable.
      const at = out.indexOf(style);
      let start = at;
      while (start > 0 && (out[start - 1] === " " || out[start - 1] === "\t")) {
        start -= 1;
      }
      let end = at + style.length;
      if (out[end] === "\n") end += 1;
      out = out.slice(0, start) + out.slice(end);
      insertions.push(style);
    }
  } else {
    insertions.push(style);
  }

  if (insertions.length === 0) return out;
  const block = insertions.join("\n    ");
  if (/<\/head>/i.test(out)) {
    return out.replace(/[ \t]*<\/head>/i, () => `    ${block}\n  </head>`);
  }
  if (/<body\b[^>]*>/i.test(out)) {
    return out.replace(/<body\b[^>]*>/i, (tag) => `<head>\n    ${block}\n  </head>\n  ${tag}`);
  }
  if (/<html\b[^>]*>/i.test(out)) {
    return out.replace(
      /<html\b[^>]*>/i,
      (tag) => `${tag}\n  <head>\n    ${block}\n  </head>`
    );
  }
  return `<head>\n    ${block}\n  </head>\n${out}`;
}
