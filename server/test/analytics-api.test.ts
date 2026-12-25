import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  bucketStartMs,
  getAdminAnalytics,
  getAnalyticsUtcOffsetMinutes,
  parseAnalyticsParams,
} from "../src/analytics.js";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import {
  createArtwork,
  insertEvent,
  insertScanLog,
  openDatabase,
} from "../src/db.js";
import { DevLocalEmbeddingProvider } from "../src/providers/devLocal.js";
import { DisabledTieBreakerProvider } from "../src/providers/openaiCompatTieBreaker.js";
import { VectorIndex } from "../src/vectorIndex.js";
import { makeTempDir } from "./helpers.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function seedDb() {
  const db = openDatabase(":memory:");
  createArtwork(db, { id: "art-1", slug: "piece-one", title: "Piece One" });
  createArtwork(db, { id: "art-2", slug: "piece-two", title: "Piece Two" });
  // 2026-12-19 10:15 SGT = 02:15 UTC; 11:45 SGT = 03:45 UTC.
  const scan1 = insertScanLog(db, {
    matchedArtworkId: "art-1",
    top1Score: 0.92,
    top2Score: 0.5,
    usedTieBreaker: false,
    latencyMs: 300,
    provider: "dev-local",
    sessionId: "session-aaaa",
    confidence: "high",
    outcome: "matched",
    createdAt: "2026-12-19T02:15:00.000Z",
  });
  const scan2 = insertScanLog(db, {
    matchedArtworkId: "art-2",
    top1Score: 0.61,
    top2Score: 0.58,
    usedTieBreaker: true,
    latencyMs: 1500,
    provider: "dev-local",
    sessionId: "session-bbbb",
    confidence: "medium",
    outcome: "matched",
    createdAt: "2026-12-19T03:45:00.000Z",
  });
  // Failure outcome + legacy NULL-outcome row.
  insertScanLog(db, {
    matchedArtworkId: null,
    top1Score: null,
    top2Score: null,
    usedTieBreaker: false,
    latencyMs: 20,
    provider: "dev-local",
    sessionId: "session-aaaa",
    outcome: "invalid_image",
    createdAt: "2026-12-19T02:20:00.000Z",
  });
  insertScanLog(db, {
    matchedArtworkId: "art-1",
    top1Score: 0.88,
    top2Score: 0.4,
    usedTieBreaker: false,
    latencyMs: 500,
    provider: "dev-local",
    createdAt: "2026-12-19T02:30:00.000Z",
  });
  // Previous-period scan (day before, same length window).
  insertScanLog(db, {
    matchedArtworkId: "art-1",
    top1Score: 0.9,
    top2Score: 0.4,
    usedTieBreaker: false,
    latencyMs: 400,
    provider: "dev-local",
    sessionId: "session-prev",
    confidence: "high",
    outcome: "matched",
    createdAt: "2026-12-18T02:15:00.000Z",
  });

  insertEvent(db, {
    sessionId: "session-aaaa",
    eventType: "page_view",
    props: { route: "/" },
    createdAt: "2026-12-19T02:10:00.000Z",
  });
  insertEvent(db, {
    sessionId: "session-bbbb",
    eventType: "page_view",
    props: { route: "/" },
    createdAt: "2026-12-19T03:40:00.000Z",
  });
  insertEvent(db, {
    sessionId: "session-aaaa",
    eventType: "scan_confirmed",
    artworkId: "art-1",
    scanId: scan1,
    props: { rank: 1, corrected: false },
    createdAt: "2026-12-19T02:16:00.000Z",
  });
  insertEvent(db, {
    sessionId: "session-bbbb",
    eventType: "scan_confirmed",
    artworkId: "art-1",
    scanId: scan2,
    props: { rank: 2, corrected: true },
    createdAt: "2026-12-19T03:46:00.000Z",
  });
  insertEvent(db, {
    sessionId: "session-aaaa",
    eventType: "story_view",
    artworkId: "art-1",
    props: { source: "scan" },
    createdAt: "2026-12-19T02:17:00.000Z",
  });
  insertEvent(db, {
    sessionId: "session-aaaa",
    eventType: "external_link_click",
    artworkId: "art-1",
    props: { source: "story" },
    createdAt: "2026-12-19T02:18:00.000Z",
  });
  return db;
}

