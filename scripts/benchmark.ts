import fs from "node:fs/promises";
import path from "node:path";

interface CliOptions {
  url: string;
  queriesDir: string;
  concurrency: number;
  minTop1?: number;
  help: boolean;
}

interface HealthInfo {
  provider: string;
  tieBreaker: string;
  indexedImages: number | null;
  staleEmbeddings: number | null;
}

interface QueryItem {
  expectedSlug: string;
  filePath: string;
  relPath: string;
  mimeType: string;
}

interface MatchCandidate {
  artworkId?: string;
  slug: string;
  title?: string;
  score: number;
}

interface QueryResult {
  item: QueryItem;
  ok: boolean;
  error?: string;
  latencyMs: number;
  usedTieBreaker: boolean;
  matches: MatchCandidate[];
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

interface ProviderPricing {
  label: string;
  embedPerScanUsd: number;
}

const PROVIDER_PRICING: Array<{ match: RegExp; pricing: ProviderPricing }> = [
  {
    match: /dev-local|local/i,
    pricing: { label: "dev-local (free)", embedPerScanUsd: 0 },
  },
  {
    match: /qwen/i,
    pricing: { label: "qwen3-vl (~$0.105/1k scans)", embedPerScanUsd: 0.000105 },
  },
  {
    match: /jina/i,
    pricing: { label: "jina-clip-v2 (~$0.20/1k scans)", embedPerScanUsd: 0.0002 },
  },
  {
    match: /doubao/i,
    pricing: { label: "doubao-vision (~$0.15/1k scans)", embedPerScanUsd: 0.00015 },
  },
];

// ~4 small images (~1.2k input tokens) + 40 output tokens on Qwen-VL-Flash / GLM-4.6V-Flash
const TIEBREAKER_COST_PER_CALL_USD = 0.00025;

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    url: "http://127.0.0.1:3000",
    queriesDir: path.resolve("bench-queries"),
    concurrency: 1,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--url" && argv[i + 1]) {
      opts.url = argv[++i].replace(/\/+$/, "");
    } else if (arg.startsWith("--url=")) {
      opts.url = arg.slice("--url=".length).replace(/\/+$/, "");
    } else if (arg === "--queries" && argv[i + 1]) {
      opts.queriesDir = path.resolve(argv[++i]);
    } else if (arg.startsWith("--queries=")) {
      opts.queriesDir = path.resolve(arg.slice("--queries=".length));
    } else if (arg === "--concurrency" && argv[i + 1]) {
      opts.concurrency = parsePositiveInt(argv[++i], "--concurrency");
    } else if (arg.startsWith("--concurrency=")) {
      opts.concurrency = parsePositiveInt(arg.slice("--concurrency=".length), "--concurrency");
    } else if (arg === "--min-top1" && argv[i + 1]) {
      opts.minTop1 = parsePercent(argv[++i], "--min-top1");
    } else if (arg.startsWith("--min-top1=")) {
      opts.minTop1 = parsePercent(arg.slice("--min-top1=".length), "--min-top1");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function parsePositiveInt(raw: string, flag: string): number {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return n;
}

function parsePercent(raw: string, flag: string): number {
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    throw new Error(`${flag} must be between 0 and 100`);
  }
  return n;
}

function printHelp(): void {
  console.log(`Usage: npm run benchmark -- [options]

Benchmarks accuracy, latency, score margins, tie-breaker rate, and projected
12-hour booth API cost against a running Art Booth server.

Options:
  --url <url>            Server base URL (default: http://127.0.0.1:3000)
  --queries <dir>        Query directory of <slug>/*.jpg (default: ./bench-queries)
  --concurrency <n>      Concurrent /api/scan requests (default: 1)
  --min-top1 <pct>       Exit non-zero if Top-1 accuracy % is below <pct>
  -h, --help             Show this help message
`);
}

