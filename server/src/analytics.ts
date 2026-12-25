import type Database from "better-sqlite3";
import type { EventRow, ScanLogRow } from "./db.js";

/**
 * Bucketed booth analytics for the admin dashboard (PR2).
 *
 * Source of truth split (from PR1 instrumentation):
 * - scan_logs: scans, errors, latency, confidence, tie-breaker. Legacy rows
 *   with NULL outcome count as processed scans.
 * - events: page views, confirms, story views, external clicks, funnel,
 *   recent-event feed.
 *
 * Timestamps are stored as UTC ISO strings. Day buckets are aligned to
 * the venue timezone, set with ANALYTICS_UTC_OFFSET_MINUTES (minutes east
 * of UTC, default 0), so a 1d bucket starts at local midnight. Fixed
 * offsets do not model daylight saving transitions.
 * Aggregation happens in JS over rows in range; booth scale is hundreds to
 * low thousands of rows, and the range is capped at 92 days.
 */

export const BUCKET_SECONDS = {
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "6h": 21600,
  "1d": 86400,
} as const;

export type BucketKey = keyof typeof BUCKET_SECONDS;

export function getAnalyticsUtcOffsetMinutes(): number {
  const raw = Number(process.env.ANALYTICS_UTC_OFFSET_MINUTES ?? "0");
  return Number.isFinite(raw) ? raw : 0;
}

function analyticsOffsetMs(): number {
  return getAnalyticsUtcOffsetMinutes() * 60 * 1000;
}
const MAX_RANGE_MS = 92 * 24 * 60 * 60 * 1000;
const PROCESSED_OUTCOMES = new Set(["matched", "no_match"]);
const DEVICE_CLASSES = ["ios", "android", "other"] as const;
type DeviceClass = (typeof DEVICE_CLASSES)[number];

export interface AnalyticsParams {
  fromMs: number;
  toMs: number;
  bucketSeconds: number;
  artworkId: string | null;
}

export class AnalyticsParamError extends Error {}

function parseDateParam(value: string | undefined, name: string): number | null {
  if (value === undefined || value === "") return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new AnalyticsParamError(`Invalid ${name} timestamp`);
  }
  return ms;
}

export function parseAnalyticsParams(
  query: Record<string, string | undefined>,
  nowMs: number = Date.now()
): AnalyticsParams {
  const parsedFrom = parseDateParam(query.from, "from");
  const parsedTo = parseDateParam(query.to, "to");
  const toMs = parsedTo ?? (parsedFrom !== null ? parsedFrom + 24 * 60 * 60 * 1000 : nowMs);
  const fromMs = parsedFrom ?? toMs - 24 * 60 * 60 * 1000;
  if (fromMs >= toMs) {
    throw new AnalyticsParamError("from must be before to");
  }
  if (toMs - fromMs > MAX_RANGE_MS) {
    throw new AnalyticsParamError("Range exceeds 92 days");
  }

  let bucketSeconds: number;
  if (query.bucket !== undefined && query.bucket !== "") {
    const found = BUCKET_SECONDS[query.bucket as BucketKey];
    if (!found) {
      throw new AnalyticsParamError(
        `Invalid bucket; expected one of ${Object.keys(BUCKET_SECONDS).join(", ")}`
      );
    }
    bucketSeconds = found;
  } else {
    const rangeMs = toMs - fromMs;
    if (rangeMs <= 2 * 60 * 60 * 1000) bucketSeconds = BUCKET_SECONDS["5m"];
    else if (rangeMs <= 12 * 60 * 60 * 1000) bucketSeconds = BUCKET_SECONDS["15m"];
    else if (rangeMs <= 48 * 60 * 60 * 1000) bucketSeconds = BUCKET_SECONDS["1h"];
    else if (rangeMs <= 14 * 24 * 60 * 60 * 1000) bucketSeconds = BUCKET_SECONDS["6h"];
    else bucketSeconds = BUCKET_SECONDS["1d"];
  }

  const artworkId = query.artworkId?.trim() ? query.artworkId.trim() : null;
  return { fromMs, toMs, bucketSeconds, artworkId };
}

/** Start of the venue-timezone-aligned bucket containing epochMs. */
export function bucketStartMs(
  epochMs: number,
  bucketSeconds: number,
  offsetMinutes?: number
): number {
  const bucketMs = bucketSeconds * 1000;
  const offsetMs =
    offsetMinutes === undefined ? analyticsOffsetMs() : offsetMinutes * 60 * 1000;
  const shifted = epochMs + offsetMs;
  return Math.floor(shifted / bucketMs) * bucketMs - offsetMs;
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil(p * sortedAsc.length) - 1)
  );
  return sortedAsc[idx];
}

