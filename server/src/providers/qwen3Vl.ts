import {
  classifyFetchError,
  classifyHttpStatus,
  combineAbortSignals,
  EmbeddingProviderError,
  validateAndNormalizeEmbedding,
  validateImageInput,
} from "./errors.js";
import type {
  EmbedImageOptions,
  EmbeddingProvider,
  EmbeddingResult,
} from "./types.js";

const DEFAULT_BASE_URL =
  "https://dashscope-intl.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding";
const DEFAULT_MODEL = "qwen3-vl-embedding";
const DEFAULT_DIMENSIONS = 1024;

export interface CloudEmbeddingOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  dimensions?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class Qwen3VlEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly providerName = "qwen3-vl";
  readonly model: string;
  readonly dimensions: number;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: CloudEmbeddingOptions) {
    if (!options.apiKey) {
      throw new EmbeddingProviderError(
        "embedding.apiKey is required in provider config for qwen3-vl provider",
        {
          code: "AUTH_ERROR",
          provider: "qwen3-vl",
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
    const dataUri = `data:${mimeType};base64,${base64}`;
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
          input: {
            contents: [{ image: dataUri }],
          },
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

    let json: { output?: { embeddings?: Array<{ embedding?: unknown }> } };
    try {
      json = (await res.json()) as {
        output?: { embeddings?: Array<{ embedding?: unknown }> };
      };
    } catch (err) {
      throw new EmbeddingProviderError(
        "Qwen3-VL embedding response is not valid JSON",
        {
          code: "MALFORMED_RESPONSE",
          provider: this.providerName,
          model: this.model,
          retryable: true,
          cause: err,
        }
      );
    }

    const raw = json?.output?.embeddings?.[0]?.embedding;
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new EmbeddingProviderError(
        "Qwen3-VL embedding response missing output.embeddings[0].embedding",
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
