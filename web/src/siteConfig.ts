/**
 * Frozen P0 site_config contract (coordinator-owned, shared by parallel
 * issue branches). Mirrors server/src/siteConfigTypes.ts. Do not diverge;
 * report flaws to the coordinator instead of improvising.
 */
import { createContext, useContext } from "react";

export interface SiteIdentity {
  displayName: string;
  exhibitionTitle: string;
  tagline: string;
  bio: string;
  howToUse: string;
  logoUrl: string | null;
  links: Array<{ label: string; url: string }>;
}

export type ThemePreset = "paper" | "gallery" | "darkroom" | "custom";
export type FontPair = "jakarta-serif" | "inter-serif" | "fraunces-sans";
export type RadiusStyle = "sharp" | "soft" | "round";

export interface SiteTheme {
  preset: ThemePreset;
  colors: {
    background: string;
    surface: string;
    ink: string;
    accent: string;
  };
  fontPair: FontPair;
  radius: RadiusStyle;
}

export interface SiteLabels {
  itemSingular: string;
  itemPlural: string;
  homeMeta: string;
  homeIntro: string;
  scanCta: string;
  browseCta: string;
  galleryTitle: string;
  storyLabel: string;
  seriesLabel: string;
}

export interface SiteFeatures {
  gallery: boolean;
  about: boolean;
  share: boolean;
  placardCredit: boolean;
}

export interface SiteConfig {
  version: 1;
  identity: SiteIdentity;
  theme: SiteTheme;
  labels: SiteLabels;
  features: SiteFeatures;
}

export type SiteConfigPatch = {
  identity?: Partial<SiteIdentity>;
  theme?: Partial<Omit<SiteTheme, "colors">> & {
    colors?: Partial<SiteTheme["colors"]>;
  };
  labels?: Partial<SiteLabels>;
  features?: Partial<SiteFeatures>;
};

/** PATCH /api/admin/site and logo endpoints return this shape. */
export interface SiteConfigResponse {
  config: SiteConfig;
  warnings: string[];
}

export const DEFAULT_SITE_CONFIG: SiteConfig = {
  version: 1,
  identity: {
    displayName: "Your Name",
    exhibitionTitle: "Exhibition",
    tagline: "",
    bio: "Every piece on display carries a small story. Scan any work or browse the archive to read along.",
    howToUse:
      "Scan any piece to read its story. Save the page or scan again later to revisit it.",
    logoUrl: null,
    links: [],
  },
  theme: {
    preset: "paper",
    colors: {
      background: "#faf7f0",
      surface: "#ffffff",
      ink: "#1c1917",
      accent: "#c73e2c",
    },
    fontPair: "jakarta-serif",
    radius: "sharp",
  },
  labels: {
    itemSingular: "artwork",
    itemPlural: "prints",
    homeMeta: "Table prints",
    homeIntro:
      "Point your camera at any print on the table to read the story behind it.",
    scanCta: "Scan an artwork",
    browseCta: "Browse all prints",
    galleryTitle: "All prints",
    storyLabel: "The story",
    seriesLabel: "About the series",
  },
  features: {
    gallery: true,
    about: true,
    share: true,
    placardCredit: true,
  },
};

export const THEME_PRESETS: Record<
  Exclude<ThemePreset, "custom">,
  SiteTheme["colors"]
> = {
  paper: {
    background: "#faf7f0",
    surface: "#ffffff",
    ink: "#1c1917",
    accent: "#c73e2c",
  },
  gallery: {
    background: "#ffffff",
    surface: "#fafafa",
    ink: "#111111",
    accent: "#111111",
  },
  darkroom: {
    background: "#1c1917",
    surface: "#26221f",
    ink: "#faf7f0",
    accent: "#d9a441",
  },
};

export interface FontPairDef {
  sans: string;
  serif: string;
  mono: string;
  googleFontsUrl: string;
}

export const FONT_PAIRS: Record<FontPair, FontPairDef> = {
  "jakarta-serif": {
    sans: '"Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    serif: '"Source Serif 4", Georgia, "Times New Roman", serif',
    mono: '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
    googleFontsUrl:
      "https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=Plus+Jakarta+Sans:wght@400;500;600;700&family=Source+Serif+4:ital,opsz,wght@0,8..60,400;0,8..60,500;1,8..60,400&display=swap",
  },
  "inter-serif": {
    sans: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    serif: '"Source Serif 4", Georgia, "Times New Roman", serif',
    mono: '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
    googleFontsUrl:
      "https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=Inter:wght@400;500;600;700&family=Source+Serif+4:ital,opsz,wght@0,8..60,400;0,8..60,500;1,8..60,400&display=swap",
  },
  "fraunces-sans": {
    sans: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    serif: '"Fraunces", Georgia, "Times New Roman", serif',
    mono: '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
    googleFontsUrl:
      "https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,400;0,9..144,500;1,9..144,400&family=IBM+Plex+Mono:wght@400;500&family=Inter:wght@400;500;600;700&display=swap",
  },
};

export const RADIUS_STYLES: Record<
  RadiusStyle,
  { card: string; control: string; chip: string; inner: string }
> = {
  sharp: { card: "0px", control: "4px", chip: "2px", inner: "0px" },
  soft: { card: "12px", control: "8px", chip: "6px", inner: "8px" },
  round: { card: "20px", control: "12px", chip: "999px", inner: "12px" },
};

/**
 * CSS custom properties for a theme, matching the variable names in
 * styles.css :root. Used by the Customize live preview; the server injects
 * the same mapping for first paint (issue 2).
 */
export function themeCssVars(theme: SiteTheme): Record<string, string> {
  const { background, surface, ink, accent } = theme.colors;
  const fonts = FONT_PAIRS[theme.fontPair];
  const radius = RADIUS_STYLES[theme.radius];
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

export const SiteConfigContext =
  createContext<SiteConfig>(DEFAULT_SITE_CONFIG);

export function useSiteConfig(): SiteConfig {
  return useContext(SiteConfigContext);
}
