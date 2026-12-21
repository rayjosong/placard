import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import {
  createArtwork,
  getAdminStats,
  insertEvent,
  insertScanLog,
  openDatabase,
  type EventRow,
  type ScanLogRow,
} from "../src/db.js";
import { DevLocalEmbeddingProvider } from "../src/providers/devLocal.js";
import { DisabledTieBreakerProvider } from "../src/providers/openaiCompatTieBreaker.js";
import { VectorIndex } from "../src/vectorIndex.js";
import { createSyntheticArtwork, makeTempDir } from "./helpers.js";

const tempDirs: string[] = [];

function createTestContext() {
  const tmpDir = makeTempDir();
  tempDirs.push(tmpDir);
  const config = loadConfig(
    {
      DATA_DIR: tmpDir,
      ADMIN_PASSWORD: "test-password",
      SESSION_SECRET: "test-secret",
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
  return { config, db, app };
}

async function loginAdmin(
  app: ReturnType<typeof createApp>
): Promise<string> {
  const res = await app.request("/api/admin/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "test-password" }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0];
}

function events(db: ReturnType<typeof openDatabase>): EventRow[] {
  return db
    .prepare("SELECT * FROM events ORDER BY id ASC")
    .all() as EventRow[];
}

function scanLogs(db: ReturnType<typeof openDatabase>): ScanLogRow[] {
  return db
    .prepare("SELECT * FROM scan_logs ORDER BY id ASC")
    .all() as ScanLogRow[];
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("analytics instrumentation", () => {
  it("migration is idempotent and adds events + scan_logs columns", () => {
    const tmpDir = makeTempDir();
    tempDirs.push(tmpDir);
    const dbPath = `${tmpDir}/test.db`;
    const db = openDatabase(dbPath);
    db.close();
    // Reopening runs every migration again.
    const reopened = openDatabase(dbPath);
    const tables = reopened
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'"
      )
      .all();
    expect(tables).toHaveLength(1);
    const cols = (
      reopened.prepare("PRAGMA table_info(scan_logs)").all() as Array<{
        name: string;
      }>
    ).map((c) => c.name);
    for (const col of [
      "session_id",
      "confidence",
      "outcome",
      "embed_ms",
      "tiebreaker_ms",
      "center_crop_used",
      "candidates_json",
    ]) {
      expect(cols).toContain(col);
    }
    reopened.close();
  });

  it("insertScanLog returns id and stats count only processed scans", () => {
    const db = openDatabase(":memory:");
    createArtwork(db, { id: "art-1", slug: "piece", title: "Piece" });
    const scanId = insertScanLog(db, {
      matchedArtworkId: "art-1",
      top1Score: 0.9,
      top2Score: 0.5,
      usedTieBreaker: false,
      latencyMs: 100,
      provider: "dev-local",
      sessionId: "session-1234",
      confidence: "high",
      outcome: "matched",
      embedMs: 80,
      centerCropUsed: false,
      candidates: [
        { rank: 1, artworkId: "art-1", slug: "piece", score: 0.9 },
      ],
    });
    expect(scanId).toBeGreaterThan(0);
    insertScanLog(db, {
      matchedArtworkId: null,
      top1Score: null,
      top2Score: null,
      usedTieBreaker: false,
      latencyMs: 5,
      provider: "dev-local",
      outcome: "rate_limited",
    });
    const stats = getAdminStats(db, "dev-local", "disabled");
    expect(stats.totalScanRequests).toBe(1);
    expect(stats.avgLatencyMs).toBe(100);
    const row = scanLogs(db)[0];
    expect(row.session_id).toBe("session-1234");
    expect(JSON.parse(row.candidates_json!)).toHaveLength(1);
    db.close();
  });

  it("POST /api/events validates types, sessions, props and artwork ids", async () => {
    const { app, db } = createTestContext();
    createArtwork(db, { id: "art-1", slug: "piece", title: "Piece" });

    const res = await app.request("/api/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        events: [
          {
            eventType: "story_view",
            sessionId: "session-1234",
            artworkId: "art-1",
            props: { source: "scan", slug: "piece", story: "secret text" },
          },
          { eventType: "not_a_real_event", sessionId: "session-1234" },
          // Server-recorded types are rejected from clients.
          { eventType: "scan_confirmed", sessionId: "session-1234" },
          {
            eventType: "page_view",
            sessionId: "bad session!",
            artworkId: "missing-artwork",
            props: { route: "home", nested: { nope: true } },
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, stored: 2 });

    const rows = events(db);
    expect(rows.map((r) => r.event_type)).toEqual(["story_view", "page_view"]);
    expect(rows[0].artwork_id).toBe("art-1");
    expect(JSON.parse(rows[0].props_json!)).toEqual({
      source: "scan",
      slug: "piece",
    });
    expect(rows[1].session_id).toBeNull();
    expect(rows[1].artwork_id).toBeNull();

    const malformed = await app.request("/api/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });
    expect(malformed.status).toBe(200);
    expect(await malformed.json()).toEqual({ ok: true, stored: 0 });
    db.close();
  });

  it("scan failure, confirm rank and session join are recorded", async () => {
    const { app, db } = createTestContext();
    createArtwork(db, { id: "art-1", slug: "piece", title: "Piece" });

    // Missing image: failure outcome logged, still a normal 400.
    const form = new FormData();
    const failRes = await app.request("/api/scan", {
      method: "POST",
      headers: { "x-session-id": "session-1234" },
      body: form,
    });
    expect(failRes.status).toBe(400);
    expect(scanLogs(db)).toHaveLength(1);
    expect(scanLogs(db)[0].outcome).toBe("missing_image");
    expect(scanLogs(db)[0].session_id).toBe("session-1234");

    const scanId = insertScanLog(db, {
      matchedArtworkId: "art-1",
      top1Score: 0.7,
      top2Score: 0.68,
      usedTieBreaker: false,
      latencyMs: 120,
      provider: "dev-local",
      sessionId: "session-1234",
      confidence: "medium",
      outcome: "matched",
    });
    const confirmRes = await app.request(
      "/api/artworks/art-1/confirm-scan",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scanId, rank: 2, sessionId: "session-1234" }),
      }
    );
    expect(confirmRes.status).toBe(200);
    const confirmed = events(db).find(
      (e) => e.event_type === "scan_confirmed"
    );
    expect(confirmed?.scan_id).toBe(scanId);
    expect(confirmed?.artwork_id).toBe("art-1");
    expect(JSON.parse(confirmed!.props_json!)).toEqual({
      rank: 2,
      corrected: true,
    });

    // Original no-body confirm still works.
    const legacyRes = await app.request(
      "/api/artworks/art-1/confirm-scan",
      { method: "POST" }
    );
    expect(legacyRes.status).toBe(200);
    db.close();
  });

  it("successful scan returns scanId and records candidates", async () => {
    const { app, db } = createTestContext();
    const cookie = await loginAdmin(app);
    const sunsetBuf = await createSyntheticArtwork("sunset");
    const form = new FormData();
    form.append("title", "Golden Sunset");
    form.append("story", "A story.");
    form.append(
      "images",
      new File([sunsetBuf], "sunset.png", { type: "image/png" })
    );
    const created = await app.request("/api/admin/artworks", {
      method: "POST",
      headers: { Cookie: cookie },
      body: form,
    });
    expect(created.status).toBe(201);

    const scanForm = new FormData();
    scanForm.append(
      "image",
      new File([sunsetBuf], "scan.png", { type: "image/png" })
    );
    const scanRes = await app.request("/api/scan", {
      method: "POST",
      headers: { "x-session-id": "session-1234" },
      body: scanForm,
    });
    expect(scanRes.status).toBe(200);
    const scanJson = (await scanRes.json()) as {
      scanId: number | null;
      matches: unknown[];
    };
    expect(scanJson.scanId).toBeGreaterThan(0);
    const log = scanLogs(db).find((l) => l.id === scanJson.scanId);
    expect(log?.outcome).toBe("matched");
    expect(log?.session_id).toBe("session-1234");
    expect(log?.confidence).toBeTruthy();
    expect(JSON.parse(log!.candidates_json!)).toHaveLength(
      scanJson.matches.length
    );
    expect(
      events(db).some(
        (e) => e.event_type === "scan_result" && e.scan_id === scanJson.scanId
      )
    ).toBe(true);
    db.close();
  });

  it("admin activity is excluded from events, scans and counters", async () => {
    const { app, db } = createTestContext();
    createArtwork(db, { id: "art-1", slug: "piece", title: "Piece" });
    const cookie = await loginAdmin(app);

    const eventRes = await app.request("/api/events", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        events: [{ eventType: "page_view", sessionId: "session-1234" }],
      }),
    });
    expect(await eventRes.json()).toEqual({ ok: true, stored: 0 });

    const scanRes = await app.request("/api/scan", {
      method: "POST",
      headers: { Cookie: cookie },
      body: new FormData(),
    });
    expect(scanRes.status).toBe(400);
    expect(scanLogs(db)).toHaveLength(0);

    const viewRes = await app.request("/api/artworks/piece", {
      headers: { Cookie: cookie },
    });
    const viewJson = (await viewRes.json()) as {
      artwork: { viewCount: number };
    };
    expect(viewJson.artwork.viewCount).toBe(0);

    const confirmRes = await app.request(
      "/api/artworks/art-1/confirm-scan",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ rank: 1 }),
      }
    );
    expect(await confirmRes.json()).toEqual({ ok: true, scanCount: 0 });
    expect(events(db)).toHaveLength(0);
    db.close();
  });

  it("insertEvent stores props and nulls", () => {
    const db = openDatabase(":memory:");
    const id = insertEvent(db, {
      sessionId: "session-1234",
      eventType: "page_view",
      props: { route: "home" },
    });
    expect(id).toBeGreaterThan(0);
    expect(events(db)[0].props_json).toBe('{"route":"home"}');
    db.close();
  });
});