async function fetchHealth(baseUrl: string): Promise<HealthInfo> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/api/health`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not reach ${baseUrl}/api/health (${msg}). Is the server running? Try: npm run dev:server`,
    );
  }

  if (!res.ok) {
    throw new Error(`GET ${baseUrl}/api/health returned HTTP ${res.status}`);
  }

  const data = (await res.json()) as Record<string, unknown>;
  const provider = asString(
    data.embeddingProvider ?? data.provider ?? (data.embedding as Record<string, unknown> | undefined)?.provider,
    "unknown",
  );
  const tieBreaker = asString(
    data.tieBreakerProvider ?? data.tieBreaker ?? data.tiebreakerProvider ?? data.tiebreaker,
    "disabled",
  );
  const indexedImages = asNullableNumber(
    data.indexedImageCount ??
      data.indexedImages ??
      data.indexedCount ??
      data.imageCount ??
      data.totalIndexed,
  );
  const staleEmbeddings = asNullableNumber(
    data.staleImageCount ??
      data.staleEmbeddings ??
      data.staleCount ??
      data.staleImages,
  );

  return { provider, tieBreaker, indexedImages, staleEmbeddings };
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function collectQueries(queriesDir: string): Promise<QueryItem[]> {
  let entries;
  try {
    entries = await fs.readdir(queriesDir, { withFileTypes: true });
  } catch {
    throw new Error(
      `Queries directory not found: ${queriesDir}. Generate synthetic queries with: npm run sample-bundle`,
    );
  }

  const slugDirs = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name));

  const items: QueryItem[] = [];
  for (const dir of slugDirs) {
    const slugPath = path.join(queriesDir, dir.name);
    const files = (await fs.readdir(slugPath, { withFileTypes: true }))
      .filter((f) => f.isFile() && !f.name.startsWith("."))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const file of files) {
      const ext = path.extname(file.name).toLowerCase();
      const mimeType = IMAGE_MIME_BY_EXT[ext];
      if (!mimeType) continue;

      const filePath = path.join(slugPath, file.name);
      items.push({
        expectedSlug: dir.name,
        filePath,
        relPath: path.join(dir.name, file.name),
        mimeType,
      });
    }
  }

  return items;
}