const DAY = {
  fromMs: Date.parse("2026-12-19T00:00:00+08:00"),
  toMs: Date.parse("2026-12-20T00:00:00+08:00"),
};

describe("admin analytics API aggregation", () => {
  it("aligns 1d buckets to venue timezone midnight", () => {
    // 2026-12-19T01:00 SGT is 2026-12-18T17:00 UTC; bucket start is
    // SGT midnight = 2026-12-18T16:00 UTC.
    const start = bucketStartMs(Date.parse("2026-12-18T17:00:00Z"), 86400, 480);
    expect(new Date(start).toISOString()).toBe("2026-12-18T16:00:00.000Z");
    const hour = bucketStartMs(Date.parse("2026-12-19T02:15:00Z"), 3600, 480);
    expect(new Date(hour).toISOString()).toBe("2026-12-19T02:00:00.000Z");
  });

  it("zero-fills buckets and counts scans/errors/confirms/story views", () => {
    const db = seedDb();
    const result = getAdminAnalytics(db, { ...DAY, bucketSeconds: 3600, artworkId: null });
    expect(result.series).toHaveLength(24);
    const at10 = result.series.find((b) => b.t === "2026-12-19T02:00:00.000Z")!;
    expect(at10.scans).toBe(2); // matched + legacy NULL outcome
    expect(at10.errors).toBe(1);
    expect(at10.confirms).toBe(1);
    expect(at10.storyViews).toBe(1);
    expect(at10.pageViews).toBe(1);
    const at03 = result.series.find((b) => b.t === "2026-12-19T15:00:00.000Z")!;
    expect(at03.scans).toBe(0);
    expect(result.series.reduce((n, b) => n + b.scans, 0)).toBe(3);
    db.close();
  });

  it("computes KPIs, deltas, funnel unique sessions and percentiles", () => {
    const db = seedDb();
    const result = getAdminAnalytics(db, { ...DAY, bucketSeconds: 3600, artworkId: null });
    expect(result.kpis.scans).toBe(3);
    expect(result.kpis.confirms).toBe(2);
    expect(result.kpis.corrections).toBe(1);
    expect(result.kpis.correctionRate).toBe(0.5);
    expect(result.kpis.uniqueSessions).toBe(2);
    expect(result.kpis.p50LatencyMs).toBe(500);
    expect(result.kpis.p95LatencyMs).toBe(1500);
    expect(result.deltas.scans).toEqual({
      current: 3,
      previous: 1,
      delta: 2,
      deltaPct: 2,
    });
    const funnel = Object.fromEntries(result.funnel.map((f) => [f.stage, f]));
    expect(funnel.page_view.sessions).toBe(2);
    expect(funnel.scan_result.sessions).toBe(2);
    expect(funnel.scan_confirmed.sessions).toBe(2);
    expect(funnel.story_view.sessions).toBe(1);
    expect(funnel.external_link_click.sessions).toBe(1);
    expect(result.outcomeCounts).toEqual({ matched: 3, invalid_image: 1 });
    expect(result.confidenceCounts.high).toBe(1);
    const histTotal = result.confidenceHistogram.reduce((n, b) => n + b.count, 0);
    expect(histTotal).toBe(3);
    expect(result.recentEvents[0].eventType).toBe("scan_confirmed");
    expect(result.wrongMatch.confusionPairs).toEqual([
      {
        matchedArtworkId: "art-2",
        matchedSlug: "piece-two",
        matchedTitle: "Piece Two",
        confirmedArtworkId: "art-1",
        confirmedSlug: "piece-one",
        confirmedTitle: "Piece One",
        count: 1,
      },
    ]);
    db.close();
  });

  it("computes Tier 1 story engagement, wrong-match, capture, traffic and secondary metrics", () => {
    const db = openDatabase(":memory:");
    createArtwork(db, { id: "art-1", slug: "piece-one", title: "Piece One" });
    createArtwork(db, { id: "art-2", slug: "piece-two", title: "Piece Two" });
    createArtwork(db, { id: "art-3", slug: "piece-three", title: "Piece Three" });

    // Boundary scan just before window start for confusion-pair join.
    const prevWindowScan = insertScanLog(db, {
      matchedArtworkId: "art-3",
      top1Score: 0.72,
      top2Score: 0.69,
      usedTieBreaker: true,
      latencyMs: 600,
      provider: "dev-local",
      sessionId: "sess-ios",
      confidence: "medium",
      outcome: "matched",
      createdAt: "2026-12-18T15:59:50.000Z",
    });
    const scan1 = insertScanLog(db, {
      matchedArtworkId: "art-1",
      top1Score: 0.91,
      top2Score: 0.4,
      usedTieBreaker: false,
      latencyMs: 250,
      provider: "dev-local",
      sessionId: "sess-ios",
      confidence: "high",
      outcome: "matched",
      createdAt: "2026-12-19T02:00:00.000Z",
    });
    const scan2 = insertScanLog(db, {
      matchedArtworkId: "art-2",
      top1Score: 0.65,
      top2Score: 0.62,
      usedTieBreaker: true,
      latencyMs: 900,
      provider: "dev-local",
      sessionId: "sess-and",
      confidence: "medium",
      outcome: "matched",
      createdAt: "2026-12-19T02:05:00.000Z",
    });
    // Server-only session (no client device prop -> "unknown")
    insertScanLog(db, {
      matchedArtworkId: "art-1",
      top1Score: 0.85,
      top2Score: 0.5,
      usedTieBreaker: false,
      latencyMs: 300,
      provider: "dev-local",
      sessionId: "sess-srv",
      confidence: "high",
      outcome: "matched",
      createdAt: "2026-12-19T02:10:00.000Z",
    });

    // Client events establishing device classes
    insertEvent(db, {
      sessionId: "sess-ios",
      eventType: "page_view",
      props: { device: "ios", route: "/" },
      createdAt: "2026-12-19T01:59:00.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-and",
      eventType: "page_view",
      props: { device: "android", route: "/" },
      createdAt: "2026-12-19T02:04:00.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-web",
      eventType: "page_view",
      props: { device: "other", route: "/" },
      createdAt: "2026-12-19T02:12:00.000Z",
    });

    // Story views (including artworkId=null resolved by slug)
    insertEvent(db, {
      sessionId: "sess-ios",
      eventType: "story_view",
      artworkId: "art-1",
      props: { device: "ios", source: "scan", slug: "piece-one" },
      createdAt: "2026-12-19T02:01:00.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-and",
      eventType: "story_view",
      artworkId: null,
      props: { device: "android", source: "gallery", slug: "piece-one" },
      createdAt: "2026-12-19T02:06:00.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-web",
      eventType: "story_view",
      artworkId: null,
      props: { device: "other", source: "direct", slug: "piece-two" },
      createdAt: "2026-12-19T02:13:00.000Z",
    });

    // Story chapters (0-based): sess-ios reaches last (2/3); sess-and stops at 0 (no event).
    insertEvent(db, {
      sessionId: "sess-ios",
      eventType: "story_chapter_reached",
      artworkId: "art-1",
      props: { device: "ios", slug: "piece-one", chapter: "story", chapterIndex: 1, chapterCount: 3 },
      createdAt: "2026-12-19T02:01:10.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-ios",
      eventType: "story_chapter_reached",
      artworkId: "art-1",
      props: { device: "ios", slug: "piece-one", chapter: "outro", chapterIndex: 2, chapterCount: 3 },
      createdAt: "2026-12-19T02:01:20.000Z",
    });

    // Story dwell samples (art-1: 10000, 30000, 50000 -> median 30000)
    insertEvent(db, {
      sessionId: "sess-ios",
      eventType: "story_dwell",
      artworkId: "art-1",
      props: { device: "ios", source: "scan", slug: "piece-one", dwellMs: 10000, chapterIndex: 2 },
      createdAt: "2026-12-19T02:01:30.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-and",
      eventType: "story_dwell",
      artworkId: null,
      props: { device: "android", source: "gallery", slug: "piece-one", dwellMs: 50000, chapterIndex: 0 },
      createdAt: "2026-12-19T02:07:00.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-web",
      eventType: "story_dwell",
      artworkId: "art-1",
      props: { device: "other", source: "direct", slug: "piece-one", dwellMs: 30000, chapterIndex: 1 },
      createdAt: "2026-12-19T02:14:00.000Z",
    });

    // Wrong match: confirms, correction across window boundary, not_this_piece, scan_retry
    insertEvent(db, {
      sessionId: "sess-ios",
      eventType: "scan_confirmed",
      artworkId: "art-1",
      scanId: scan1,
      props: { rank: 1, corrected: false },
      createdAt: "2026-12-19T02:00:10.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-ios",
      eventType: "scan_confirmed",
      artworkId: "art-1",
      scanId: prevWindowScan,
      props: { rank: 2, corrected: true },
      createdAt: "2026-12-19T02:00:20.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-and",
      eventType: "scan_confirmed",
      artworkId: "art-1",
      scanId: scan2,
      props: { rank: 2, corrected: true },
      createdAt: "2026-12-19T02:05:10.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-and",
      eventType: "not_this_piece",
      artworkId: "art-2",
      scanId: scan2,
      props: { device: "android", slug: "piece-two", candidateCount: 2 },
      createdAt: "2026-12-19T02:05:05.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-ios",
      eventType: "scan_retry",
      props: { device: "ios", method: "scan_again" },
      createdAt: "2026-12-19T02:02:00.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-and",
      eventType: "scan_retry",
      props: { device: "android", method: "retry_photo" },
      createdAt: "2026-12-19T02:08:00.000Z",
    });

    // Capture friction
    insertEvent(db, {
      sessionId: "sess-ios",
      eventType: "camera_error",
      props: { device: "ios", reason: "permission" },
      createdAt: "2026-12-19T01:59:10.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-and",
      eventType: "camera_error",
      props: { device: "android", reason: "permission" },
      createdAt: "2026-12-19T02:04:10.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-ios",
      eventType: "upload_fallback",
      props: { device: "ios", fallback: true },
      createdAt: "2026-12-19T01:59:20.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-web",
      eventType: "upload_fallback",
      props: { device: "other", fallback: false },
      createdAt: "2026-12-19T02:12:20.000Z",
    });

    // Secondary features
    insertEvent(db, {
      sessionId: "sess-ios",
      eventType: "timelapse_play",
      artworkId: "art-1",
      props: { device: "ios", slug: "piece-one" },
      createdAt: "2026-12-19T02:01:15.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-ios",
      eventType: "share_click",
      artworkId: "art-1",
      props: { device: "ios", slug: "piece-one" },
      createdAt: "2026-12-19T02:01:25.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-and",
      eventType: "share_click",
      artworkId: "art-2",
      props: { device: "android", slug: "piece-two" },
      createdAt: "2026-12-19T02:09:00.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-and",
      eventType: "gallery_view",
      props: { device: "android", seriesSlug: null },
      createdAt: "2026-12-19T02:04:30.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-and",
      eventType: "series_filter",
      props: { device: "android", seriesSlug: "coastal" },
      createdAt: "2026-12-19T02:04:40.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-ios",
      eventType: "external_link_click",
      artworkId: "art-1",
      props: { device: "ios", source: "story", slug: "piece-one", host: "shop.example.com" },
      createdAt: "2026-12-19T02:01:40.000Z",
    });
    insertEvent(db, {
      sessionId: "sess-web",
      eventType: "external_link_click",
      props: { device: "other", source: "about" },
      createdAt: "2026-12-19T02:15:00.000Z",
    });

    const all = getAdminAnalytics(db, { ...DAY, bucketSeconds: 3600, artworkId: null });

    // Story engagement
    expect(all.kpis.storyCompletionRate).toBeCloseTo(0.5);
    expect(all.kpis.storyCompletedSessions).toBe(1);
    expect(all.kpis.storyCompletionTrackedSessions).toBe(2);
    expect(all.kpis.medianDwellMs).toBe(30000);
    expect(all.kpis.dwellCount).toBe(3);

    const art1Story = all.storyEngagement.find((s) => s.artworkId === "art-1")!;
    expect(art1Story.views).toBe(2);
    expect(art1Story.medianDwellMs).toBe(30000);
    expect(art1Story.completionRate).toBe(0.5);
    expect(art1Story.chapterHistogram).toEqual([
      { chapterIndex: 0, chapterCount: 3, sessions: 1 },
      { chapterIndex: 2, chapterCount: 3, sessions: 1 },
    ]);
    const art2Story = all.storyEngagement.find((s) => s.artworkId === "art-2")!;
    expect(art2Story.views).toBe(1);
    expect(art2Story.completionRate).toBeNull();
    expect(art2Story.chapterHistogram).toEqual([]);

    // Wrong match
    expect(all.wrongMatch.byArtwork).toEqual([
      {
        artworkId: "art-1",
        slug: "piece-one",
        title: "Piece One",
        confirms: 3,
        corrections: 2,
        notThisPiece: 0,
        notThisPieceRate: 0,
      },
      {
        artworkId: "art-2",
        slug: "piece-two",
        title: "Piece Two",
        confirms: 0,
        corrections: 0,
        notThisPiece: 1,
        notThisPieceRate: 1,
      },
    ]);
    expect(all.wrongMatch.confusionPairs).toEqual([
      {
        matchedArtworkId: "art-3",
        matchedSlug: "piece-three",
        matchedTitle: "Piece Three",
        confirmedArtworkId: "art-1",
        confirmedSlug: "piece-one",
        confirmedTitle: "Piece One",
        count: 1,
      },
      {
        matchedArtworkId: "art-2",
        matchedSlug: "piece-two",
        matchedTitle: "Piece Two",
        confirmedArtworkId: "art-1",
        confirmedSlug: "piece-one",
        confirmedTitle: "Piece One",
        count: 1,
      },
    ]);
    expect(all.wrongMatch.retries.total).toBe(2);
    expect(all.wrongMatch.retries.ratePerScan).toBeCloseTo(2 / 3);
    expect(all.wrongMatch.retries.byMethod).toEqual([
      { method: "retry_photo", count: 1, ratePerScan: 1 / 3 },
      { method: "scan_again", count: 1, ratePerScan: 1 / 3 },
    ]);

    // Capture friction
    expect(all.captureFriction.cameraErrors).toEqual({
      total: 2,
      byReason: [
        {
          reason: "permission",
          count: 2,
          byDevice: { ios: 1, android: 1, other: 0 },
        },
      ],
    });
    expect(all.captureFriction.uploadFallback.total).toBe(2);
    expect(all.captureFriction.uploadFallback.forcedCount).toBe(1);
    expect(all.captureFriction.uploadFallback.ratePerScan).toBeCloseTo(2 / 3);
    expect(all.captureFriction.uploadFallback.forcedRatePerScan).toBeCloseTo(1 / 3);
    expect(all.captureFriction.uploadFallback.byDevice).toEqual([
      { device: "ios", count: 1, forcedCount: 1, scans: 1, ratePerScan: 1 },
      { device: "android", count: 0, forcedCount: 0, scans: 1, ratePerScan: 0 },
      { device: "other", count: 1, forcedCount: 0, scans: 0, ratePerScan: 0 },
    ]);
    expect(all.captureFriction.devices).toEqual([
      { device: "ios", sessions: 1, share: 0.25 },
      { device: "android", sessions: 1, share: 0.25 },
      { device: "other", sessions: 1, share: 0.25 },
      { device: "unknown", sessions: 1, share: 0.25 },
    ]);

    // Traffic sources
    expect(all.trafficSources).toEqual([
      { source: "direct", count: 1, sessions: 1 },
      { source: "gallery", count: 1, sessions: 1 },
      { source: "scan", count: 1, sessions: 1 },
    ]);

    // Secondary features + topArtworks columns
    expect(all.secondaryFeatures.byArtwork).toEqual([
      {
        artworkId: "art-1",
        slug: "piece-one",
        title: "Piece One",
        timelapsePlays: 1,
        shareClicks: 1,
      },
      {
        artworkId: "art-2",
        slug: "piece-two",
        title: "Piece Two",
        timelapsePlays: 0,
        shareClicks: 1,
      },
    ]);
    expect(all.topArtworks.find((a) => a.id === "art-1")).toMatchObject({
      timelapsePlays: 1,
      shareClicks: 1,
    });
    expect(all.secondaryFeatures.galleryViews).toEqual([
      { seriesSlug: null, count: 1, sessions: 1 },
    ]);
    expect(all.secondaryFeatures.seriesFilters).toEqual([
      { seriesSlug: "coastal", count: 1, sessions: 1 },
    ]);
    expect(all.secondaryFeatures.externalLinksByHost).toEqual([
      { host: "(unspecified)", count: 1, sessions: 1 },
      { host: "shop.example.com", count: 1, sessions: 1 },
    ]);

    // Artwork filter scopes attributable sections while keeping global ones intact
    const filtered = getAdminAnalytics(db, {
      ...DAY,
      bucketSeconds: 3600,
      artworkId: "art-2",
    });
    expect(filtered.storyEngagement.map((s) => s.artworkId)).toEqual(["art-2"]);
    expect(filtered.wrongMatch.byArtwork.map((w) => w.artworkId)).toEqual(["art-2"]);
    // art-2 appears on the matched side of art-2 -> art-1 confusion pair
    expect(filtered.wrongMatch.confusionPairs).toHaveLength(1);
    expect(filtered.trafficSources).toEqual([{ source: "direct", count: 1, sessions: 1 }]);
    expect(filtered.secondaryFeatures.byArtwork.map((s) => s.artworkId)).toEqual(["art-2"]);
    expect(filtered.secondaryFeatures.externalLinksByHost).toEqual([]);
    // Global metrics remain populated
    expect(filtered.wrongMatch.retries.total).toBe(2);
    expect(filtered.captureFriction.cameraErrors.total).toBe(2);
    expect(filtered.secondaryFeatures.galleryViews).toHaveLength(1);

    db.close();
  });

  it("artwork filter scopes attributable metrics, topArtworks stays unfiltered", () => {
    const db = seedDb();
    const result = getAdminAnalytics(db, {
      ...DAY,
      bucketSeconds: 3600,
      artworkId: "art-1",
    });
    expect(result.kpis.scans).toBe(2);
    expect(result.kpis.confirms).toBe(2);
    expect(result.kpis.storyViews).toBe(1);
    expect(result.series.reduce((n, b) => n + b.errors, 0)).toBe(0);
    expect(result.topArtworks.length).toBeGreaterThan(1);
    expect(result.topArtworks.find((a) => a.id === "art-1")?.selected).toBe(true);
    expect(result.topArtworks.find((a) => a.id === "art-2")?.selected).toBe(false);
    db.close();
  });

  it("rejects bad params", () => {
    expect(() => parseAnalyticsParams({ bucket: "7m" })).toThrow(/bucket/);
    expect(() =>
      parseAnalyticsParams({ from: "not-a-date", to: "2026-12-19T00:00:00Z" })
    ).toThrow(/from/);
    expect(() =>
      parseAnalyticsParams({
        from: "2026-12-20T00:00:00Z",
        to: "2026-12-19T00:00:00Z",
      })
    ).toThrow(/before/);
    expect(() =>
      parseAnalyticsParams({
        from: "2026-01-01T00:00:00Z",
        to: "2026-12-31T00:00:00Z",
      })
    ).toThrow(/92 days/);
    const db = seedDb();
    expect(() =>
      getAdminAnalytics(db, { ...DAY, bucketSeconds: 3600, artworkId: "nope" })
    ).toThrow(/artworkId/);
    db.close();
  });

  it("auto bucket picks 5m/1h/1d by range", () => {
    const hour = parseAnalyticsParams({
      from: "2026-12-19T00:00:00Z",
      to: "2026-12-19T01:00:00Z",
    });
    expect(hour.bucketSeconds).toBe(300);
    const day = parseAnalyticsParams({
      from: "2026-12-19T00:00:00Z",
      to: "2026-12-20T00:00:00Z",
    });
    expect(day.bucketSeconds).toBe(3600);
    const month = parseAnalyticsParams({
      from: "2026-11-19T00:00:00Z",
      to: "2026-12-19T00:00:00Z",
    });
    expect(month.bucketSeconds).toBe(86400);
  });

  it("endpoint requires admin auth and validates query", async () => {
    const tmpDir = makeTempDir();
    tempDirs.push(tmpDir);
    const config = loadConfig(
      {
        DATA_DIR: tmpDir,
        ADMIN_PASSWORD: "test-password",
        SESSION_SECRET: "test-session-secret-at-least-32-chars-long",
      },
      { embedding: { provider: "dev-local" } }
    );
    const db = openDatabase(config.dbPath);
    const app = createApp({
      config,
      db,
      vectorIndex: new VectorIndex(),
      embeddingProvider: new DevLocalEmbeddingProvider(),
      tieBreakerProvider: new DisabledTieBreakerProvider(),
    });

    const unauth = await app.request("/api/admin/analytics");
    expect(unauth.status).toBe(401);

    const login = await app.request("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-password" }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];

    const bad = await app.request("/api/admin/analytics?bucket=7m", {
      headers: { Cookie: cookie },
    });
    expect(bad.status).toBe(400);

    const prevOffset = process.env.ANALYTICS_UTC_OFFSET_MINUTES;
    try {
      delete process.env.ANALYTICS_UTC_OFFSET_MINUTES;
      expect(getAnalyticsUtcOffsetMinutes()).toBe(0);

      process.env.ANALYTICS_UTC_OFFSET_MINUTES = "480";
      expect(getAnalyticsUtcOffsetMinutes()).toBe(480);

      const ok = await app.request(
        "/api/admin/analytics?from=2026-12-19T00:00:00%2B08:00&to=2026-12-20T00:00:00%2B08:00&bucket=1h",
        { headers: { Cookie: cookie } }
      );
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as {
        series: unknown[];
        kpis: { scans: number };
        utcOffsetMinutes: number;
      };
      expect(body.series).toHaveLength(24);
      expect(body.kpis.scans).toBe(0);
      expect(body.utcOffsetMinutes).toBe(480);

      // Exhibition start: unset by default, persists, can change and clear.
      const unauthExhibition = await app.request("/api/admin/exhibition");
      expect(unauthExhibition.status).toBe(401);

      const unset = await app.request("/api/admin/exhibition", {
        headers: { Cookie: cookie },
      });
      expect(await unset.json()).toEqual({
        startAt: null,
        utcOffsetMinutes: 480,
      });

      const patchExhibition = (startAt: unknown) =>
        app.request("/api/admin/exhibition", {
          method: "PATCH",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ startAt }),
        });

      const set = await patchExhibition("2026-12-19T12:00:00+08:00");
      expect(set.status).toBe(200);
      expect(await set.json()).toEqual({
        startAt: "2026-12-19T04:00:00.000Z",
        utcOffsetMinutes: 480,
      });

      const changed = await patchExhibition("2026-12-20T12:00:00+08:00");
      expect(await changed.json()).toEqual({
        startAt: "2026-12-20T04:00:00.000Z",
        utcOffsetMinutes: 480,
      });

      const invalid = await patchExhibition("not-a-date");
      expect(invalid.status).toBe(400);

      const persisted = await app.request("/api/admin/exhibition", {
        headers: { Cookie: cookie },
      });
      expect(await persisted.json()).toEqual({
        startAt: "2026-12-20T04:00:00.000Z",
        utcOffsetMinutes: 480,
      });

      const cleared = await patchExhibition(null);
      expect(await cleared.json()).toEqual({
        startAt: null,
        utcOffsetMinutes: 480,
      });
      const afterClear = await app.request("/api/admin/exhibition", {
        headers: { Cookie: cookie },
      });
      expect(await afterClear.json()).toEqual({
        startAt: null,
        utcOffsetMinutes: 480,
      });
    } finally {
      if (prevOffset === undefined) {
        delete process.env.ANALYTICS_UTC_OFFSET_MINUTES;
      } else {
        process.env.ANALYTICS_UTC_OFFSET_MINUTES = prevOffset;
      }
      db.close();
    }
  });
});
