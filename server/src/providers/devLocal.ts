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

const RGB_GRID = 12;
const LUMA_GRID = 9;
const RGB_DIMS = RGB_GRID * RGB_GRID * 3; // 432
const GRAD_DIMS = LUMA_GRID * (LUMA_GRID - 1) * 2; // 72 + 72 = 144
const TOTAL_DIMS = RGB_DIMS + GRAD_DIMS; // 576

export class DevLocalEmbeddingProvider implements EmbeddingProvider {
  readonly id = "dev-local";
  readonly providerName = "dev-local";
  readonly model = "dev-local";
  readonly dimensions = TOTAL_DIMS;

  async healthCheck(): Promise<ProviderHealthInfo> {
    return {
      healthy: true,
      provider: this.providerName,
      model: this.model,
      modelKey: this.id,
      dimensions: this.dimensions,
    };
  }

  async embedImage(
    imageBuffer: Buffer,
    mimeType: string,
    options?: EmbedImageOptions
  ): Promise<EmbeddingResult> {
    const startMs = performance.now();
    validateImageInput(imageBuffer, mimeType, this.providerName, this.model);

    if (options?.signal?.aborted) {
      throw new EmbeddingProviderError("dev-local request cancelled", {
        code: "CANCELLED",
        provider: this.providerName,
        model: this.model,
        retryable: false,
      });
    }

    let rgbRaw: Buffer;
    let lumaRaw: Buffer;
    try {
      const base = sharp(imageBuffer)
        .rotate()
        .flatten({ background: { r: 255, g: 255, b: 255 } });

      [rgbRaw, lumaRaw] = await Promise.all([
        base
          .clone()
          .resize(RGB_GRID, RGB_GRID, { fit: "fill", kernel: "cubic" })
          .removeAlpha()
          .toColorspace("srgb")
          .raw()
          .toBuffer(),
        base
          .clone()
          .resize(LUMA_GRID, LUMA_GRID, { fit: "fill", kernel: "cubic" })
          .greyscale()
          .raw()
          .toBuffer(),
      ]);
    } catch (err) {
      throw new EmbeddingProviderError(
        `Invalid image for dev-local: ${err instanceof Error ? err.message : String(err)}`,
        {
          code: "INVALID_INPUT",
          provider: this.providerName,
          model: this.model,
          retryable: false,
          cause: err,
        }
      );
    }

    const rgbVec = new Float32Array(RGB_DIMS);
    let rgbMean = 0;
    for (let i = 0; i < RGB_DIMS; i += 1) {
      rgbMean += rgbRaw[i];
    }
    rgbMean /= RGB_DIMS;

    let rgbSumSq = 0;
    for (let i = 0; i < RGB_DIMS; i += 1) {
      const val = rgbRaw[i] - rgbMean;
      rgbVec[i] = val;
      rgbSumSq += val * val;
    }

    if (rgbSumSq < 1e-6) {
      for (let i = 0; i < RGB_DIMS; i += 1) {
        rgbVec[i] = rgbRaw[i] + 1;
      }
    }

    const normRgb = l2Normalize(rgbVec);

    const gradVec = new Float32Array(GRAD_DIMS);
    let offset = 0;

    for (let y = 0; y < LUMA_GRID; y += 1) {
      const rowOffset = y * LUMA_GRID;
      for (let x = 0; x < LUMA_GRID - 1; x += 1) {
        gradVec[offset++] = lumaRaw[rowOffset + x + 1] - lumaRaw[rowOffset + x];
      }
    }

    for (let y = 0; y < LUMA_GRID - 1; y += 1) {
      const rowOffset = y * LUMA_GRID;
      const nextRowOffset = (y + 1) * LUMA_GRID;
      for (let x = 0; x < LUMA_GRID; x += 1) {
        gradVec[offset++] = lumaRaw[nextRowOffset + x] - lumaRaw[rowOffset + x];
      }
    }

    const normGrad = l2Normalize(gradVec);

    const combined = new Float32Array(TOTAL_DIMS);
    const rgbWeight = Math.sqrt(0.75);
    const gradWeight = Math.sqrt(0.25);

    for (let i = 0; i < RGB_DIMS; i += 1) {
      combined[i] = normRgb[i] * rgbWeight;
    }
    for (let i = 0; i < GRAD_DIMS; i += 1) {
      combined[RGB_DIMS + i] = normGrad[i] * gradWeight;
    }

    const vector = validateAndNormalizeEmbedding(
      combined,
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
