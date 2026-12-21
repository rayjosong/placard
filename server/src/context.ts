import type Database from "better-sqlite3";
import type { AppConfig } from "./config.js";
import {
  getSiteSetting,
  type ArtworkRow,
  type ReferenceImageRow,
  type SeriesRow,
} from "./db.js";
import type { EmbeddingOrchestrator } from "./pipeline/orchestrator.js";
import type { EmbeddingProvider, TieBreakerProvider } from "./providers/types.js";
import type { VectorIndex } from "./vectorIndex.js";

export interface AppDeps {
  config: AppConfig;
  db: Database.Database;
  vectorIndex: VectorIndex;
  embeddingProvider: EmbeddingProvider;
  tieBreakerProvider: TieBreakerProvider;
  orchestrator?: EmbeddingOrchestrator;
}

export interface SerializedReferenceImage {
  id: string;
  thumbUrl: string;
  imageUrl: string;
  embeddingModel: string | null;
  isStale: boolean;
  createdAt: string;
}

export interface SerializedSeries {
  id: string;
  slug: string;
  name: string;
  description: string;
  artworkCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface SerializedAdminArtwork {
  id: string;
  slug: string;
  title: string;
  story: string;
  externalUrl: string | null;
  primaryImageId: string | null;
  seriesId: string | null;
  seriesSlug: string | null;
  seriesName: string | null;
  seriesDescription: string | null;
  medium: string;
  location: string;
  timelapseUrl: string | null;
  referencePhotoUrl: string | null;
  referencePhotoCaption: string;
  thumbUrl: string | null;
  imageUrl: string | null;
  scanCount: number;
  viewCount: number;
  createdAt: string;
  updatedAt: string;
  referenceImages: SerializedReferenceImage[];
}

export interface AboutLink {
  label: string;
  url: string;
}

export interface AboutSettings {
  artistName: string;
  exhibitionTitle: string;
  bio: string;
  howToUse: string;
  links: AboutLink[];
}

export const DEFAULT_ABOUT_SETTINGS: AboutSettings = {
  artistName: "Your Name",
  exhibitionTitle: "Exhibition",
  bio: "Every piece on display carries a small story. Scan any work or browse the archive to read along.",
  howToUse:
    "Scan any piece to read its story. Save the page or scan again later to revisit it.",
  links: [],
};

/**
 * Exhibition start time (ISO string) used as the default analytics range.
 * Stored server-side in site_settings so it persists across devices and
 * sessions; null when the admin has not set one.
 */
export function readExhibitionStartAt(db: Database.Database): string | null {
  const raw = getSiteSetting(db, "exhibition_start_at");
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export function readAboutSettings(db: Database.Database): AboutSettings {
  const raw = getSiteSetting(db, "about");
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<AboutSettings>;
      return {
        artistName:
          typeof parsed.artistName === "string" && parsed.artistName.trim()
            ? parsed.artistName
            : process.env.ARTIST_NAME?.trim() || DEFAULT_ABOUT_SETTINGS.artistName,
        exhibitionTitle:
          typeof parsed.exhibitionTitle === "string" &&
          parsed.exhibitionTitle.trim()
            ? parsed.exhibitionTitle
            : process.env.EXHIBITION_TITLE?.trim() ||
              DEFAULT_ABOUT_SETTINGS.exhibitionTitle,
        bio:
          typeof parsed.bio === "string" && parsed.bio.trim()
            ? parsed.bio
            : process.env.ARTIST_BIO?.trim() || DEFAULT_ABOUT_SETTINGS.bio,
        howToUse:
          typeof parsed.howToUse === "string"
            ? parsed.howToUse
            : process.env.HOW_TO_USE_TEXT?.trim() ||
              DEFAULT_ABOUT_SETTINGS.howToUse,
        links: Array.isArray(parsed.links)
          ? parsed.links.filter(
              (l): l is AboutLink =>
                typeof l === "object" &&
                l !== null &&
                typeof l.label === "string" &&
                typeof l.url === "string"
            )
          : [],
      };
    } catch {
      // Fall through to env/default
    }
  }

