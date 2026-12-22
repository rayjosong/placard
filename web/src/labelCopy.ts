import { DEFAULT_SITE_CONFIG, type SiteLabels } from "./siteConfig";

/**
 * Item-noun copy helpers (P0 issue 3).
 *
 * Today's public copy mixes nouns: the scan CTA says "artwork", the
 * gallery title and search say "prints", and the gallery count says
 * "piece/pieces". The frozen defaults preserve that mix
 * (itemSingular "artwork", itemPlural "prints"), and the regression rule
 * is that default config renders byte-identical copy.
 *
 * So strings whose legacy noun already matches the default label use the
 * label directly (e.g. `Search ${itemPlural}…` is exact by default),
 * while strings whose legacy noun differs ("piece", "print",
 * "artworks") go through these helpers: the legacy noun is kept while
 * that label is still at its default, and the owner's noun takes over
 * as soon as they rename it. Renaming only the singular therefore
 * updates singular contexts and leaves plural contexts at their legacy
 * wording, and vice versa.
 */
export function singularNoun(labels: SiteLabels, legacy: string): string {
  return labels.itemSingular === DEFAULT_SITE_CONFIG.labels.itemSingular
    ? legacy
    : labels.itemSingular;
}

export function pluralNoun(labels: SiteLabels, legacy: string): string {
  return labels.itemPlural === DEFAULT_SITE_CONFIG.labels.itemPlural
    ? legacy
    : labels.itemPlural;
}

/** Gallery count: "1 piece" / "N pieces" by default, renamed nouns after. */
export function itemCountLabel(count: number, labels: SiteLabels): string {
  const noun =
    count === 1
      ? singularNoun(labels, "piece")
      : pluralNoun(labels, "pieces");
  return `${count} ${noun}`;
}

export function capitalised(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}
