import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export interface SeriesRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  created_at: string;
  updated_at: string;
}

export interface ArtworkRow {
  id: string;
  slug: string;
  title: string;
  story: string;
  external_url: string | null;
  primary_image_id: string | null;
  series_id: string | null;
  medium: string;
  location: string;
  timelapse_url: string | null;
  reference_photo_url: string | null;
  reference_photo_caption: string;
  scan_count: number;
  view_count: number;
  created_at: string;
  updated_at: string;
}

export interface ReferenceImageRow {
  id: string;
  artwork_id: string;
  file_path: string;
  thumb_path: string;
  embed_path: string;
  embedding: Buffer | null;
  embedding_model: string | null;
  embedding_dimensions?: number | null;
  embedding_config?: string | null;
  created_at: string;
}

export interface ReferenceImageEmbeddingRow {
  reference_image_id: string;
  artwork_id: string;
  model_key: string;
  dimensions: number;
  config_json: string | null;
  embedding: Buffer;
  created_at: string;
}

export interface ScanLogRow {
  id: number;
  matched_artwork_id: string | null;
  top1_score: number | null;
  top2_score: number | null;
  used_tiebreaker: number;
  latency_ms: number;
  provider: string;
  created_at: string;
  session_id: string | null;
  confidence: string | null;
  outcome: string | null;
  embed_ms: number | null;
  tiebreaker_ms: number | null;
  center_crop_used: number | null;
  candidates_json: string | null;
}

export interface EventRow {
  id: number;
  created_at: string;
  session_id: string | null;
  event_type: string;
  artwork_id: string | null;
  scan_id: number | null;
  props_json: string | null;
}

/** Client + server event types accepted into the events table. */
export const ANALYTICS_EVENT_TYPES = [
  "page_view",
  "scan_result",
  "scan_confirmed",
  "scan_retry",
  "not_this_piece",
  "camera_error",
  "story_view",
  "story_chapter_reached",
  "story_dwell",
  "external_link_click",
  "share_click",
  "gallery_view",
  "series_filter",
  "timelapse_play",
  "upload_fallback",
] as const;

export type AnalyticsEventType = (typeof ANALYTICS_EVENT_TYPES)[number];

export interface AdminStatsResult {
  totalArtworks: number;
  totalReferenceImages: number;
  staleImageCount: number;
  totalViews: number;
  totalConfirmedScans: number;
  totalScanRequests: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  tieBreakerRate: number;
  activeProvider: string;
  tieBreakerProvider: string;
  topArtworks: Array<{
    id: string;
    slug: string;
    title: string;
    thumbUrl: string | null;
    viewCount: number;
    scanCount: number;
  }>;
}

export interface ParsedLegacyStory {
  seriesName: string;
  medium: string;
  location: string;
  seriesDescription: string;
  story: string;
}

/**
 * Parses structured markers (`Series:`, `Art Medium:`, `Location:`,
 * `About the Series:`, `Story:`) from legacy freeform artwork story text.
 */
export function parseLegacyStructuredStory(
  rawStory: string
): ParsedLegacyStory | null {
  const normalized = rawStory.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  let seriesName = "";
  let medium = "";
  let location = "";
  let hasAboutSeries = false;
  let hasStoryMarker = false;
  let sawAnyMarker = false;

  let section: "header" | "series" | "story" = "header";
  const seriesLines: string[] = [];
  const storyLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();

    if (section === "header") {
      if (!trimmed) continue;
      if (/^intro$/i.test(trimmed)) continue;

      const seriesMatch = trimmed.match(/^series\s*:\s*(.*)$/i);
      if (seriesMatch) {
        seriesName = seriesMatch[1].trim();
        sawAnyMarker = true;
        continue;
      }

      const titleMatch = trimmed.match(/^title\s*:\s*(.*)$/i);
      if (titleMatch) {
        sawAnyMarker = true;
        continue;
      }

      const mediumMatch = trimmed.match(/^(?:art\s+)?medium\s*:\s*(.*)$/i);
      if (mediumMatch) {
        medium = mediumMatch[1].trim();
        sawAnyMarker = true;
        continue;
      }

      const locationMatch = trimmed.match(/^location\s*:\s*(.*)$/i);
      if (locationMatch) {
        location = locationMatch[1].trim();
        sawAnyMarker = true;
        continue;
      }

      const aboutMatch = trimmed.match(/^about the series\s*:\s*(.*)$/i);
      if (aboutMatch) {
        hasAboutSeries = true;
        sawAnyMarker = true;
        section = "series";
        if (aboutMatch[1].trim()) {
          seriesLines.push(aboutMatch[1].trim());
        }
        continue;
      }

      const storyMatch = trimmed.match(/^story\s*:\s*(.*)$/i);
      if (storyMatch) {
        hasStoryMarker = true;
        sawAnyMarker = true;
        section = "story";
        if (storyMatch[1].trim()) {
          storyLines.push(storyMatch[1].trim());
        }
        continue;
      }

      if (!sawAnyMarker) {
        // First non-empty line is plain prose with no structured header
        return null;
      }

      // Structured headers ended without explicit "Story:" marker
      section = "story";
      storyLines.push(line);
      continue;
    }

    if (section === "series") {
      const storyMatch = trimmed.match(/^story\s*:\s*(.*)$/i);
      if (storyMatch) {
        hasStoryMarker = true;
        section = "story";
        if (storyMatch[1].trim()) {
          storyLines.push(storyMatch[1].trim());
        }
        continue;
      }
      seriesLines.push(line);
      continue;
    }

    storyLines.push(line);
  }

  if (!sawAnyMarker && !hasAboutSeries && !hasStoryMarker) {
    return null;
  }

  return {
    seriesName,
    medium,
    location,
    seriesDescription: seriesLines.join("\n").trim(),
    story: storyLines.join("\n").trim(),
  };
}

