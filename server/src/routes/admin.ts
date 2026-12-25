import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import AdmZip from "adm-zip";
import { parse as parseCsv } from "csv-parse/sync";
import { Hono } from "hono";
import sharp from "sharp";
import { bodyLimit } from "hono/body-limit";
import {
  clearAdminSessionCookie,
  getClientIp,
  isAdminAuthenticated,
  LoginRateLimiter,
  requireAdmin,
  setAdminSessionCookie,
  verifyPassword,
} from "../auth.js";
import {
  type AboutLink,
  type AppDeps,
  extractUploadedFiles,
  mapWithConcurrency,
  readAboutSettings,
  readExhibitionStartAt,
  serializeAdminArtwork,
  serializeReferenceImage,
  type SerializedSeries,
} from "../context.js";
import {
  AnalyticsParamError,
  getAdminAnalytics,
  getAnalyticsUtcOffsetMinutes,
  parseAnalyticsParams,
} from "../analytics.js";
import {
  addReferenceImage,
  createArtwork,
  createSeries,
  deleteArtwork,
  deleteSiteSetting,
  deleteReferenceImage,
  deleteSeries,
  ensureUniqueSeriesSlug,
  ensureUniqueSlug,
  findOrCreateSeriesByName,
  getAdminStats,
  getArtworkById,
  getArtworkBySlug,
  getReferenceImageById,
  getSeriesById,
  isSeriesSlugTaken,
  isSlugTaken,
  listAllReferenceImages,
  listArtworks,
  listMissingReferenceImagesForModel,
  listReferenceImagesByArtworkId,
  listSeriesWithCounts,
  listStaleReferenceImages,
  type ReferenceImageRow,
  type SeriesRow,
  setSiteSetting,
  slugify,
  updateArtwork,
  updateReferenceImageEmbedding,
  updateSeries,
  upsertReferenceImageModelEmbedding,
} from "../db.js";
import {
  ensureUploadsDir,
  InvalidImageError,
  processArtworkImage,
  processReferencePhoto,
  removeImageFiles,
} from "../images.js";
import { logStructured } from "../logger.js";
import type { EmbeddingProvider } from "../providers/types.js";
import {
  applyAboutSettings,
  LOGO_URL_PATTERN,
  readSiteConfig,
  setSiteLogoUrl,
  SiteConfigValidationError,
  writeSiteConfig,
} from "../siteConfig.js";

const CONCURRENCY_LIMIT = 5;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
export const MAX_ZIP_BYTES = 100 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 500;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 250 * 1024 * 1024;
export const MAX_LOGO_BYTES = 2 * 1024 * 1024;

/**
 * Request-body ceilings for the P0 customisation endpoints, enforced
 * before the body is parsed/buffered. The largest legitimate site or
 * settings document (2000-char bio, 20 links with 2048-char URLs,
 * fully \u-escaped) is well under 512 KB; the logo ceiling leaves
 * room for multipart framing around a 2 MB file.
 */
const MAX_SITE_JSON_BYTES = 512 * 1024;
const MAX_LOGO_BODY_BYTES = MAX_LOGO_BYTES + 128 * 1024;

function siteBodyLimit(maxSize: number) {
  return bodyLimit({
    maxSize,
    onError: (c) => c.json({ error: "Request body too large" }, 413),
  });
}

const siteJsonBodyLimit = siteBodyLimit(MAX_SITE_JSON_BYTES);
const logoBodyLimit = siteBodyLimit(MAX_LOGO_BODY_BYTES);

const SAFE_LOCAL_MEDIA_PATH = /^\/media\/[a-zA-Z0-9._-]+$/;

class ImageTooLargeError extends Error {
  constructor() {
    super("Image file exceeds 10 MB limit");
    this.name = "ImageTooLargeError";
  }
}

function hasOversizedImage(files: File[]): boolean {
  return files.some((file) => file.size > MAX_IMAGE_BYTES);
}

function parseSafeExternalUrl(raw: string): { valid: boolean; value: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, value: null };
  }
  // No embedded credentials (they would be stored and served back in
  // public JSON) and no whitespace/control characters (the URL parser
  // silently strips tabs/newlines, changing the host it reads).
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    return { valid: false, value: null };
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password
    ) {
      return { valid: true, value: trimmed };
    }
    return { valid: false, value: null };
  } catch {
    return { valid: false, value: null };
  }
}

function parseSafeTimelapseUrl(raw: string): { valid: boolean; value: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, value: null };
  }
  if (SAFE_LOCAL_MEDIA_PATH.test(trimmed) && !trimmed.includes("..")) {
    return { valid: true, value: trimmed };
  }
  return parseSafeExternalUrl(trimmed);
}

function detectVideoExtension(buf: Buffer): ".mp4" | ".webm" | null {
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    return ".mp4";
  }
  if (
    buf.length >= 4 &&
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return ".webm";
  }
  return null;
}

async function saveTimelapseFile(
  file: File,
  uploadsDir: string
): Promise<{ filename: string; url: string }> {
  if (file.size > MAX_VIDEO_BYTES) {
    throw new VideoUploadError("Timelapse video exceeds 25 MB limit", 413);
  }
  const buf = Buffer.from(await file.arrayBuffer());
  if (buf.length > MAX_VIDEO_BYTES) {
    throw new VideoUploadError("Timelapse video exceeds 25 MB limit", 413);
  }
  const ext = detectVideoExtension(buf);
  if (!ext) {
    throw new VideoUploadError(
      "Unsupported video format. Please upload an MP4 or WebM file.",
      400
    );
  }
  await ensureUploadsDir(uploadsDir);
  const filename = `${crypto.randomUUID()}-timelapse${ext}`;
  await fs.writeFile(path.join(uploadsDir, filename), buf);
  return { filename, url: `/media/${filename}` };
}

class VideoUploadError extends Error {
  readonly status: 400 | 413;
  constructor(message: string, status: 400 | 413) {
    super(message);
    this.name = "VideoUploadError";
    this.status = status;
  }
}

/**
 * Detect a logo image type from magic bytes only (never the client-supplied
 * filename or mimetype). PNG/JPG/WebP are accepted; SVG is excluded in P0
 * because it can carry script.
 */
function detectLogoExtension(buf: Buffer): ".png" | ".jpg" | ".webp" | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return ".png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return ".jpg";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return ".webp";
  }
  return null;
}

/** Logo dimension cap per side; logos never need print resolution. */
export const MAX_LOGO_DIMENSION = 4096;
/** Logo pixel cap (16 megapixels), enforced during decode. */
export const MAX_LOGO_PIXELS = 16 * 1024 * 1024;

/**
 * Decode and re-encode an uploaded logo. Magic bytes alone let polyglot
 * files (valid header, hostile payload) and metadata-laden images through
 * verbatim; re-encoding with sharp proves the bytes are a real image of
 * the detected format, strips EXIF and other metadata, bakes orientation,
 * and drops any trailing payload. Animated images keep their first frame.
 * Returns null for corrupt, truncated, spoofed or oversized images.
 */
async function reencodeLogo(
  buf: Buffer,
  ext: ".png" | ".jpg" | ".webp"
): Promise<Buffer | null> {
  const expectedFormat = ext === ".jpg" ? "jpeg" : ext.slice(1);
  try {
    const image = sharp(buf, {
      failOn: "error",
      limitInputPixels: MAX_LOGO_PIXELS,
    });
    const meta = await image.metadata();
    if (meta.format !== expectedFormat) return null;
    if (
      !meta.width ||
      !meta.height ||
      meta.width > MAX_LOGO_DIMENSION ||
      meta.height > MAX_LOGO_DIMENSION
    ) {
      return null;
    }
    const pipeline = image.rotate();
    if (ext === ".png") return await pipeline.png().toBuffer();
    if (ext === ".jpg") return await pipeline.jpeg({ quality: 90 }).toBuffer();
    return await pipeline.webp({ quality: 90 }).toBuffer();
  } catch {
    return null;
  }
}

/**
 * Remove a previous logo file. Only ever deletes inside uploads/branding/
 * and only for logoUrl values this server issued, so a tampered config can
 * never point deletion elsewhere. Missing files are fine.
 */
async function removeLogoFile(
  uploadsDir: string,
  logoUrl: string | null
): Promise<void> {
  if (!logoUrl || !LOGO_URL_PATTERN.test(logoUrl)) return;
  const filename = logoUrl.slice("/media/branding/".length);
  const brandingRoot = path.resolve(uploadsDir, "branding");
  const resolved = path.resolve(brandingRoot, filename);
  if (!resolved.startsWith(brandingRoot + path.sep)) return;
  await fs.rm(resolved, { force: true }).catch(() => {});
}

