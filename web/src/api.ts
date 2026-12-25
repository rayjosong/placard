import { getAnalyticsSessionId } from "./lib/analytics";

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export interface HealthResponse {
  ok: boolean;
  status?: "ok" | "degraded";
  provider: string;
  tieBreaker: string;
  artworkCount: number;
  indexedImageCount: number;
  staleImageCount: number;
  checks?: {
    db: boolean;
    indexReady: boolean;
    providersAvailable: boolean;
  };
}

export interface PublicSeries {
  id: string;
  slug: string;
  name: string;
  description: string;
  artworkCount: number;
}

export interface ScanMatch {
  artworkId: string;
  slug: string;
  title: string;
  thumbUrl: string | null;
  imageUrl: string | null;
  teaser: string;
  story: string;
  externalUrl: string | null;
  seriesName?: string | null;
  seriesSlug?: string | null;
  seriesDescription?: string | null;
  medium?: string;
  location?: string;
  timelapseUrl?: string | null;
  referencePhotoUrl?: string | null;
  referencePhotoCaption?: string;
  score: number;
}

export interface ScanResponse {
  scanId?: number | null;
  confidence: "high" | "medium" | "low";
  usedTieBreaker: boolean;
  latencyMs: number;
  provider: string;
  matches: ScanMatch[];
}

export interface GalleryArtwork {
  id: string;
  slug: string;
  title: string;
  thumbUrl: string | null;
  imageUrl: string | null;
  teaser: string;
  externalUrl: string | null;
  seriesId?: string | null;
  seriesSlug?: string | null;
  seriesName?: string | null;
  medium?: string;
  location?: string;
}

export interface ArtworkDetail {
  id: string;
  slug: string;
  title: string;
  story: string;
  imageUrl: string | null;
  thumbUrl: string | null;
  externalUrl: string | null;
  series?: {
    id: string;
    slug: string;
    name: string;
    description: string;
  } | null;
  medium?: string;
  location?: string;
  timelapseUrl?: string | null;
  referencePhotoUrl?: string | null;
  referencePhotoCaption?: string;
  viewCount: number;
  scanCount: number;
}

export interface AboutLink {
  label: string;
  url: string;
}

export interface AboutSettings {
  artistName: string;
  exhibitionTitle: string;
  bio: string;
  howToUse?: string;
  links: AboutLink[];
}

export interface ReferenceImage {
  id: string;
  thumbUrl: string;
  imageUrl: string;
  embeddingModel: string | null;
  isStale: boolean;
  createdAt: string;
}

export interface AdminSeries {
  id: string;
  slug: string;
  name: string;
  description: string;
  artworkCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminArtwork {
  id: string;
  slug: string;
  title: string;
  story: string;
  externalUrl: string | null;
  primaryImageId: string | null;
  seriesId?: string | null;
  seriesSlug?: string | null;
  seriesName?: string | null;
  seriesDescription?: string | null;
  medium?: string;
  location?: string;
  timelapseUrl?: string | null;
  referencePhotoUrl?: string | null;
  referencePhotoCaption?: string;
  thumbUrl: string | null;
  imageUrl: string | null;
  scanCount: number;
  viewCount: number;
  createdAt: string;
  updatedAt: string;
  referenceImages: ReferenceImage[];
}

export interface BulkImportError {
  row: number;
  slug?: string;
  message: string;
}

export interface BulkImportResponse {
  totalRows: number;
  imported: number;
  updated: number;
  imagesAdded: number;
  errors: BulkImportError[];
}

export interface ReindexModelResult {
  provider: string;
  providerName: string;
  primary: boolean;
  reindexed: number;
  failed: number;
  errors: Array<string | { imageId?: string; artworkId?: string; message?: string }>;
}

export interface ReindexResponse {
  reindexed: number;
  failed: number;
  provider: string;
  errors: Array<string | { imageId?: string; message?: string }>;
  models?: ReindexModelResult[];
}

export interface ModelIndexSummary {
  modelKey: string;
  count: number;
  dimensions: number | null;
}

export interface AdminStatsResponse {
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
  modelIndexes?: ModelIndexSummary[];
  pipeline?: {
    requestsReceived: number;
    requestsSucceeded: number;
    requestsFailed: number;
    retries: number;
    failovers: number;
    localFallbacks: number;
    cacheHits: number;
    cacheMisses: number;
    circuitBreakers: Array<{
      id: string;
      state: "closed" | "open" | "half_open";
      consecutiveFailures: number;
      openedAt: string | null;
      nextAttemptAt: string | null;
    }>;
    latency: {
      totalMs: {
        count: number;
        p50: number;
        p95: number;
        p99: number;
        avg: number;
      };
    };
  } | null;
  topArtworks: Array<{
    id: string;
    slug: string;
    title: string;
    viewCount: number;
    scanCount: number;
  }>;
}

export interface RequestOptions extends RequestInit {
  timeoutMs?: number;
  retries?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const SCAN_TIMEOUT_MS = 25_000;
const RETRY_DELAY_MS = 300;
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const outerSignal = init.signal;
  let timedOut = false;