function migrateArtworksSchema(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(artworks)").all() as Array<{
    name: string;
  }>;
  const colNames = new Set(cols.map((c) => c.name));

  if (!colNames.has("series_id")) {
    db.exec(
      "ALTER TABLE artworks ADD COLUMN series_id TEXT REFERENCES series(id) ON DELETE SET NULL"
    );
  }
  if (!colNames.has("medium")) {
    db.exec("ALTER TABLE artworks ADD COLUMN medium TEXT NOT NULL DEFAULT ''");
  }
  if (!colNames.has("location")) {
    db.exec("ALTER TABLE artworks ADD COLUMN location TEXT NOT NULL DEFAULT ''");
  }
  if (!colNames.has("timelapse_url")) {
    db.exec("ALTER TABLE artworks ADD COLUMN timelapse_url TEXT");
  }
  if (!colNames.has("reference_photo_url")) {
    db.exec("ALTER TABLE artworks ADD COLUMN reference_photo_url TEXT");
  }
  if (!colNames.has("reference_photo_caption")) {
    db.exec(
      "ALTER TABLE artworks ADD COLUMN reference_photo_caption TEXT NOT NULL DEFAULT ''"
    );
  }

  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_artworks_series_id ON artworks(series_id);"
  );
}

function migrateReferenceImagesSchema(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(reference_images)").all() as Array<{
    name: string;
  }>;
  const colNames = new Set(cols.map((c) => c.name));

  if (!colNames.has("embedding_dimensions")) {
    db.exec("ALTER TABLE reference_images ADD COLUMN embedding_dimensions INTEGER");
    db.exec(
      "UPDATE reference_images SET embedding_dimensions = LENGTH(embedding) / 4 WHERE embedding IS NOT NULL AND embedding_dimensions IS NULL"
    );
  }
  if (!colNames.has("embedding_config")) {
    db.exec("ALTER TABLE reference_images ADD COLUMN embedding_config TEXT");
  }
}

function migrateLegacyArtworkStories(db: Database.Database): void {
  const candidates = db
    .prepare("SELECT * FROM artworks WHERE series_id IS NULL AND story != ''")
    .all() as ArtworkRow[];

  if (candidates.length === 0) return;

  const run = db.transaction(() => {
    const now = new Date().toISOString();
    for (const art of candidates) {
      const parsed = parseLegacyStructuredStory(art.story);
      if (!parsed) continue;

      let seriesId: string | null = null;
      if (parsed.seriesName) {
        const seriesSlug = slugify(parsed.seriesName);
        const existingSeries = getSeriesBySlug(db, seriesSlug);
        if (existingSeries) {
          seriesId = existingSeries.id;
          if (!existingSeries.description.trim() && parsed.seriesDescription) {
            updateSeries(db, existingSeries.id, {
              description: parsed.seriesDescription,
              now,
            });
          }
        } else {
          const created = createSeries(db, {
            id: crypto.randomUUID(),
            slug: seriesSlug,
            name: parsed.seriesName,
            description: parsed.seriesDescription,
            now,
          });
          seriesId = created.id;
        }
      }

      const nextMedium = art.medium.trim() ? art.medium : parsed.medium;
      const nextLocation = art.location.trim() ? art.location : parsed.location;

      db.prepare(
        `UPDATE artworks
         SET series_id = ?, medium = ?, location = ?, story = ?, updated_at = ?
         WHERE id = ?`
      ).run(seriesId, nextMedium, nextLocation, parsed.story, now, art.id);
    }
  });

  run();
}

function migrateAnalyticsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      session_id TEXT,
      event_type TEXT NOT NULL,
      artwork_id TEXT REFERENCES artworks(id) ON DELETE SET NULL,
      scan_id INTEGER REFERENCES scan_logs(id) ON DELETE SET NULL,
      props_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_events_created_at
      ON events(created_at);
    CREATE INDEX IF NOT EXISTS idx_events_type_created_at
      ON events(event_type, created_at);
    CREATE INDEX IF NOT EXISTS idx_events_session_id
      ON events(session_id);
    CREATE INDEX IF NOT EXISTS idx_events_artwork_created_at
      ON events(artwork_id, created_at);
  `);

  const cols = db.prepare("PRAGMA table_info(scan_logs)").all() as Array<{
    name: string;
  }>;
  const colNames = new Set(cols.map((c) => c.name));
  const additions: Array<[string, string]> = [
    ["session_id", "TEXT"],
    ["confidence", "TEXT"],
    ["outcome", "TEXT"],
    ["embed_ms", "INTEGER"],
    ["tiebreaker_ms", "INTEGER"],
    ["center_crop_used", "INTEGER"],
    ["candidates_json", "TEXT"],
  ];
  for (const [name, type] of additions) {
    if (!colNames.has(name)) {
      db.exec(`ALTER TABLE scan_logs ADD COLUMN ${name} ${type}`);
    }
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_scan_logs_session_id ON scan_logs(session_id);"
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_scan_logs_outcome_created_at ON scan_logs(outcome, created_at);"
  );
}

export async function backupDatabase(
  db: Database.Database,
  destPath: string
): Promise<void> {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  await db.backup(destPath);
}

export function openDatabase(dbPath: string): Database.Database {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  if (dbPath !== ":memory:") {
    const integrity = db.pragma("quick_check", { simple: true }) as string;
    if (integrity !== "ok") {
      db.close();
      throw new Error(`SQLite quick_check failed for ${dbPath}: ${integrity}`);
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS series (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS artworks (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      story TEXT NOT NULL DEFAULT '',
      external_url TEXT,
      primary_image_id TEXT,
      series_id TEXT REFERENCES series(id) ON DELETE SET NULL,
      medium TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      timelapse_url TEXT,
      reference_photo_url TEXT,
      reference_photo_caption TEXT NOT NULL DEFAULT '',
      scan_count INTEGER NOT NULL DEFAULT 0,
      view_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reference_images (
      id TEXT PRIMARY KEY,
      artwork_id TEXT NOT NULL REFERENCES artworks(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      thumb_path TEXT NOT NULL,
      embed_path TEXT NOT NULL,
      embedding BLOB,
      embedding_model TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reference_image_embeddings (
      reference_image_id TEXT NOT NULL REFERENCES reference_images(id) ON DELETE CASCADE,
      model_key TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      config_json TEXT,
      embedding BLOB NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (reference_image_id, model_key)
    );

    CREATE INDEX IF NOT EXISTS idx_reference_image_embeddings_model
      ON reference_image_embeddings(model_key);

    CREATE TABLE IF NOT EXISTS scan_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      matched_artwork_id TEXT REFERENCES artworks(id) ON DELETE SET NULL,
      top1_score REAL,
      top2_score REAL,
      used_tiebreaker INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL,
      provider TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS site_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_reference_images_artwork_id
      ON reference_images(artwork_id);
    CREATE INDEX IF NOT EXISTS idx_reference_images_embedding_model
      ON reference_images(embedding_model);
    CREATE INDEX IF NOT EXISTS idx_scan_logs_created_at
      ON scan_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_scan_logs_latency_ms
      ON scan_logs(latency_ms);
  `);

  migrateArtworksSchema(db);
  migrateReferenceImagesSchema(db);
  migrateAnalyticsSchema(db);
  migrateLegacyArtworkStories(db);

  return db;
}