function serializeSeriesRow(
  row: SeriesRow & { artwork_count?: number }
): SerializedSeries {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    artworkCount: row.artwork_count ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeZipEntryPath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes("\0")) return null;
  if (/^[a-zA-Z]:/.test(rawPath)) return null;
  const slashPath = rawPath.replace(/\\/g, "/");
  if (slashPath.startsWith("/")) return null;

  const segments = slashPath.split("/");
  const clean: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return null;
    clean.push(seg);
  }
  if (clean.length === 0) return null;
  return clean.join("/");
}

interface ManifestRow {
  rowNumber: number;
  slug: string;
  title: string;
  story: string;
  externalUrl: string | null;
  seriesName?: string;
  seriesDescription?: string;
  medium?: string;
  location?: string;
  timelapseUrl?: string | null;
  referencePhotoPath?: string;
  referencePhotoUrl?: string | null;
  referencePhotoCaption?: string;
  imagePaths: string[];
}

function parseImageList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(";")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function parseManifestRecords(
  manifestType: "csv" | "json",
  content: string
): ManifestRow[] {
  let records: Array<Record<string, unknown>>;
  if (manifestType === "csv") {
    records = parseCsv(content, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
      bom: true,
    }) as Array<Record<string, unknown>>;
  } else {
    const parsed = JSON.parse(content) as unknown;
    if (Array.isArray(parsed)) {
      records = parsed as Array<Record<string, unknown>>;
    } else if (
      typeof parsed === "object" &&
      parsed !== null &&
      Array.isArray((parsed as { artworks?: unknown }).artworks)
    ) {
      records = (parsed as { artworks: Array<Record<string, unknown>> })
        .artworks;
    } else {
      throw new Error(
        "manifest.json must be an array or an object with an artworks array"
      );
    }
  }

  return records.map((rec, idx) => {
    const hasSeries = rec.series !== undefined || rec.seriesName !== undefined;
    const rawSeries = rec.series ?? rec.seriesName;
    const hasSeriesDesc =
      rec.series_description !== undefined || rec.seriesDescription !== undefined;
    const rawSeriesDesc = rec.series_description ?? rec.seriesDescription;
    const hasMedium = rec.medium !== undefined;
    const hasLocation = rec.location !== undefined;
    const hasTimelapse =
      rec.timelapse_url !== undefined || rec.timelapseUrl !== undefined;
    const rawTimelapse = rec.timelapse_url ?? rec.timelapseUrl;
    const rawRefPhotoPath = String(
      rec.reference_photo ?? rec.referencePhoto ?? ""
    ).trim();
    const hasRefPhotoUrl =
      rec.reference_photo_url !== undefined ||
      rec.referencePhotoUrl !== undefined;
    const rawRefPhotoUrl =
      rec.reference_photo_url ?? rec.referencePhotoUrl;
    const hasRefPhotoCaption =
      rec.reference_photo_caption !== undefined ||
      rec.referencePhotoCaption !== undefined;
    const rawRefPhotoCaption =
      rec.reference_photo_caption ?? rec.referencePhotoCaption;

    return {
      rowNumber: idx + 1,
      slug: String(rec.slug ?? "").trim(),
      title: String(rec.title ?? "").trim(),
      story: String(rec.story ?? ""),
      externalUrl:
        String(rec.external_url ?? rec.externalUrl ?? "").trim() || null,
      seriesName: hasSeries ? String(rawSeries ?? "").trim() : undefined,
      seriesDescription: hasSeriesDesc
        ? String(rawSeriesDesc ?? "").trim()
        : undefined,
      medium: hasMedium ? String(rec.medium ?? "").trim() : undefined,
      location: hasLocation ? String(rec.location ?? "").trim() : undefined,
      timelapseUrl: hasTimelapse
        ? String(rawTimelapse ?? "").trim() || null
        : undefined,
      referencePhotoPath: rawRefPhotoPath || undefined,
      referencePhotoUrl: hasRefPhotoUrl
        ? String(rawRefPhotoUrl ?? "").trim() || null
        : undefined,
      referencePhotoCaption: hasRefPhotoCaption
        ? String(rawRefPhotoCaption ?? "").trim()
        : undefined,
      imagePaths: parseImageList(rec.images),
    };
  });
}

