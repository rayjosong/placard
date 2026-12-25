/**
 * Seed a realistic synthetic booth day for the analytics dashboard.
 *
 * Usage:
 *   npm run seed-analytics -- --data-dir ./data-seed-analytics
 *   npm run seed-analytics -- --data-dir ./data-seed-analytics --date 2026-12-19 --sessions 300
 *
 * Then run the server against that data dir:
 *   DATA_DIR=./data-seed-analytics npm start
 *
 * Safety: refuses NODE_ENV=production, refuses data dirs whose name does not
 * look like seed/demo/test (override with --allow-non-seed-dir), and refuses
 * to add to a DB that already has events (override with --append).
 */
import fs from "node:fs";
import path from "node:path";
import {
  createArtwork,
  getArtworkBySlug,
  insertEvent,
  insertScanLog,
  openDatabase,
} from "../server/src/db.js";

interface Options {
  dataDir: string;
  date: string;
  utcOffsetMinutes: number;
  sessions: number;
  append: boolean;
  allowNonSeedDir: boolean;
}

function getUtcOffsetMinutes(): number {
  const raw = process.env.ANALYTICS_UTC_OFFSET_MINUTES;
  if (raw === undefined || raw.trim() === "") return 0;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < -720 || parsed > 840) {
    throw new Error(
      `ANALYTICS_UTC_OFFSET_MINUTES must be an integer between -720 and 840 (got ${raw})`
    );
  }
  return parsed;
}

function parseArgs(argv: string[]): Options {
  const utcOffsetMinutes = getUtcOffsetMinutes();
  const opts: Options = {
    dataDir: "./data-seed-analytics",
    date: new Date(Date.now() + utcOffsetMinutes * 60_000)
      .toISOString()
      .slice(0, 10),
    utcOffsetMinutes,
    sessions: 300,
    append: false,
    allowNonSeedDir: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--data-dir") opts.dataDir = argv[++i];
    else if (arg === "--date") opts.date = argv[++i];
    else if (arg === "--sessions") opts.sessions = Number(argv[++i]);
    else if (arg === "--append") opts.append = true;
    else if (arg === "--allow-non-seed-dir") opts.allowNonSeedDir = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: seed-analytics [--data-dir DIR] [--date YYYY-MM-DD] [--sessions N] [--append] [--allow-non-seed-dir]"
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) {
    throw new Error(
      `--date must be YYYY-MM-DD (UTC offset ${opts.utcOffsetMinutes}m)`
    );
  }
  if (!Number.isFinite(opts.sessions) || opts.sessions < 1 || opts.sessions > 10000) {
    throw new Error("--sessions must be between 1 and 10000");
  }
  return opts;
}

// Deterministic RNG so demo data is reproducible.
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ARTWORKS = [
  { slug: "seed-drifting-above", title: "Drifting Above", weight: 22 },
  { slug: "seed-harbour-light", title: "Harbour Light", weight: 18 },
  { slug: "seed-midnight-sun", title: "Midnight Sun", weight: 15 },
  { slug: "seed-paper-garden", title: "Paper Garden", weight: 12 },
  { slug: "seed-rainy-platform", title: "Rainy Platform", weight: 11 },
  { slug: "seed-sunday-market", title: "Sunday Market", weight: 9 },
  { slug: "seed-quiet-river", title: "Quiet River", weight: 7 },
  { slug: "seed-last-train", title: "Last Train Home", weight: 6 },
];