export function float32ToBuffer(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function bufferToFloat32(buf: Buffer): Float32Array {
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}

export function slugify(input: string): string {
  const normalized = input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "artwork";
}

export function isSlugTaken(
  db: Database.Database,
  slug: string,
  excludeArtworkId?: string
): boolean {
  if (excludeArtworkId) {
    const row = db
      .prepare("SELECT 1 FROM artworks WHERE slug = ? AND id != ? LIMIT 1")
      .get(slug, excludeArtworkId);
    return row !== undefined;
  }
  const row = db
    .prepare("SELECT 1 FROM artworks WHERE slug = ? LIMIT 1")
    .get(slug);
  return row !== undefined;
}

export function ensureUniqueSlug(
  db: Database.Database,
  baseInput: string,
  excludeArtworkId?: string
): string {
  const base = slugify(baseInput);
  if (!isSlugTaken(db, base, excludeArtworkId)) {
    return base;
  }
  let suffix = 2;
  while (true) {
    const candidate = `${base}-${suffix}`;
    if (!isSlugTaken(db, candidate, excludeArtworkId)) {
      return candidate;
    }
    suffix += 1;
  }
}

export function isSeriesSlugTaken(
  db: Database.Database,
  slug: string,
  excludeSeriesId?: string
): boolean {
  if (excludeSeriesId) {
    const row = db
      .prepare("SELECT 1 FROM series WHERE slug = ? AND id != ? LIMIT 1")
      .get(slug, excludeSeriesId);
    return row !== undefined;
  }
  const row = db
    .prepare("SELECT 1 FROM series WHERE slug = ? LIMIT 1")
    .get(slug);
  return row !== undefined;
}

export function ensureUniqueSeriesSlug(
  db: Database.Database,
  baseInput: string,
  excludeSeriesId?: string
): string {
  const base = slugify(baseInput) || "series";
  if (!isSeriesSlugTaken(db, base, excludeSeriesId)) {
    return base;
  }
  let suffix = 2;
  while (true) {
    const candidate = `${base}-${suffix}`;
    if (!isSeriesSlugTaken(db, candidate, excludeSeriesId)) {
      return candidate;
    }
    suffix += 1;
  }
}

export function createSeries(
  db: Database.Database,
  input: {
    id: string;
    slug: string;
    name: string;
    description?: string;
    now?: string;
  }
): SeriesRow {
  const now = input.now ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO series (id, slug, name, description, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    input.id,
    input.slug,
    input.name,
    input.description ?? "",
    now,
    now
  );
  return getSeriesById(db, input.id)!;
}

export function updateSeries(
  db: Database.Database,
  id: string,
  patch: {
    name?: string;
    slug?: string;
    description?: string;
    now?: string;
  }
): SeriesRow | undefined {
  const existing = getSeriesById(db, id);
  if (!existing) return undefined;

  const now = patch.now ?? new Date().toISOString();
  const name = patch.name !== undefined ? patch.name : existing.name;
  const slug = patch.slug !== undefined ? patch.slug : existing.slug;
  const description =
    patch.description !== undefined ? patch.description : existing.description;

  db.prepare(
    `UPDATE series
     SET name = ?, slug = ?, description = ?, updated_at = ?
     WHERE id = ?`
  ).run(name, slug, description, now, id);

  return getSeriesById(db, id);
}

export function deleteSeries(db: Database.Database, id: string): boolean {
  const info = db.prepare("DELETE FROM series WHERE id = ?").run(id);
  return info.changes > 0;
}

export function getSeriesById(
  db: Database.Database,
  id: string
): SeriesRow | undefined {
  return db.prepare("SELECT * FROM series WHERE id = ?").get(id) as
    | SeriesRow
    | undefined;
}

export function getSeriesBySlug(
  db: Database.Database,
  slug: string
): SeriesRow | undefined {
  return db.prepare("SELECT * FROM series WHERE slug = ?").get(slug) as
    | SeriesRow
    | undefined;
}

export function listSeriesWithCounts(
  db: Database.Database
): Array<SeriesRow & { artwork_count: number }> {
  return db
    .prepare(
      `SELECT s.*, COUNT(a.id) AS artwork_count
       FROM series s
       LEFT JOIN artworks a ON a.series_id = s.id
       GROUP BY s.id
       ORDER BY s.name COLLATE NOCASE ASC, s.created_at ASC`
    )
    .all() as Array<SeriesRow & { artwork_count: number }>;
}

/**
 * Finds an existing series by slugified name or creates a new one.
 * Optionally populates/updates description when provided.
 */
export function findOrCreateSeriesByName(
  db: Database.Database,
  name: string,
  description?: string,
  now?: string,
  updateExistingDescription = false
): SeriesRow {
  const trimmedName = name.trim();
  const slug = slugify(trimmedName);
  const ts = now ?? new Date().toISOString();
  const existing = getSeriesBySlug(db, slug);
  if (existing) {
    if (
      description !== undefined &&
      ((updateExistingDescription && description !== existing.description) ||
        (!existing.description.trim() && description.trim()))
    ) {
      return updateSeries(db, existing.id, { description, now: ts })!;
    }
    return existing;
  }
  return createSeries(db, {
    id: crypto.randomUUID(),
    slug,
    name: trimmedName,
    description: description ?? "",
    now: ts,
  });
}

export function createArtwork(
  db: Database.Database,
  input: {
    id: string;
    slug: string;
    title: string;
    story?: string;
    externalUrl?: string | null;
    primaryImageId?: string | null;
    seriesId?: string | null;
    medium?: string;
    location?: string;
    timelapseUrl?: string | null;
    referencePhotoUrl?: string | null;
    referencePhotoCaption?: string;
    now?: string;
  }
): ArtworkRow {
  const now = input.now ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO artworks (
      id, slug, title, story, external_url, primary_image_id,
      series_id, medium, location, timelapse_url,
      reference_photo_url, reference_photo_caption,
      scan_count, view_count, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
  ).run(
    input.id,
    input.slug,
    input.title,
    input.story ?? "",
    input.externalUrl ?? null,
    input.primaryImageId ?? null,
    input.seriesId ?? null,
    input.medium ?? "",
    input.location ?? "",
    input.timelapseUrl ?? null,
    input.referencePhotoUrl ?? null,
    input.referencePhotoCaption ?? "",
    now,
    now
  );

  return getArtworkById(db, input.id)!;
}

export function updateArtwork(
  db: Database.Database,
  id: string,
  patch: {
    title?: string;
    slug?: string;
    story?: string;
    externalUrl?: string | null;
    primaryImageId?: string | null;
    seriesId?: string | null;
    medium?: string;
    location?: string;
    timelapseUrl?: string | null;
    referencePhotoUrl?: string | null;
    referencePhotoCaption?: string;
    now?: string;
  }
): ArtworkRow | undefined {
  const existing = getArtworkById(db, id);
  if (!existing) return undefined;

  const now = patch.now ?? new Date().toISOString();
  const title = patch.title !== undefined ? patch.title : existing.title;
  const slug = patch.slug !== undefined ? patch.slug : existing.slug;
  const story = patch.story !== undefined ? patch.story : existing.story;
  const externalUrl =
    patch.externalUrl !== undefined ? patch.externalUrl : existing.external_url;
  const primaryImageId =
    patch.primaryImageId !== undefined
      ? patch.primaryImageId
      : existing.primary_image_id;
  const seriesId =
    patch.seriesId !== undefined ? patch.seriesId : existing.series_id;
  const medium = patch.medium !== undefined ? patch.medium : existing.medium;
  const location =
    patch.location !== undefined ? patch.location : existing.location;
  const timelapseUrl =
    patch.timelapseUrl !== undefined
      ? patch.timelapseUrl
      : existing.timelapse_url;
  const referencePhotoUrl =
    patch.referencePhotoUrl !== undefined
      ? patch.referencePhotoUrl
      : existing.reference_photo_url;
  const referencePhotoCaption =
    patch.referencePhotoCaption !== undefined
      ? patch.referencePhotoCaption
      : existing.reference_photo_caption;

  db.prepare(
    `UPDATE artworks
     SET title = ?, slug = ?, story = ?, external_url = ?, primary_image_id = ?,
         series_id = ?, medium = ?, location = ?, timelapse_url = ?,
         reference_photo_url = ?, reference_photo_caption = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    title,
    slug,
    story,
    externalUrl,
    primaryImageId,
    seriesId,
    medium,
    location,
    timelapseUrl,
    referencePhotoUrl,
    referencePhotoCaption,
    now,
    id
  );

  return getArtworkById(db, id);
}

export function deleteArtwork(
  db: Database.Database,
  id: string
): { artwork: ArtworkRow; images: ReferenceImageRow[] } | undefined {
  const artwork = getArtworkById(db, id);
  if (!artwork) return undefined;
  const images = listReferenceImagesByArtworkId(db, id);
  db.prepare("DELETE FROM artworks WHERE id = ?").run(id);
  return { artwork, images };
}

export function getArtworkById(
  db: Database.Database,
  id: string
): ArtworkRow | undefined {
  return db.prepare("SELECT * FROM artworks WHERE id = ?").get(id) as
    | ArtworkRow
    | undefined;
}

export function getArtworkBySlug(
  db: Database.Database,
  slug: string
): ArtworkRow | undefined {
  return db.prepare("SELECT * FROM artworks WHERE slug = ?").get(slug) as
    | ArtworkRow
    | undefined;
}

export function listArtworks(db: Database.Database): ArtworkRow[] {
  return db
    .prepare("SELECT * FROM artworks ORDER BY created_at DESC, title ASC")
    .all() as ArtworkRow[];
}

export function addReferenceImage(
  db: Database.Database,
  input: {
    id: string;
    artworkId: string;
    filePath: string;
    thumbPath: string;
    embedPath: string;
    embedding: Float32Array | null;
    embeddingModel: string | null;
    embeddingConfig?: string | null;
    now?: string;
  }
): ReferenceImageRow {
  const now = input.now ?? new Date().toISOString();
  const blob = input.embedding ? float32ToBuffer(input.embedding) : null;
  const dims = input.embedding ? input.embedding.length : null;
  const configJson = input.embeddingConfig ?? null;
  db.prepare(
    `INSERT INTO reference_images (
      id, artwork_id, file_path, thumb_path, embed_path,
      embedding, embedding_model, embedding_dimensions, embedding_config, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    input.id,
    input.artworkId,
    input.filePath,
    input.thumbPath,
    input.embedPath,
    blob,
    input.embeddingModel,
    dims,
    configJson,
    now
  );

  if (blob && input.embeddingModel && dims) {
    db.prepare(
      `INSERT INTO reference_image_embeddings (
        reference_image_id, model_key, dimensions, config_json, embedding, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(reference_image_id, model_key) DO UPDATE SET
        dimensions = excluded.dimensions,
        config_json = excluded.config_json,
        embedding = excluded.embedding`
    ).run(input.id, input.embeddingModel, dims, configJson, blob, now);
  }

  return getReferenceImageById(db, input.id)!;
}

export function getReferenceImageById(
  db: Database.Database,
  id: string
): ReferenceImageRow | undefined {
  return db
    .prepare("SELECT * FROM reference_images WHERE id = ?")
    .get(id) as ReferenceImageRow | undefined;
}

export function listReferenceImagesByArtworkId(
  db: Database.Database,
  artworkId: string
): ReferenceImageRow[] {
  return db
    .prepare(
      "SELECT * FROM reference_images WHERE artwork_id = ? ORDER BY created_at ASC"
    )
    .all(artworkId) as ReferenceImageRow[];
}

export function listAllReferenceImages(
  db: Database.Database
): ReferenceImageRow[] {
  return db
    .prepare("SELECT * FROM reference_images ORDER BY created_at ASC")
    .all() as ReferenceImageRow[];
}

export function listReferenceImagesForProvider(
  db: Database.Database,
  providerId: string
): ReferenceImageRow[] {
  return db
    .prepare(
      `SELECT * FROM reference_images
       WHERE embedding IS NOT NULL AND embedding_model = ?`
    )
    .all(providerId) as ReferenceImageRow[];
}

export function listStaleReferenceImages(
  db: Database.Database,
  activeProviderId: string
): ReferenceImageRow[] {
  return db
    .prepare(
      `SELECT * FROM reference_images
       WHERE embedding IS NULL OR embedding_model IS NULL OR embedding_model != ?
       ORDER BY created_at ASC`
    )
    .all(activeProviderId) as ReferenceImageRow[];
}

export function listMissingReferenceImagesForModel(
  db: Database.Database,
  modelKey: string
): ReferenceImageRow[] {
  return db
    .prepare(
      `SELECT r.*
       FROM reference_images r
       LEFT JOIN reference_image_embeddings e
         ON e.reference_image_id = r.id AND e.model_key = ?
       WHERE e.reference_image_id IS NULL
       ORDER BY r.created_at ASC`
    )
    .all(modelKey) as ReferenceImageRow[];
}

export function countStaleImages(
  db: Database.Database,
  activeProviderId: string
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM reference_images
       WHERE embedding IS NULL OR embedding_model IS NULL OR embedding_model != ?`
    )
    .get(activeProviderId) as { cnt: number };
  return row.cnt;
}

export function updateReferenceImageEmbedding(
  db: Database.Database,
  imageId: string,
  embedding: Float32Array,
  embeddingModel: string,
  embeddingConfig?: string | null
): void {
  const blob = float32ToBuffer(embedding);
  const dims = embedding.length;
  const configJson = embeddingConfig ?? null;
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE reference_images
     SET embedding = ?, embedding_model = ?, embedding_dimensions = ?, embedding_config = ?
     WHERE id = ?`
  ).run(blob, embeddingModel, dims, configJson, imageId);

  db.prepare(
    `INSERT INTO reference_image_embeddings (
      reference_image_id, model_key, dimensions, config_json, embedding, created_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(reference_image_id, model_key) DO UPDATE SET
      dimensions = excluded.dimensions,
      config_json = excluded.config_json,
      embedding = excluded.embedding`
  ).run(imageId, embeddingModel, dims, configJson, blob, now);
}

export function upsertReferenceImageModelEmbedding(
  db: Database.Database,
  input: {
    referenceImageId: string;
    modelKey: string;
    embedding: Float32Array;
    configJson?: string | null;
    now?: string;
  }
): void {
  const blob = float32ToBuffer(input.embedding);
  const dims = input.embedding.length;
  const now = input.now ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO reference_image_embeddings (
      reference_image_id, model_key, dimensions, config_json, embedding, created_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(reference_image_id, model_key) DO UPDATE SET
      dimensions = excluded.dimensions,
      config_json = excluded.config_json,
      embedding = excluded.embedding`
  ).run(
    input.referenceImageId,
    input.modelKey,
    dims,
    input.configJson ?? null,
    blob,
    now
  );
}

export function listAllModelEmbeddings(
  db: Database.Database
): ReferenceImageEmbeddingRow[] {
  return db
    .prepare(
      `SELECT e.reference_image_id, r.artwork_id, e.model_key, e.dimensions, e.config_json, e.embedding, e.created_at
       FROM reference_image_embeddings e
       INNER JOIN reference_images r ON r.id = e.reference_image_id`
    )
    .all() as ReferenceImageEmbeddingRow[];
}

export function deleteReferenceImage(
  db: Database.Database,
  imageId: string
): ReferenceImageRow | undefined {
  const row = getReferenceImageById(db, imageId);
  if (!row) return undefined;
  db.prepare("DELETE FROM reference_images WHERE id = ?").run(imageId);
  return row;
}

export function incrementViewCount(
  db: Database.Database,
  slug: string
): ArtworkRow | undefined {
  return db
    .prepare(
      `UPDATE artworks
       SET view_count = view_count + 1
       WHERE slug = ?
       RETURNING *`
    )
    .get(slug) as ArtworkRow | undefined;
}

export function incrementScanCount(
  db: Database.Database,
  id: string
): number | undefined {
  const row = db
    .prepare(
      `UPDATE artworks
       SET scan_count = scan_count + 1
       WHERE id = ?
       RETURNING scan_count`
    )
    .get(id) as { scan_count: number } | undefined;
  return row?.scan_count;
}

export interface ScanLogInput {
  matchedArtworkId: string | null;
  top1Score: number | null;
  top2Score: number | null;
  usedTieBreaker: boolean;
  latencyMs: number;
  provider: string;
  createdAt?: string;
  sessionId?: string | null;
  confidence?: string | null;
  outcome?: string | null;
  embedMs?: number | null;
  tieBreakerMs?: number | null;
  centerCropUsed?: boolean | null;
  candidates?: Array<{
    rank: number;
    artworkId: string;
    slug: string;
    score: number;
  }> | null;
}

export function insertScanLog(
  db: Database.Database,
  log: ScanLogInput
): number {
  const info = db
    .prepare(
      `INSERT INTO scan_logs (
        matched_artwork_id, top1_score, top2_score,
        used_tiebreaker, latency_ms, provider, created_at,
        session_id, confidence, outcome, embed_ms, tiebreaker_ms,
        center_crop_used, candidates_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      log.matchedArtworkId,
      log.top1Score,
      log.top2Score,
      log.usedTieBreaker ? 1 : 0,
      Math.max(0, Math.round(log.latencyMs)),
      log.provider,
      log.createdAt ?? new Date().toISOString(),
      log.sessionId ?? null,
      log.confidence ?? null,
      log.outcome ?? null,
      log.embedMs == null ? null : Math.max(0, Math.round(log.embedMs)),
      log.tieBreakerMs == null
        ? null
        : Math.max(0, Math.round(log.tieBreakerMs)),
      log.centerCropUsed == null ? null : log.centerCropUsed ? 1 : 0,
      log.candidates ? JSON.stringify(log.candidates) : null
    );
  return Number(info.lastInsertRowid);
}

export function insertEvent(
  db: Database.Database,
  event: {
    sessionId?: string | null;
    eventType: string;
    artworkId?: string | null;
    scanId?: number | null;
    props?: Record<string, string | number | boolean | null> | null;
    createdAt?: string;
  }
): number {
  const info = db
    .prepare(
      `INSERT INTO events (
        created_at, session_id, event_type, artwork_id, scan_id, props_json
      ) VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      event.createdAt ?? new Date().toISOString(),
      event.sessionId ?? null,
      event.eventType,
      event.artworkId ?? null,
      event.scanId ?? null,
      event.props && Object.keys(event.props).length > 0
        ? JSON.stringify(event.props)
        : null
    );
  return Number(info.lastInsertRowid);
}

export function scanLogExists(db: Database.Database, id: number): boolean {
  const row = db
    .prepare("SELECT id FROM scan_logs WHERE id = ?")
    .get(id) as { id: number } | undefined;
  return row !== undefined;
}

export function getSiteSetting(
  db: Database.Database,
  key: string
): string | null {
  const row = db
    .prepare("SELECT value FROM site_settings WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSiteSetting(
  db: Database.Database,
  key: string,
  value: string,
  now = new Date().toISOString()
): void {
  db.prepare(
    `INSERT INTO site_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, value, now);
}

export function deleteSiteSetting(
  db: Database.Database,
  key: string
): void {
  db.prepare("DELETE FROM site_settings WHERE key = ?").run(key);
}

export function getAdminStats(
  db: Database.Database,
  activeProvider: string,
  tieBreakerProvider: string
): AdminStatsResult {
  const artworkAgg = db
    .prepare(
      `SELECT
         COUNT(*) AS totalArtworks,
         COALESCE(SUM(view_count), 0) AS totalViews,
         COALESCE(SUM(scan_count), 0) AS totalConfirmedScans
       FROM artworks`
    )
    .get() as {
    totalArtworks: number;
    totalViews: number;
    totalConfirmedScans: number;
  };

  const imgAgg = db
    .prepare("SELECT COUNT(*) AS totalReferenceImages FROM reference_images")
    .get() as { totalReferenceImages: number };

  const staleImageCount = countStaleImages(db, activeProvider);

  const scanAgg = db
    .prepare(
      `SELECT
         COUNT(*) AS totalScanRequests,
         COALESCE(AVG(latency_ms), 0) AS avgLatencyMs,
         COALESCE(SUM(used_tiebreaker), 0) AS tieBreakerCount
       FROM scan_logs
       WHERE outcome IS NULL OR outcome IN ('matched', 'no_match')`
    )
    .get() as {
    totalScanRequests: number;
    avgLatencyMs: number;
    tieBreakerCount: number;
  };

  let p95LatencyMs = 0;
  if (scanAgg.totalScanRequests > 0) {
    const idx = Math.min(
      scanAgg.totalScanRequests - 1,
      Math.max(0, Math.ceil(0.95 * scanAgg.totalScanRequests) - 1)
    );
    const p95Row = db
      .prepare(
        `SELECT latency_ms FROM scan_logs
         WHERE outcome IS NULL OR outcome IN ('matched', 'no_match')
         ORDER BY latency_ms ASC LIMIT 1 OFFSET ?`
      )
      .get(idx) as { latency_ms: number } | undefined;
    p95LatencyMs = p95Row?.latency_ms ?? 0;
  }

  const tieBreakerRate =
    scanAgg.totalScanRequests > 0
      ? scanAgg.tieBreakerCount / scanAgg.totalScanRequests
      : 0;

  const topRows = db
    .prepare(
      `SELECT
         a.id,
         a.slug,
         a.title,
         a.view_count,
         a.scan_count,
         COALESCE(
           (SELECT thumb_path FROM reference_images r WHERE r.id = a.primary_image_id),
           (SELECT thumb_path FROM reference_images r WHERE r.artwork_id = a.id ORDER BY r.created_at ASC LIMIT 1)
         ) AS thumb_path
       FROM artworks a
       ORDER BY (a.view_count + a.scan_count) DESC, a.view_count DESC, a.created_at DESC
       LIMIT 10`
    )
    .all() as Array<{
    id: string;
    slug: string;
    title: string;
    view_count: number;
    scan_count: number;
    thumb_path: string | null;
  }>;

  return {
    totalArtworks: artworkAgg.totalArtworks,
    totalReferenceImages: imgAgg.totalReferenceImages,
    staleImageCount,
    totalViews: artworkAgg.totalViews,
    totalConfirmedScans: artworkAgg.totalConfirmedScans,
    totalScanRequests: scanAgg.totalScanRequests,
    avgLatencyMs: Math.round(scanAgg.avgLatencyMs * 100) / 100,
    p95LatencyMs,
    tieBreakerRate: Math.round(tieBreakerRate * 10000) / 10000,
    activeProvider,
    tieBreakerProvider,
    topArtworks: topRows.map((row) => ({
      id: row.id,
      slug: row.slug,
      title: row.title,
      thumbUrl: row.thumb_path ? `/media/${row.thumb_path}` : null,
      viewCount: row.view_count,
      scanCount: row.scan_count,
    })),
  };
}
