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

const DEFAULT_BASE_URL =
  "https://ark.cn-beijing.volces.com/api/v3/embeddings/multimodal";
const DEFAULT_MODEL = "doubao-embedding-vision";
const DEFAULT_DIMENSIONS = 1024;

export class DoubaoVisionEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly providerName = "doubao-vision";
  readonly model: string;
  readonly dimensions: number;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: CloudEmbeddingOptions) {
    if (!options.apiKey) {
      throw new EmbeddingProviderError(
        "embedding.apiKey is required in provider config for doubao-vision provider",
        {
          code: "AUTH_ERROR",
          provider: "doubao-vision",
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
          input: [
            {
              type: "image_url",
              image_url: { url: dataUri },
            },
          ],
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

    let json: { data?: { embedding?: unknown } | Array<{ embedding?: unknown }> };
    try {
      json = (await res.json()) as {
        data?: { embedding?: unknown } | Array<{ embedding?: unknown }>;
      };
    } catch (err) {
      throw new EmbeddingProviderError(
        "Doubao Vision embedding response is not valid JSON",
        {
          code: "MALFORMED_RESPONSE",
          provider: this.providerName,
          model: this.model,
          retryable: true,
          cause: err,
        }
      );
    }

    const raw = Array.isArray(json?.data)
      ? json.data[0]?.embedding
      : json?.data?.embedding;

    if (!Array.isArray(raw) || raw.length === 0) {
      throw new EmbeddingProviderError(
        "Doubao Vision embedding response missing data.embedding",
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
