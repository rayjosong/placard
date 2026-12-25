import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { parse as parseYaml } from "yaml";

export type EmbeddingProviderName =
  | "dev-local"
  | "local-dinov2"
  | "openrouter"
  | "qwen3-vl"
  | "jina-clip-v2"
  | "doubao-vision";

export type TieBreakerProviderName = "disabled" | "openai-compat";

export interface EmbeddingProviderConfig {
  provider: EmbeddingProviderName;
  apiKey: string;
  baseUrl: string;
  model: string;
  dimensions?: number;
  timeoutMs?: number;
}

export interface RankedProviderConfig {
  id: string;
  provider: EmbeddingProviderName;
  model: string;
  apiKey: string;
  baseUrl: string;
  dimensions: number;
  timeoutMs: number;
  maxConcurrency: number;
  enabled: boolean;
}

export interface ResilienceConfig {
  maxRetriesPerProvider: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  requestDeadlineMs: number;
  circuitBreakerFailureThreshold: number;
  circuitBreakerResetMs: number;
  remoteMaxConcurrency: number;
  localMaxConcurrency: number;
  preprocessMaxConcurrency: number;
  queueMaxSize: number;
  cacheMaxEntries: number;
  cacheTtlMs: number;
  embedMaxDimension: number;
  embedJpegQuality: number;
}

export interface TieBreakerProviderConfig {
  provider: TieBreakerProviderName;
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
}

export interface MatchingConfig {
  minConfidence: number;
  marginThreshold: number;
}

export interface ScanRateLimitConfig {
  max: number;
  windowMs: number;
}

export interface RateLimitsConfig {
  scan: ScanRateLimitConfig;
}

export interface LoadConfigOptions {
  providerConfigPath?: string;
  embedding?: Partial<EmbeddingProviderConfig>;
  embeddingRanking?: RankedProviderConfig[];
  resilience?: Partial<ResilienceConfig>;
  tieBreaker?: Partial<TieBreakerProviderConfig>;
  matching?: Partial<MatchingConfig>;
  rateLimits?: { scan?: Partial<ScanRateLimitConfig> };
}