  const envLinks: AboutLink[] = [];
  if (process.env.ARTIST_INSTAGRAM?.trim()) {
    envLinks.push({
      label: "Instagram",
      url: process.env.ARTIST_INSTAGRAM.trim(),
    });
  }
  if (process.env.ARTIST_WEBSITE?.trim()) {
    envLinks.push({
      label: "Website",
      url: process.env.ARTIST_WEBSITE.trim(),
    });
  }

  return {
    artistName:
      process.env.ARTIST_NAME?.trim() || DEFAULT_ABOUT_SETTINGS.artistName,
    exhibitionTitle:
      process.env.EXHIBITION_TITLE?.trim() ||
      DEFAULT_ABOUT_SETTINGS.exhibitionTitle,
    bio: process.env.ARTIST_BIO?.trim() || DEFAULT_ABOUT_SETTINGS.bio,
    howToUse:
      process.env.HOW_TO_USE_TEXT?.trim() || DEFAULT_ABOUT_SETTINGS.howToUse,
    links: envLinks,
  };
}

export function makeTeaser(story: string, maxLen = 140): string {
  const collapsed = story.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

export function pickPrimaryImage(
  artwork: ArtworkRow,
  images: ReferenceImageRow[]
): ReferenceImageRow | null {
  if (images.length === 0) return null;
  if (artwork.primary_image_id) {
    const found = images.find((img) => img.id === artwork.primary_image_id);
    if (found) return found;
  }
  return images[0];
}

export function serializeReferenceImage(
  img: ReferenceImageRow,
  activeProviderId: string
): SerializedReferenceImage {
  return {
    id: img.id,
    thumbUrl: `/media/${img.thumb_path}`,
    imageUrl: `/media/${img.file_path}`,
    embeddingModel: img.embedding_model,
    isStale: img.embedding === null || img.embedding_model !== activeProviderId,
    createdAt: img.created_at,
  };
}

export function serializeAdminArtwork(
  artwork: ArtworkRow,
  images: ReferenceImageRow[],
  activeProviderId: string,
  series?: SeriesRow | null
): SerializedAdminArtwork {
  const primary = pickPrimaryImage(artwork, images);
  return {
    id: artwork.id,
    slug: artwork.slug,
    title: artwork.title,
    story: artwork.story,
    externalUrl: artwork.external_url,
    primaryImageId: artwork.primary_image_id,
    seriesId: artwork.series_id,
    seriesSlug: series?.slug ?? null,
    seriesName: series?.name ?? null,
    seriesDescription: series?.description ?? null,
    medium: artwork.medium,
    location: artwork.location,
    timelapseUrl: artwork.timelapse_url,
    referencePhotoUrl: artwork.reference_photo_url,
    referencePhotoCaption: artwork.reference_photo_caption,
    thumbUrl: primary ? `/media/${primary.thumb_path}` : null,
    imageUrl: primary ? `/media/${primary.file_path}` : null,
    scanCount: artwork.scan_count,
    viewCount: artwork.view_count,
    createdAt: artwork.created_at,
    updatedAt: artwork.updated_at,
    referenceImages: images.map((img) =>
      serializeReferenceImage(img, activeProviderId)
    ),
  };
}

export function extractUploadedFiles(raw: unknown): File[] {
  const items = Array.isArray(raw) ? raw : raw !== undefined && raw !== null ? [raw] : [];
  const files: File[] = [];
  for (const item of items) {
    if (
      typeof item === "object" &&
      item !== null &&
      "arrayBuffer" in item &&
      typeof (item as File).arrayBuffer === "function"
    ) {
      files.push(item as File);
    }
  }
  return files;
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const concurrency = Math.max(1, Math.min(limit, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) return;
      results[current] = await worker(items[current], current);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  return results;
}