  const onOuterAbort = () => {
    controller.abort(outerSignal?.reason);
  };
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason);
    } else {
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(input, {
      credentials: "same-origin",
      ...init,
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new ApiError(
        "Request timed out. Please check your connection and try again.",
        408,
      );
    }
    if (outerSignal?.aborted) {
      throw err;
    }
    const message =
      err instanceof Error && err.message && err.name !== "TypeError"
        ? err.message
        : "Network error. Please check your connection and try again.";
    throw new ApiError(message, 0);
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

async function requestJson<T>(
  input: RequestInfo | URL,
  init: RequestOptions = {},
): Promise<T> {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retries,
    ...fetchInit
  } = init;
  const method = (fetchInit.method ?? "GET").toUpperCase();
  const maxRetries = retries ?? (method === "GET" || method === "HEAD" ? 1 : 0);

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (attempt > 0) {
      await sleep(RETRY_DELAY_MS * attempt, fetchInit.signal ?? undefined);
    }

    let response: Response;
    try {
      response = await fetchWithTimeout(input, fetchInit, timeoutMs);
    } catch (err) {
      lastError = err;
      const isRetryableNetwork =
        err instanceof ApiError && (err.status === 0 || err.status === 408);
      if (attempt < maxRetries && isRetryableNetwork && !fetchInit.signal?.aborted) {
        continue;
      }
      throw err;
    }

    if (!response.ok && attempt < maxRetries && RETRYABLE_STATUSES.has(response.status)) {
      lastError = new ApiError(`Request failed (${response.status})`, response.status);
      continue;
    }

    const text = await response.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    if (!response.ok) {
      const errObj =
        data && typeof data === "object" ? (data as Record<string, unknown>) : null;
      const msg =
        (typeof errObj?.error === "string" && errObj.error) ||
        (typeof errObj?.message === "string" && errObj.message) ||
        (response.status === 429
          ? "Too many scans. Please wait a moment and try again."
          : `Request failed (${response.status})`);
      throw new ApiError(msg, response.status);
    }

    return data as T;
  }

  throw lastError instanceof Error
    ? lastError
    : new ApiError("Request failed", 0);
}

export function getHealth(): Promise<HealthResponse> {
  return requestJson<HealthResponse>("/api/health");
}

export function scanArtwork(imageBlob: Blob): Promise<ScanResponse> {
  const form = new FormData();
  form.append("image", imageBlob, "scan.jpg");
  return requestJson<ScanResponse>("/api/scan", {
    method: "POST",
    body: form,
    headers: { "x-session-id": getAnalyticsSessionId() },
    timeoutMs: SCAN_TIMEOUT_MS,
  });
}

export function listArtworks(seriesSlug?: string): Promise<{
  artworks: GalleryArtwork[];
  series?: PublicSeries[];
}> {
  const query = seriesSlug
    ? `?series=${encodeURIComponent(seriesSlug)}`
    : "";
  return requestJson<{ artworks: GalleryArtwork[]; series?: PublicSeries[] }>(
    `/api/artworks${query}`,
  );
}

