import { fetch as undiciFetch, type Dispatcher } from "undici";
import { logStructured } from "../logger.js";
import {
  classifyFetchError,
  classifyHttpStatus,
  combineAbortSignals,
  EmbeddingProviderError,
  parseRetryAfterMs,
  validateAndNormalizeEmbedding,
  validateImageInput,
} from "./errors.js";
import { getSharedHttpDispatcher } from "./httpClient.js";
import type {
  EmbedImageOptions,
  EmbeddingProvider,
  EmbeddingResult,
  ProviderHealthInfo,
} from "./types.js";

export const DEFAULT_OPENROUTER_BASE_URL =
  "https://openrouter.ai/api/v1/embeddings";
export const DEFAULT_OPENROUTER_MODEL = "google/gemini-embedding-2";

export interface OpenRouterProviderRouting {
  sort?: "latency" | "price" | "throughput";
  allowFallbacks?: boolean;
  order?: string[];
  ignore?: string[];
  only?: string[];
}

export interface OpenRouterEmbeddingOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  dimensions?: number;
  passDimensions?: boolean;
  timeoutMs?: number;
  httpReferer?: string;
  appTitle?: string;
  providerRouting?: OpenRouterProviderRouting;
  dispatcher?: Dispatcher;
  fetchImpl?: typeof fetch;
}

interface OpenRouterErrorPayload {
  error?: {
    code?: number | string;
    message?: string;
    metadata?: Record<string, unknown>;
  };
  data?: Array<{
    embedding?: unknown;
    index?: number;
  }>;
  model?: string;
}

function buildOpenRouterEmbeddingsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/embeddings")) {
    return trimmed;
  }
  return `${trimmed}/embeddings`;
}

