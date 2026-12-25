import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import {
  getClientIp,
  isAdminAuthenticated,
  ScanRateLimiter,
} from "../auth.js";
import {
  type AppDeps,
  extractUploadedFiles,
  makeTeaser,
  pickPrimaryImage,
  readAboutSettings,
} from "../context.js";
import {
  ANALYTICS_EVENT_TYPES,
  countStaleImages,
  getArtworkById,
  getArtworkBySlug,
  getSeriesById,
  incrementScanCount,
  incrementViewCount,
  insertEvent,
  insertScanLog,
  scanLogExists,
  listAllReferenceImages,
  listArtworks,
  listReferenceImagesByArtworkId,
  listSeriesWithCounts,
  type ReferenceImageRow,
  type SeriesRow,
} from "../db.js";
import {
  type CropRegionOptions,
  extractCropRegion,
  InvalidImageError,
} from "../images.js";
import type { VectorSearchHit } from "../vectorIndex.js";
import { logStructured } from "../logger.js";
import type { EmbedPipelineResult } from "../pipeline/orchestrator.js";
import { isEmbeddingProviderError } from "../providers/errors.js";
import type { TieBreakerCandidate } from "../providers/types.js";
import { readSiteConfig } from "../siteConfig.js";

const MAX_SCAN_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** Prop keys allowed through /api/events. Anything else is dropped so no
 * free text, titles, stories or image data can land in analytics. */
const ALLOWED_PROP_KEYS = new Set([
  "route",
  "source",
  "chapter",
  "chapterIndex",
  "chapterCount",
  "rank",
  "outcome",
  "confidence",
  "dwellMs",
  "device",
  "seriesSlug",
  "slug",
  "host",
  "method",
  "reason",
  "fallback",
  "candidateCount",
  "corrected",
  "latencyMs",
]);

function validSessionId(value: unknown): string | null {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value)
    ? value
    : null;
}

function sanitizeProps(
  value: unknown
): Record<string, string | number | boolean | null> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!ALLOWED_PROP_KEYS.has(key)) continue;
    if (typeof raw === "string") out[key] = raw.slice(0, 80);
    else if (typeof raw === "number" && Number.isFinite(raw)) out[key] = raw;
    else if (typeof raw === "boolean" || raw === null) out[key] = raw;
    if (Object.keys(out).length >= 12) break;
  }
  return Object.keys(out).length > 0 ? out : null;
}


const PRIMARY_FALLBACK_CROPS: readonly CropRegionOptions[] = [
  { fraction: 0.55, centerX: 0.5, centerY: 0.5 },
  { fraction: 0.4, centerX: 0.5, centerY: 0.5 },
];

const OFF_CENTER_FALLBACK_CROPS: readonly CropRegionOptions[] = [
  { fraction: 0.48, centerX: 0.5, centerY: 0.34 },
  { fraction: 0.48, centerX: 0.34, centerY: 0.5 },
  { fraction: 0.48, centerX: 0.66, centerY: 0.5 },
  { fraction: 0.48, centerX: 0.5, centerY: 0.66 },
];

function isHighConfidenceHits(
  hits: VectorSearchHit[],
  minConfidence: number,
  marginThreshold: number
): boolean {
  if (hits.length === 0) return false;
  const top1 = hits[0].score;
  if (hits.length === 1) {
    return top1 >= minConfidence;
  }
  const margin = top1 - hits[1].score;
  if (top1 >= minConfidence && margin >= marginThreshold) {
    return true;
  }
  // If top-1 is solid and overwhelms the runner-up by a wide margin, treat as high confidence.
  const strongMargin = Math.max(0.22, marginThreshold * 3);
  return top1 >= minConfidence * 0.85 && margin >= strongMargin;
}