export function getArtworkBySlug(
  slug: string,
  options?: { track?: boolean },
): Promise<{ artwork: ArtworkDetail; howToUse?: string }> {
  const query = options?.track === false ? "?track=0" : "";
  return requestJson<{ artwork: ArtworkDetail; howToUse?: string }>(
    `/api/artworks/${encodeURIComponent(slug)}${query}`,
  );
}

export function confirmArtworkScan(
  artworkId: string,
  options?: { scanId?: number | null; rank?: number },
): Promise<{ ok: true; scanCount: number }> {
  return requestJson<{ ok: true; scanCount: number }>(
    `/api/artworks/${encodeURIComponent(artworkId)}/confirm-scan`,
    {
      method: "POST",
      keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scanId: options?.scanId ?? null,
        rank: options?.rank ?? null,
        sessionId: getAnalyticsSessionId(),
      }),
    },
  );
}

export function getAdminSession(): Promise<{ authenticated: boolean }> {
  return requestJson<{ authenticated: boolean }>("/api/admin/me");
}

export function loginAdmin(password: string): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>("/api/admin/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
}

export function logoutAdmin(): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>("/api/admin/logout", {
    method: "POST",
  });
}

export function listAdminArtworks(): Promise<{
  activeProvider: string;
  artworks: AdminArtwork[];
  series?: AdminSeries[];
}> {
  return requestJson<{
    activeProvider: string;
    artworks: AdminArtwork[];
    series?: AdminSeries[];
  }>("/api/admin/artworks");
}

export function listAdminSeries(): Promise<{ series: AdminSeries[] }> {
  return requestJson<{ series: AdminSeries[] }>("/api/admin/series");
}

