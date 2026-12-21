import {
  classifyFetchError,
  classifyHttpStatus,
  combineAbortSignals,
  EmbeddingProviderError,
  validateAndNormalizeEmbedding,
  validateImageInput,
} from "./errors.js";
import type { CloudEmbeddingOptions } from "./qwen3Vl.js";
import type {
  EmbedImageOptions,
  EmbeddingProvider,
  EmbeddingResult,
} from "./types.js";

const DEFAULT_BASE_URL = "https://api.jina.ai/v1/embeddings";
const DEFAULT_MODEL = "jina-clip-v2";
const DEFAULT_DIMENSIONS = 1024;

export class JinaClipEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly providerName = "jina-clip-v2";
  readonly model: string;
  readonly dimensions: number;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: CloudEmbeddingOptions) {
    if (!options.apiKey) {
      throw new EmbeddingProviderError(
        "embedding.apiKey is required in provider config for jina-clip-v2 provider",
        {
          code: "AUTH_ERROR",
          provider: "jina-clip-v2",
          model: options.model || DEFAULT_MODEL,
          retryable: false,
        }
      );
    }
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl || DEFAULT_BASE_URL;
    this.model = options.model || DEFAULT_MODEL;
    this.id = this.model;
    this.dimensions = options.dimensions ?? DEFAULT_DIMENSIONS;
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async embedImage(
    imageBuffer: Buffer,
    mimeType: string,
    options?: EmbedImageOptions
  ): Promise<EmbeddingResult> {
    const startMs = performance.now();
    validateImageInput(imageBuffer, mimeType, this.providerName, this.model);

    const base64 = imageBuffer.toString("base64");
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    const { signal, cleanup } = combineAbortSignals(timeoutMs, options?.signal);

    let res: Response;
    try {
      res = await this.fetchImpl(this.baseUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.model,
          input: [{ image: base64 }],
        }),
        signal,
      });
    } catch (err) {
      throw classifyFetchError(err, this.providerName, this.model, options?.signal);
    } finally {
      cleanup();
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw classifyHttpStatus(
        res.status,
        this.providerName,
        this.model,
        text,
        res.headers.get("retry-after")
      );
    }

    let json: { data?: Array<{ embedding?: unknown }> };
    try {
      json = (await res.json()) as { data?: Array<{ embedding?: unknown }> };
    } catch (err) {
      throw new EmbeddingProviderError(
        "Jina CLIP embedding response is not valid JSON",
        {
          code: "MALFORMED_RESPONSE",
          provider: this.providerName,
          model: this.model,
          retryable: true,
          cause: err,
        }
      );
    }

    const raw = json?.data?.[0]?.embedding;
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new EmbeddingProviderError(
        "Jina CLIP embedding response missing data[0].embedding",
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
      this.dimensions,
      this.providerName,
      this.model
    );

    return {
      vector,
      provider: this.providerName,
      model: this.model,
      modelKey: this.id,
      dimensions: vector.length,
      durationMs: Math.round((performance.now() - startMs) * 100) / 100,
    };
  }
}