export class OpenRouterEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly providerName = "openrouter";
  readonly model: string;
  readonly dimensions: number;

  private readonly apiKey: string;
  private readonly endpointUrl: string;
  private readonly passDimensions: boolean;
  private readonly timeoutMs: number;
  private readonly httpReferer?: string;
  private readonly appTitle?: string;
  private readonly providerRouting: OpenRouterProviderRouting;
  private readonly dispatcher?: Dispatcher;
  private readonly fetchImpl: typeof fetch;
  private readonly usesCustomFetch: boolean;

  constructor(options: OpenRouterEmbeddingOptions) {
    if (!options.apiKey || !options.apiKey.trim()) {
      throw new EmbeddingProviderError(
        "OPENROUTER_API_KEY / embedding.apiKey is required for openrouter provider",
        {
          code: "AUTH_ERROR",
          provider: "openrouter",
          model: options.model || DEFAULT_OPENROUTER_MODEL,
          retryable: false,
        }
      );
    }

    this.apiKey = options.apiKey.trim();
    this.endpointUrl = buildOpenRouterEmbeddingsUrl(
      options.baseUrl || DEFAULT_OPENROUTER_BASE_URL
    );
    this.model = (options.model || DEFAULT_OPENROUTER_MODEL).trim();
    this.id = this.model;
    this.dimensions = options.dimensions ?? 0;
    this.passDimensions =
      options.passDimensions ?? (this.dimensions > 0);
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.httpReferer = options.httpReferer;
    this.appTitle = options.appTitle;
    this.providerRouting = {
      sort: options.providerRouting?.sort ?? "latency",
      allowFallbacks: options.providerRouting?.allowFallbacks ?? true,
      order: options.providerRouting?.order,
      ignore: options.providerRouting?.ignore,
      only: options.providerRouting?.only,
    };
    this.usesCustomFetch = Boolean(options.fetchImpl);
    this.fetchImpl =
      options.fetchImpl ?? (undiciFetch as unknown as typeof fetch);
    this.dispatcher =
      options.dispatcher ??
      (this.usesCustomFetch ? undefined : getSharedHttpDispatcher());
  }

  async healthCheck(): Promise<ProviderHealthInfo> {
    return {
      healthy: true,
      provider: this.providerName,
      model: this.model,
      modelKey: this.id,
      dimensions: this.dimensions,
      message: "Configured",
    };
  }

  async embedImage(
    imageBuffer: Buffer,
    mimeType: string,
    options?: EmbedImageOptions
  ): Promise<EmbeddingResult> {
    const startMs = performance.now();
    validateImageInput(imageBuffer, mimeType, this.providerName, this.model);

    const dataUri = `data:${mimeType};base64,${imageBuffer.toString("base64")}`;
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    const { signal, cleanup } = combineAbortSignals(timeoutMs, options?.signal);

    const providerPrefs: Record<string, unknown> = {
      allow_fallbacks: this.providerRouting.allowFallbacks,
    };
    if (this.providerRouting.sort) {
      providerPrefs.sort = this.providerRouting.sort;
    }
    if (this.providerRouting.order?.length) {
      providerPrefs.order = this.providerRouting.order;
    }
    if (this.providerRouting.ignore?.length) {
      providerPrefs.ignore = this.providerRouting.ignore;
    }
    if (this.providerRouting.only?.length) {
      providerPrefs.only = this.providerRouting.only;
    }

    const requestBody: Record<string, unknown> = {
      model: this.model,
      input: [
        {
          content: [
            {
              type: "image_url",
              image_url: { url: dataUri },
            },
          ],
        },
      ],
      encoding_format: "float",
      provider: providerPrefs,
    };

    if (this.passDimensions && this.dimensions > 0) {
      requestBody.dimensions = this.dimensions;
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
    };
    if (this.httpReferer) {
      headers["HTTP-Referer"] = this.httpReferer;
    }
    if (this.appTitle) {
      headers["X-Title"] = this.appTitle;
    }

    const fetchInit: RequestInit & { dispatcher?: Dispatcher } = {
      method: "POST",
      headers,
      body: JSON.stringify(requestBody),
      signal,
    };
    if (this.dispatcher) {
      fetchInit.dispatcher = this.dispatcher;
    }

    let res: Response;
    try {
      res = await this.fetchImpl(this.endpointUrl, fetchInit);
    } catch (err) {
      const classified = classifyFetchError(
        err,
        this.providerName,
        this.model,
        options?.signal
      );
      logStructured("warn", "embedding.provider_error", {
        provider: this.providerName,
        model: this.model,
        code: classified.code,
        retryable: classified.retryable,
        durationMs: Math.round(performance.now() - startMs),
      });
      throw classified;
    } finally {
      cleanup();
    }

    if (!res.ok) {
      const rawText = await res.text().catch(() => "");
      const retryAfterHeader = res.headers.get("retry-after");
      let messageSnippet = rawText;
      try {
        const parsedErr = JSON.parse(rawText) as OpenRouterErrorPayload;
        if (parsedErr?.error?.message) {
          messageSnippet = parsedErr.error.message;
        }
      } catch {
        // Keep rawText snippet
      }

      const classified = classifyHttpStatus(
        res.status,
        this.providerName,
        this.model,
        messageSnippet,
        retryAfterHeader
      );
      logStructured("warn", "embedding.provider_http_error", {
        provider: this.providerName,
        model: this.model,
        status: res.status,
        code: classified.code,
        retryable: classified.retryable,
        retryAfterMs: classified.retryAfterMs,
        rateLimitRemaining: res.headers.get("x-ratelimit-remaining") ?? undefined,
        durationMs: Math.round(performance.now() - startMs),
      });
      throw classified;
    }

    let json: OpenRouterErrorPayload;
    try {
      json = (await res.json()) as OpenRouterErrorPayload;
    } catch (err) {
      throw new EmbeddingProviderError(
        "OpenRouter embedding response is not valid JSON",
        {
          code: "MALFORMED_RESPONSE",
          provider: this.providerName,
          model: this.model,
          retryable: true,
          cause: err,
        }
      );
    }

    if (json?.error) {
      const errCodeNum =
        typeof json.error.code === "number" ? json.error.code : 502;
      const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
      const classified = classifyHttpStatus(
        errCodeNum,
        this.providerName,
        this.model,
        json.error.message ?? "OpenRouter inline error",
        retryAfterMs !== undefined ? String(retryAfterMs / 1000) : null
      );
      throw classified;
    }

    const raw = json?.data?.[0]?.embedding;
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new EmbeddingProviderError(
        "OpenRouter embedding response missing data[0].embedding",
        {
          code: "MALFORMED_RESPONSE",
          provider: this.providerName,
          model: this.model,
          retryable: true,
        }
      );
    }

    const vector = validateAndNormalizeEmbedding(
      raw,
      this.dimensions > 0 ? this.dimensions : undefined,
      this.providerName,
      this.model
    );

    const durationMs = Math.round((performance.now() - startMs) * 100) / 100;
    logStructured("debug", "embedding.provider_success", {
      provider: this.providerName,
      model: this.model,
      dimensions: vector.length,
      durationMs,
    });

    return {
      vector,
      provider: this.providerName,
      model: this.model,
      modelKey: this.id,
      dimensions: vector.length,
      durationMs,
    };
  }
}