export function createAdminSeries(input: {
  name: string;
  slug?: string;
  description?: string;
}): Promise<{ series: AdminSeries }> {
  return requestJson<{ series: AdminSeries }>("/api/admin/series", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function updateAdminSeries(
  id: string,
  patch: { name?: string; slug?: string; description?: string },
): Promise<{ series: AdminSeries }> {
  return requestJson<{ series: AdminSeries }>(
    `/api/admin/series/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
}

export function deleteAdminSeries(id: string): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(
    `/api/admin/series/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export function getAdminSettings(): Promise<AboutSettings> {
  return requestJson<AboutSettings>("/api/admin/settings");
}

export function updateAdminSettings(
  patch: Partial<AboutSettings>,
): Promise<AboutSettings> {
  return requestJson<AboutSettings>("/api/admin/settings", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

export interface ExhibitionSettings {
  /** ISO timestamp the exhibition started, or null when not set. */
  startAt: string | null;
  /** Server-configured analytics display UTC offset in minutes. */
  utcOffsetMinutes?: number;
}

export function getExhibitionSettings(): Promise<ExhibitionSettings> {
  return requestJson<ExhibitionSettings>("/api/admin/exhibition");
}

export function updateExhibitionSettings(
  startAt: string | null,
): Promise<ExhibitionSettings> {
  return requestJson<ExhibitionSettings>("/api/admin/exhibition", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ startAt }),
  });
}

export function createAdminArtwork(input: {
  title: string;
  slug?: string;
  story: string;
  externalUrl?: string;
  seriesId?: string;
  seriesName?: string;
  seriesDescription?: string;
  medium?: string;
  location?: string;
  timelapseUrl?: string;
  timelapseFile?: File;
  referencePhotoUrl?: string;
  referencePhotoFile?: File;
  referencePhotoCaption?: string;
  images: File[];
}): Promise<{ artwork: AdminArtwork }> {
  const form = new FormData();
  form.append("title", input.title);
  if (input.slug?.trim()) form.append("slug", input.slug.trim());
  form.append("story", input.story);
  if (input.externalUrl?.trim()) {
    form.append("externalUrl", input.externalUrl.trim());
  }
  if (input.seriesId?.trim()) {
    form.append("seriesId", input.seriesId.trim());
  } else if (input.seriesName?.trim()) {
    form.append("seriesName", input.seriesName.trim());
    if (input.seriesDescription !== undefined) {
      form.append("seriesDescription", input.seriesDescription);
    }
  }
  if (input.medium?.trim()) form.append("medium", input.medium.trim());
  if (input.location?.trim()) form.append("location", input.location.trim());
  if (input.timelapseUrl?.trim()) {
    form.append("timelapseUrl", input.timelapseUrl.trim());
  }
  if (input.timelapseFile) {
    form.append("timelapse", input.timelapseFile);
  }
  if (input.referencePhotoUrl?.trim()) {
    form.append("referencePhotoUrl", input.referencePhotoUrl.trim());
  }
  if (input.referencePhotoFile) {
    form.append("referencePhoto", input.referencePhotoFile);
  }
  if (input.referencePhotoCaption?.trim()) {
    form.append("referencePhotoCaption", input.referencePhotoCaption.trim());
  }
  for (const file of input.images) {
    form.append("images", file);
  }
  return requestJson<{ artwork: AdminArtwork }>("/api/admin/artworks", {
    method: "POST",
    body: form,
  });
}

export function updateAdminArtwork(
  id: string,
  patch: {
    title?: string;
    slug?: string;
    story?: string;
    externalUrl?: string | null;
    primaryImageId?: string;
    seriesId?: string | null;
    seriesName?: string;
    seriesDescription?: string;
    medium?: string;
    location?: string;
    timelapseUrl?: string | null;
    referencePhotoUrl?: string | null;
    referencePhotoCaption?: string;
  },
): Promise<{ artwork: AdminArtwork }> {
  return requestJson<{ artwork: AdminArtwork }>(
    `/api/admin/artworks/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
}

export function uploadAdminArtworkTimelapse(
  artworkId: string,
  file: File,
): Promise<{ artwork: AdminArtwork }> {
  const form = new FormData();
  form.append("timelapse", file);
  return requestJson<{ artwork: AdminArtwork }>(
    `/api/admin/artworks/${encodeURIComponent(artworkId)}/timelapse`,
    {
      method: "POST",
      body: form,
    },
  );
}

export function uploadAdminArtworkReferencePhoto(
  artworkId: string,
  file: File,
  caption?: string,
): Promise<{ artwork: AdminArtwork }> {
  const form = new FormData();
  form.append("referencePhoto", file);
  if (caption !== undefined) {
    form.append("caption", caption);
  }
  return requestJson<{ artwork: AdminArtwork }>(
    `/api/admin/artworks/${encodeURIComponent(artworkId)}/reference-photo`,
    {
      method: "POST",
      body: form,
    },
  );
}

export function deleteAdminArtwork(id: string): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(
    `/api/admin/artworks/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export function addAdminArtworkImages(
  artworkId: string,
  files: File[],
): Promise<{ referenceImages: ReferenceImage[] }> {
  const form = new FormData();
  for (const file of files) {
    form.append("images", file);
  }
  return requestJson<{ referenceImages: ReferenceImage[] }>(
    `/api/admin/artworks/${encodeURIComponent(artworkId)}/images`,
    {
      method: "POST",
      body: form,
    },
  );
}

export function deleteAdminImage(imageId: string): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(
    `/api/admin/images/${encodeURIComponent(imageId)}`,
    { method: "DELETE" },
  );
}

export function bulkImportArtworks(archive: File): Promise<BulkImportResponse> {
  const form = new FormData();
  form.append("archive", archive);
  return requestJson<BulkImportResponse>("/api/admin/bulk-import", {
    method: "POST",
    body: form,
  });
}

export function reindexArtworks(onlyStale = false): Promise<ReindexResponse> {
  return requestJson<ReindexResponse>("/api/admin/reindex", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ onlyStale }),
  });
}

export function getAdminStats(): Promise<AdminStatsResponse> {
  return requestJson<AdminStatsResponse>("/api/admin/stats");
}

export interface AdminAnalyticsResponse {
  range: { from: string; to: string; bucketSeconds: number };
  utcOffsetMinutes?: number;
  artworkId: string | null;
  series: Array<{
    t: string;
    pageViews: number;
    scans: number;
    confirms: number;
    storyViews: number;
    errors: number;
  }>;
  latencySeries: Array<{
    t: string;
    p50: number;
    p95: number;
    tieBreakerRate: number;
  }>;
  kpis: {
    scans: number;
    confirms: number;
    conversionRate: number;
    uniqueSessions: number;
    storyViews: number;
    externalClicks: number;
    p50LatencyMs: number;
    p95LatencyMs: number;
    tieBreakerRate: number;
    corrections: number;
    correctionRate: number;
    storyCompletionRate: number | null;
    storyCompletedSessions: number;
    storyCompletionTrackedSessions: number;
    medianDwellMs: number | null;
    dwellCount: number;
  };
  deltas: Record<
    "scans" | "confirms" | "storyViews" | "uniqueSessions",
    { current: number; previous: number; delta: number; deltaPct: number | null }
  >;
  funnel: Array<{ stage: string; sessions: number; count: number }>;
  confidenceHistogram: Array<{ min: number; max: number; count: number }>;
  outcomeCounts: Record<string, number>;
  confidenceCounts: Record<string, number>;
  topArtworks: Array<{
    id: string;
    slug: string;
    title: string;
    thumbUrl: string | null;
    scans: number;
    confirms: number;
    corrections: number;
    storyViews: number;
    timelapsePlays: number;
    shareClicks: number;
    selected: boolean;
  }>;
  storyEngagement: Array<{
    artworkId: string;
    slug: string;
    title: string;
    views: number;
    uniqueSessions: number;
    medianDwellMs: number | null;
    dwellCount: number;
    chapterCount: number | null;
    completedSessions: number;
    completionTrackedSessions: number;
    completionRate: number | null;
    chapterHistogram: Array<{
      chapterIndex: number;
      chapterCount: number;
      sessions: number;
    }>;
  }>;
  wrongMatch: {
    byArtwork: Array<{
      artworkId: string;
      slug: string;
      title: string;
      confirms: number;
      corrections: number;
      notThisPiece: number;
      notThisPieceRate: number;
    }>;
    confusionPairs: Array<{
      matchedArtworkId: string;
      matchedSlug: string;
      matchedTitle: string;
      confirmedArtworkId: string;
      confirmedSlug: string;
      confirmedTitle: string;
      count: number;
    }>;
    retries: {
      total: number;
      ratePerScan: number;
      byMethod: Array<{
        method: string;
        count: number;
        ratePerScan: number;
      }>;
    };
  };
  captureFriction: {
    totalProcessedScans: number;
    cameraErrors: {
      total: number;
      byReason: Array<{
        reason: string;
        count: number;
        byDevice: Record<"ios" | "android" | "other", number>;
      }>;
    };
    uploadFallback: {
      total: number;
      forcedCount: number;
      ratePerScan: number;
      forcedRatePerScan: number;
      byDevice: Array<{
        device: "ios" | "android" | "other";
        count: number;
        forcedCount: number;
        scans: number;
        ratePerScan: number;
      }>;
    };
    devices: Array<{
      device: "ios" | "android" | "other" | "unknown";
      sessions: number;
      share: number;
    }>;
  };
  trafficSources: Array<{
    source: string;
    count: number;
    sessions: number;
  }>;
  secondaryFeatures: {
    byArtwork: Array<{
      artworkId: string;
      slug: string;
      title: string;
      timelapsePlays: number;
      shareClicks: number;
    }>;
    galleryViews: Array<{
      seriesSlug: string | null;
      count: number;
      sessions: number;
    }>;
    seriesFilters: Array<{
      seriesSlug: string | null;
      count: number;
      sessions: number;
    }>;
    externalLinksByHost: Array<{
      host: string;
      count: number;
      sessions: number;
    }>;
  };
  recentEvents: Array<{
    createdAt: string;
    eventType: string;
    artworkTitle: string | null;
    artworkSlug: string | null;
    sessionId: string | null;
    props: Record<string, unknown>;
  }>;
}

export function getAdminAnalytics(params: {
  from: string;
  to: string;
  bucket?: string;
  artworkId?: string | null;
}): Promise<AdminAnalyticsResponse> {
  const query = new URLSearchParams({ from: params.from, to: params.to });
  if (params.bucket) query.set("bucket", params.bucket);
  if (params.artworkId) query.set("artworkId", params.artworkId);
  return requestJson<AdminAnalyticsResponse>(
    `/api/admin/analytics?${query.toString()}`
  );
}