export interface AppConfig {
  port: number;
  host: string;
  trustProxy: boolean;
  dataDir: string;
  dbPath: string;
  uploadsDir: string;
  webDistDir: string;
  adminPassword: string;
  sessionSecret: string;
  providerConfigPath: string | null;
  embeddingProvider: EmbeddingProviderName;
  embeddingApiKey: string;
  embeddingBaseUrl: string;
  embeddingModel: string;
  embeddingDimensions: number;
  embeddingTimeoutMs: number;
  embeddingRanking: RankedProviderConfig[];
  resilience: ResilienceConfig;
  matchMinConfidence: number;
  matchMarginThreshold: number;
  scanRateLimitMax: number;
  scanRateLimitWindowMs: number;
  tieBreakerProvider: TieBreakerProviderName;
  tieBreakerApiKey: string;
  tieBreakerBaseUrl: string;
  tieBreakerModel: string;
  tieBreakerTimeoutMs: number;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

const DEFAULT_ADMIN_PASSWORD = "changeme-booth-admin";
const DEFAULT_SESSION_SECRET = "change-this-to-a-long-random-secret";
const DEFAULT_TIEBREAKER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_TIEBREAKER_MODEL = "qwen/qwen-vl-flash";
const DEFAULT_TIEBREAKER_TIMEOUT_MS = 3000;
const DEFAULT_MATCH_MIN_CONFIDENCE = 0.65;
const DEFAULT_MATCH_MARGIN_THRESHOLD = 0.06;
const DEFAULT_SCAN_RATE_LIMIT_MAX = 120;
const DEFAULT_SCAN_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const PROVIDER_CONFIG_FILENAME = "providers.config.yaml";

const DEFAULT_RESILIENCE_CONFIG: ResilienceConfig = {
  maxRetriesPerProvider: 2,
  initialBackoffMs: 150,
  maxBackoffMs: 1500,
  requestDeadlineMs: 10_000,
  circuitBreakerFailureThreshold: 4,
  circuitBreakerResetMs: 15_000,
  remoteMaxConcurrency: 24,
  localMaxConcurrency: 1,
  preprocessMaxConcurrency: 16,
  queueMaxSize: 64,
  cacheMaxEntries: 512,
  cacheTtlMs: 300_000,
  embedMaxDimension: 512,
  embedJpegQuality: 85,
};

let envLoaded = false;

export function getRepoRoot(): string {
  return REPO_ROOT;
}

export function loadEnvFiles(): void {
  if (envLoaded) return;
  envLoaded = true;

  const rootEnv = path.join(REPO_ROOT, ".env");
  if (fs.existsSync(rootEnv)) {
    dotenv.config({ path: rootEnv, override: false });
  }

  const cwdEnv = path.resolve(process.cwd(), ".env");
  if (cwdEnv !== rootEnv && fs.existsSync(cwdEnv)) {
    dotenv.config({ path: cwdEnv, override: false });
  }
}

function parseNumber(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseBoolean(raw: string | undefined, fallback = false): boolean {
  if (!raw) return fallback;
  const value = raw.trim().toLowerCase();
  if (value === "1" || value === "true" || value === "yes") return true;
  if (value === "0" || value === "false" || value === "no" || value === "") {
    return false;
  }
  return fallback;
}

function parseEmbeddingProvider(raw: unknown): EmbeddingProviderName {
  if (raw === undefined || raw === null) return "dev-local";
  if (typeof raw !== "string") {
    throw new Error(
      `Invalid embedding.provider in provider config: expected string, got ${typeof raw}.`
    );
  }
  const value = raw.trim();
  if (
    value === "dev-local" ||
    value === "local-dinov2" ||
    value === "openrouter" ||
    value === "qwen3-vl" ||
    value === "jina-clip-v2" ||
    value === "doubao-vision"
  ) {
    return value;
  }
  if (value === "") return "dev-local";
  throw new Error(
    `Unsupported embedding.provider="${value}" in provider config. Expected one of: dev-local, local-dinov2, openrouter, qwen3-vl, jina-clip-v2, doubao-vision.`
  );
}

function parseTieBreakerProvider(raw: unknown): TieBreakerProviderName {
  if (raw === undefined || raw === null) return "disabled";
  if (typeof raw !== "string") {
    throw new Error(
      `Invalid tieBreaker.provider in provider config: expected string, got ${typeof raw}.`
    );
  }
  const value = raw.trim();
  if (value === "disabled" || value === "openai-compat") {
    return value;
  }
  if (value === "") return "disabled";
  throw new Error(
    `Unsupported tieBreaker.provider="${value}" in provider config. Expected one of: disabled, openai-compat.`
  );
}

function parseOptionalString(raw: unknown, fieldName: string): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") {
    throw new Error(
      `Invalid ${fieldName} in provider config: expected string, got ${typeof raw}.`
    );
  }
  return raw.trim();
}