function main() {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Refusing to seed analytics with NODE_ENV=production");
  }
  const opts = parseArgs(process.argv.slice(2));
  const dataDir = path.resolve(opts.dataDir);
  const base = path.basename(dataDir).toLowerCase();
  if (
    !opts.allowNonSeedDir &&
    !/(seed|demo|test|sample)/.test(base)
  ) {
    throw new Error(
      `Refusing to seed ${dataDir}: directory name must contain seed/demo/test/sample, or pass --allow-non-seed-dir`
    );
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "app.db");
  const db = openDatabase(dbPath);

  const existingEvents = (
    db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }
  ).n;
  if (existingEvents > 0 && !opts.append) {
    db.close();
    throw new Error(
      `${dbPath} already has ${existingEvents} events; pass --append to add more, or use a fresh data dir`
    );
  }

  const artworks = ARTWORKS.map((spec) => {
    const existing = getArtworkBySlug(db, spec.slug);
    const row =
      existing ??
      createArtwork(db, {
        id: spec.slug,
        slug: spec.slug,
        title: spec.title,
        story: `Seed story for ${spec.title}.`,
        externalUrl: "https://example.com/shop",
      });
    return { ...spec, id: row.id };
  });
  const totalWeight = artworks.reduce((sum, a) => sum + a.weight, 0);

  const rand = mulberry32(20261219);
  const pickArtwork = () => {
    let roll = rand() * totalWeight;
    for (const a of artworks) {
      roll -= a.weight;
      if (roll <= 0) return a;
    }
    return artworks[artworks.length - 1];
  };
  // Peak-weighted booth hours, 10:00-20:00 local time (ANALYTICS_UTC_OFFSET_MINUTES).
  const hourWeights = [4, 7, 11, 15, 17, 15, 12, 9, 6, 4];
  const pickTimeMs = (dayStartUtcMs: number) => {
    let roll = rand() * hourWeights.reduce((a, b) => a + b, 0);
    let hour = 10;
    for (let i = 0; i < hourWeights.length; i += 1) {
      roll -= hourWeights[i];
      if (roll <= 0) {
        hour = 10 + i;
        break;
      }
    }
    return (
      dayStartUtcMs +
      hour * 3600000 +
      Math.floor(rand() * 3600000)
    );
  };

  const [year, month, day] = opts.date.split("-").map(Number);
  const dayStartUtcMs =
    Date.UTC(year, month - 1, day, 0, 0, 0) - opts.utcOffsetMinutes * 60_000;
  const seriesSlugs = ["coastal-light", "night-transit", "paper-studies"];
  const chapterIds = ["cover", "timelapse", "reference", "story", "outro"];
  const cameraReasons = ["permission", "not_found", "in_use", "timeout", "unsupported"];
  const externalHosts = ["shop.example.com", "instagram.com", "example.com"];
  const pickDevice = () => {
    const r = rand();
    if (r < 0.52) return "ios";
    if (r < 0.86) return "android";
    return "other";
  };
  const totals = {
    sessions: opts.sessions,
    pageViews: 0,
    scans: 0,
    errors: 0,
    confirms: 0,
    corrections: 0,
    notThisPiece: 0,
    retries: 0,
    cameraErrors: 0,
    uploadFallbacks: 0,
    storyViews: 0,
    timelapsePlays: 0,
    shares: 0,
    seriesFilters: 0,
    externalClicks: 0,
  };

  const seedAll = db.transaction(() => {
    for (let i = 0; i < opts.sessions; i += 1) {
      const sessionId = `seed-session-${String(i + 1).padStart(4, "0")}`;
      const device = pickDevice();
      let t = pickTimeMs(dayStartUtcMs);
      const at = (offsetSec: number) => new Date(t + offsetSec * 1000).toISOString();

      insertEvent(db, {
        sessionId,
        eventType: "page_view",
        props: { device, route: "/" },
        createdAt: at(0),
      });
      totals.pageViews += 1;

      const hadCameraError = rand() < 0.08;
      if (hadCameraError) {
        const reason = cameraReasons[Math.floor(rand() * cameraReasons.length)];
        insertEvent(db, {
          sessionId,
          eventType: "camera_error",
          props: { device, reason },
          createdAt: at(3),
        });
        totals.cameraErrors += 1;
      }

      // ~78% of visitors scan at least once; some scan a second piece.
      const scanAttempts = rand() < 0.78 ? (rand() < 0.3 ? 2 : 1) : 0;
      for (let attempt = 0; attempt < scanAttempts; attempt += 1) {
        t += 20000 + Math.floor(rand() * 90000);
        if (hadCameraError || rand() < 0.1) {
          insertEvent(db, {
            sessionId,
            eventType: "upload_fallback",
            props: { device, fallback: hadCameraError },
            createdAt: at(-1),
          });
          totals.uploadFallbacks += 1;
        }
        const artwork = pickArtwork();
        const roll = rand();
        if (roll < 0.04) {
          const outcome = roll < 0.02 ? "invalid_image" : "rate_limited";
          const scanId = insertScanLog(db, {
            matchedArtworkId: null,
            top1Score: null,
            top2Score: null,
            usedTieBreaker: false,
            latencyMs: 40 + rand() * 120,
            provider: "seed",
            sessionId,
            outcome,
            createdAt: at(0),
          });
          insertEvent(db, {
            sessionId,
            eventType: "scan_result",
            scanId,
            props: { outcome },
            createdAt: at(0),
          });
          if (rand() < 0.6) {
            insertEvent(db, {
              sessionId,
              eventType: "scan_retry",
              props: { device, method: "retry_photo" },
              createdAt: at(4),
            });
            totals.retries += 1;
          }
          totals.errors += 1;
          continue;
        }
        const noMatch = roll < 0.09;
        const top1 = noMatch ? 0.32 + rand() * 0.25 : 0.62 + rand() * 0.36;
        const top2 = Math.max(0.05, top1 - (0.02 + rand() * 0.3));
        const margin = top1 - top2;
        const usedTieBreaker = margin < 0.06 || top1 < 0.65 ? rand() < 0.8 : false;
        const embedMs = 220 + rand() * 700 + (rand() < 0.05 ? 1600 : 0);
        const tieBreakerMs = usedTieBreaker ? 500 + rand() * 1400 : null;
        const latencyMs = embedMs + (tieBreakerMs ?? 0) + 30 + rand() * 80;
        const confidence = top1 >= 0.8 && margin >= 0.06 ? "high" : top1 >= 0.6 ? "medium" : "low";
        const outcome = noMatch ? "no_match" : "matched";
        const runnerUp = pickArtwork();
        const scanId = insertScanLog(db, {
          matchedArtworkId: artwork.id,
          top1Score: top1,
          top2Score: top2,
          usedTieBreaker,
          latencyMs,
          provider: "seed",
          sessionId,
          confidence,
          outcome,
          embedMs,
          tieBreakerMs,
          centerCropUsed: rand() < 0.18,
          candidates: [
            { rank: 1, artworkId: artwork.id, slug: artwork.slug, score: top1 },
            { rank: 2, artworkId: runnerUp.id, slug: runnerUp.slug, score: top2 },
          ],
          createdAt: at(0),
        });
        insertEvent(db, {
          sessionId,
          eventType: "scan_result",
          artworkId: artwork.id,
          scanId,
          props: { outcome, confidence, candidateCount: 2, latencyMs: Math.round(latencyMs) },
          createdAt: at(0),
        });
        totals.scans += 1;

        const confirmProb = noMatch ? 0.25 : confidence === "high" ? 0.92 : 0.78;
        if (rand() >= confirmProb) {
          if (rand() < 0.55) {
            const method = rand() < 0.75 ? "scan_again" : "retry_photo";
            insertEvent(db, {
              sessionId,
              eventType: "scan_retry",
              props: { device, method },
              createdAt: at(6),
            });
            totals.retries += 1;
          }
          continue;
        }
        // ~12% of confirms correct the top pick to rank 2 (often after "not this piece").
        const corrected = runnerUp.id !== artwork.id && rand() < 0.12;
        if (corrected || rand() < 0.05) {
          insertEvent(db, {
            sessionId,
            eventType: "not_this_piece",
            artworkId: artwork.id,
            scanId,
            props: { device, slug: artwork.slug, candidateCount: 2 },
            createdAt: at(3),
          });
          totals.notThisPiece += 1;
        }
        const confirmed = corrected ? runnerUp : artwork;
        const rank = corrected ? 2 : 1;
        insertEvent(db, {
          sessionId,
          eventType: "scan_confirmed",
          artworkId: confirmed.id,
          scanId,
          props: { rank, corrected },
          createdAt: at(5),
        });
        db.prepare("UPDATE artworks SET scan_count = scan_count + 1 WHERE id = ?").run(confirmed.id);
        totals.confirms += 1;
        if (corrected) totals.corrections += 1;

        insertEvent(db, {
          sessionId,
          eventType: "story_view",
          artworkId: confirmed.id,
          scanId,
          props: { device, source: "scan", slug: confirmed.slug },
          createdAt: at(7),
        });
        db.prepare("UPDATE artworks SET view_count = view_count + 1 WHERE id = ?").run(confirmed.id);
        totals.storyViews += 1;

        // 0-based chapterIndex; StoryPage only emits story_chapter_reached for index >= 1.
        const chapterCount = chapterIds.length;
        const deepestIndex = Math.floor(rand() * chapterCount);
        for (let idx = 1; idx <= deepestIndex; idx += 1) {
          insertEvent(db, {
            sessionId,
            eventType: "story_chapter_reached",
            artworkId: confirmed.id,
            scanId,
            props: {
              device,
              slug: confirmed.slug,
              chapter: chapterIds[idx],
              chapterIndex: idx,
              chapterCount,
            },
            createdAt: at(7 + idx * 9),
          });
        }
        insertEvent(db, {
          sessionId,
          eventType: "story_dwell",
          artworkId: confirmed.id,
          scanId,
          props: {
            device,
            source: "scan",
            slug: confirmed.slug,
            dwellMs: 8000 + Math.floor(rand() * 70000),
            chapterIndex: deepestIndex,
          },
          createdAt: at(45),
        });
        if (deepestIndex >= 1 && rand() < 0.25) {
          insertEvent(db, {
            sessionId,
            eventType: "timelapse_play",
            artworkId: confirmed.id,
            scanId,
            props: { device, slug: confirmed.slug },
            createdAt: at(22),
          });
          totals.timelapsePlays += 1;
        }
        if (rand() < 0.14) {
          const host = externalHosts[Math.floor(rand() * externalHosts.length)];
          insertEvent(db, {
            sessionId,
            eventType: "external_link_click",
            artworkId: confirmed.id,
            props: { device, source: "story", slug: confirmed.slug, host },
            createdAt: at(50),
          });
          totals.externalClicks += 1;
        }
        if (rand() < 0.08) {
          insertEvent(db, {
            sessionId,
            eventType: "share_click",
            artworkId: confirmed.id,
            props: { device, slug: confirmed.slug },
            createdAt: at(52),
          });
          totals.shares += 1;
        }
      }

      // Some visitors browse the gallery instead of / as well as scanning.
      if (rand() < 0.28) {
        const initialSeries =
          rand() < 0.4 ? seriesSlugs[Math.floor(rand() * seriesSlugs.length)] : null;
        insertEvent(db, {
          sessionId,
          eventType: "gallery_view",
          props: { device, seriesSlug: initialSeries },
          createdAt: at(120),
        });
        if (rand() < 0.5) {
          const nextSeries =
            rand() < 0.85 ? seriesSlugs[Math.floor(rand() * seriesSlugs.length)] : null;
          insertEvent(db, {
            sessionId,
            eventType: "series_filter",
            props: { device, seriesSlug: nextSeries },
            createdAt: at(132),
          });
          totals.seriesFilters += 1;
        }
        if (rand() < 0.45) {
          const artwork = pickArtwork();
          const source = rand() < 0.8 ? "gallery" : "direct";
          insertEvent(db, {
            sessionId,
            eventType: "story_view",
            artworkId: source === "gallery" ? artwork.id : null,
            props: { device, source, slug: artwork.slug },
            createdAt: at(150),
          });
          db.prepare("UPDATE artworks SET view_count = view_count + 1 WHERE id = ?").run(artwork.id);
          totals.storyViews += 1;
          insertEvent(db, {
            sessionId,
            eventType: "story_dwell",
            artworkId: source === "gallery" ? artwork.id : null,
            props: {
              device,
              source,
              slug: artwork.slug,
              dwellMs: 5000 + Math.floor(rand() * 45000),
              chapterIndex: 0,
            },
            createdAt: at(180),
          });
        }
      }
      if (rand() < 0.05) {
        insertEvent(db, {
          sessionId,
          eventType: "external_link_click",
          props: { device, source: "about", host: "instagram.com" },
          createdAt: at(190),
        });
        totals.externalClicks += 1;
      }
    }
  });
  seedAll();
  db.close();
  console.log(
    JSON.stringify(
      {
        dataDir,
        dbPath,
        date: opts.date,
        utcOffsetMinutes: opts.utcOffsetMinutes,
        ...totals,
      },
      null,
      2
    )
  );
}

main();