function parseProps(row: EventRow): Record<string, unknown> {
  if (!row.props_json) return {};
  try {
    const parsed = JSON.parse(row.props_json) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function isProcessedScan(row: ScanLogRow): boolean {
  return row.outcome === null || PROCESSED_OUTCOMES.has(row.outcome);
}

function isCorrection(row: EventRow): boolean {
  const props = parseProps(row);
  return props.corrected === true || (typeof props.rank === "number" && props.rank > 1);
}

function resolveEventArtworkId(
  row: EventRow,
  props: Record<string, unknown>,
  idBySlug: Map<string, string>
): string | null {
  if (row.artwork_id) return row.artwork_id;
  if (typeof props.slug === "string" && props.slug) {
    return idBySlug.get(props.slug) ?? null;
  }
  return null;
}

function deviceOf(props: Record<string, unknown>): DeviceClass | null {
  const d = props.device;
  return d === "ios" || d === "android" || d === "other" ? d : null;
}

function emptyDeviceCounts(): Record<DeviceClass, number> {
  return { ios: 0, android: 0, other: 0 };
}

interface WindowData {
  events: EventRow[];
  scans: ScanLogRow[];
}

function loadWindow(
  db: Database.Database,
  fromMs: number,
  toMs: number
): WindowData {
  const fromIso = new Date(fromMs).toISOString();
  const toIso = new Date(toMs).toISOString();
  const events = db
    .prepare(
      `SELECT * FROM events WHERE created_at >= ? AND created_at < ?
       ORDER BY created_at ASC, id ASC`
    )
    .all(fromIso, toIso) as EventRow[];
  const scans = db
    .prepare(
      `SELECT * FROM scan_logs WHERE created_at >= ? AND created_at < ?
       ORDER BY created_at ASC, id ASC`
    )
    .all(fromIso, toIso) as ScanLogRow[];
  return { events, scans };
}

function artworkSessions(
  data: WindowData,
  artworkId: string,
  idBySlug: Map<string, string>
): Set<string> {
  const sessions = new Set<string>();
  for (const e of data.events) {
    if (!e.session_id) continue;
    const artId = resolveEventArtworkId(e, parseProps(e), idBySlug);
    if (artId === artworkId) sessions.add(e.session_id);
  }
  for (const s of data.scans) {
    if (s.matched_artwork_id === artworkId && s.session_id) {
      sessions.add(s.session_id);
    }
  }
  return sessions;
}

function kpisFor(
  data: WindowData,
  artworkId: string | null,
  idBySlug: Map<string, string>
) {
  const processed = data.scans.filter(
    (s) =>
      isProcessedScan(s) &&
      (artworkId === null || s.matched_artwork_id === artworkId)
  );
  const confirms = data.events.filter(
    (e) =>
      e.event_type === "scan_confirmed" &&
      (artworkId === null || e.artwork_id === artworkId)
  );
  const storyViews = data.events.filter(
    (e) =>
      e.event_type === "story_view" &&
      (artworkId === null ||
        resolveEventArtworkId(e, parseProps(e), idBySlug) === artworkId)
  ).length;
  const externalClicks = data.events.filter(
    (e) =>
      e.event_type === "external_link_click" &&
      (artworkId === null ||
        resolveEventArtworkId(e, parseProps(e), idBySlug) === artworkId)
  ).length;

  let uniqueSessions: number;
  if (artworkId === null) {
    const sessions = new Set<string>();
    for (const e of data.events) if (e.session_id) sessions.add(e.session_id);
    for (const s of data.scans) if (s.session_id) sessions.add(s.session_id);
    uniqueSessions = sessions.size;
  } else {
    uniqueSessions = artworkSessions(data, artworkId, idBySlug).size;
  }

  const latencies = processed.map((s) => s.latency_ms).sort((a, b) => a - b);
  const corrections = confirms.filter(isCorrection).length;
  return {
    scans: processed.length,
    confirms: confirms.length,
    conversionRate:
      processed.length > 0 ? confirms.length / processed.length : 0,
    uniqueSessions,
    storyViews,
    externalClicks,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    tieBreakerRate:
      processed.length > 0
        ? processed.filter((s) => s.used_tiebreaker === 1).length /
          processed.length
        : 0,
    corrections,
    correctionRate: confirms.length > 0 ? corrections / confirms.length : 0,
  };
}

export function getAdminAnalytics(
  db: Database.Database,
  params: AnalyticsParams
) {
  const { fromMs, toMs, bucketSeconds, artworkId } = params;

  if (artworkId !== null) {
    const exists = db
      .prepare("SELECT id FROM artworks WHERE id = ?")
      .get(artworkId) as { id: string } | undefined;
    if (!exists) throw new AnalyticsParamError("Unknown artworkId");
  }

  const data = loadWindow(db, fromMs, toMs);
  const rangeMs = toMs - fromMs;
  const prevData = loadWindow(db, fromMs - rangeMs, fromMs);

  const artworkRows = db
    .prepare(
      `SELECT a.id, a.slug, a.title,
         COALESCE(
           (SELECT thumb_path FROM reference_images r WHERE r.id = a.primary_image_id),
           (SELECT thumb_path FROM reference_images r WHERE r.artwork_id = a.id ORDER BY r.created_at ASC LIMIT 1)
         ) AS thumb_path
       FROM artworks a`
    )
    .all() as Array<{
    id: string;
    slug: string;
    title: string;
    thumb_path: string | null;
  }>;
  const titleById = new Map(artworkRows.map((a) => [a.id, a]));
  const idBySlug = new Map(artworkRows.map((a) => [a.slug, a.id]));
  const parsedEvents = data.events.map((e) => {
    const props = parseProps(e);
    return {
      row: e,
      props,
      artworkId: resolveEventArtworkId(e, props, idBySlug),
    };
  });

  // ---- bucketed series (zero-filled, venue timezone aligned) ----
  const bucketMs = bucketSeconds * 1000;
  const firstBucket = bucketStartMs(fromMs, bucketSeconds);
  const bucketStarts: number[] = [];
  for (let t = firstBucket; t < toMs; t += bucketMs) bucketStarts.push(t);
  const bucketIndex = (iso: string): number => {
    const ms = Date.parse(iso);
    if (ms < fromMs || ms >= toMs) return -1;
    return Math.floor((bucketStartMs(ms, bucketSeconds) - firstBucket) / bucketMs);
  };

  const series = bucketStarts.map((t) => ({
    t: new Date(t).toISOString(),
    pageViews: 0,
    scans: 0,
    confirms: 0,
    storyViews: 0,
    errors: 0,
  }));
  const latencyBuckets: Array<{
    latencies: number[];
    tieBreaker: number;
    processed: number;
  }> = bucketStarts.map(() => ({ latencies: [], tieBreaker: 0, processed: 0 }));

  for (const { row: e, artworkId: evArtworkId } of parsedEvents) {
    const idx = bucketIndex(e.created_at);
    if (idx < 0 || idx >= series.length) continue;
    // pageViews are not artwork-attributable, so they stay global even when
    // an artwork filter is active (documented in the PR + dashboard hint).
    if (e.event_type === "page_view") series[idx].pageViews += 1;
    else if (
      e.event_type === "scan_confirmed" &&
      (artworkId === null || e.artwork_id === artworkId)
    ) {
      series[idx].confirms += 1;
    } else if (
      e.event_type === "story_view" &&
      (artworkId === null || evArtworkId === artworkId)
    ) {
      series[idx].storyViews += 1;
    }
  }
  for (const s of data.scans) {
    const idx = bucketIndex(s.created_at);
    if (idx < 0 || idx >= series.length) continue;
    if (isProcessedScan(s)) {
      if (artworkId === null || s.matched_artwork_id === artworkId) {
        series[idx].scans += 1;
        latencyBuckets[idx].latencies.push(s.latency_ms);
        latencyBuckets[idx].processed += 1;
        if (s.used_tiebreaker === 1) latencyBuckets[idx].tieBreaker += 1;
      }
    } else if (artworkId === null) {
      // Failure outcomes carry no artwork, so errors are global-only.
      series[idx].errors += 1;
    }
  }

  const latencySeries = bucketStarts.map((t, i) => {
    const sorted = [...latencyBuckets[i].latencies].sort((a, b) => a - b);
    return {
      t: new Date(t).toISOString(),
      p50: percentile(sorted, 0.5),
      p95: percentile(sorted, 0.95),
      tieBreakerRate:
        latencyBuckets[i].processed > 0
          ? latencyBuckets[i].tieBreaker / latencyBuckets[i].processed
          : 0,
    };
  });

  // ---- KPIs + previous-period deltas ----
  const baseKpis = kpisFor(data, artworkId, idBySlug);
  const prevKpis = kpisFor(prevData, artworkId, idBySlug);
  const delta = (current: number, previous: number) => ({
    current,
    previous,
    delta: current - previous,
    deltaPct: previous > 0 ? (current - previous) / previous : null,
  });
  const deltas = {
    scans: delta(baseKpis.scans, prevKpis.scans),
    confirms: delta(baseKpis.confirms, prevKpis.confirms),
    storyViews: delta(baseKpis.storyViews, prevKpis.storyViews),
    uniqueSessions: delta(baseKpis.uniqueSessions, prevKpis.uniqueSessions),
  };

  // ---- funnel (unique sessions per stage) ----
  const artSessions =
    artworkId === null ? null : artworkSessions(data, artworkId, idBySlug);
  const stageSessions = (
    rows: Array<{ session_id: string | null }>
  ): number => {
    const set = new Set<string>();
    for (const r of rows) {
      if (!r.session_id) continue;
      if (artSessions && !artSessions.has(r.session_id)) continue;
      set.add(r.session_id);
    }
    return set.size;
  };
  const byType = (type: string) =>
    parsedEvents
      .filter(
        ({ row: e, artworkId: evArtworkId }) =>
          e.event_type === type &&
          (artworkId === null ||
            type === "page_view" ||
            evArtworkId === artworkId)
      )
      .map(({ row }) => row);
  const globalProcessedScans = data.scans.filter(isProcessedScan);
  const processedScans = globalProcessedScans.filter(
    (s) => artworkId === null || s.matched_artwork_id === artworkId
  );
  const funnel = [
    { stage: "page_view", rows: byType("page_view") },
    { stage: "scan_result", rows: processedScans },
    { stage: "scan_confirmed", rows: byType("scan_confirmed") },
    { stage: "story_view", rows: byType("story_view") },
    { stage: "external_link_click", rows: byType("external_link_click") },
  ].map(({ stage, rows }) => ({
    stage,
    sessions: stageSessions(rows),
    count: rows.length,
  }));

  // ---- confidence histogram + outcome/confidence splits ----
  const histogram = Array.from({ length: 10 }, (_, i) => ({
    min: i / 10,
    max: (i + 1) / 10,
    count: 0,
  }));
  const outcomeCounts: Record<string, number> = {};
  const confidenceCounts: Record<string, number> = {
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const s of data.scans) {
    if (artworkId !== null && s.matched_artwork_id !== artworkId && isProcessedScan(s)) {
      continue;
    }
    const outcome = s.outcome ?? "matched";
    outcomeCounts[outcome] = (outcomeCounts[outcome] ?? 0) + 1;
    if (!isProcessedScan(s)) continue;
    if (s.confidence && s.confidence in confidenceCounts) {
      confidenceCounts[s.confidence] += 1;
    }
    if (s.top1_score !== null) {
      const bin = Math.min(9, Math.max(0, Math.floor(s.top1_score * 10)));
      histogram[bin].count += 1;
    }
  }

  // ---- top artworks (unfiltered: this is the filter picker) ----
  const topMap = new Map(
    artworkRows.map((a) => [
      a.id,
      {
        id: a.id,
        slug: a.slug,
        title: a.title,
        thumbUrl: a.thumb_path ? `/media/${a.thumb_path}` : null,
        scans: 0,
        confirms: 0,
        corrections: 0,
        storyViews: 0,
        timelapsePlays: 0,
        shareClicks: 0,
        selected: a.id === artworkId,
      },
    ])
  );
  for (const s of data.scans) {
    if (isProcessedScan(s) && s.matched_artwork_id) {
      const row = topMap.get(s.matched_artwork_id);
      if (row) row.scans += 1;
    }
  }
  for (const { row: e, artworkId: evArtworkId } of parsedEvents) {
    if (!evArtworkId) continue;
    const row = topMap.get(evArtworkId);
    if (!row) continue;
    if (e.event_type === "scan_confirmed") {
      row.confirms += 1;
      if (isCorrection(e)) row.corrections += 1;
    } else if (e.event_type === "story_view") {
      row.storyViews += 1;
    } else if (e.event_type === "timelapse_play") {
      row.timelapsePlays += 1;
    } else if (e.event_type === "share_click") {
      row.shareClicks += 1;
    }
  }
  const topArtworks = [...topMap.values()]
    .filter(
      (a) =>
        a.scans + a.confirms + a.storyViews + a.timelapsePlays + a.shareClicks > 0
    )
    .sort(
      (a, b) =>
        b.confirms + b.storyViews - (a.confirms + a.storyViews) ||
        b.scans - a.scans
    )
    .slice(0, 10);

  // ---- 1. Story engagement ----
  interface StoryAcc {
    artworkId: string;
    slug: string;
    title: string;
    views: number;
    viewSessions: Set<string>;
    dwells: number[];
    maxChapterCount: number | null;
    sessionMaxChapter: Map<string, { chapterIndex: number; chapterCount: number }>;
  }
  const storyMap = new Map<string, StoryAcc>();
  const ensureStory = (id: string): StoryAcc | null => {
    const existing = storyMap.get(id);
    if (existing) return existing;
    const art = titleById.get(id);
    if (!art) return null;
    const created: StoryAcc = {
      artworkId: id,
      slug: art.slug,
      title: art.title,
      views: 0,
      viewSessions: new Set(),
      dwells: [],
      maxChapterCount: null,
      sessionMaxChapter: new Map(),
    };
    storyMap.set(id, created);
    return created;
  };
  const globalDwells: number[] = [];

  for (const { row: e, props, artworkId: evArtworkId } of parsedEvents) {
    if (!evArtworkId) continue;
    if (artworkId !== null && evArtworkId !== artworkId) continue;

    if (e.event_type === "story_view") {
      const acc = ensureStory(evArtworkId);
      if (!acc) continue;
      acc.views += 1;
      if (e.session_id) acc.viewSessions.add(e.session_id);
    } else if (e.event_type === "story_dwell") {
      const dwellMs = props.dwellMs;
      if (typeof dwellMs === "number" && Number.isFinite(dwellMs) && dwellMs >= 0) {
        const acc = ensureStory(evArtworkId);
        if (acc) acc.dwells.push(dwellMs);
        globalDwells.push(dwellMs);
      }
    } else if (e.event_type === "story_chapter_reached") {
      const chapterIndex = props.chapterIndex;
      const chapterCount = props.chapterCount;
      if (
        typeof chapterIndex === "number" &&
        Number.isInteger(chapterIndex) &&
        chapterIndex >= 0 &&
        typeof chapterCount === "number" &&
        Number.isInteger(chapterCount) &&
        chapterCount >= 1
      ) {
        const acc = ensureStory(evArtworkId);
        if (!acc) continue;
        const normalizedCount = Math.max(chapterCount, chapterIndex + 1);
        if (acc.maxChapterCount === null || normalizedCount > acc.maxChapterCount) {
          acc.maxChapterCount = normalizedCount;
        }
        if (e.session_id) {
          const prev = acc.sessionMaxChapter.get(e.session_id);
          if (!prev || chapterIndex > prev.chapterIndex) {
            acc.sessionMaxChapter.set(e.session_id, {
              chapterIndex,
              chapterCount: normalizedCount,
            });
          } else if (normalizedCount > prev.chapterCount) {
            prev.chapterCount = normalizedCount;
          }
        }
      }
    }
  }

  let totalCompletedSessions = 0;
  let totalTrackedCompletionSessions = 0;
  const storyEngagement = [...storyMap.values()]
    .filter((acc) => acc.views > 0)
    .map((acc) => {
      const sortedDwells = [...acc.dwells].sort((a, b) => a - b);
      const allSessions = new Set<string>([
        ...acc.viewSessions,
        ...acc.sessionMaxChapter.keys(),
      ]);
      const histMap = new Map<
        string,
        { chapterIndex: number; chapterCount: number; sessions: number }
      >();
      let completedSessions = 0;
      let completionTrackedSessions = 0;
      for (const sid of allSessions) {
        const reached = acc.sessionMaxChapter.get(sid);
        let entry: { chapterIndex: number; chapterCount: number } | null = null;
        if (reached) {
          entry = reached;
        } else if (acc.maxChapterCount !== null) {
          // StoryPage only emits story_chapter_reached when advancing past index 0,
          // so viewing sessions without one stopped at chapter 0.
          entry = { chapterIndex: 0, chapterCount: acc.maxChapterCount };
        }
        if (!entry) continue;
        completionTrackedSessions += 1;
        if (entry.chapterIndex >= entry.chapterCount - 1) {
          completedSessions += 1;
        }
        const key = `${entry.chapterIndex}/${entry.chapterCount}`;
        const bucket = histMap.get(key);
        if (bucket) bucket.sessions += 1;
        else {
          histMap.set(key, {
            chapterIndex: entry.chapterIndex,
            chapterCount: entry.chapterCount,
            sessions: 1,
          });
        }
      }
      totalCompletedSessions += completedSessions;
      totalTrackedCompletionSessions += completionTrackedSessions;
      const chapterHistogram = [...histMap.values()].sort(
        (a, b) => a.chapterCount - b.chapterCount || a.chapterIndex - b.chapterIndex
      );
      return {
        artworkId: acc.artworkId,
        slug: acc.slug,
        title: acc.title,
        views: acc.views,
        uniqueSessions: allSessions.size,
        medianDwellMs: sortedDwells.length > 0 ? percentile(sortedDwells, 0.5) : null,
        dwellCount: sortedDwells.length,
        chapterCount: acc.maxChapterCount,
        completedSessions,
        completionTrackedSessions,
        completionRate:
          completionTrackedSessions > 0
            ? completedSessions / completionTrackedSessions
            : null,
        chapterHistogram,
      };
    })
    .sort((a, b) => b.views - a.views || a.title.localeCompare(b.title));

  const sortedGlobalDwells = [...globalDwells].sort((a, b) => a - b);
  const kpis = {
    ...baseKpis,
    storyCompletionRate:
      totalTrackedCompletionSessions > 0
        ? totalCompletedSessions / totalTrackedCompletionSessions
        : null,
    storyCompletedSessions: totalCompletedSessions,
    storyCompletionTrackedSessions: totalTrackedCompletionSessions,
    medianDwellMs:
      sortedGlobalDwells.length > 0 ? percentile(sortedGlobalDwells, 0.5) : null,
    dwellCount: sortedGlobalDwells.length,
  };

  // ---- 2. Wrong-match report ----
  const wrongMap = new Map<
    string,
    {
      artworkId: string;
      slug: string;
      title: string;
      confirms: number;
      corrections: number;
      notThisPiece: number;
    }
  >();
  const ensureWrong = (id: string) => {
    const existing = wrongMap.get(id);
    if (existing) return existing;
    const art = titleById.get(id);
    if (!art) return null;
    const created = {
      artworkId: id,
      slug: art.slug,
      title: art.title,
      confirms: 0,
      corrections: 0,
      notThisPiece: 0,
    };
    wrongMap.set(id, created);
    return created;
  };

  const scanMatchedById = new Map<number, string | null>();
  for (const s of data.scans) {
    scanMatchedById.set(s.id, s.matched_artwork_id);
  }
  const correctionEvents: Array<{ row: EventRow; artworkId: string | null }> = [];
  const missingScanIds = new Set<number>();

  const retryByMethodMap = new Map<string, number>();
  let retryTotal = 0;

  for (const { row: e, props, artworkId: evArtworkId } of parsedEvents) {
    if (e.event_type === "scan_retry") {
      retryTotal += 1;
      const method =
        typeof props.method === "string" && props.method
          ? props.method
          : "unknown";
      retryByMethodMap.set(method, (retryByMethodMap.get(method) ?? 0) + 1);
      continue;
    }
    if (e.event_type === "scan_confirmed" && evArtworkId) {
      if (artworkId === null || evArtworkId === artworkId) {
        const acc = ensureWrong(evArtworkId);
        if (acc) acc.confirms += 1;
      }
      if (props.corrected === true || (typeof props.rank === "number" && props.rank > 1)) {
        if (artworkId === null || evArtworkId === artworkId) {
          const acc = ensureWrong(evArtworkId);
          if (acc) acc.corrections += 1;
        }
        correctionEvents.push({ row: e, artworkId: evArtworkId });
        if (e.scan_id !== null && !scanMatchedById.has(e.scan_id)) {
          missingScanIds.add(e.scan_id);
        }
      }
    } else if (e.event_type === "not_this_piece" && evArtworkId) {
      if (artworkId === null || evArtworkId === artworkId) {
        const acc = ensureWrong(evArtworkId);
        if (acc) acc.notThisPiece += 1;
      }
    }
  }

  if (missingScanIds.size > 0) {
    const ids = [...missingScanIds];
    const placeholders = ids.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT id, matched_artwork_id FROM scan_logs WHERE id IN (${placeholders})`
      )
      .all(...ids) as Array<{ id: number; matched_artwork_id: string | null }>;
    for (const r of rows) scanMatchedById.set(r.id, r.matched_artwork_id);
  }

  const pairMap = new Map<string, { matchedId: string; confirmedId: string; count: number }>();
  for (const { row: e, artworkId: confirmedId } of correctionEvents) {
    if (!confirmedId || e.scan_id === null) continue;
    const matchedId = scanMatchedById.get(e.scan_id) ?? null;
    if (!matchedId || matchedId === confirmedId) continue;
    if (!titleById.has(matchedId) || !titleById.has(confirmedId)) continue;
    if (artworkId !== null && matchedId !== artworkId && confirmedId !== artworkId) {
      continue;
    }
    const key = `${matchedId}::${confirmedId}`;
    const existing = pairMap.get(key);
    if (existing) existing.count += 1;
    else pairMap.set(key, { matchedId, confirmedId, count: 1 });
  }

  const wrongMatchByArtwork = [...wrongMap.values()]
    .filter((a) => a.notThisPiece > 0 || a.corrections > 0)
    .map((a) => {
      const denom = a.confirms + a.notThisPiece;
      return {
        ...a,
        notThisPieceRate: denom > 0 ? a.notThisPiece / denom : 0,
      };
    })
    .sort(
      (a, b) =>
        b.notThisPiece + b.corrections - (a.notThisPiece + a.corrections) ||
        a.title.localeCompare(b.title)
    );

  const confusionPairs = [...pairMap.values()]
    .map((p) => {
      const matched = titleById.get(p.matchedId)!;
      const confirmed = titleById.get(p.confirmedId)!;
      return {
        matchedArtworkId: matched.id,
        matchedSlug: matched.slug,
        matchedTitle: matched.title,
        confirmedArtworkId: confirmed.id,
        confirmedSlug: confirmed.slug,
        confirmedTitle: confirmed.title,
        count: p.count,
      };
    })
    .sort(
      (a, b) =>
        b.count - a.count ||
        a.matchedTitle.localeCompare(b.matchedTitle) ||
        a.confirmedTitle.localeCompare(b.confirmedTitle)
    )
    .slice(0, 10);

  const globalScanCount = globalProcessedScans.length;
  const wrongMatch = {
    byArtwork: wrongMatchByArtwork,
    confusionPairs,
    retries: {
      total: retryTotal,
      ratePerScan: globalScanCount > 0 ? retryTotal / globalScanCount : 0,
      byMethod: [...retryByMethodMap.entries()]
        .map(([method, count]) => ({
          method,
          count,
          ratePerScan: globalScanCount > 0 ? count / globalScanCount : 0,
        }))
        .sort((a, b) => b.count - a.count || a.method.localeCompare(b.method)),
    },
  };

  // ---- 3. Capture friction & device breakdown ----
  const sessionDevice = new Map<string, DeviceClass>();
  for (const { row: e, props } of parsedEvents) {
    if (!e.session_id || sessionDevice.has(e.session_id)) continue;
    const d = deviceOf(props);
    if (d) sessionDevice.set(e.session_id, d);
  }

  const cameraErrorByReason = new Map<
    string,
    { reason: string; count: number; byDevice: Record<DeviceClass, number> }
  >();
  let cameraErrorTotal = 0;

  const uploadByDevice: Record<
    DeviceClass,
    { count: number; forcedCount: number; scans: number }
  > = {
    ios: { count: 0, forcedCount: 0, scans: 0 },
    android: { count: 0, forcedCount: 0, scans: 0 },
    other: { count: 0, forcedCount: 0, scans: 0 },
  };
  let uploadTotal = 0;
  let uploadForcedTotal = 0;

  for (const { row: e, props } of parsedEvents) {
    const dev: DeviceClass =
      deviceOf(props) ??
      (e.session_id ? (sessionDevice.get(e.session_id) ?? "other") : "other");

    if (e.event_type === "camera_error") {
      cameraErrorTotal += 1;
      const reason =
        typeof props.reason === "string" && props.reason
          ? props.reason
          : "unknown";
      let entry = cameraErrorByReason.get(reason);
      if (!entry) {
        entry = { reason, count: 0, byDevice: emptyDeviceCounts() };
        cameraErrorByReason.set(reason, entry);
      }
      entry.count += 1;
      entry.byDevice[dev] += 1;
    } else if (e.event_type === "upload_fallback") {
      uploadTotal += 1;
      const forced = props.fallback === true;
      if (forced) uploadForcedTotal += 1;
      uploadByDevice[dev].count += 1;
      if (forced) uploadByDevice[dev].forcedCount += 1;
    }
  }

  for (const s of globalProcessedScans) {
    if (!s.session_id) continue;
    const dev = sessionDevice.get(s.session_id);
    if (dev) uploadByDevice[dev].scans += 1;
  }

  const scopedSessions =
    artworkId === null
      ? (() => {
          const all = new Set<string>();
          for (const e of data.events) if (e.session_id) all.add(e.session_id);
          for (const s of data.scans) if (s.session_id) all.add(s.session_id);
          return all;
        })()
      : artSessions!;
  const deviceSessionCounts: Record<DeviceClass | "unknown", number> = {
    ios: 0,
    android: 0,
    other: 0,
    unknown: 0,
  };
  for (const sid of scopedSessions) {
    const dev = sessionDevice.get(sid) ?? "unknown";
    deviceSessionCounts[dev] += 1;
  }
  const devices = (["ios", "android", "other", "unknown"] as const)
    .filter((d) => d !== "unknown" || deviceSessionCounts.unknown > 0)
    .map((device) => ({
      device,
      sessions: deviceSessionCounts[device],
      share:
        scopedSessions.size > 0
          ? deviceSessionCounts[device] / scopedSessions.size
          : 0,
    }))
    .sort((a, b) => b.sessions - a.sessions);

  const captureFriction = {
    totalProcessedScans: globalScanCount,
    cameraErrors: {
      total: cameraErrorTotal,
      byReason: [...cameraErrorByReason.values()].sort(
        (a, b) => b.count - a.count || a.reason.localeCompare(b.reason)
      ),
    },
    uploadFallback: {
      total: uploadTotal,
      forcedCount: uploadForcedTotal,
      ratePerScan: globalScanCount > 0 ? uploadTotal / globalScanCount : 0,
      forcedRatePerScan:
        globalScanCount > 0 ? uploadForcedTotal / globalScanCount : 0,
      byDevice: DEVICE_CLASSES.map((device) => {
        const d = uploadByDevice[device];
        return {
          device,
          count: d.count,
          forcedCount: d.forcedCount,
          scans: d.scans,
          ratePerScan: d.scans > 0 ? d.count / d.scans : 0,
        };
      }),
    },
    devices,
  };

  // ---- 4. Traffic sources (story_view grouped by source) ----
  const sourceMap = new Map<string, { count: number; sessions: Set<string> }>();
  for (const { row: e, props, artworkId: evArtworkId } of parsedEvents) {
    if (e.event_type !== "story_view") continue;
    if (artworkId !== null && evArtworkId !== artworkId) continue;
    const source =
      typeof props.source === "string" && props.source ? props.source : "unknown";
    let entry = sourceMap.get(source);
    if (!entry) {
      entry = { count: 0, sessions: new Set() };
      sourceMap.set(source, entry);
    }
    entry.count += 1;
    if (e.session_id) entry.sessions.add(e.session_id);
  }
  const trafficSources = [...sourceMap.entries()]
    .map(([source, { count, sessions }]) => ({
      source,
      count,
      sessions: sessions.size,
    }))
    .sort((a, b) => b.count - a.count || a.source.localeCompare(b.source));

  // ---- 5. Secondary features ----
  const secondaryArtMap = new Map<
    string,
    {
      artworkId: string;
      slug: string;
      title: string;
      timelapsePlays: number;
      shareClicks: number;
    }
  >();
  const ensureSecondary = (id: string) => {
    const existing = secondaryArtMap.get(id);
    if (existing) return existing;
    const art = titleById.get(id);
    if (!art) return null;
    const created = {
      artworkId: id,
      slug: art.slug,
      title: art.title,
      timelapsePlays: 0,
      shareClicks: 0,
    };
    secondaryArtMap.set(id, created);
    return created;
  };
  const galleryViewMap = new Map<
    string,
    { seriesSlug: string | null; count: number; sessions: Set<string> }
  >();
  const seriesFilterMap = new Map<
    string,
    { seriesSlug: string | null; count: number; sessions: Set<string> }
  >();
  const hostMap = new Map<string, { count: number; sessions: Set<string> }>();

  for (const { row: e, props, artworkId: evArtworkId } of parsedEvents) {
    if (e.event_type === "timelapse_play" || e.event_type === "share_click") {
      if (!evArtworkId) continue;
      if (artworkId !== null && evArtworkId !== artworkId) continue;
      const acc = ensureSecondary(evArtworkId);
      if (!acc) continue;
      if (e.event_type === "timelapse_play") acc.timelapsePlays += 1;
      else acc.shareClicks += 1;
    } else if (
      e.event_type === "gallery_view" ||
      e.event_type === "series_filter"
    ) {
      const seriesSlug =
        typeof props.seriesSlug === "string" && props.seriesSlug
          ? props.seriesSlug
          : null;
      const key = seriesSlug ?? "__all__";
      const target =
        e.event_type === "gallery_view" ? galleryViewMap : seriesFilterMap;
      let entry = target.get(key);
      if (!entry) {
        entry = { seriesSlug, count: 0, sessions: new Set() };
        target.set(key, entry);
      }
      entry.count += 1;
      if (e.session_id) entry.sessions.add(e.session_id);
    } else if (e.event_type === "external_link_click") {
      if (artworkId !== null && evArtworkId !== artworkId) continue;
      const host =
        typeof props.host === "string" && props.host
          ? props.host
          : "(unspecified)";
      let entry = hostMap.get(host);
      if (!entry) {
        entry = { count: 0, sessions: new Set() };
        hostMap.set(host, entry);
      }
      entry.count += 1;
      if (e.session_id) entry.sessions.add(e.session_id);
    }
  }

  const secondaryFeatures = {
    byArtwork: [...secondaryArtMap.values()].sort(
      (a, b) =>
        b.timelapsePlays + b.shareClicks - (a.timelapsePlays + a.shareClicks) ||
        a.title.localeCompare(b.title)
    ),
    galleryViews: [...galleryViewMap.values()]
      .map((g) => ({
        seriesSlug: g.seriesSlug,
        count: g.count,
        sessions: g.sessions.size,
      }))
      .sort(
        (a, b) =>
          b.count - a.count ||
          (a.seriesSlug ?? "").localeCompare(b.seriesSlug ?? "")
      ),
    seriesFilters: [...seriesFilterMap.values()]
      .map((g) => ({
        seriesSlug: g.seriesSlug,
        count: g.count,
        sessions: g.sessions.size,
      }))
      .sort(
        (a, b) =>
          b.count - a.count ||
          (a.seriesSlug ?? "").localeCompare(b.seriesSlug ?? "")
      ),
    externalLinksByHost: [...hostMap.entries()]
      .map(([host, { count, sessions }]) => ({
        host,
        count,
        sessions: sessions.size,
      }))
      .sort((a, b) => b.count - a.count || a.host.localeCompare(b.host)),
  };

  // ---- recent events feed ----
  const recentEvents = [...data.events]
    .filter((e) => artworkId === null || e.artwork_id === artworkId)
    .slice(-50)
    .reverse()
    .map((e) => ({
      createdAt: e.created_at,
      eventType: e.event_type,
      artworkTitle: e.artwork_id
        ? (titleById.get(e.artwork_id)?.title ?? null)
        : null,
      artworkSlug: e.artwork_id
        ? (titleById.get(e.artwork_id)?.slug ?? null)
        : null,
      sessionId: e.session_id ? e.session_id.slice(0, 8) : null,
      props: parseProps(e),
    }));

  return {
    range: {
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      bucketSeconds,
    },
    utcOffsetMinutes: getAnalyticsUtcOffsetMinutes(),
    artworkId,
    series,
    latencySeries,
    kpis,
    deltas,
    funnel,
    confidenceHistogram: histogram,
    outcomeCounts,
    confidenceCounts,
    topArtworks,
    storyEngagement,
    wrongMatch,
    captureFriction,
    trafficSources,
    secondaryFeatures,
    recentEvents,
  };
}

export type AdminAnalyticsResult = ReturnType<typeof getAdminAnalytics>;