function parseTimeoutMs(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_TIEBREAKER_TIMEOUT_MS;
  }
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid tieBreaker.timeoutMs="${String(raw)}" in provider config: expected a positive number.`
    );
  }
  return parsed;
}

function parseMatchingNumber(
  raw: unknown,
  fieldName: string,
  fallback: number
): number {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(
      `Invalid ${fieldName}="${String(raw)}" in provider config: expected a number.`
    );
  }
  return parsed;
}

function parsePositiveNumber(
  raw: unknown,
  fieldName: string,
  fallback: number
): number {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid ${fieldName}="${String(raw)}" in provider config: expected a positive number.`
    );
  }
  return parsed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveProviderConfigPath(
  env: NodeJS.ProcessEnv,
  dataDir: string,
  explicitOverride?: string
): string | null {
  const explicitRaw = (
    explicitOverride ??
    env.PROVIDER_CONFIG_PATH ??
    ""
  ).trim();
  if (explicitRaw) {
    const resolved = path.isAbsolute(explicitRaw)
      ? explicitRaw
      : path.resolve(REPO_ROOT, explicitRaw);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Provider config file not found: ${resolved}`);
    }
    return resolved;
  }

  const candidates =
    env === process.env
      ? [
          path.join(REPO_ROOT, PROVIDER_CONFIG_FILENAME),
          path.join(dataDir, PROVIDER_CONFIG_FILENAME),
        ]
      : [path.join(dataDir, PROVIDER_CONFIG_FILENAME)];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function parseNonNegativeInt(
  raw: unknown,
  fallback: number
): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function parsePositiveInt(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

function resolveEnvApiKeyForProvider(
  provider: EmbeddingProviderName,
  env: NodeJS.ProcessEnv
): string {
  switch (provider) {
    case "openrouter":
      return env.OPENROUTER_API_KEY ?? "";
    case "jina-clip-v2":
      return env.JINA_API_KEY ?? "";
    case "qwen3-vl":
      return env.DASHSCOPE_API_KEY ?? "";
    case "doubao-vision":
      return env.ARK_API_KEY ?? "";
    default:
      return "";
  }
}

function parseRankingList(
  rawList: unknown,
  env: NodeJS.ProcessEnv,
  defaultTimeoutMs: number,
  defaultRemoteConcurrency: number,
  defaultLocalConcurrency: number
): RankedProviderConfig[] {
  if (!Array.isArray(rawList)) return [];
  const out: RankedProviderConfig[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!isPlainObject(item)) continue;
    const provider = parseEmbeddingProvider(item.provider);
    const model = parseOptionalString(item.model, `embeddingRanking[${i}].model`);
    const apiKey =
      parseOptionalString(item.apiKey, `embeddingRanking[${i}].apiKey`) ||
      resolveEnvApiKeyForProvider(provider, env).trim();
    const baseUrl = parseOptionalString(
      item.baseUrl,
      `embeddingRanking[${i}].baseUrl`
    );
    const dimensions = parseNonNegativeInt(item.dimensions, 0);
    const timeoutMs = parsePositiveInt(item.timeoutMs, defaultTimeoutMs);
    const maxConcurrency = parsePositiveInt(
      item.maxConcurrency,
      provider === "local-dinov2" || provider === "dev-local"
        ? defaultLocalConcurrency
        : defaultRemoteConcurrency
    );
    const enabled = item.enabled === undefined ? true : Boolean(item.enabled);
    const id =
      parseOptionalString(item.id, `embeddingRanking[${i}].id`) ||
      `${provider}:${model || "default"}#${i + 1}`;
    out.push({
      id,
      provider,
      model,
      apiKey,
      baseUrl,
      dimensions,
      timeoutMs,
      maxConcurrency,
      enabled,
    });
  }
  return out;
}

function parseEnvRanking(
  raw: string | undefined,
  env: NodeJS.ProcessEnv,
  defaultTimeoutMs: number,
  defaultRemoteConcurrency: number,
  defaultLocalConcurrency: number
): RankedProviderConfig[] {
  if (!raw || !raw.trim()) return [];
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.map((part, idx) => {
    const colonIdx = part.indexOf(":");
    const providerRaw = colonIdx > 0 ? part.slice(0, colonIdx) : part;
    const model = colonIdx > 0 ? part.slice(colonIdx + 1).trim() : "";
    const provider = parseEmbeddingProvider(providerRaw);
    return {
      id: `${provider}:${model || "default"}#${idx + 1}`,
      provider,
      model,
      apiKey: resolveEnvApiKeyForProvider(provider, env).trim(),
      baseUrl: "",
      dimensions: 0,
      timeoutMs: defaultTimeoutMs,
      maxConcurrency:
        provider === "local-dinov2" || provider === "dev-local"
          ? defaultLocalConcurrency
          : defaultRemoteConcurrency,
      enabled: true,
    };
  });
}

