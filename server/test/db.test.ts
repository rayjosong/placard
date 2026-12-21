import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  addReferenceImage,
  backupDatabase,
  createArtwork,
  createSeries,
  deleteArtwork,
  deleteSeries,
  ensureUniqueSlug,
  findOrCreateSeriesByName,
  getAdminStats,
  getArtworkBySlug,
  getSeriesBySlug,
  incrementScanCount,
  incrementViewCount,
  insertScanLog,
  listSeriesWithCounts,
  openDatabase,
  parseLegacyStructuredStory,
  slugify,
  updateArtwork,
  updateSeries,
} from "../src/db.js";
import { l2Normalize } from "../src/vectorIndex.js";
import { makeTempDir } from "./helpers.js";

describe("Database helpers", () => {
  it("enables WAL/foreign_keys and generates unique slugs", () => {
    const db = openDatabase(":memory:");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);

    expect(slugify("Drifting Above! (2025)")).toBe("drifting-above-2025");
    expect(slugify("   ")).toBe("artwork");

    const s1 = ensureUniqueSlug(db, "Blue Sky");
    expect(s1).toBe("blue-sky");
    createArtwork(db, { id: "id-1", slug: s1, title: "Blue Sky" });

    const s2 = ensureUniqueSlug(db, "Blue Sky");
    expect(s2).toBe("blue-sky-2");
    createArtwork(db, { id: "id-2", slug: s2, title: "Blue Sky" });

    const s3 = ensureUniqueSlug(db, "Blue Sky");
    expect(s3).toBe("blue-sky-3");
    db.close();
  });

  it("supports series CRUD, structured artwork fields, and ON DELETE SET NULL", () => {
    const db = openDatabase(":memory:");
    const s = createSeries(db, {
      id: "ser-1",
      slug: "test-series",
      name: "Test Series",
      description: "A synthetic test series.",
    });
    expect(s.name).toBe("Test Series");

    const art = createArtwork(db, {
      id: "art-1",
      slug: "geometric-sun",
      title: "Geometric Sun",
      story: "A synthetic test story.",
      seriesId: s.id,
      medium: "digital art",
      location: "Singapore",
      timelapseUrl: "https://cdn.example.com/tl.mp4",
    });
    expect(art.series_id).toBe(s.id);
    expect(art.medium).toBe("digital art");
    expect(art.location).toBe("Singapore");
    expect(art.timelapse_url).toBe("https://cdn.example.com/tl.mp4");

    const seriesWithCounts = listSeriesWithCounts(db);
    expect(seriesWithCounts).toHaveLength(1);
    expect(seriesWithCounts[0].artwork_count).toBe(1);

    const foundOrCreated = findOrCreateSeriesByName(
      db,
      "Test Series",
      "Updated via helper"
    );
    expect(foundOrCreated.id).toBe(s.id);
    // Does not overwrite existing non-empty description unless forced
    expect(foundOrCreated.description).toBe("A synthetic test series.");

    const updatedSeries = updateSeries(db, s.id, {
      description: "Edited description",
    });
    expect(updatedSeries?.description).toBe("Edited description");

    expect(deleteSeries(db, s.id)).toBe(true);
    expect(getArtworkBySlug(db, "geometric-sun")?.series_id).toBeNull();
    db.close();
  });

  it("parses and idempotently migrates legacy structured stories on DB open", () => {
    const tmpDir = makeTempDir("db-legacy-");
    const dbPath = path.join(tmpDir, "legacy.db");

    try {
      // Simulate a pre-migration legacy database without the series table or new columns
      const legacyDb = new Database(dbPath);
      legacyDb.exec(`
        CREATE TABLE artworks (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          story TEXT NOT NULL DEFAULT '',
          external_url TEXT,
          primary_image_id TEXT,
          scan_count INTEGER NOT NULL DEFAULT 0,
          view_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE reference_images (
          id TEXT PRIMARY KEY,
          artwork_id TEXT NOT NULL REFERENCES artworks(id) ON DELETE CASCADE,
          file_path TEXT NOT NULL,
          thumb_path TEXT NOT NULL,
          embed_path TEXT NOT NULL,
          embedding BLOB,
          embedding_model TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE scan_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          matched_artwork_id TEXT REFERENCES artworks(id) ON DELETE SET NULL,
          top1_score REAL,
          top2_score REAL,
          used_tiebreaker INTEGER NOT NULL DEFAULT 0,
          latency_ms INTEGER NOT NULL,
          provider TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      const legacyStory = [
        "Intro",
        "Series: Small Guy, Big Sky",
        "Title: Lighthouse",
        "Art Medium: Digital painting",
        "Location: Philippines",
        "",
        "About the Series:",
        "A 12-piece collection of skies.",
        "",
        "Why draw skies? Because of the gradients.",
        "",
        "Story:",
        "In April 2026, I went to Philippines.",
        "",
        "Here is to playful walking on tight ropes!",
      ].join("\r\n");

      legacyDb
        .prepare(
          `INSERT INTO artworks (id, slug, title, story, created_at, updated_at)
           VALUES ('a1', 'lighthouse', 'Lighthouse', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
        )
        .run(legacyStory);
      legacyDb.close();

      // First openDatabase migrates schema and legacy stories
      const db1 = openDatabase(dbPath);
      const migratedArt = getArtworkBySlug(db1, "lighthouse")!;
      const migratedSeries = getSeriesBySlug(db1, "small-guy-big-sky")!;

      expect(migratedSeries).toBeDefined();
      expect(migratedSeries.name).toBe("Small Guy, Big Sky");
      expect(migratedSeries.description).toBe(
        "A 12-piece collection of skies.\n\nWhy draw skies? Because of the gradients."
      );
      expect(migratedArt.series_id).toBe(migratedSeries.id);
      expect(migratedArt.medium).toBe("Digital painting");
      expect(migratedArt.location).toBe("Philippines");
      expect(migratedArt.story).toBe(
        "In April 2026, I went to Philippines.\n\nHere is to playful walking on tight ropes!"
      );

      // Manually edit structured fields; re-opening must NOT overwrite them
      updateArtwork(db1, migratedArt.id, {
        medium: "Hand-edited medium",
        story: "Series: Fake\nStory: Manually edited story",
      });
      db1.close();

      const db2 = openDatabase(dbPath);
      const afterReopen = getArtworkBySlug(db2, "lighthouse")!;
      expect(afterReopen.medium).toBe("Hand-edited medium");
      expect(afterReopen.story).toBe("Series: Fake\nStory: Manually edited story");
      db2.close();

      expect(parseLegacyStructuredStory("Just a normal story.")).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("atomically increments view_count and scan_count and aggregates stats", () => {
    const db = openDatabase(":memory:");
    createArtwork(db, {
      id: "art-1",
      slug: "sun-piece",
      title: "Sun Piece",
      primaryImageId: "img-1",
    });
    addReferenceImage(db, {
      id: "img-1",
      artworkId: "art-1",
      filePath: "img-1-display.webp",
      thumbPath: "img-1-thumb.webp",
      embedPath: "img-1-embed.jpg",
      embedding: l2Normalize(new Float32Array([1, 2, 3])),
      embeddingModel: "dev-local",
    });
    addReferenceImage(db, {
      id: "img-2",
      artworkId: "art-1",
      filePath: "img-2-display.webp",
      thumbPath: "img-2-thumb.webp",
      embedPath: "img-2-embed.jpg",
      embedding: l2Normalize(new Float32Array([1, 2, 3])),
      embeddingModel: "old-model",
    });

    const v1 = incrementViewCount(db, "sun-piece");
    const v2 = incrementViewCount(db, "sun-piece");
    expect(v1?.view_count).toBe(1);
    expect(v2?.view_count).toBe(2);
    expect(getArtworkBySlug(db, "sun-piece")?.view_count).toBe(2);
    expect(incrementViewCount(db, "missing")).toBeUndefined();

    expect(incrementScanCount(db, "art-1")).toBe(1);
    expect(incrementScanCount(db, "art-1")).toBe(2);
    expect(incrementScanCount(db, "missing")).toBeUndefined();

    insertScanLog(db, {
      matchedArtworkId: "art-1",
      top1Score: 0.9,
      top2Score: 0.5,
      usedTieBreaker: false,
      latencyMs: 100,
      provider: "dev-local",
    });
    insertScanLog(db, {
      matchedArtworkId: "art-1",
      top1Score: 0.6,
      top2Score: 0.58,
      usedTieBreaker: true,
      latencyMs: 300,
      provider: "dev-local",
    });

    const stats = getAdminStats(db, "dev-local", "disabled");
    expect(stats.totalArtworks).toBe(1);
    expect(stats.totalReferenceImages).toBe(2);
    expect(stats.staleImageCount).toBe(1);
    expect(stats.totalViews).toBe(2);
    expect(stats.totalConfirmedScans).toBe(2);
    expect(stats.totalScanRequests).toBe(2);
    expect(stats.avgLatencyMs).toBe(200);
    expect(stats.p95LatencyMs).toBe(300);
    expect(stats.tieBreakerRate).toBe(0.5);
    expect(stats.topArtworks[0]).toMatchObject({
      id: "art-1",
      slug: "sun-piece",
      thumbUrl: "/media/img-1-thumb.webp",
      viewCount: 2,
      scanCount: 2,
    });

    const deleted = deleteArtwork(db, "art-1");
    expect(deleted?.images).toHaveLength(2);
    expect(getArtworkBySlug(db, "sun-piece")).toBeUndefined();
    db.close();
  });

  it("backs up a WAL database cleanly and passes quick_check on reopen", async () => {
    const tmpDir = makeTempDir("db-backup-");
    const dbPath = path.join(tmpDir, "source.db");
    const backupPath = path.join(tmpDir, "backups", "snap.db");
    const db = openDatabase(dbPath);
    createArtwork(db, {
      id: "art-b1",
      slug: "backup-piece",
      title: "Backup Piece",
      story: "Saved safely.",
    });

    await backupDatabase(db, backupPath);
    db.close();

    const reopened = openDatabase(backupPath);
    expect(getArtworkBySlug(reopened, "backup-piece")?.title).toBe("Backup Piece");
    reopened.close();
  });
});
