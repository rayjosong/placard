import path from "node:path";
import sharp from "sharp";
import { l2Normalize } from "../vectorIndex.js";
import {
  EmbeddingProviderError,
  validateAndNormalizeEmbedding,
  validateImageInput,
} from "./errors.js";
import type {
  EmbedImageOptions,
  EmbeddingProvider,
  EmbeddingResult,
  ProviderHealthInfo,
} from "./types.js";

const DEFAULT_MODEL = "Xenova/dinov2-small";
const DEFAULT_DIMENSIONS = 384;

function inferDinov2Dimensions(model: string): number {
  const lower = model.toLowerCase();
  if (lower.includes("dinov2-giant")) return 1536;
  if (lower.includes("dinov2-large")) return 1024;
  if (lower.includes("dinov2-base")) return 768;
  return DEFAULT_DIMENSIONS;
}

export interface LocalDinov2Options {
  model?: string;
  cacheDir?: string;
  dtype?: "q8" | "fp32" | "fp16" | "uint8";
  dimensions?: number;
}

interface TensorLike {
  data: Float32Array | number[];
  dims: number[];
}

type FeatureExtractorFn = (
  input: unknown,
  options?: Record<string, unknown>
) => Promise<TensorLike>;

function poolEmbeddingTensor(tensor: TensorLike): Float32Array {
  const { data, dims } = tensor;

  // [1, D] or [D]
  if (dims.length === 1 || (dims.length === 2 && dims[0] === 1)) {
    return l2Normalize(Float32Array.from(data));
  }

  // [1, N, D] (DINOv2 token sequence: token 0 is CLS, tokens 1..N-1 are patches)
  if (dims.length === 3 && dims[0] === 1) {
    const seqLen = dims[1];
    const hiddenSize = dims[2];
    const cls = new Float32Array(hiddenSize);
    for (let d = 0; d < hiddenSize; d += 1) {
      cls[d] = data[d];
    }

    if (seqLen <= 1) {
      return l2Normalize(cls);
    }

    const patchMean = new Float32Array(hiddenSize);
    const patchCount = seqLen - 1;
    for (let t = 1; t < seqLen; t += 1) {
      const base = t * hiddenSize;
      for (let d = 0; d < hiddenSize; d += 1) {
        patchMean[d] += data[base + d];
      }
    }
    for (let d = 0; d < hiddenSize; d += 1) {
      patchMean[d] /= patchCount;
    }

    const normCls = l2Normalize(cls);
    const normPatch = l2Normalize(patchMean);
    const combined = new Float32Array(hiddenSize);
    for (let d = 0; d < hiddenSize; d += 1) {
      combined[d] = normCls[d] + normPatch[d];
    }
    return l2Normalize(combined);
  }

  return l2Normalize(Float32Array.from(data));
}

export class LocalDinov2EmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly providerName = "local-dinov2";
  readonly model: string;
  readonly dimensions: number;

  private readonly cacheDir: string | undefined;
  private readonly dtype: "q8" | "fp32" | "fp16" | "uint8";
  private inferenceQueue: Promise<void> = Promise.resolve();
  private loaderPromise: Promise<{
    extractor: FeatureExtractorFn;
    RawImage: new (
      data: Uint8ClampedArray,
      width: number,
      height: number,
      channels: 1 | 2 | 3 | 4
    ) => unknown;
  }> | null = null;
  private loaded = false;

  constructor(options: LocalDinov2Options = {}) {
    this.model = options.model || DEFAULT_MODEL;
    this.cacheDir = options.cacheDir ? path.resolve(options.cacheDir) : undefined;
    this.dtype = options.dtype ?? "uint8";
    this.dimensions = options.dimensions ?? inferDinov2Dimensions(this.model);
    this.id = `local:${this.model}`;
  }

  private async loadModel() {
    if (!this.loaderPromise) {
      this.loaderPromise = (async () => {
        const transformers = await import("@huggingface/transformers");
        if (this.cacheDir) {
          transformers.env.cacheDir = this.cacheDir;
        }
        const extractor = (await transformers.pipeline(
          "image-feature-extraction",
          this.model,
          { dtype: this.dtype }
        )) as unknown as FeatureExtractorFn;
        this.loaded = true;
        return {
          extractor,
          RawImage: transformers.RawImage,
        };
      })().catch((err) => {
        this.loaderPromise = null;
        this.loaded = false;
        throw new EmbeddingProviderError(
          `Failed to load local DINOv2 model "${this.model}": ${err instanceof Error ? err.message : String(err)}`,
          {
            code: "UNAVAILABLE",
            provider: this.providerName,
            model: this.model,
            retryable: false,
            cause: err,
          }
        );
      });
    }
    return this.loaderPromise;
  }

  async warmup(): Promise<void> {
    await this.loadModel();
  }

  async healthCheck(): Promise<ProviderHealthInfo> {
    return {
      healthy: true,
      provider: this.providerName,
      model: this.model,
      modelKey: this.id,
      dimensions: this.dimensions,
      message: this.loaded ? "Model loaded" : "Model lazy-loaded on first request",
    };
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.inferenceQueue.then(fn, fn);
    this.inferenceQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async embedImage(
    imageBuffer: Buffer,
    mimeType: string,
    options?: EmbedImageOptions
  ): Promise<EmbeddingResult> {
    const startMs = performance.now();
    validateImageInput(imageBuffer, mimeType, this.providerName, this.model);

    if (options?.signal?.aborted) {
      throw new EmbeddingProviderError("local-dinov2 request cancelled", {
        code: "CANCELLED",
        provider: this.providerName,
        model: this.model,
        retryable: false,
      });
    }

    // Decode with sharp outside the inference lock so image decoding can overlap
    // with model execution, while ONNX runtime execution remains serialized.
    let decoded: { data: Buffer; info: { width: number; height: number } };
    try {
      decoded = await sharp(imageBuffer)
        .rotate()
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .removeAlpha()
        .toColorspace("srgb")
        .raw()
        .toBuffer({ resolveWithObject: true });
    } catch (err) {
      throw new EmbeddingProviderError(
        `Invalid image for local-dinov2: ${err instanceof Error ? err.message : String(err)}`,
        {
          code: "INVALID_INPUT",
          provider: this.providerName,
          model: this.model,
          retryable: false,
          cause: err,
        }
      );
    }

    return this.enqueue(async () => {
      if (options?.signal?.aborted) {
        throw new EmbeddingProviderError("local-dinov2 request cancelled", {
          code: "CANCELLED",
          provider: this.providerName,
          model: this.model,
          retryable: false,
        });
      }

      const { extractor, RawImage } = await this.loadModel();

      const rawImage = new RawImage(
        new Uint8ClampedArray(
          decoded.data.buffer,
          decoded.data.byteOffset,
          decoded.data.byteLength
        ),
        decoded.info.width,
        decoded.info.height,
        3
      );

      const output = await extractor(rawImage);
      const pooled = poolEmbeddingTensor(output);
      const vector = validateAndNormalizeEmbedding(
        pooled,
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
    });
  }
}