export function createPublicRoutes(deps: AppDeps): Hono {
  const router = new Hono();
  const { config, db, vectorIndex, embeddingProvider, tieBreakerProvider, orchestrator } =
    deps;
  // Generous by default: every booth visitor's phone shares one public IP
  // through the Cloudflare tunnel.
  const scanRateLimiter = new ScanRateLimiter({
    maxRequests: config.scanRateLimitMax,
    windowMs: config.scanRateLimitWindowMs,
  });

  router.get("/api/health", (c) => {
    let dbOk = true;
    let artworkCount = 0;
    let staleImageCount = 0;
    try {
      artworkCount = (
        db.prepare("SELECT COUNT(*) AS cnt FROM artworks").get() as { cnt: number }
      ).cnt;
      staleImageCount = countStaleImages(db, embeddingProvider.id);
    } catch {
      dbOk = false;
    }

    const pipelineSnapshot = orchestrator?.getObservabilitySnapshot();
    const providersAvailable =
      !pipelineSnapshot ||
      pipelineSnapshot.circuitBreakers.length === 0 ||
      pipelineSnapshot.circuitBreakers.some((cb) => cb.state !== "open");
    const indexReady = artworkCount === 0 || vectorIndex.size > 0;
    const isHealthy = dbOk && providersAvailable;
    const status =
      isHealthy && indexReady && staleImageCount === 0 ? "ok" : "degraded";

    return c.json(
      {
        ok: isHealthy,
        status,
        provider: embeddingProvider.id,
        tieBreaker: tieBreakerProvider.id,
        artworkCount,
        indexedImageCount: vectorIndex.size,
        staleImageCount,
        modelIndexes: vectorIndex.listModelIndexes(),
        checks: {
          db: dbOk,
          indexReady,
          providersAvailable,
        },
      },
      isHealthy ? 200 : 503
    );
  });

  router.get("/api/about", (c) => {
    return c.json(readAboutSettings(db));
  });

  // Full site config document (P0). no-cache + ETag so phones revalidate
  // cheaply and pick up admin changes on the next load.
  router.get("/api/site", (c) => {
    const body = JSON.stringify(readSiteConfig(db));
    const etag = `"${crypto.createHash("sha256").update(body).digest("hex")}"`;
    const headers = {
      "Cache-Control": "no-cache",
      ETag: etag,
    };
    const ifNoneMatch = c.req.header("if-none-match");
    if (ifNoneMatch) {
      const matches = ifNoneMatch
        .split(",")
        .map((part) => part.trim().replace(/^W\//, ""))
        .some((part) => part === "*" || part === etag);
      if (matches) {
        return c.body(null, 304, headers);
      }
    }
    return c.body(body, 200, {
      ...headers,
      "Content-Type": "application/json; charset=utf-8",
    });
  });

  // Branding uploads (site logo) live under uploads/branding/. The media
  // route in app.ts only serves single-segment filenames, so branding files
  // get this sibling route under the same /media/ prefix. The filename is
  // server-generated; anything with separators or traversal is rejected.
  router.get("/media/branding/:filename", async (c) => {
    const filename = c.req.param("filename");
    if (
      !filename ||
      !/^[a-zA-Z0-9._-]+$/.test(filename) ||
      filename.includes("..")
    ) {
      return c.json({ error: "Invalid filename" }, 400);
    }
    const brandingRoot = path.resolve(config.uploadsDir, "branding");
    const resolved = path.resolve(brandingRoot, filename);
    if (!resolved.startsWith(brandingRoot + path.sep)) {
      return c.json({ error: "Invalid path" }, 400);
    }
    const mimeTypes: Record<string, string> = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
    };
    const contentType = mimeTypes[path.extname(filename).toLowerCase()];
    if (!contentType) {
      return c.json({ error: "Not found" }, 404);
    }
    try {
      const stat = await fs.stat(resolved);
      if (!stat.isFile()) {
        return c.json({ error: "Not found" }, 404);
      }
      const data = await fs.readFile(resolved);
      return c.body(new Uint8Array(data), 200, {
        "Content-Type": contentType,
        "Content-Length": String(data.length),
        // Random filename per upload, so the bytes never change in place.
        "Cache-Control": "public, max-age=31536000, immutable",
      });
    } catch {
      return c.json({ error: "Not found" }, 404);
    }
  });

  router.post("/api/scan", async (c) => {
    const startMs = Date.now();
    const sessionId = validSessionId(c.req.header("x-session-id"));
    // The admin's own test scans must not pollute booth analytics.
    const isAdmin = isAdminAuthenticated(c, config.sessionSecret);
    const logScanFailure = (outcome: string) => {
      if (isAdmin) return;
      try {
        const scanId = insertScanLog(db, {
          matchedArtworkId: null,
          top1Score: null,
          top2Score: null,
          usedTieBreaker: false,
          latencyMs: Date.now() - startMs,
          provider: embeddingProvider.id,
          sessionId,
          outcome,
        });
        insertEvent(db, {
          sessionId,
          eventType: "scan_result",
          scanId,
          props: { outcome },
        });
      } catch {
        // Analytics must never break the visitor flow.
      }
    };
    const clientIp = getClientIp(c, { trustProxy: config.trustProxy });
    const limit = scanRateLimiter.check(clientIp);
    if (!limit.allowed) {
      logScanFailure("rate_limited");
      // Reject before parsing the body or calling any paid provider.
      c.header("Retry-After", String(limit.retryAfterSeconds));
      return c.json(
        { error: "Too many scans. Please wait a moment and try again." },
        429
      );
    }
    scanRateLimiter.record(clientIp);

    let body: Record<string, string | File | (string | File)[]>;
    try {
      body = await c.req.parseBody();
    } catch {
      logScanFailure("invalid_request");
      return c.json({ error: "Invalid multipart form data" }, 400);
    }
    const files = extractUploadedFiles(body.image);
    const file = files[0];

    if (!file) {
      logScanFailure("missing_image");
      return c.json({ error: "Missing image file" }, 400);
    }
    if (file.size > MAX_SCAN_IMAGE_BYTES) {
      logScanFailure("image_too_large");
      return c.json({ error: "Image exceeds 4 MB limit" }, 413);
    }

    const rawBuffer = Buffer.from(await file.arrayBuffer());
    if (rawBuffer.length > MAX_SCAN_IMAGE_BYTES) {
      logScanFailure("image_too_large");
      return c.json({ error: "Image exceeds 4 MB limit" }, 413);
    }

    let pipelineRes: EmbedPipelineResult;
    const embedStartMs = Date.now();
    let embedMs = 0;
    let centerCropUsed = false;
    try {
      if (orchestrator) {
        pipelineRes = await orchestrator.embedForSearch(
          rawBuffer,
          file.type || "image/jpeg",
          vectorIndex,
          { signal: c.req.raw.signal }
        );
      } else {
        const direct = await embeddingProvider.embedImage(
          rawBuffer,
          file.type || "image/jpeg",
          { signal: c.req.raw.signal }
        );
        pipelineRes = {
          embedding: direct,
          normalizedBuffer: rawBuffer,
          imageHash: "",
          cacheHit: false,
          attempts: 1,
          failovers: 0,
          preprocessMs: 0,
          queueWaitMs: 0,
        };
      }
    } catch (err) {
      if (err instanceof InvalidImageError) {
        logScanFailure("invalid_image");
        return c.json({ error: err.message }, 400);
      }
      if (isEmbeddingProviderError(err)) {
        if (err.code === "INVALID_INPUT") {
          logScanFailure("invalid_image");
          return c.json({ error: err.message }, 400);
        }
        if (err.code === "CANCELLED") {
          logScanFailure("cancelled");
          return c.json({ error: "Scan request cancelled" }, 499 as 400);
        }
        if (err.retryAfterMs && err.retryAfterMs > 0) {
          c.header(
            "Retry-After",
            String(Math.max(1, Math.ceil(err.retryAfterMs / 1000)))
          );
        }
        logScanFailure("embedding_unavailable");
        logStructured("error", "scan.embedding_unavailable", {
          code: err.code,
          provider: err.provider,
          model: err.model,
        });
        return c.json(
          { error: "Image recognition service temporarily unavailable. Please try again." },
          503
        );
      }
      throw err;
    }

    embedMs = Date.now() - embedStartMs;
    const usedModelKey = pipelineRes.embedding.modelKey;
    const searchStartMs = performance.now();
    let hits = vectorIndex.searchForModel(
      usedModelKey,
      pipelineRes.embedding.vector,
      3
    );
    const searchMs = Math.round((performance.now() - searchStartMs) * 100) / 100;
    orchestrator?.metrics.vectorSearchMs.record(searchMs);
    let bestQueryBuf = pipelineRes.normalizedBuffer;

    // If the visitor stood back or captured a wide frame/mat/booth background,
    // multi-scale and off-center crops isolate the artwork with higher confidence.
    if (hits.length > 0 && hits[0].score < config.matchMinConfidence) {
      const initialScore = hits[0].score;
      const tryCrop = async (cropOpts: CropRegionOptions): Promise<boolean> => {
        if (c.req.raw.signal.aborted) return false;
        const cropBuf = await extractCropRegion(
          pipelineRes.normalizedBuffer,
          cropOpts
        );
        if (!cropBuf) return false;

        const cropEmbedStartMs = Date.now();
        const cropRes = orchestrator
          ? await orchestrator.embedForSearch(
              cropBuf,
              "image/jpeg",
              vectorIndex,
              { signal: c.req.raw.signal, skipPreprocess: true }
            )
          : {
              embedding: await embeddingProvider.embedImage(
                cropBuf,
                "image/jpeg",
                { signal: c.req.raw.signal }
              ),
            };
        embedMs += Date.now() - cropEmbedStartMs;
        const cropHits = vectorIndex.searchForModel(
          cropRes.embedding.modelKey,
          cropRes.embedding.vector,
          3
        );
        if (
          cropHits.length > 0 &&
          cropHits[0].score > hits[0].score &&
          cropHits[0].score > initialScore + 0.03
        ) {
          hits = cropHits;
          bestQueryBuf = cropBuf;
          centerCropUsed = true;
        }
        return isHighConfidenceHits(
          hits,
          config.matchMinConfidence,
          config.matchMarginThreshold
        );
      };

      try {
        let solved = false;
        for (const cropOpts of PRIMARY_FALLBACK_CROPS) {
          solved = await tryCrop(cropOpts);
          if (solved) break;
        }
        if (!solved && hits[0].score < config.matchMinConfidence * 0.85) {
          for (const cropOpts of OFF_CENTER_FALLBACK_CROPS) {
            solved = await tryCrop(cropOpts);
            if (solved) break;
          }
        }
      } catch {
        // Keep best hits found so far if a fallback crop fails
      }
    }

    const candidateEntries = hits
      .map((hit) => {
        const artwork = getArtworkById(db, hit.artworkId);
        if (!artwork) return null;
        const images = listReferenceImagesByArtworkId(db, artwork.id);
        const primary = pickPrimaryImage(artwork, images);
        const matchedRef =
          images.find((img) => img.id === hit.bestReferenceImageId) ?? primary;
        const series = artwork.series_id
          ? getSeriesById(db, artwork.series_id) ?? null
          : null;
        return {
          hit,
          artwork,
          primary,
          matchedRef,
          series,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    let orderedEntries = [...candidateEntries];
    let usedTieBreaker = false;
    let tieBreakerMs: number | null = null;
    let tieBreakerWinnerConfidence: "high" | "medium" | "low" | null = null;

    const top1Score = hits[0]?.score ?? 0;
    const top2Score = hits[1]?.score ?? 0;
    const isAmbiguous =
      orderedEntries.length > 0 &&
      (top1Score < config.matchMinConfidence ||
        (orderedEntries.length >= 2 &&
          top1Score - top2Score < config.matchMarginThreshold));

    if (isAmbiguous && tieBreakerProvider.id !== "disabled") {
      const tbCandidates: TieBreakerCandidate[] = [];
      for (const entry of orderedEntries) {
        const jpegName =
          entry.matchedRef?.embed_path ?? entry.primary?.embed_path;
        if (!jpegName) continue;
        try {
          const jpegPath = path.join(config.uploadsDir, path.basename(jpegName));
          const jpegBuf = await fs.readFile(jpegPath);
          tbCandidates.push({
            artworkId: entry.artwork.id,
            title: entry.artwork.title,
            imageBuffer: jpegBuf,
            mimeType: "image/jpeg",
          });
        } catch {
          // Skip candidate if reference image cannot be read
        }
      }

      if (tbCandidates.length > 0) {
        usedTieBreaker = true;
        try {
          const tieBreakerStartMs = Date.now();
          const reranked = await tieBreakerProvider.rerank(
            bestQueryBuf,
            tbCandidates
          );
          tieBreakerMs = Date.now() - tieBreakerStartMs;
          if (reranked.bestArtworkId) {
            const winnerIdx = orderedEntries.findIndex(
              (e) => e.artwork.id === reranked.bestArtworkId
            );
            if (winnerIdx >= 0) {
              const [winner] = orderedEntries.splice(winnerIdx, 1);
              orderedEntries.unshift(winner);
              tieBreakerWinnerConfidence = reranked.confidence;
            }
          } else {
            tieBreakerWinnerConfidence = "low";
          }
        } catch {
          // Graceful fallback to Stage 1 embedding ranking
        }
      }
    }

    let confidence: "high" | "medium" | "low";
    if (orderedEntries.length === 0) {
      confidence = "low";
    } else if (tieBreakerWinnerConfidence !== null) {
      confidence = tieBreakerWinnerConfidence;
    } else if (
      isHighConfidenceHits(
        orderedEntries.map((e) => e.hit),
        config.matchMinConfidence,
        config.matchMarginThreshold
      )
    ) {
      confidence = "high";
    } else if (top1Score >= config.matchMinConfidence * 0.75) {
      confidence = "medium";
    } else {
      confidence = "low";
    }

    const matches = orderedEntries.map((entry) => ({
      artworkId: entry.artwork.id,
      slug: entry.artwork.slug,
      title: entry.artwork.title,
      thumbUrl: entry.primary ? `/media/${entry.primary.thumb_path}` : null,
      imageUrl: entry.primary ? `/media/${entry.primary.file_path}` : null,
      teaser: makeTeaser(entry.artwork.story),
      story: entry.artwork.story,
      externalUrl: entry.artwork.external_url,
      seriesName: entry.series?.name ?? null,
      seriesSlug: entry.series?.slug ?? null,
      seriesDescription: entry.series?.description ?? null,
      medium: entry.artwork.medium,
      location: entry.artwork.location,
      timelapseUrl: entry.artwork.timelapse_url,
      referencePhotoUrl: entry.artwork.reference_photo_url,
      referencePhotoCaption: entry.artwork.reference_photo_caption,
      score: Math.round(entry.hit.score * 10000) / 10000,
    }));

    const latencyMs = Date.now() - startMs;
    const outcome =
      matches.length > 0 && confidence !== "low" ? "matched" : "no_match";
    let scanId: number | null = null;
    if (!isAdmin) {
      try {
        scanId = insertScanLog(db, {
          matchedArtworkId: matches[0]?.artworkId ?? null,
          top1Score: hits[0]?.score ?? null,
          top2Score: hits[1]?.score ?? null,
          usedTieBreaker,
          latencyMs,
          provider: usedModelKey,
          sessionId,
          confidence,
          outcome,
          embedMs,
          tieBreakerMs,
          centerCropUsed,
          candidates: matches.map((match, index) => ({
            rank: index + 1,
            artworkId: match.artworkId,
            slug: match.slug,
            score: match.score,
          })),
        });
        insertEvent(db, {
          sessionId,
          eventType: "scan_result",
          artworkId: matches[0]?.artworkId ?? null,
          scanId,
          props: {
            outcome,
            confidence,
            candidateCount: matches.length,
            latencyMs,
          },
        });
      } catch {
        // Analytics must never break the visitor flow.
        scanId = null;
      }
    }

    logStructured("info", "scan.completed", {
      provider: pipelineRes.embedding.provider,
      modelKey: usedModelKey,
      cacheHit: pipelineRes.cacheHit,
      attempts: pipelineRes.attempts,
      failovers: pipelineRes.failovers,
      preprocessMs: pipelineRes.preprocessMs,
      queueWaitMs: pipelineRes.queueWaitMs,
      vectorSearchMs: searchMs,
      latencyMs,
      confidence,
      matchedArtworkId: matches[0]?.artworkId ?? null,
    });

    return c.json({
      scanId,
      confidence,
      usedTieBreaker,
      latencyMs,
      provider: usedModelKey,
      matches,
    });
  });

  // Fire-and-forget client analytics. Always 200: a bad payload drops
  // events, it never surfaces an error to a booth visitor.
  router.post("/api/events", async (c) => {
    if (isAdminAuthenticated(c, config.sessionSecret)) {
      return c.json({ ok: true, stored: 0 });
    }
    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.json({ ok: true, stored: 0 });
    }
    const rawEvents =
      payload && typeof payload === "object"
        ? Array.isArray((payload as { events?: unknown }).events)
          ? ((payload as { events: unknown[] }).events as unknown[])
          : [payload]
        : [];
    const allowedTypes = new Set<string>(ANALYTICS_EVENT_TYPES);
    let stored = 0;
    for (const raw of rawEvents.slice(0, 20)) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const eventType =
        typeof item.eventType === "string"
          ? item.eventType
          : typeof item.type === "string"
            ? item.type
            : null;
      if (!eventType || !allowedTypes.has(eventType)) continue;
      // scan_result / scan_confirmed are server-recorded with a scan link;
      // accepting them from clients would double-count.
      if (eventType === "scan_result" || eventType === "scan_confirmed") {
        continue;
      }
      const artworkId =
        typeof item.artworkId === "string" &&
        getArtworkById(db, item.artworkId)
          ? item.artworkId
          : null;
      const scanId =
        typeof item.scanId === "number" &&
        Number.isInteger(item.scanId) &&
        scanLogExists(db, item.scanId)
          ? item.scanId
          : null;
      try {
        insertEvent(db, {
          sessionId: validSessionId(item.sessionId),
          eventType,
          artworkId,
          scanId,
          props: sanitizeProps(item.props),
        });
        stored += 1;
      } catch {
        // Drop the event, keep the visitor flow intact.
      }
    }
    return c.json({ ok: true, stored });
  });

  router.get("/api/artworks", (c) => {
    const seriesFilter = (c.req.query("series") ?? "").trim();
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
      if (list) {
        list.push(img);
      } else {
        byArtwork.set(img.artwork_id, [img]);
      }
    }

    const mappedArtworks = artworks
      .map((art) => {
        const series = art.series_id ? seriesById.get(art.series_id) ?? null : null;
        if (seriesFilter && series?.slug !== seriesFilter) {
          return null;
        }
        const imgs = byArtwork.get(art.id) ?? [];
        const primary = pickPrimaryImage(art, imgs);
        return {
          id: art.id,
          slug: art.slug,
          title: art.title,
          thumbUrl: primary ? `/media/${primary.thumb_path}` : null,
          imageUrl: primary ? `/media/${primary.file_path}` : null,
          teaser: makeTeaser(art.story),
          externalUrl: art.external_url,
          seriesId: art.series_id,
          seriesSlug: series?.slug ?? null,
          seriesName: series?.name ?? null,
          medium: art.medium,
          location: art.location,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    return c.json({
      artworks: mappedArtworks,
      series: seriesRows.map((s) => ({
        id: s.id,
        slug: s.slug,
        name: s.name,
        description: s.description,
        artworkCount: s.artwork_count,
      })),
    });
  });

  router.get("/api/artworks/:slug", (c) => {
    const slug = c.req.param("slug");
    const shouldTrack =
      c.req.query("track") !== "0" &&
      !isAdminAuthenticated(c, config.sessionSecret);

    const artwork = shouldTrack
      ? incrementViewCount(db, slug)
      : getArtworkBySlug(db, slug);

    if (!artwork) {
      return c.json({ error: "Artwork not found" }, 404);
    }

    const images = listReferenceImagesByArtworkId(db, artwork.id);
    const primary = pickPrimaryImage(artwork, images);
    const series = artwork.series_id
      ? getSeriesById(db, artwork.series_id) ?? null
      : null;
    const about = readAboutSettings(db);

    return c.json({
      artwork: {
        id: artwork.id,
        slug: artwork.slug,
        title: artwork.title,
        story: artwork.story,
        imageUrl: primary ? `/media/${primary.file_path}` : null,
        thumbUrl: primary ? `/media/${primary.thumb_path}` : null,
        externalUrl: artwork.external_url,
        series: series
          ? {
              id: series.id,
              slug: series.slug,
              name: series.name,
              description: series.description,
            }
          : null,
        medium: artwork.medium,
        location: artwork.location,
        timelapseUrl: artwork.timelapse_url,
        referencePhotoUrl: artwork.reference_photo_url,
        referencePhotoCaption: artwork.reference_photo_caption,
        viewCount: artwork.view_count,
        scanCount: artwork.scan_count,
      },
      howToUse: about.howToUse,
    });
  });

  router.post("/api/artworks/:id/confirm-scan", async (c) => {
    const id = c.req.param("id");
    const artwork = getArtworkById(db, id);
    if (!artwork) {
      return c.json({ error: "Artwork not found" }, 404);
    }
    // Optional analytics body; the original no-body call still works.
    let body: Record<string, unknown> = {};
    try {
      const parsed = await c.req.json();
      if (parsed && typeof parsed === "object") {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = {};
    }
    if (isAdminAuthenticated(c, config.sessionSecret)) {
      return c.json({ ok: true, scanCount: artwork.scan_count });
    }
    const scanCount = incrementScanCount(db, id) ?? artwork.scan_count;
    const rank =
      typeof body.rank === "number" &&
      Number.isInteger(body.rank) &&
      body.rank >= 1 &&
      body.rank <= 3
        ? body.rank
        : null;
    const scanId =
      typeof body.scanId === "number" &&
      Number.isInteger(body.scanId) &&
      scanLogExists(db, body.scanId)
        ? body.scanId
        : null;
    try {
      insertEvent(db, {
        sessionId:
          validSessionId(body.sessionId) ??
          validSessionId(c.req.header("x-session-id")),
        eventType: "scan_confirmed",
        artworkId: id,
        scanId,
        props: rank
          ? { rank, corrected: rank > 1 }
          : { corrected: false },
      });
    } catch {
      // Analytics must never break the visitor flow.
    }
    return c.json({ ok: true, scanCount });
  });

  return router;
}