function readProviderConfigFile(filePath: string): {
  embedding: EmbeddingProviderConfig;
  embeddingRankingRaw: unknown;
  resilienceRaw: Record<string, unknown>;
  tieBreaker: TieBreakerProviderConfig;
  matching: MatchingConfig;
  rateLimits: RateLimitsConfig;
} {
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(
      `Failed to read provider config file "${filePath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(rawText);
  } catch (err) {
    throw new Error(
      `Invalid YAML in provider config file "${filePath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const normalized = parsed === null || parsed === undefined ? {} : parsed;
  if (!isPlainObject(normalized)) {
    throw new Error(
      `Provider config file "${filePath}" must contain a top-level YAML mapping.`
    );
  }

  const embeddingRaw = normalized.embedding;
  if (embeddingRaw !== undefined && !isPlainObject(embeddingRaw)) {
    throw new Error(
      `Invalid "embedding" section in provider config file "${filePath}": expected an object.`
    );
  }

  const tieBreakerRaw = normalized.tieBreaker;
  if (tieBreakerRaw !== undefined && !isPlainObject(tieBreakerRaw)) {
    throw new Error(
      `Invalid "tieBreaker" section in provider config file "${filePath}": expected an object.`
    );
  }

  const matchingRaw = normalized.matching;
  if (matchingRaw !== undefined && !isPlainObject(matchingRaw)) {
    throw new Error(
      `Invalid "matching" section in provider config file "${filePath}": expected an object.`
    );
  }

  const rateLimitsRaw = normalized.rateLimits;
  if (rateLimitsRaw !== undefined && !isPlainObject(rateLimitsRaw)) {
    throw new Error(
      `Invalid "rateLimits" section in provider config file "${filePath}": expected an object.`
    );
  }

  const scanRaw = rateLimitsRaw === undefined ? undefined : rateLimitsRaw.scan;
  if (scanRaw !== undefined && !isPlainObject(scanRaw)) {
    throw new Error(
      `Invalid "rateLimits.scan" section in provider config file "${filePath}": expected an object.`
    );
  }

  const emb = embeddingRaw ?? {};
  const tb = tieBreakerRaw ?? {};
  const matching = matchingRaw ?? {};
  const scan = scanRaw ?? {};
  const resilienceRaw = isPlainObject(normalized.resilience)
    ? normalized.resilience
    : {};

  return {
    embedding: {
      provider: parseEmbeddingProvider(emb.provider),
      apiKey: parseOptionalString(emb.apiKey, "embedding.apiKey"),
      baseUrl: parseOptionalString(emb.baseUrl, "embedding.baseUrl"),
      model: parseOptionalString(emb.model, "embedding.model"),
      dimensions: parseNonNegativeInt(emb.dimensions, 0),
      timeoutMs: parsePositiveInt(emb.timeoutMs, 8000),
    },
    embeddingRankingRaw: normalized.embeddingRanking,
    resilienceRaw,
    tieBreaker: {
      provider: parseTieBreakerProvider(tb.provider),
      apiKey: parseOptionalString(tb.apiKey, "tieBreaker.apiKey"),
      baseUrl:
        parseOptionalString(tb.baseUrl, "tieBreaker.baseUrl") ||
        DEFAULT_TIEBREAKER_BASE_URL,
      model:
        parseOptionalString(tb.model, "tieBreaker.model") ||
        DEFAULT_TIEBREAKER_MODEL,
      timeoutMs: parseTimeoutMs(tb.timeoutMs),
    },
    matching: {
      minConfidence: parseMatchingNumber(
        matching.minConfidence,
        "matching.minConfidence",
        DEFAULT_MATCH_MIN_CONFIDENCE
      ),
      marginThreshold: parseMatchingNumber(
        matching.marginThreshold,
        "matching.marginThreshold",
        DEFAULT_MATCH_MARGIN_THRESHOLD
      ),
    },
    rateLimits: {
      scan: {
        max: parsePositiveNumber(
          scan.max,
          "rateLimits.scan.max",
          DEFAULT_SCAN_RATE_LIMIT_MAX
        ),
        windowMs: parsePositiveNumber(
          scan.windowMs,
          "rateLimits.scan.windowMs",
          DEFAULT_SCAN_RATE_LIMIT_WINDOW_MS
        ),
      },
    },
  };
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  options?: LoadConfigOptions
): AppConfig {
  if (env === process.env) {
    loadEnvFiles();
  }

  const rawDataDir = (env.DATA_DIR ?? "./data").trim() || "./data";
  const dataDir = path.isAbsolute(rawDataDir)
    ? rawDataDir
    : path.resolve(REPO_ROOT, rawDataDir);

  const providerConfigPath = resolveProviderConfigPath(
    env,
    dataDir,
    options?.providerConfigPath
  );
  const fileProviders = providerConfigPath
    ? readProviderConfigFile(providerConfigPath)
    : {
        embedding: {
          provider: "dev-local" as EmbeddingProviderName,
          apiKey: "",
          baseUrl: "",
          model: "",
          dimensions: 0,
          timeoutMs: 8000,
        },
        embeddingRankingRaw: undefined,
        resilienceRaw: {},
        tieBreaker: {
          provider: "disabled" as TieBreakerProviderName,
          apiKey: "",
          baseUrl: DEFAULT_TIEBREAKER_BASE_URL,
          model: DEFAULT_TIEBREAKER_MODEL,
          timeoutMs: DEFAULT_TIEBREAKER_TIMEOUT_MS,
        },
        matching: {
          minConfidence: DEFAULT_MATCH_MIN_CONFIDENCE,
          marginThreshold: DEFAULT_MATCH_MARGIN_THRESHOLD,
        },
        rateLimits: {
          scan: {
            max: DEFAULT_SCAN_RATE_LIMIT_MAX,
            windowMs: DEFAULT_SCAN_RATE_LIMIT_WINDOW_MS,
          },
        },
      };

  const resolvedProvider = parseEmbeddingProvider(
    options?.embedding?.provider ?? fileProviders.embedding.provider
  );
  const envApiKey = resolveEnvApiKeyForProvider(resolvedProvider, env);

  const embedding: EmbeddingProviderConfig = {
    provider: resolvedProvider,
    apiKey: (
      options?.embedding?.apiKey ??
      (fileProviders.embedding.apiKey || envApiKey)
    ).trim(),
    baseUrl: (
      options?.embedding?.baseUrl ?? fileProviders.embedding.baseUrl
    ).trim(),
    model: (
      options?.embedding?.model ?? fileProviders.embedding.model
    ).trim(),
    dimensions:
      options?.embedding?.dimensions ??
      parseNonNegativeInt(fileProviders.embedding.dimensions, 0),
    timeoutMs:
      options?.embedding?.timeoutMs ??
      parsePositiveInt(
        env.EMBEDDING_TIMEOUT_MS ?? fileProviders.embedding.timeoutMs,
        8000
      ),
  };

  const rRaw = fileProviders.resilienceRaw;
  const resilience: ResilienceConfig = {
    maxRetriesPerProvider:
      options?.resilience?.maxRetriesPerProvider ??
      parseNonNegativeInt(
        env.EMBEDDING_MAX_RETRIES ?? rRaw.maxRetriesPerProvider,
        DEFAULT_RESILIENCE_CONFIG.maxRetriesPerProvider
      ),
    initialBackoffMs:
      options?.resilience?.initialBackoffMs ??
      parsePositiveInt(
        env.EMBEDDING_INITIAL_BACKOFF_MS ?? rRaw.initialBackoffMs,
        DEFAULT_RESILIENCE_CONFIG.initialBackoffMs
      ),
    maxBackoffMs:
      options?.resilience?.maxBackoffMs ??
      parsePositiveInt(
        env.EMBEDDING_MAX_BACKOFF_MS ?? rRaw.maxBackoffMs,
        DEFAULT_RESILIENCE_CONFIG.maxBackoffMs
      ),
    requestDeadlineMs:
      options?.resilience?.requestDeadlineMs ??
      parsePositiveInt(
        env.EMBEDDING_REQUEST_DEADLINE_MS ?? rRaw.requestDeadlineMs,
        DEFAULT_RESILIENCE_CONFIG.requestDeadlineMs
      ),
    circuitBreakerFailureThreshold:
      options?.resilience?.circuitBreakerFailureThreshold ??
      parsePositiveInt(
        env.EMBEDDING_CB_FAILURE_THRESHOLD ?? rRaw.circuitBreakerFailureThreshold,
        DEFAULT_RESILIENCE_CONFIG.circuitBreakerFailureThreshold
      ),
    circuitBreakerResetMs:
      options?.resilience?.circuitBreakerResetMs ??
      parsePositiveInt(
        env.EMBEDDING_CB_RESET_MS ?? rRaw.circuitBreakerResetMs,
        DEFAULT_RESILIENCE_CONFIG.circuitBreakerResetMs
      ),
    remoteMaxConcurrency:
      options?.resilience?.remoteMaxConcurrency ??
      parsePositiveInt(
        env.EMBEDDING_REMOTE_CONCURRENCY ?? rRaw.remoteMaxConcurrency,
        DEFAULT_RESILIENCE_CONFIG.remoteMaxConcurrency
      ),
    localMaxConcurrency:
      options?.resilience?.localMaxConcurrency ??
      parsePositiveInt(
        env.EMBEDDING_LOCAL_CONCURRENCY ?? rRaw.localMaxConcurrency,
        DEFAULT_RESILIENCE_CONFIG.localMaxConcurrency
      ),
    preprocessMaxConcurrency:
      options?.resilience?.preprocessMaxConcurrency ??
      parsePositiveInt(
        env.EMBEDDING_PREPROCESS_CONCURRENCY ?? rRaw.preprocessMaxConcurrency,
        DEFAULT_RESILIENCE_CONFIG.preprocessMaxConcurrency
      ),
    queueMaxSize:
      options?.resilience?.queueMaxSize ??
      parsePositiveInt(
        env.EMBEDDING_QUEUE_MAX ?? rRaw.queueMaxSize,
        DEFAULT_RESILIENCE_CONFIG.queueMaxSize
      ),
    cacheMaxEntries:
      options?.resilience?.cacheMaxEntries ??
      parseNonNegativeInt(
        env.EMBEDDING_CACHE_MAX_ENTRIES ?? rRaw.cacheMaxEntries,
        DEFAULT_RESILIENCE_CONFIG.cacheMaxEntries
      ),
    cacheTtlMs:
      options?.resilience?.cacheTtlMs ??
      parsePositiveInt(
        env.EMBEDDING_CACHE_TTL_MS ?? rRaw.cacheTtlMs,
        DEFAULT_RESILIENCE_CONFIG.cacheTtlMs
      ),
    embedMaxDimension:
      options?.resilience?.embedMaxDimension ??
      parsePositiveInt(
        env.EMBEDDING_IMAGE_MAX_DIM ?? rRaw.embedMaxDimension,
        DEFAULT_RESILIENCE_CONFIG.embedMaxDimension
      ),
    embedJpegQuality:
      options?.resilience?.embedJpegQuality ??
      parsePositiveInt(
        env.EMBEDDING_IMAGE_QUALITY ?? rRaw.embedJpegQuality,
        DEFAULT_RESILIENCE_CONFIG.embedJpegQuality
      ),
  };

  let embeddingRanking: RankedProviderConfig[] = [];
  if (options?.embeddingRanking && options.embeddingRanking.length > 0) {
    embeddingRanking = options.embeddingRanking;
  } else if (env.EMBEDDING_PROVIDER_RANKING?.trim()) {
    embeddingRanking = parseEnvRanking(
      env.EMBEDDING_PROVIDER_RANKING,
      env,
      embedding.timeoutMs ?? 8000,
      resilience.remoteMaxConcurrency,
      resilience.localMaxConcurrency
    );
  } else if (Array.isArray(fileProviders.embeddingRankingRaw)) {
    embeddingRanking = parseRankingList(
      fileProviders.embeddingRankingRaw,
      env,
      embedding.timeoutMs ?? 8000,
      resilience.remoteMaxConcurrency,
      resilience.localMaxConcurrency
    );
  } else {
    embeddingRanking = [
      {
        id: `${embedding.provider}:${embedding.model || "default"}#1`,
        provider: embedding.provider,
        model: embedding.model,
        apiKey: embedding.apiKey,
        baseUrl: embedding.baseUrl,
        dimensions: embedding.dimensions ?? 0,
        timeoutMs: embedding.timeoutMs ?? 8000,
        maxConcurrency:
          embedding.provider === "local-dinov2" ||
          embedding.provider === "dev-local"
            ? resilience.localMaxConcurrency
            : resilience.remoteMaxConcurrency,
        enabled: true,
      },
    ];
    if (embedding.provider === "openrouter" && embedding.apiKey) {
      embeddingRanking.push(
        {
          id: "openrouter:nvidia/nemotron-3.5-embed-1b#2",
          provider: "openrouter",
          model: "nvidia/nemotron-3.5-embed-1b",
          apiKey: embedding.apiKey,
          baseUrl: embedding.baseUrl,
          dimensions: 0,
          timeoutMs: embedding.timeoutMs ?? 8000,
          maxConcurrency: resilience.remoteMaxConcurrency,
          enabled: true,
        },
        {
          id: "openrouter:cohere/embed-5-fast#3",
          provider: "openrouter",
          model: "cohere/embed-5-fast",
          apiKey: embedding.apiKey,
          baseUrl: embedding.baseUrl,
          dimensions: 0,
          timeoutMs: embedding.timeoutMs ?? 8000,
          maxConcurrency: resilience.remoteMaxConcurrency,
          enabled: true,
        },
        {
          id: "local-dinov2:Xenova/dinov2-small#4",
          provider: "local-dinov2",
          model: "Xenova/dinov2-small",
          apiKey: "",
          baseUrl: "",
          dimensions: 384,
          timeoutMs: 15_000,
          maxConcurrency: resilience.localMaxConcurrency,
          enabled: true,
        }
      );
    }
  }

  const tieBreaker: TieBreakerProviderConfig = {
    provider: parseTieBreakerProvider(
      options?.tieBreaker?.provider ?? fileProviders.tieBreaker.provider
    ),
    apiKey: (
      options?.tieBreaker?.apiKey ?? fileProviders.tieBreaker.apiKey
    ).trim(),
    baseUrl:
      (
        options?.tieBreaker?.baseUrl ?? fileProviders.tieBreaker.baseUrl
      ).trim() || DEFAULT_TIEBREAKER_BASE_URL,
    model:
      (options?.tieBreaker?.model ?? fileProviders.tieBreaker.model).trim() ||
      DEFAULT_TIEBREAKER_MODEL,
    timeoutMs: parseTimeoutMs(
      options?.tieBreaker?.timeoutMs ?? fileProviders.tieBreaker.timeoutMs
    ),
  };

  return {
    port: parseNumber(env.PORT, 3000),
    host: (env.HOST ?? "0.0.0.0").trim() || "0.0.0.0",
    trustProxy: parseBoolean(env.TRUST_PROXY, false),
    dataDir,
    dbPath: path.join(dataDir, "app.db"),
    uploadsDir: path.join(dataDir, "uploads"),
    webDistDir: path.join(REPO_ROOT, "web", "dist"),
    adminPassword: env.ADMIN_PASSWORD ?? DEFAULT_ADMIN_PASSWORD,
    sessionSecret: env.SESSION_SECRET ?? DEFAULT_SESSION_SECRET,
    providerConfigPath,
    embeddingProvider: embedding.provider,
    embeddingApiKey: embedding.apiKey,
    embeddingBaseUrl: embedding.baseUrl,
    embeddingModel: embedding.model,
    embeddingDimensions: embedding.dimensions ?? 0,
    embeddingTimeoutMs: embedding.timeoutMs ?? 8000,
    embeddingRanking,
    resilience,
    matchMinConfidence: parseMatchingNumber(
      options?.matching?.minConfidence ?? fileProviders.matching.minConfidence,
      "matching.minConfidence",
      DEFAULT_MATCH_MIN_CONFIDENCE
    ),
    matchMarginThreshold: parseMatchingNumber(
      options?.matching?.marginThreshold ??
        fileProviders.matching.marginThreshold,
      "matching.marginThreshold",
      DEFAULT_MATCH_MARGIN_THRESHOLD
    ),
    scanRateLimitMax: parsePositiveNumber(
      options?.rateLimits?.scan?.max ?? fileProviders.rateLimits.scan.max,
      "rateLimits.scan.max",
      DEFAULT_SCAN_RATE_LIMIT_MAX
    ),
    scanRateLimitWindowMs: parsePositiveNumber(
      options?.rateLimits?.scan?.windowMs ??
        fileProviders.rateLimits.scan.windowMs,
      "rateLimits.scan.windowMs",
      DEFAULT_SCAN_RATE_LIMIT_WINDOW_MS
    ),
    tieBreakerProvider: tieBreaker.provider,
    tieBreakerApiKey: tieBreaker.apiKey,
    tieBreakerBaseUrl: tieBreaker.baseUrl,
    tieBreakerModel: tieBreaker.model,
    tieBreakerTimeoutMs: tieBreaker.timeoutMs,
  };
}

export function hasDefaultSecrets(config: AppConfig): {
  defaultAdminPassword: boolean;
  defaultSessionSecret: boolean;
} {
  return {
    defaultAdminPassword: config.adminPassword === DEFAULT_ADMIN_PASSWORD,
    defaultSessionSecret: config.sessionSecret === DEFAULT_SESSION_SECRET,
  };
}