export function createAdminRoutes(deps: AppDeps): Hono {
  const router = new Hono();
  const { config, db, vectorIndex, embeddingProvider, tieBreakerProvider, orchestrator } =
    deps;
  const loginLimiter = new LoginRateLimiter();

  const getFallbackProviders = (): EmbeddingProvider[] => {
    if (!orchestrator) return [];
    return orchestrator
      .getProviders()
      .filter((provider) => provider.id !== embeddingProvider.id);
  };

  const getReindexConcurrency = (provider: EmbeddingProvider): number =>
    provider.providerName === "local-dinov2" || provider.providerName === "dev-local"
      ? 1
      : CONCURRENCY_LIMIT;

  const indexFallbackModelsForImages = async (
    artworkId: string,
    images: Array<{ id: string; embedBuffer: Buffer }>
  ): Promise<void> => {
    const fallbacks = getFallbackProviders();
    if (fallbacks.length === 0 || images.length === 0) return;

    for (const provider of fallbacks) {
      await mapWithConcurrency(
        images,
        getReindexConcurrency(provider),
        async (img) => {
          try {
            const embedRes = await provider.embedImage(
              img.embedBuffer,
              "image/jpeg"
            );
            upsertReferenceImageModelEmbedding(db, {
              referenceImageId: img.id,
              modelKey: embedRes.modelKey,
              embedding: embedRes.vector,
            });
            vectorIndex.upsertVectorForModel(embedRes.modelKey, {
              referenceImageId: img.id,
              artworkId,
              vector: embedRes.vector,
            });
          } catch (err) {
            logStructured("warn", "admin.fallback_embedding_failed", {
              artworkId,
              imageId: img.id,
              provider: provider.providerName,
              modelKey: provider.id,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
      );
    }
  };

  const cleanupRemovedMediaUrl = async (
    oldUrl: string | null,
    excludeArtworkId?: string
  ) => {
    if (!oldUrl || !SAFE_LOCAL_MEDIA_PATH.test(oldUrl)) return;
    const stillUsed = excludeArtworkId
      ? db
          .prepare(
            "SELECT 1 FROM artworks WHERE (timelapse_url = ? OR reference_photo_url = ?) AND id != ? LIMIT 1"
          )
          .get(oldUrl, oldUrl, excludeArtworkId)
      : db
          .prepare(
            "SELECT 1 FROM artworks WHERE timelapse_url = ? OR reference_photo_url = ? LIMIT 1"
          )
          .get(oldUrl, oldUrl);
    if (!stillUsed) {
      await removeImageFiles(config.uploadsDir, [
        oldUrl.slice("/media/".length),
      ]).catch(() => {});
    }
  };

  router.post("/api/admin/login", async (c) => {
    const clientIp = getClientIp(c, { trustProxy: config.trustProxy });
    const limit = loginLimiter.check(clientIp);
    if (!limit.allowed) {
      c.header("Retry-After", String(limit.retryAfterSeconds));
      return c.json(
        { error: "Too many login attempts. Please try again later." },
        429
      );
    }

    let body: { password?: unknown };
    try {
      body = (await c.req.json()) as { password?: unknown };
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const password = typeof body.password === "string" ? body.password : "";
    if (!verifyPassword(password, config.adminPassword)) {
      loginLimiter.recordFailure(clientIp);
      return c.json({ error: "Invalid password" }, 401);
    }

    loginLimiter.reset(clientIp);
    setAdminSessionCookie(c, config.sessionSecret);
    return c.json({ ok: true, authenticated: true });
  });

  router.post("/api/admin/logout", (c) => {
    clearAdminSessionCookie(c);
    return c.json({ ok: true, authenticated: false });
  });

  router.get("/api/admin/me", (c) => {
    return c.json({
      authenticated: isAdminAuthenticated(c, config.sessionSecret),
    });
  });

  const adminAuth = requireAdmin(config.sessionSecret);

  // Series CRUD
  router.get("/api/admin/series", adminAuth, (c) => {
    const rows = listSeriesWithCounts(db);
    return c.json({
      series: rows.map(serializeSeriesRow),
    });
  });

  router.post("/api/admin/series", adminAuth, async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) {
      return c.json({ error: "Series name is required" }, 400);
    }

    const rawSlug = typeof body.slug === "string" ? body.slug.trim() : "";
    const description =
      typeof body.description === "string" ? body.description.trim() : "";

    let slug: string;
    if (rawSlug) {
      slug = slugify(rawSlug);
      if (isSeriesSlugTaken(db, slug)) {
        return c.json({ error: `Series slug "${slug}" already exists` }, 409);
      }
    } else {
      slug = ensureUniqueSeriesSlug(db, name);
    }

    const created = createSeries(db, {
      id: crypto.randomUUID(),
      slug,
      name,
      description,
    });

    return c.json({ series: serializeSeriesRow(created) }, 201);
  });

  router.patch("/api/admin/series/:id", adminAuth, async (c) => {
    const id = c.req.param("id");
    const existing = getSeriesById(db, id);
    if (!existing) {
      return c.json({ error: "Series not found" }, 404);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const patch: { name?: string; slug?: string; description?: string } = {};

    if (body.name !== undefined) {
      if (typeof body.name !== "string" || !body.name.trim()) {
        return c.json({ error: "Series name must be a non-empty string" }, 400);
      }
      patch.name = body.name.trim();
    }

    if (body.slug !== undefined) {
      if (typeof body.slug !== "string" || !body.slug.trim()) {
        return c.json({ error: "Series slug must be a non-empty string" }, 400);
      }
      const nextSlug = slugify(body.slug);
      if (isSeriesSlugTaken(db, nextSlug, id)) {
        return c.json({ error: `Series slug "${nextSlug}" already exists` }, 409);
      }
      patch.slug = nextSlug;
    }

    if (body.description !== undefined) {
      if (typeof body.description !== "string") {
        return c.json({ error: "Series description must be a string" }, 400);
      }
      patch.description = body.description;
    }

    const updated = updateSeries(db, id, patch);
    if (!updated) {
      return c.json({ error: "Series not found" }, 404);
    }

    const countRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM artworks WHERE series_id = ?")
      .get(id) as { cnt: number };

    return c.json({
      series: serializeSeriesRow({ ...updated, artwork_count: countRow.cnt }),
    });
  });

  router.delete("/api/admin/series/:id", adminAuth, (c) => {
    const id = c.req.param("id");
    const removed = deleteSeries(db, id);
    if (!removed) {
      return c.json({ error: "Series not found" }, 404);
    }
    return c.json({ ok: true });
  });

  // Site / About Settings
  router.get("/api/admin/settings", adminAuth, (c) => {
    return c.json(readAboutSettings(db));
  });

  router.patch("/api/admin/settings", adminAuth, siteJsonBodyLimit, async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const current = readAboutSettings(db);
    const nextLinks: AboutLink[] = [];

    // The shim writes the same identity document as PATCH
    // /api/admin/site, so supplied fields get the same length caps;
    // without them this route bypassed every site_config limit.
    // Only supplied fields are checked, so a legacy over-cap stored
    // value does not block unrelated edits. Lenient type handling
    // (non-strings fall back to current) is unchanged.
    const fieldCaps = {
      artistName: 80,
      exhibitionTitle: 80,
      bio: 2000,
      howToUse: 500,
    } as const;
    for (const [field, cap] of Object.entries(fieldCaps)) {
      const value = body[field];
      if (typeof value === "string" && value.trim().length > cap) {
        return c.json(
          { error: `${field} must be at most ${cap} characters` },
          400
        );
      }
    }

    if (body.links !== undefined) {
      if (!Array.isArray(body.links)) {
        return c.json({ error: "links must be an array" }, 400);
      }
      if (body.links.length > 20) {
        return c.json({ error: "links must contain at most 20 links" }, 400);
      }
      for (const item of body.links) {
        if (typeof item !== "object" || item === null) {
          return c.json({ error: "Invalid link entry" }, 400);
        }
        const rec = item as { label?: unknown; url?: unknown };
        const label = typeof rec.label === "string" ? rec.label.trim() : "";
        const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
        if (!label || !rawUrl) continue;
        if (label.length > 60) {
          return c.json(
            { error: "links label must be at most 60 characters" },
            400
          );
        }
        if (rawUrl.length > 2048) {
          return c.json(
            { error: "links url must be at most 2048 characters" },
            400
          );
        }
        const parsed = parseSafeExternalUrl(rawUrl);
        if (!parsed.valid || !parsed.value) {
          return c.json(
            { error: `links entry "${label}" must have a valid http:// or https:// URL` },
            400
          );
        }
        nextLinks.push({ label, url: parsed.value });
      }
    }

    const updated = {
      artistName:
        typeof body.artistName === "string" && body.artistName.trim()
          ? body.artistName.trim()
          : current.artistName,
      exhibitionTitle:
        typeof body.exhibitionTitle === "string" && body.exhibitionTitle.trim()
          ? body.exhibitionTitle.trim()
          : current.exhibitionTitle,
      bio:
        typeof body.bio === "string"
          ? body.bio.trim() || current.bio
          : current.bio,
      howToUse:
        typeof body.howToUse === "string"
          ? body.howToUse.trim()
          : current.howToUse,
      links: body.links !== undefined ? nextLinks : current.links,
    };

    // Shim write: updates the identity subset of site_config and the legacy
    // about document together so both stay in sync.
    applyAboutSettings(db, updated);
    return c.json(updated);
  });

  // Site config (P0): partial document, deep merge, validate, persist.
  router.patch("/api/admin/site", adminAuth, siteJsonBodyLimit, async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    try {
      return c.json(writeSiteConfig(db, body));
    } catch (err) {
      if (err instanceof SiteConfigValidationError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }
  });

  router.post("/api/admin/site/logo", adminAuth, logoBodyLimit, async (c) => {
    let body: Record<string, string | File | (string | File)[]>;
    try {
      body = await c.req.parseBody();
    } catch {
      return c.json({ error: "Invalid multipart form data" }, 400);
    }
    const file = extractUploadedFiles(body.logo)[0];
    if (!file) {
      return c.json(
        { error: 'Missing logo file (multipart field "logo")' },
        400
      );
    }
    if (file.size > MAX_LOGO_BYTES) {
      return c.json({ error: "Logo exceeds 2 MB limit" }, 413);
    }
    const buf = Buffer.from(await file.arrayBuffer());
    if (buf.length > MAX_LOGO_BYTES) {
      return c.json({ error: "Logo exceeds 2 MB limit" }, 413);
    }
    const ext = detectLogoExtension(buf);
    if (!ext) {
      return c.json(
        { error: "Logo must be a PNG, JPG or WebP image" },
        400
      );
    }
    const reencoded = await reencodeLogo(buf, ext);
    if (!reencoded) {
      return c.json(
        { error: "Logo must be a valid PNG, JPG or WebP image" },
        400
      );
    }

    const previousLogoUrl = readSiteConfig(db).identity.logoUrl;
    const brandingDir = path.join(config.uploadsDir, "branding");
    await fs.mkdir(brandingDir, { recursive: true });
    const filename = `${crypto.randomUUID()}${ext}`;
    const filePath = path.join(brandingDir, filename);
    await fs.writeFile(filePath, reencoded);
    let updated;
    try {
      updated = setSiteLogoUrl(db, `/media/branding/${filename}`);
    } catch (err) {
      await fs.rm(filePath, { force: true }).catch(() => {});
      throw err;
    }
    if (previousLogoUrl && previousLogoUrl !== updated.identity.logoUrl) {
      await removeLogoFile(config.uploadsDir, previousLogoUrl);
    }
    return c.json({ config: updated, warnings: [] });
  });

  router.delete("/api/admin/site/logo", adminAuth, async (c) => {
    const previousLogoUrl = readSiteConfig(db).identity.logoUrl;
    const updated = setSiteLogoUrl(db, null);
    await removeLogoFile(config.uploadsDir, previousLogoUrl);
    return c.json({ config: updated, warnings: [] });
  });

  // Exhibition start time: persisted default start for booth analytics.
  router.get("/api/admin/exhibition", adminAuth, (c) => {
    return c.json({
      startAt: readExhibitionStartAt(db),
      utcOffsetMinutes: getAnalyticsUtcOffsetMinutes(),
    });
  });

  router.patch("/api/admin/exhibition", adminAuth, async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    if (!("startAt" in body)) {
      return c.json(
        { error: "startAt must be a valid timestamp or null" },
        400
      );
    }
    if (body.startAt === null) {
      deleteSiteSetting(db, "exhibition_start_at");
      return c.json({
        startAt: null,
        utcOffsetMinutes: getAnalyticsUtcOffsetMinutes(),
      });
    }
    const ms =
      typeof body.startAt === "string" ? Date.parse(body.startAt) : NaN;
    if (Number.isNaN(ms)) {
      return c.json(
        { error: "startAt must be a valid timestamp or null" },
        400
      );
    }
    const startAt = new Date(ms).toISOString();
    setSiteSetting(db, "exhibition_start_at", startAt);
    return c.json({
      startAt,
      utcOffsetMinutes: getAnalyticsUtcOffsetMinutes(),
    });
  });

  router.get("/api/admin/artworks", adminAuth, (c) => {
    const artworks = listArtworks(db);
    const allImages = listAllReferenceImages(db);
    const seriesRows = listSeriesWithCounts(db);
    const seriesById = new Map<string, SeriesRow>();
    for (const s of seriesRows) {
      seriesById.set(s.id, s);
    }

    const byArtwork = new Map<string, ReferenceImageRow[]>();
    for (const img of allImages) {
      const list = byArtwork.get(img.artwork_id);
      if (list) list.push(img);
      else byArtwork.set(img.artwork_id, [img]);
    }

    return c.json({
      activeProvider: embeddingProvider.id,
      series: seriesRows.map(serializeSeriesRow),
      artworks: artworks.map((art) =>
        serializeAdminArtwork(
          art,
          byArtwork.get(art.id) ?? [],
          embeddingProvider.id,
          art.series_id ? seriesById.get(art.series_id) ?? null : null
        )
      ),
    });
  });

  router.post("/api/admin/artworks", adminAuth, async (c) => {
    let body: Record<string, string | File | (string | File)[]>;
    try {
      body = await c.req.parseBody({ all: true });
    } catch {
      return c.json({ error: "Invalid multipart form data" }, 400);
    }
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) {
      return c.json({ error: "Title is required" }, 400);
    }

    const rawSlug = typeof body.slug === "string" ? body.slug.trim() : "";
    const story = typeof body.story === "string" ? body.story : "";
    const medium = typeof body.medium === "string" ? body.medium.trim() : "";
    const location =
      typeof body.location === "string" ? body.location.trim() : "";
    const rawSeriesId =
      typeof body.seriesId === "string" ? body.seriesId.trim() : "";
    const rawSeriesName =
      typeof body.seriesName === "string" ? body.seriesName.trim() : "";
    const rawSeriesDescription =
      typeof body.seriesDescription === "string"
        ? body.seriesDescription.trim()
        : undefined;

    if (rawSeriesId && !getSeriesById(db, rawSeriesId)) {
      return c.json({ error: "Selected series does not exist" }, 400);
    }

    const externalUrlRaw =
      typeof body.externalUrl === "string"
        ? body.externalUrl
        : typeof body.external_url === "string"
          ? body.external_url
          : "";
    const parsedExternal = parseSafeExternalUrl(externalUrlRaw);
    if (!parsedExternal.valid) {
      return c.json(
        { error: "externalUrl must be a valid http:// or https:// URL" },
        400
      );
    }
    const externalUrl = parsedExternal.value;

    const timelapseUrlRaw =
      typeof body.timelapseUrl === "string"
        ? body.timelapseUrl
        : typeof body.timelapse_url === "string"
          ? body.timelapse_url
          : "";
    const parsedTimelapse = parseSafeTimelapseUrl(timelapseUrlRaw);
    if (!parsedTimelapse.valid) {
      return c.json(
        { error: "timelapseUrl must be a valid http://, https://, or /media/ URL" },
        400
      );
    }

    const timelapseFiles = extractUploadedFiles(body.timelapse);
    const timelapseFile = timelapseFiles[0];

    const refPhotoUrlRaw =
      typeof body.referencePhotoUrl === "string"
        ? body.referencePhotoUrl
        : typeof body.reference_photo_url === "string"
          ? body.reference_photo_url
          : "";
    const parsedRefPhoto = parseSafeTimelapseUrl(refPhotoUrlRaw);
    if (!parsedRefPhoto.valid) {
      return c.json(
        {
          error:
            "referencePhotoUrl must be a valid http://, https://, or /media/ URL",
        },
        400
      );
    }
    const referencePhotoCaption =
      typeof body.referencePhotoCaption === "string"
        ? body.referencePhotoCaption.trim()
        : typeof body.reference_photo_caption === "string"
          ? body.reference_photo_caption.trim()
          : "";
    const referencePhotoFiles = extractUploadedFiles(body.referencePhoto);
    const referencePhotoFile = referencePhotoFiles[0];
    if (referencePhotoFile && referencePhotoFile.size > MAX_IMAGE_BYTES) {
      return c.json({ error: "Reference photo exceeds 10 MB limit" }, 413);
    }

    const files = [
      ...extractUploadedFiles(body.images),
      ...extractUploadedFiles(body["images[]"]),
    ];
    if (files.length === 0) {
      return c.json({ error: "At least one reference image is required" }, 400);
    }
    if (hasOversizedImage(files)) {
      return c.json({ error: "Image file exceeds 10 MB limit" }, 413);
    }

    let slug: string;
    if (rawSlug) {
      slug = slugify(rawSlug);
      if (isSlugTaken(db, slug)) {
        return c.json({ error: `Slug "${slug}" already exists` }, 409);
      }
    } else {
      slug = ensureUniqueSlug(db, title);
    }

    let uploadedTimelapseFilename: string | null = null;
    let finalTimelapseUrl: string | null = parsedTimelapse.value;
    if (timelapseFile) {
      try {
        const savedVideo = await saveTimelapseFile(
          timelapseFile,
          config.uploadsDir
        );
        uploadedTimelapseFilename = savedVideo.filename;
        finalTimelapseUrl = savedVideo.url;
      } catch (err) {
        if (err instanceof VideoUploadError) {
          return c.json({ error: err.message }, err.status);
        }
        throw err;
      }
    }

    const artworkId = crypto.randomUUID();
    const preparedImages: Array<{
      id: string;
      filePath: string;
      thumbPath: string;
      embedPath: string;
      embedBuffer: Buffer;
      embedding: Float32Array;
    }> = [];
    const createdFiles: string[] = uploadedTimelapseFilename
      ? [uploadedTimelapseFilename]
      : [];

    let finalReferencePhotoUrl: string | null = parsedRefPhoto.value;
    if (referencePhotoFile) {
      try {
        const refBuf = Buffer.from(await referencePhotoFile.arrayBuffer());
        if (refBuf.length > MAX_IMAGE_BYTES) {
          throw new ImageTooLargeError();
        }
        const refFilename = await processReferencePhoto(
          refBuf,
          config.uploadsDir,
          crypto.randomUUID()
        );
        createdFiles.push(refFilename);
        finalReferencePhotoUrl = `/media/${refFilename}`;
      } catch (err) {
        await removeImageFiles(config.uploadsDir, createdFiles).catch(() => {});
        if (err instanceof ImageTooLargeError) {
          return c.json({ error: err.message }, 413);
        }
        if (err instanceof InvalidImageError) {
          return c.json({ error: err.message }, 400);
        }
        throw err;
      }
    }

    try {
      for (const file of files) {
        const buf = Buffer.from(await file.arrayBuffer());
        if (buf.length > MAX_IMAGE_BYTES) {
          throw new ImageTooLargeError();
        }
        const imageId = crypto.randomUUID();
        const processed = await processArtworkImage(
          buf,
          config.uploadsDir,
          imageId
        );
        createdFiles.push(
          processed.filePath,
          processed.thumbPath,
          processed.embedPath
        );
        const embedRes = await embeddingProvider.embedImage(
          processed.embedBuffer,
          "image/jpeg"
        );
        preparedImages.push({
          id: imageId,
          filePath: processed.filePath,
          thumbPath: processed.thumbPath,
          embedPath: processed.embedPath,
          embedBuffer: processed.embedBuffer,
          embedding: embedRes.vector,
        });
      }
    } catch (err) {
      await removeImageFiles(config.uploadsDir, createdFiles).catch(() => {});
      if (err instanceof ImageTooLargeError) {
        return c.json({ error: err.message }, 413);
      }
      if (err instanceof InvalidImageError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }

    const primaryImageId = preparedImages[0].id;
    const now = new Date().toISOString();

    const insertTx = db.transaction(() => {
      let resolvedSeries: SeriesRow | null = null;
      if (rawSeriesId) {
        resolvedSeries = getSeriesById(db, rawSeriesId) ?? null;
      } else if (rawSeriesName) {
        resolvedSeries = findOrCreateSeriesByName(
          db,
          rawSeriesName,
          rawSeriesDescription,
          now,
          rawSeriesDescription !== undefined
        );
      }

      // Re-check slug in case of concurrent requests
      const finalSlug = rawSlug ? slug : ensureUniqueSlug(db, title);
      const art = createArtwork(db, {
        id: artworkId,
        slug: finalSlug,
        title,
        story,
        externalUrl,
        primaryImageId,
        seriesId: resolvedSeries?.id ?? null,
        medium,
        location,
        timelapseUrl: finalTimelapseUrl,
        referencePhotoUrl: finalReferencePhotoUrl,
        referencePhotoCaption,
        now,
      });

      const savedImages = preparedImages.map((img) =>
        addReferenceImage(db, {
          id: img.id,
          artworkId: art.id,
          filePath: img.filePath,
          thumbPath: img.thumbPath,
          embedPath: img.embedPath,
          embedding: img.embedding,
          embeddingModel: embeddingProvider.id,
          now,
        })
      );

      return { art, savedImages, resolvedSeries };
    });

    let result: {
      art: ReturnType<typeof createArtwork>;
      savedImages: ReferenceImageRow[];
      resolvedSeries: SeriesRow | null;
    };
    try {
      result = insertTx();
    } catch (err) {
      await removeImageFiles(config.uploadsDir, createdFiles).catch(() => {});
      if (
        err instanceof Error &&
        err.message.includes("UNIQUE constraint failed: artworks.slug")
      ) {
        return c.json({ error: "Slug already exists" }, 409);
      }
      throw err;
    }

    for (const img of preparedImages) {
      vectorIndex.upsertVectorForModel(embeddingProvider.id, {
        referenceImageId: img.id,
        artworkId: result.art.id,
        vector: img.embedding,
      });
    }
    await indexFallbackModelsForImages(result.art.id, preparedImages);

    return c.json(
      {
        artwork: serializeAdminArtwork(
          result.art,
          result.savedImages,
          embeddingProvider.id,
          result.resolvedSeries
        ),
      },
      201
    );
  });

  router.patch("/api/admin/artworks/:id", adminAuth, async (c) => {
    const id = c.req.param("id");
    const existing = getArtworkById(db, id);
    if (!existing) {
      return c.json({ error: "Artwork not found" }, 404);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const patch: {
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
    } = {};

    if (body.title !== undefined) {
      if (typeof body.title !== "string" || !body.title.trim()) {
        return c.json({ error: "Title must be a non-empty string" }, 400);
      }
      patch.title = body.title.trim();
    }

    if (body.slug !== undefined) {
      if (typeof body.slug !== "string" || !body.slug.trim()) {
        return c.json({ error: "Slug must be a non-empty string" }, 400);
      }
      const nextSlug = slugify(body.slug);
      if (isSlugTaken(db, nextSlug, id)) {
        return c.json({ error: `Slug "${nextSlug}" already exists` }, 409);
      }
      patch.slug = nextSlug;
    }

    if (body.story !== undefined) {
      if (typeof body.story !== "string") {
        return c.json({ error: "Story must be a string" }, 400);
      }
      patch.story = body.story;
    }

    if (body.medium !== undefined) {
      if (typeof body.medium !== "string") {
        return c.json({ error: "medium must be a string" }, 400);
      }
      patch.medium = body.medium.trim();
    }

    if (body.location !== undefined) {
      if (typeof body.location !== "string") {
        return c.json({ error: "location must be a string" }, 400);
      }
      patch.location = body.location.trim();
    }

    const extRaw =
      body.externalUrl !== undefined ? body.externalUrl : body.external_url;
    if (extRaw !== undefined) {
      if (extRaw === null) {
        patch.externalUrl = null;
      } else if (typeof extRaw === "string") {
        const parsedExternal = parseSafeExternalUrl(extRaw);
        if (!parsedExternal.valid) {
          return c.json(
            { error: "externalUrl must be a valid http:// or https:// URL" },
            400
          );
        }
        patch.externalUrl = parsedExternal.value;
      } else {
        return c.json({ error: "externalUrl must be a string or null" }, 400);
      }
    }

    const tlRaw =
      body.timelapseUrl !== undefined ? body.timelapseUrl : body.timelapse_url;
    if (tlRaw !== undefined) {
      if (tlRaw === null) {
        patch.timelapseUrl = null;
      } else if (typeof tlRaw === "string") {
        const parsedTimelapse = parseSafeTimelapseUrl(tlRaw);
        if (!parsedTimelapse.valid) {
          return c.json(
            { error: "timelapseUrl must be a valid http://, https://, or /media/ URL" },
            400
          );
        }
        patch.timelapseUrl = parsedTimelapse.value;
      } else {
        return c.json({ error: "timelapseUrl must be a string or null" }, 400);
      }
    }

    const refPhotoRaw =
      body.referencePhotoUrl !== undefined
        ? body.referencePhotoUrl
        : body.reference_photo_url;
    if (refPhotoRaw !== undefined) {
      if (refPhotoRaw === null) {
        patch.referencePhotoUrl = null;
      } else if (typeof refPhotoRaw === "string") {
        const parsedRef = parseSafeTimelapseUrl(refPhotoRaw);
        if (!parsedRef.valid) {
          return c.json(
            {
              error:
                "referencePhotoUrl must be a valid http://, https://, or /media/ URL",
            },
            400
          );
        }
        patch.referencePhotoUrl = parsedRef.value;
      } else {
        return c.json(
          { error: "referencePhotoUrl must be a string or null" },
          400
        );
      }
    }

    const refCaptionRaw =
      body.referencePhotoCaption !== undefined
        ? body.referencePhotoCaption
        : body.reference_photo_caption;
    if (refCaptionRaw !== undefined) {
      if (typeof refCaptionRaw !== "string") {
        return c.json(
          { error: "referencePhotoCaption must be a string" },
          400
        );
      }
      patch.referencePhotoCaption = refCaptionRaw.trim();
    }

    if (body.primaryImageId !== undefined) {
      if (body.primaryImageId === null) {
        patch.primaryImageId = null;
      } else if (typeof body.primaryImageId === "string") {
        const refImg = getReferenceImageById(db, body.primaryImageId);
        if (!refImg || refImg.artwork_id !== id) {
          return c.json(
            { error: "primaryImageId does not belong to this artwork" },
            400
          );
        }
        patch.primaryImageId = body.primaryImageId;
      } else {
        return c.json(
          { error: "primaryImageId must be a string or null" },
          400
        );
      }
    }

    if (body.seriesId !== undefined) {
      if (body.seriesId === null || body.seriesId === "") {
        patch.seriesId = null;
      } else if (typeof body.seriesId === "string") {
        const foundSeries = getSeriesById(db, body.seriesId);
        if (!foundSeries) {
          return c.json({ error: "Selected series does not exist" }, 400);
        }
        patch.seriesId = foundSeries.id;
      } else {
        return c.json({ error: "seriesId must be a string or null" }, 400);
      }
    } else if (typeof body.seriesName === "string") {
      const trimmedSeries = body.seriesName.trim();
      if (!trimmedSeries) {
        patch.seriesId = null;
      } else {
        const desc =
          typeof body.seriesDescription === "string"
            ? body.seriesDescription.trim()
            : undefined;
        const resolved = findOrCreateSeriesByName(
          db,
          trimmedSeries,
          desc,
          undefined,
          desc !== undefined
        );
        patch.seriesId = resolved.id;
      }
    }

    const oldTimelapseUrl = existing.timelapse_url;
    const oldReferencePhotoUrl = existing.reference_photo_url;
    const updated = updateArtwork(db, id, patch);
    if (!updated) {
      return c.json({ error: "Artwork not found" }, 404);
    }

    if (
      patch.timelapseUrl !== undefined &&
      oldTimelapseUrl &&
      oldTimelapseUrl !== updated.timelapse_url
    ) {
      await cleanupRemovedMediaUrl(oldTimelapseUrl, id);
    }
    if (
      patch.referencePhotoUrl !== undefined &&
      oldReferencePhotoUrl &&
      oldReferencePhotoUrl !== updated.reference_photo_url
    ) {
      await cleanupRemovedMediaUrl(oldReferencePhotoUrl, id);
    }

    const images = listReferenceImagesByArtworkId(db, id);
    const series = updated.series_id
      ? getSeriesById(db, updated.series_id) ?? null
      : null;

    return c.json({
      artwork: serializeAdminArtwork(
        updated,
        images,
        embeddingProvider.id,
        series
      ),
    });
  });

  router.post("/api/admin/artworks/:id/timelapse", adminAuth, async (c) => {
    const id = c.req.param("id");
    const existing = getArtworkById(db, id);
    if (!existing) {
      return c.json({ error: "Artwork not found" }, 404);
    }

    let body: Record<string, string | File | (string | File)[]>;
    try {
      body = await c.req.parseBody();
    } catch {
      return c.json({ error: "Invalid multipart form data" }, 400);
    }

    const file = extractUploadedFiles(body.timelapse)[0];
    if (!file) {
      return c.json({ error: "Missing timelapse video file" }, 400);
    }

    let saved: { filename: string; url: string };
    try {
      saved = await saveTimelapseFile(file, config.uploadsDir);
    } catch (err) {
      if (err instanceof VideoUploadError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }

    const oldTimelapseUrl = existing.timelapse_url;
    const updated = updateArtwork(db, id, { timelapseUrl: saved.url });
    if (!updated) {
      await removeImageFiles(config.uploadsDir, [saved.filename]).catch(() => {});
      return c.json({ error: "Artwork not found" }, 404);
    }

    if (oldTimelapseUrl && oldTimelapseUrl !== saved.url) {
      await cleanupRemovedMediaUrl(oldTimelapseUrl, id);
    }

    const images = listReferenceImagesByArtworkId(db, id);
    const series = updated.series_id
      ? getSeriesById(db, updated.series_id) ?? null
      : null;

    return c.json({
      artwork: serializeAdminArtwork(
        updated,
        images,
        embeddingProvider.id,
        series
      ),
    });
  });

  router.post("/api/admin/artworks/:id/reference-photo", adminAuth, async (c) => {
    const id = c.req.param("id");
    const existing = getArtworkById(db, id);
    if (!existing) {
      return c.json({ error: "Artwork not found" }, 404);
    }

    let body: Record<string, string | File | (string | File)[]>;
    try {
      body = await c.req.parseBody();
    } catch {
      return c.json({ error: "Invalid multipart form data" }, 400);
    }

    const file = extractUploadedFiles(body.referencePhoto)[0];
    if (!file) {
      return c.json({ error: "Missing reference photo image file" }, 400);
    }
    if (file.size > MAX_IMAGE_BYTES) {
      return c.json({ error: "Reference photo exceeds 10 MB limit" }, 413);
    }

    const captionRaw =
      typeof body.caption === "string"
        ? body.caption
        : typeof body.referencePhotoCaption === "string"
          ? body.referencePhotoCaption
          : undefined;

    let savedFilename: string;
    try {
      const buf = Buffer.from(await file.arrayBuffer());
      if (buf.length > MAX_IMAGE_BYTES) {
        return c.json({ error: "Reference photo exceeds 10 MB limit" }, 413);
      }
      savedFilename = await processReferencePhoto(
        buf,
        config.uploadsDir,
        crypto.randomUUID()
      );
    } catch (err) {
      if (err instanceof InvalidImageError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }

    const savedUrl = `/media/${savedFilename}`;
    const oldReferencePhotoUrl = existing.reference_photo_url;
    const updated = updateArtwork(db, id, {
      referencePhotoUrl: savedUrl,
      ...(captionRaw !== undefined
        ? { referencePhotoCaption: captionRaw.trim() }
        : {}),
    });
    if (!updated) {
      await removeImageFiles(config.uploadsDir, [savedFilename]).catch(() => {});
      return c.json({ error: "Artwork not found" }, 404);
    }

    if (oldReferencePhotoUrl && oldReferencePhotoUrl !== savedUrl) {
      await cleanupRemovedMediaUrl(oldReferencePhotoUrl, id);
    }

    const images = listReferenceImagesByArtworkId(db, id);
    const series = updated.series_id
      ? getSeriesById(db, updated.series_id) ?? null
      : null;

    return c.json({
      artwork: serializeAdminArtwork(
        updated,
        images,
        embeddingProvider.id,
        series
      ),
    });
  });

  router.delete("/api/admin/artworks/:id", adminAuth, async (c) => {
    const id = c.req.param("id");
    const deleted = deleteArtwork(db, id);
    if (!deleted) {
      return c.json({ error: "Artwork not found" }, 404);
    }

    vectorIndex.removeArtwork(id);
    const filesToDelete = deleted.images.flatMap((img) => [
      img.file_path,
      img.thumb_path,
      img.embed_path,
    ]);
    await removeImageFiles(config.uploadsDir, filesToDelete);
    await cleanupRemovedMediaUrl(deleted.artwork.timelapse_url);
    await cleanupRemovedMediaUrl(deleted.artwork.reference_photo_url);

    return c.json({ ok: true });
  });

  router.post("/api/admin/artworks/:id/images", adminAuth, async (c) => {
    const artworkId = c.req.param("id");
    const artwork = getArtworkById(db, artworkId);
    if (!artwork) {
      return c.json({ error: "Artwork not found" }, 404);
    }

    let body: Record<string, string | File | (string | File)[]>;
    try {
      body = await c.req.parseBody({ all: true });
    } catch {
      return c.json({ error: "Invalid multipart form data" }, 400);
    }
    const files = [
      ...extractUploadedFiles(body.images),
      ...extractUploadedFiles(body["images[]"]),
    ];
    if (files.length === 0) {
      return c.json({ error: "At least one image is required" }, 400);
    }
    if (hasOversizedImage(files)) {
      return c.json({ error: "Image file exceeds 10 MB limit" }, 413);
    }

    const prepared: Array<{
      id: string;
      filePath: string;
      thumbPath: string;
      embedPath: string;
      embedBuffer: Buffer;
      embedding: Float32Array;
    }> = [];
    const createdFiles: string[] = [];

    try {
      for (const file of files) {
        const buf = Buffer.from(await file.arrayBuffer());
        if (buf.length > MAX_IMAGE_BYTES) {
          throw new ImageTooLargeError();
        }
        const imageId = crypto.randomUUID();
        const processed = await processArtworkImage(
          buf,
          config.uploadsDir,
          imageId
        );
        createdFiles.push(
          processed.filePath,
          processed.thumbPath,
          processed.embedPath
        );
        const embedRes = await embeddingProvider.embedImage(
          processed.embedBuffer,
          "image/jpeg"
        );
        prepared.push({
          id: imageId,
          filePath: processed.filePath,
          thumbPath: processed.thumbPath,
          embedPath: processed.embedPath,
          embedBuffer: processed.embedBuffer,
          embedding: embedRes.vector,
        });
      }
    } catch (err) {
      await removeImageFiles(config.uploadsDir, createdFiles).catch(() => {});
      if (err instanceof ImageTooLargeError) {
        return c.json({ error: err.message }, 413);
      }
      if (err instanceof InvalidImageError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }

    const now = new Date().toISOString();
    const saved = db.transaction(() => {
      const rows = prepared.map((img) =>
        addReferenceImage(db, {
          id: img.id,
          artworkId,
          filePath: img.filePath,
          thumbPath: img.thumbPath,
          embedPath: img.embedPath,
          embedding: img.embedding,
          embeddingModel: embeddingProvider.id,
          now,
        })
      );
      if (!artwork.primary_image_id && rows.length > 0) {
        updateArtwork(db, artworkId, { primaryImageId: rows[0].id, now });
      }
      return rows;
    })();

    for (const img of prepared) {
      vectorIndex.upsertVectorForModel(embeddingProvider.id, {
        referenceImageId: img.id,
        artworkId,
        vector: img.embedding,
      });
    }
    await indexFallbackModelsForImages(artworkId, prepared);

    return c.json(
      {
        referenceImages: saved.map((img) =>
          serializeReferenceImage(img, embeddingProvider.id)
        ),
      },
      201
    );
  });

  router.delete("/api/admin/images/:imageId", adminAuth, async (c) => {
    const imageId = c.req.param("imageId");
    const existing = getReferenceImageById(db, imageId);
    if (!existing) {
      return c.json({ error: "Reference image not found" }, 404);
    }

    const siblings = listReferenceImagesByArtworkId(db, existing.artwork_id);
    if (siblings.length <= 1) {
      return c.json(
        { error: "Cannot remove the last reference image of an artwork" },
        400
      );
    }

    const removed = deleteReferenceImage(db, imageId);
    if (!removed) {
      return c.json({ error: "Reference image not found" }, 404);
    }

    const artwork = getArtworkById(db, removed.artwork_id);
    if (artwork && artwork.primary_image_id === imageId) {
      const remaining = listReferenceImagesByArtworkId(db, artwork.id);
      updateArtwork(db, artwork.id, {
        primaryImageId: remaining[0]?.id ?? null,
      });
    }

    vectorIndex.removeImage(imageId);
    await removeImageFiles(config.uploadsDir, [
      removed.file_path,
      removed.thumb_path,
      removed.embed_path,
    ]);

    return c.json({ ok: true });
  });

  router.post("/api/admin/bulk-import", adminAuth, async (c) => {
    let body: Record<string, string | File | (string | File)[]>;
    try {
      body = await c.req.parseBody();
    } catch {
      return c.json({ error: "Invalid multipart form data" }, 400);
    }
    const archiveFiles = extractUploadedFiles(body.archive);
    const archiveFile = archiveFiles[0];
    if (!archiveFile) {
      return c.json({ error: "Missing archive (.zip) file" }, 400);
    }
    if (archiveFile.size > MAX_ZIP_BYTES) {
      return c.json({ error: "ZIP archive exceeds 100 MB limit" }, 413);
    }

    const archiveBuf = Buffer.from(await archiveFile.arrayBuffer());
    if (archiveBuf.length > MAX_ZIP_BYTES) {
      return c.json({ error: "ZIP archive exceeds 100 MB limit" }, 413);
    }
    let zip: AdmZip;
    try {
      zip = new AdmZip(archiveBuf);
    } catch {
      return c.json({ error: "Invalid ZIP archive" }, 400);
    }

    const entries = zip.getEntries();
    if (entries.length > MAX_ZIP_ENTRIES) {
      return c.json(
        { error: `ZIP archive exceeds maximum of ${MAX_ZIP_ENTRIES} entries` },
        400
      );
    }

    const entryMap = new Map<string, AdmZip.IZipEntry>();
    const unsafeEntries: string[] = [];
    let totalUncompressedBytes = 0;

    for (const entry of entries) {
      if (entry.isDirectory) continue;
      totalUncompressedBytes += entry.header.size;
      if (totalUncompressedBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
        return c.json(
          { error: "ZIP archive exceeds maximum uncompressed size of 250 MB" },
          400
        );
      }
      const safePath = normalizeZipEntryPath(entry.entryName);
      if (!safePath) {
        unsafeEntries.push(entry.entryName);
        continue;
      }
      entryMap.set(safePath, entry);
    }

    if (unsafeEntries.length > 0) {
      return c.json(
        { error: `Unsafe path detected in ZIP archive: ${unsafeEntries[0]}` },
        400
      );
    }

    let manifestEntry: AdmZip.IZipEntry | undefined;
    let manifestType: "csv" | "json" | undefined;
    let basePrefix = "";

    if (entryMap.has("manifest.csv")) {
      manifestEntry = entryMap.get("manifest.csv");
      manifestType = "csv";
    } else if (entryMap.has("manifest.json")) {
      manifestEntry = entryMap.get("manifest.json");
      manifestType = "json";
    } else {
      // Check if wrapped in a single top-level directory
      for (const [entryPath, entry] of entryMap.entries()) {
        if (entryPath.endsWith("/manifest.csv") && entryPath.split("/").length === 2) {
          manifestEntry = entry;
          manifestType = "csv";
          basePrefix = `${entryPath.split("/")[0]}/`;
          break;
        }
        if (entryPath.endsWith("/manifest.json") && entryPath.split("/").length === 2) {
          manifestEntry = entry;
          manifestType = "json";
          basePrefix = `${entryPath.split("/")[0]}/`;
          break;
        }
      }
    }

    if (!manifestEntry || !manifestType) {
      return c.json(
        { error: "ZIP archive must contain manifest.csv or manifest.json" },
        400
      );
    }

    let rows: ManifestRow[];
    try {
      const manifestText = manifestEntry.getData().toString("utf8");
      rows = parseManifestRecords(manifestType, manifestText);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to parse manifest";
      return c.json({ error: `Invalid manifest: ${msg}` }, 400);
    }

    let imported = 0;
    let updated = 0;
    let imagesAdded = 0;
    const errors: Array<{
      row: number;
      slug?: string;
      title?: string;
      message: string;
    }> = [];

    await mapWithConcurrency(rows, CONCURRENCY_LIMIT, async (row) => {
      if (!row.title) {
        errors.push({
          row: row.rowNumber,
          slug: row.slug || undefined,
          message: "Missing required title",
        });
        return;
      }

      if (row.externalUrl) {
        const parsedExternal = parseSafeExternalUrl(row.externalUrl);
        if (!parsedExternal.valid) {
          errors.push({
            row: row.rowNumber,
            slug: row.slug || undefined,
            title: row.title,
            message: "external_url must be a valid http:// or https:// URL",
          });
          return;
        }
      }

      if (row.timelapseUrl) {
        const parsedTimelapse = parseSafeTimelapseUrl(row.timelapseUrl);
        if (!parsedTimelapse.valid) {
          errors.push({
            row: row.rowNumber,
            slug: row.slug || undefined,
            title: row.title,
            message:
              "timelapse_url must be a valid http://, https://, or /media/ URL",
          });
          return;
        }
      }

      if (row.referencePhotoUrl) {
        const parsedRefPhotoUrl = parseSafeTimelapseUrl(row.referencePhotoUrl);
        if (!parsedRefPhotoUrl.valid) {
          errors.push({
            row: row.rowNumber,
            slug: row.slug || undefined,
            title: row.title,
            message:
              "reference_photo_url must be a valid http://, https://, or /media/ URL",
          });
          return;
        }
      }

      const explicitSlug = row.slug ? slugify(row.slug) : "";
      const existingAtStart = explicitSlug
        ? getArtworkBySlug(db, explicitSlug)
        : undefined;

      if (!existingAtStart && row.imagePaths.length === 0) {
        errors.push({
          row: row.rowNumber,
          slug: explicitSlug || undefined,
          title: row.title,
          message: "New artwork requires at least one image",
        });
        return;
      }

      const preparedImages: Array<{
        id: string;
        filePath: string;
        thumbPath: string;
        embedPath: string;
        embedBuffer: Buffer;
        embedding: Float32Array;
      }> = [];
      const writtenFiles: string[] = [];
      let resolvedRefPhotoUrl: string | null | undefined = row.referencePhotoUrl;

      try {
        if (row.referencePhotoPath) {
          const normalizedRefPath = normalizeZipEntryPath(row.referencePhotoPath);
          if (!normalizedRefPath) {
            throw new Error(`Unsafe reference_photo path "${row.referencePhotoPath}"`);
          }
          const refLookupKey = basePrefix
            ? entryMap.has(`${basePrefix}${normalizedRefPath}`)
              ? `${basePrefix}${normalizedRefPath}`
              : normalizedRefPath
            : normalizedRefPath;
          const refEntry = entryMap.get(refLookupKey);
          if (!refEntry) {
            throw new Error(
              `Reference photo not found in archive: "${row.referencePhotoPath}"`
            );
          }
          if (refEntry.header.size > MAX_IMAGE_BYTES) {
            throw new Error(
              `Reference photo "${row.referencePhotoPath}" exceeds 10 MB limit`
            );
          }
          const refBuf = refEntry.getData();
          if (refBuf.length > MAX_IMAGE_BYTES) {
            throw new Error(
              `Reference photo "${row.referencePhotoPath}" exceeds 10 MB limit`
            );
          }
          const savedRefFilename = await processReferencePhoto(
            refBuf,
            config.uploadsDir,
            crypto.randomUUID()
          );
          writtenFiles.push(savedRefFilename);
          resolvedRefPhotoUrl = `/media/${savedRefFilename}`;
        }

        for (const rawImgPath of row.imagePaths) {
          const normalizedImgPath = normalizeZipEntryPath(rawImgPath);
          if (!normalizedImgPath) {
            throw new Error(`Unsafe image path "${rawImgPath}"`);
          }
          const lookupKey = basePrefix
            ? entryMap.has(`${basePrefix}${normalizedImgPath}`)
              ? `${basePrefix}${normalizedImgPath}`
              : normalizedImgPath
            : normalizedImgPath;
          const imgEntry = entryMap.get(lookupKey);
          if (!imgEntry) {
            throw new Error(`Image not found in archive: "${rawImgPath}"`);
          }

          if (imgEntry.header.size > MAX_IMAGE_BYTES) {
            throw new Error(`Image "${rawImgPath}" exceeds 10 MB limit`);
          }
          const imgBuf = imgEntry.getData();
          if (imgBuf.length > MAX_IMAGE_BYTES) {
            throw new Error(`Image "${rawImgPath}" exceeds 10 MB limit`);
          }
          const imageId = crypto.randomUUID();
          const processed = await processArtworkImage(
            imgBuf,
            config.uploadsDir,
            imageId
          );
          writtenFiles.push(
            processed.filePath,
            processed.thumbPath,
            processed.embedPath
          );
          const embedRes = await embeddingProvider.embedImage(
            processed.embedBuffer,
            "image/jpeg"
          );
          preparedImages.push({
            id: imageId,
            filePath: processed.filePath,
            thumbPath: processed.thumbPath,
            embedPath: processed.embedPath,
            embedBuffer: processed.embedBuffer,
            embedding: embedRes.vector,
          });
        }
      } catch (err) {
        await removeImageFiles(config.uploadsDir, writtenFiles).catch(() => {});
        errors.push({
          row: row.rowNumber,
          slug: explicitSlug || undefined,
          title: row.title,
          message: err instanceof Error ? err.message : "Image processing failed",
        });
        return;
      }

      const now = new Date().toISOString();
      const txResult = db.transaction(() => {
        let resolvedSeriesId: string | null | undefined = undefined;
        if (row.seriesName !== undefined) {
          if (row.seriesName === "") {
            resolvedSeriesId = null;
          } else {
            const s = findOrCreateSeriesByName(
              db,
              row.seriesName,
              row.seriesDescription,
              now,
              row.seriesDescription !== undefined && row.seriesDescription !== ""
            );
            resolvedSeriesId = s.id;
          }
        }

        const existing = explicitSlug
          ? getArtworkBySlug(db, explicitSlug)
          : undefined;

        if (existing) {
          const firstNewId = preparedImages[0]?.id;
          updateArtwork(db, existing.id, {
            title: row.title,
            story: row.story,
            externalUrl: row.externalUrl,
            seriesId: resolvedSeriesId,
            medium: row.medium,
            location: row.location,
            timelapseUrl: row.timelapseUrl,
            referencePhotoUrl: resolvedRefPhotoUrl,
            referencePhotoCaption: row.referencePhotoCaption,
            primaryImageId:
              !existing.primary_image_id && firstNewId ? firstNewId : undefined,
            now,
          });
          for (const img of preparedImages) {
            addReferenceImage(db, {
              id: img.id,
              artworkId: existing.id,
              filePath: img.filePath,
              thumbPath: img.thumbPath,
              embedPath: img.embedPath,
              embedding: img.embedding,
              embeddingModel: embeddingProvider.id,
              now,
            });
          }
          return { artworkId: existing.id, mode: "updated" as const };
        } else {
          const finalSlug = explicitSlug || ensureUniqueSlug(db, row.title);
          const newId = crypto.randomUUID();
          createArtwork(db, {
            id: newId,
            slug: finalSlug,
            title: row.title,
            story: row.story,
            externalUrl: row.externalUrl,
            primaryImageId: preparedImages[0]?.id ?? null,
            seriesId: resolvedSeriesId ?? null,
            medium: row.medium ?? "",
            location: row.location ?? "",
            timelapseUrl: row.timelapseUrl ?? null,
            referencePhotoUrl: resolvedRefPhotoUrl ?? null,
            referencePhotoCaption: row.referencePhotoCaption ?? "",
            now,
          });
          for (const img of preparedImages) {
            addReferenceImage(db, {
              id: img.id,
              artworkId: newId,
              filePath: img.filePath,
              thumbPath: img.thumbPath,
              embedPath: img.embedPath,
              embedding: img.embedding,
              embeddingModel: embeddingProvider.id,
              now,
            });
          }
          return { artworkId: newId, mode: "imported" as const };
        }
      })();

      if (txResult.mode === "imported") imported += 1;
      else updated += 1;

      imagesAdded += preparedImages.length;

      for (const img of preparedImages) {
        vectorIndex.upsertVectorForModel(embeddingProvider.id, {
          referenceImageId: img.id,
          artworkId: txResult.artworkId,
          vector: img.embedding,
        });
      }
      await indexFallbackModelsForImages(txResult.artworkId, preparedImages);
    });

    errors.sort((a, b) => a.row - b.row);

    return c.json({
      totalRows: rows.length,
      imported,
      updated,
      imagesAdded,
      errors,
    });
  });

  router.post("/api/admin/reindex", adminAuth, async (c) => {
    let onlyStale = false;
    let allModels = true;
    let requestedModels: Set<string> | null = null;
    try {
      const rawText = await c.req.text();
      if (rawText.trim()) {
        const parsed = JSON.parse(rawText) as {
          onlyStale?: unknown;
          allModels?: unknown;
          models?: unknown;
        };
        onlyStale = parsed.onlyStale === true;
        if (parsed.allModels !== undefined) {
          allModels = parsed.allModels !== false;
        }
        if (Array.isArray(parsed.models)) {
          const list = parsed.models
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter(Boolean);
          if (list.length > 0) {
            requestedModels = new Set(list);
          }
        }
      }
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const candidateProviders: Array<{
      provider: EmbeddingProvider;
      primary: boolean;
    }> = [
      { provider: embeddingProvider, primary: true },
      ...(allModels || requestedModels
        ? getFallbackProviders().map((provider) => ({
            provider,
            primary: false,
          }))
        : []),
    ].filter((entry) =>
      requestedModels
        ? requestedModels.has(entry.provider.id) ||
          requestedModels.has(entry.provider.providerName)
        : true
    );

    const modelResults: Array<{
      provider: string;
      providerName: string;
      primary: boolean;
      reindexed: number;
      failed: number;
      errors: Array<{ imageId: string; artworkId: string; message: string }>;
    }> = [];

    // Run models sequentially to bound memory (especially local-dinov2) and upstream rate limits.
    for (const entry of candidateProviders) {
      const { provider, primary } = entry;
      const targets = primary
        ? onlyStale
          ? listStaleReferenceImages(db, provider.id)
          : listAllReferenceImages(db)
        : onlyStale
          ? listMissingReferenceImagesForModel(db, provider.id)
          : listAllReferenceImages(db);

      let reindexed = 0;
      let failed = 0;
      const modelErrors: Array<{
        imageId: string;
        artworkId: string;
        message: string;
      }> = [];

      await mapWithConcurrency(
        targets,
        getReindexConcurrency(provider),
        async (img) => {
          try {
            const embedAbsPath = path.join(
              config.uploadsDir,
              path.basename(img.embed_path)
            );
            const embedBuffer = await fs.readFile(embedAbsPath);
            const embedRes = await provider.embedImage(
              embedBuffer,
              "image/jpeg"
            );
            if (primary) {
              updateReferenceImageEmbedding(
                db,
                img.id,
                embedRes.vector,
                embedRes.modelKey
              );
            } else {
              upsertReferenceImageModelEmbedding(db, {
                referenceImageId: img.id,
                modelKey: embedRes.modelKey,
                embedding: embedRes.vector,
              });
            }
            vectorIndex.upsertVectorForModel(embedRes.modelKey, {
              referenceImageId: img.id,
              artworkId: img.artwork_id,
              vector: embedRes.vector,
            });
            reindexed += 1;
          } catch (err) {
            failed += 1;
            modelErrors.push({
              imageId: img.id,
              artworkId: img.artwork_id,
              message: err instanceof Error ? err.message : "Re-index failed",
            });
          }
        }
      );

      modelResults.push({
        provider: provider.id,
        providerName: provider.providerName,
        primary,
        reindexed,
        failed,
        errors: modelErrors,
      });
    }

    const primaryResult = modelResults.find((m) => m.primary);
    const totalReindexed = primaryResult
      ? primaryResult.reindexed
      : modelResults.reduce((acc, m) => acc + m.reindexed, 0);
    const totalFailed = primaryResult
      ? primaryResult.failed
      : modelResults.reduce((acc, m) => acc + m.failed, 0);
    const primaryErrors = primaryResult
      ? primaryResult.errors
      : modelResults.flatMap((m) => m.errors);

    return c.json({
      reindexed: totalReindexed,
      failed: totalFailed,
      provider: primaryResult?.provider ?? modelResults[0]?.provider ?? embeddingProvider.id,
      errors: primaryErrors,
      models: modelResults,
    });
  });

  router.get("/api/admin/analytics", adminAuth, (c) => {
    try {
      const params = parseAnalyticsParams({
        from: c.req.query("from"),
        to: c.req.query("to"),
        bucket: c.req.query("bucket"),
        artworkId: c.req.query("artworkId"),
      });
      return c.json(getAdminAnalytics(db, params));
    } catch (err) {
      if (err instanceof AnalyticsParamError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }
  });

  router.get("/api/admin/stats", adminAuth, (c) => {
    const stats = getAdminStats(db, embeddingProvider.id, tieBreakerProvider.id);
    return c.json({
      ...stats,
      modelIndexes: vectorIndex.listModelIndexes(),
      pipeline: orchestrator?.getObservabilitySnapshot() ?? null,
    });
  });

  return router;
}
