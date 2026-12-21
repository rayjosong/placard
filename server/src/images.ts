import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

export interface ProcessedArtworkImage {
  filePath: string;
  thumbPath: string;
  embedPath: string;
  embedBuffer: Buffer;
}

export class InvalidImageError extends Error {
  constructor(message = "Invalid or unsupported image file") {
    super(message);
    this.name = "InvalidImageError";
  }
}

export async function ensureUploadsDir(uploadsDir: string): Promise<void> {
  await fs.mkdir(uploadsDir, { recursive: true });
}

function sanitizeImageId(imageId: string): string {
  const safe = imageId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safe) {
    throw new Error("Invalid image ID");
  }
  return safe;
}

export async function processArtworkImage(
  inputBuffer: Buffer,
  uploadsDir: string,
  imageId: string
): Promise<ProcessedArtworkImage> {
  if (!inputBuffer || inputBuffer.length === 0) {
    throw new InvalidImageError("Empty image buffer");
  }

  const safeId = sanitizeImageId(imageId);
  await ensureUploadsDir(uploadsDir);

  let displayBuf: Buffer;
  let thumbBuf: Buffer;
  let embedBuf: Buffer;

  try {
    [displayBuf, thumbBuf, embedBuf] = await Promise.all([
      sharp(inputBuffer)
        .rotate()
        .resize(1400, 1400, { fit: "inside", withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer(),
      sharp(inputBuffer)
        .rotate()
        .resize(384, 384, { fit: "inside", withoutEnlargement: true })
        .webp({ quality: 78 })
        .toBuffer(),
      sharp(inputBuffer)
        .rotate()
        .resize(512, 512, { fit: "inside", withoutEnlargement: true })
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .jpeg({ quality: 85 })
        .toBuffer(),
    ]);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to decode image";
    throw new InvalidImageError(`Invalid image: ${message}`);
  }

  const filePath = `${safeId}-display.webp`;
  const thumbPath = `${safeId}-thumb.webp`;
  const embedPath = `${safeId}-embed.jpg`;

  const absDisplay = path.join(uploadsDir, filePath);
  const absThumb = path.join(uploadsDir, thumbPath);
  const absEmbed = path.join(uploadsDir, embedPath);

  try {
    await Promise.all([
      fs.writeFile(absDisplay, displayBuf),
      fs.writeFile(absThumb, thumbBuf),
      fs.writeFile(absEmbed, embedBuf),
    ]);
  } catch (err) {
    await removeImageFiles(uploadsDir, [filePath, thumbPath, embedPath]);
    throw err;
  }

  return {
    filePath,
    thumbPath,
    embedPath,
    embedBuffer: embedBuf,
  };
}

/**
 * Processes and saves an optional visitor-facing reference photo (e.g. a sky photo)
 * as a single display WebP without generating scan embeddings.
 */
export async function processReferencePhoto(
  inputBuffer: Buffer,
  uploadsDir: string,
  photoId: string
): Promise<string> {
  if (!inputBuffer || inputBuffer.length === 0) {
    throw new InvalidImageError("Empty image buffer");
  }

  const safeId = sanitizeImageId(photoId);
  await ensureUploadsDir(uploadsDir);

  let displayBuf: Buffer;
  try {
    displayBuf = await sharp(inputBuffer)
      .rotate()
      .resize(1400, 1400, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to decode image";
    throw new InvalidImageError(`Invalid image: ${message}`);
  }

  const filePath = `${safeId}-refphoto.webp`;
  const absPath = path.join(uploadsDir, filePath);
  try {
    await fs.writeFile(absPath, displayBuf);
  } catch (err) {
    await removeImageFiles(uploadsDir, [filePath]);
    throw err;
  }

  return filePath;
}

export interface NormalizeScanOptions {
  maxDimension?: number;
  quality?: number;
}

export async function normalizeScanImage(
  inputBuffer: Buffer,
  options: NormalizeScanOptions = {}
): Promise<Buffer> {
  if (!inputBuffer || inputBuffer.length === 0) {
    throw new InvalidImageError("Empty image buffer");
  }

  const maxDim = Math.max(128, options.maxDimension ?? 512);
  const quality = Math.min(100, Math.max(40, options.quality ?? 82));

  try {
    return await sharp(inputBuffer)
      .rotate()
      .resize(maxDim, maxDim, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality })
      .toBuffer();
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to decode scan image";
    throw new InvalidImageError(`Invalid image: ${message}`);
  }
}

export interface CropRegionOptions {
  /** Fraction of width & height to keep (clamped to [0.2, 1.0]). */
  fraction: number;
  /** Normalized horizontal crop center in [0, 1] (default 0.5). */
  centerX?: number;
  /** Normalized vertical crop center in [0, 1] (default 0.5). */
  centerY?: number;
}

/**
 * Extracts a rectangular crop from an already-normalized scan buffer.
 * Used for multi-scale and off-center fallback when a visitor stands far back
 * or captures wide frames, mats, and booth background around an artwork.
 */
export async function extractCropRegion(
  normalizedBuffer: Buffer,
  options: CropRegionOptions
): Promise<Buffer | null> {
  const meta = await sharp(normalizedBuffer).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width < 128 || height < 128) {
    return null;
  }

  const fraction = Math.min(1, Math.max(0.2, options.fraction));
  const centerX = Math.min(1, Math.max(0, options.centerX ?? 0.5));
  const centerY = Math.min(1, Math.max(0, options.centerY ?? 0.5));

  const cropW = Math.max(64, Math.min(width, Math.round(width * fraction)));
  const cropH = Math.max(64, Math.min(height, Math.round(height * fraction)));
  const maxLeft = Math.max(0, width - cropW);
  const maxTop = Math.max(0, height - cropH);
  const left = Math.min(maxLeft, Math.max(0, Math.round(width * centerX - cropW / 2)));
  const top = Math.min(maxTop, Math.max(0, Math.round(height * centerY - cropH / 2)));

  return sharp(normalizedBuffer)
    .extract({ left, top, width: cropW, height: cropH })
    .jpeg({ quality: 82 })
    .toBuffer();
}

/**
 * Extracts a centered crop (default 55% width & height) from an already-normalized
 * scan buffer. Used as a low-confidence fallback when a visitor stands far back or
 * captures wide frames, mats, and booth background around an artwork.
 */
export async function extractCenterCrop(
  normalizedBuffer: Buffer,
  fraction = 0.55
): Promise<Buffer | null> {
  return extractCropRegion(normalizedBuffer, { fraction, centerX: 0.5, centerY: 0.5 });
}

export async function removeImageFiles(
  uploadsDir: string,
  filenames: Array<string | null | undefined>
): Promise<void> {
  await Promise.all(
    filenames.map(async (name) => {
      if (!name) return;
      const base = path.basename(name);
      if (!base || base === "." || base === "..") return;
      const target = path.join(uploadsDir, base);
      try {
        await fs.unlink(target);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          throw err;
        }
      }
    })
  );
}