async function scanSingleQuery(baseUrl: string, item: QueryItem): Promise<QueryResult> {
  const bytes = await fs.readFile(item.filePath);
  const form = new FormData();
  form.append("image", new Blob([bytes], { type: item.mimeType }), path.basename(item.filePath));

  const startedAt = performance.now();
  try {
    const res = await fetch(`${baseUrl}/api/scan`, {
      method: "POST",
      body: form,
    });
    const latencyMs = Math.round(performance.now() - startedAt);

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      return {
        item,
        ok: false,
        error: `HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 120)}` : ""}`,
        latencyMs,
        usedTieBreaker: false,
        matches: [],
      };
    }

    const payload = (await res.json()) as {
      usedTieBreaker?: boolean;
      matches?: MatchCandidate[];
    };

    const matches = Array.isArray(payload.matches) ? payload.matches : [];
    return {
      item,
      ok: true,
      latencyMs,
      usedTieBreaker: Boolean(payload.usedTieBreaker),
      matches,
    };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - startedAt);
    return {
      item,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      latencyMs,
      usedTieBreaker: false,
      matches: [],
    };
  }
}

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx]);
    }
  });

  await Promise.all(workers);
  return results;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const clamped = Math.max(0, Math.min(sorted.length - 1, rank));
  return sorted[clamped];
}

function avg(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function formatPct(num: number, den: number): string {
  if (den === 0) return "0.0% (0/0)";
  return `${((num / den) * 100).toFixed(1)}% (${num}/${den})`;
}

function formatScore(value: number | null): string {
  return value === null ? "N/A" : value.toFixed(3);
}

function formatUsd(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function resolveProviderPricing(provider: string): ProviderPricing {
  for (const entry of PROVIDER_PRICING) {
    if (entry.match.test(provider)) return entry.pricing;
  }
  return { label: `${provider} (est. ~$0.20/1k scans)`, embedPerScanUsd: 0.0002 };
}

function isTieBreakerEnabled(tieBreaker: string): boolean {
  return !/^(disabled|none|off|false|)$/i.test(tieBreaker.trim());
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const health = await fetchHealth(opts.url);
  if (health.indexedImages === 0) {
    console.warn(
      `Warning: ${opts.url}/api/health reports 0 indexed images. Upload sample-bundle.zip in /admin first.`,
    );
  }

  const queries = await collectQueries(opts.queriesDir);
  if (queries.length === 0) {
    throw new Error(
      `No query images (.jpg/.png/.webp) found under ${opts.queriesDir}/<slug>/`,
    );
  }

  const wallStart = performance.now();
  const results = await runPool(queries, opts.concurrency, (item) =>
    scanSingleQuery(opts.url, item),
  );
  const wallMs = Math.round(performance.now() - wallStart);

  const total = results.length;
  const failedRequests = results.filter((r) => !r.ok);
  const top1Hits = results.filter((r) => r.ok && r.matches[0]?.slug === r.item.expectedSlug);
  const top3Hits = results.filter(
    (r) => r.ok && r.matches.slice(0, 3).some((m) => m.slug === r.item.expectedSlug),
  );
  const tieBreakerHits = results.filter((r) => r.ok && r.usedTieBreaker);

  const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
  const minLatency = latencies[0] ?? 0;
  const p50Latency = percentile(latencies, 50);
  const p95Latency = percentile(latencies, 95);
  const maxLatency = latencies[latencies.length - 1] ?? 0;

  const top1Scores: number[] = [];
  const correctMargins: number[] = [];
  const incorrectMargins: number[] = [];
  const misclassified: QueryResult[] = [];

  for (const r of results) {
    if (!r.ok) {
      misclassified.push(r);
      continue;
    }
    const s1 = r.matches[0]?.score;
    const s2 = r.matches[1]?.score;
    if (typeof s1 === "number") top1Scores.push(s1);

    const isCorrect = r.matches[0]?.slug === r.item.expectedSlug;
    if (typeof s1 === "number" && typeof s2 === "number") {
      const margin = s1 - s2;
      if (isCorrect) {
        correctMargins.push(margin);
      } else {
        incorrectMargins.push(margin);
      }
    }

    if (!isCorrect) {
      misclassified.push(r);
    }
  }

  const top1Pct = (top1Hits.length / total) * 100;
  const tieBreakerRate = results.length > 0 ? tieBreakerHits.length / total : 0;
  const embedPricing = resolveProviderPricing(health.provider);
  const tbActive = isTieBreakerEnabled(health.tieBreaker);

  const scenarios = [
    { label: "Quiet ", scans: 300 },
    { label: "Busy  ", scans: 1600 },
    { label: "Packed", scans: 5000 },
  ];

  console.log("");
  console.log("============================================================");
  console.log(" Art Booth Image-to-Story Benchmark Report");
  console.log("============================================================");
  console.log(`Target URL:         ${opts.url}`);
  console.log(`Queries Dir:        ${path.relative(process.cwd(), opts.queriesDir) || opts.queriesDir}`);
  console.log(`Total Queries:      ${total} (concurrency=${opts.concurrency}, wall=${wallMs} ms)`);
  console.log(`Provider:           ${health.provider}`);
  console.log(`Tie-breaker:        ${health.tieBreaker}`);
  if (health.indexedImages !== null) {
    const staleNote =
      health.staleEmbeddings && health.staleEmbeddings > 0
        ? ` (${health.staleEmbeddings} stale)`
        : "";
    console.log(`Indexed Ref Images: ${health.indexedImages}${staleNote}`);
  }
  if (failedRequests.length > 0) {
    console.log(`HTTP Failures:      ${failedRequests.length}/${total}`);
  }

  console.log("");
  console.log("Accuracy & Tie-Breaker");
  console.log("------------------------------------------------------------");
  console.log(`Top-1 Accuracy:     ${formatPct(top1Hits.length, total)}`);
  console.log(`Top-3 Accuracy:     ${formatPct(top3Hits.length, total)}`);
  console.log(`Tie-breaker Rate:   ${formatPct(tieBreakerHits.length, total)}`);

  console.log("");
  console.log("Latency (end-to-end POST /api/scan)");
  console.log("------------------------------------------------------------");
  console.log(
    `Min: ${minLatency} ms | P50: ${p50Latency} ms | P95: ${p95Latency} ms | Max: ${maxLatency} ms`,
  );

  console.log("");
  console.log(
    "Score Margins (tune matching.minConfidence / matching.marginThreshold in providers.config.yaml)",
  );
  console.log("------------------------------------------------------------");
  console.log(`Avg Top-1 Score:              ${formatScore(avg(top1Scores))}`);
  console.log(
    `Avg (Top1 - Top2) Correct:    ${formatScore(avg(correctMargins))} (n=${correctMargins.length})`,
  );
  console.log(
    `Avg (Top1 - Top2) Incorrect:  ${formatScore(avg(incorrectMargins))} (n=${incorrectMargins.length})`,
  );

  console.log("");
  console.log("Projected 12-Hour Booth API Cost");
  console.log("------------------------------------------------------------");
  console.log(`Embedding unit:     ${embedPricing.label}`);
  console.log(
    `Tie-breaker unit:   ${tbActive ? `~$${TIEBREAKER_COST_PER_CALL_USD.toFixed(5)}/call @ ${(tieBreakerRate * 100).toFixed(1)}% trigger rate` : "disabled ($0.00)"}`,
  );
  for (const s of scenarios) {
    const embedCost = s.scans * embedPricing.embedPerScanUsd;
    const tbCost = tbActive ? s.scans * tieBreakerRate * TIEBREAKER_COST_PER_CALL_USD : 0;
    const totalCost = embedCost + tbCost;
    console.log(
      `  ${s.label} (${String(s.scans).padStart(4)} scans):  ${formatUsd(totalCost).padEnd(8)} (embed ${formatUsd(embedCost)} + tie-breaker ${formatUsd(tbCost)})`,
    );
  }

  console.log("");
  if (misclassified.length === 0) {
    console.log("Misclassified Queries: None (100% Top-1 match!)");
  } else {
    console.log(`Misclassified Queries (${misclassified.length})`);
    console.log("------------------------------------------------------------");
    for (const r of misclassified) {
      if (!r.ok) {
        console.log(`  [ERR] ${r.item.relPath}: ${r.error}`);
        continue;
      }
      const m1 = r.matches[0];
      const m2 = r.matches[1];
      const m3 = r.matches[2];
      const inTop3 = r.matches.slice(0, 3).some((m) => m.slug === r.item.expectedSlug);
      const top1Text = m1 ? `${m1.slug} (${m1.score.toFixed(3)})` : "none";
      const runners = [m2, m3]
        .filter((m): m is MatchCandidate => Boolean(m))
        .map((m) => `${m.slug}=${m.score.toFixed(3)}`)
        .join(", ");
      console.log(
        `  expected=${r.item.expectedSlug} | got #1=${top1Text} | ${inTop3 ? "in Top-3" : "missed Top-3"}${runners ? ` | #2/#3: ${runners}` : ""} | ${r.item.relPath}`,
      );
    }
  }
  console.log("");

  if (opts.minTop1 !== undefined && top1Pct < opts.minTop1) {
    console.error(
      `FAIL: Top-1 accuracy ${top1Pct.toFixed(1)}% is below required --min-top1 ${opts.minTop1.toFixed(1)}%`,
    );
    process.exit(1);
  }

  if (failedRequests.length === total) {
    console.error("FAIL: All scan requests failed.");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Benchmark error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
