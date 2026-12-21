import { l2Normalize } from "../vectorIndex.js";

export type EmbeddingErrorCode =
  | "INVALID_INPUT"
  | "AUTH_ERROR"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "CANCELLED"
  | "UPSTREAM_ERROR"
  | "MALFORMED_RESPONSE"
  | "UNAVAILABLE";

export interface EmbeddingProviderErrorOptions {
  code: EmbeddingErrorCode;
  provider: string;
  model?: string;
  statusCode?: number;
  retryable?: boolean;
  retryAfterMs?: number;
  cause?: unknown;
}

const DEFAULT_RETRYABLE: Record<EmbeddingErrorCode, boolean> = {
  INVALID_INPUT: false,
  AUTH_ERROR: false,
  RATE_LIMITED: true,
  TIMEOUT: true,
  CANCELLED: false,
  UPSTREAM_ERROR: true,
  MALFORMED_RESPONSE: true,
  UNAVAILABLE: true,
};

export class EmbeddingProviderError extends Error {
  readonly code: EmbeddingErrorCode;
  readonly provider: string;
  readonly model?: string;
  readonly statusCode?: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  override readonly cause?: unknown;

  constructor(message: string, options: EmbeddingProviderErrorOptions) {
    super(message);
    this.name = "EmbeddingProviderError";
    this.code = options.code;
    this.provider = options.provider;
    this.model = options.model;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable ?? DEFAULT_RETRYABLE[options.code];
    this.retryAfterMs = options.retryAfterMs;
    this.cause = options.cause;
  }
}

export function isEmbeddingProviderError(err: unknown): err is EmbeddingProviderError {
  return err instanceof EmbeddingProviderError;
}

export function isRetryableEmbeddingError(err: unknown): boolean {
  if (err instanceof EmbeddingProviderError) {
    return err.retryable;
  }
  return false;
}

export function parseRetryAfterMs(headerValue: string | null | undefined): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? delta : 0;
  }

  return undefined;
}

export function classifyHttpStatus(
  status: number,
  provider: string,
  model: string,
  bodySnippet: string,
  retryAfterHeader?: string | null
): EmbeddingProviderError {
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
  const suffix = bodySnippet ? `: ${bodySnippet.slice(0, 300)}` : "";

  if (status === 401 || status === 403) {
    return new EmbeddingProviderError(
      `${provider} authentication failed (${status})${suffix}`,
      {
        code: "AUTH_ERROR",
        provider,
        model,
        statusCode: status,
        retryable: false,
      }
    );
  }

  if (status === 429) {
    return new EmbeddingProviderError(
      `${provider} rate limited (${status})${suffix}`,
      {
        code: "RATE_LIMITED",
        provider,
        model,
        statusCode: status,
        retryable: true,
        retryAfterMs,
      }
    );
  }

  if (status === 408 || status === 504) {
    return new EmbeddingProviderError(
      `${provider} request timed out (${status})${suffix}`,
      {
        code: "TIMEOUT",
        provider,
        model,
        statusCode: status,
        retryable: true,
        retryAfterMs,
      }
    );
  }

  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return new EmbeddingProviderError(
      `${provider} rejected input (${status})${suffix}`,
      {
        code: "INVALID_INPUT",
        provider,
        model,
        statusCode: status,
        retryable: false,
      }
    );
  }

  if (status === 402) {
    return new EmbeddingProviderError(
      `${provider} quota or credits exhausted (${status})${suffix}`,
      {
        code: "UNAVAILABLE",
        provider,
        model,
        statusCode: status,
        retryable: false,
      }
    );
  }

  if (status >= 500) {
    return new EmbeddingProviderError(
      `${provider} upstream error (${status})${suffix}`,
      {
        code: "UPSTREAM_ERROR",
        provider,
        model,
        statusCode: status,
        retryable: true,
        retryAfterMs,
      }
    );
  }

  return new EmbeddingProviderError(
    `${provider} request failed (${status})${suffix}`,
    {
      code: "UPSTREAM_ERROR",
      provider,
      model,
      statusCode: status,
      retryable: false,
    }
  );
}

export function classifyFetchError(
  err: unknown,
  provider: string,
  model: string,
  callerSignal?: AbortSignal
): EmbeddingProviderError {
  if (err instanceof EmbeddingProviderError) {
    return err;
  }

  if (callerSignal?.aborted) {
    return new EmbeddingProviderError(`${provider} request cancelled`, {
      code: "CANCELLED",
      provider,
      model,
      retryable: false,
      cause: err,
    });
  }

  const name = err instanceof Error ? err.name : "";
  const message = err instanceof Error ? err.message : String(err);

  if (name === "TimeoutError" || /timed?\s*out/i.test(message)) {
    return new EmbeddingProviderError(`${provider} request timed out: ${message}`, {
      code: "TIMEOUT",
      provider,
      model,
      retryable: true,
      cause: err,
    });
  }

  if (name === "AbortError") {
    return new EmbeddingProviderError(`${provider} request aborted: ${message}`, {
      code: "TIMEOUT",
      provider,
      model,
      retryable: true,
      cause: err,
    });
  }

  return new EmbeddingProviderError(`${provider} network error: ${message}`, {
    code: "UPSTREAM_ERROR",
    provider,
    model,
    retryable: true,
    cause: err,
  });
}

export function validateImageInput(
  imageBuffer: Buffer,
  mimeType: string,
  provider: string,
  model: string
): void {
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new EmbeddingProviderError("Image buffer is empty", {
      code: "INVALID_INPUT",
      provider,
      model,
      retryable: false,
    });
  }
  const normalizedMime = mimeType.trim().toLowerCase();
  if (
    !normalizedMime ||
    (!normalizedMime.startsWith("image/") && normalizedMime !== "application/octet-stream")
  ) {
    throw new EmbeddingProviderError(
      `Unsupported image MIME type: ${mimeType || "(empty)"}`,
      {
        code: "INVALID_INPUT",
        provider,
        model,
        retryable: false,
      }
    );
  }
}

export function validateAndNormalizeEmbedding(
  raw: unknown,
  expectedDimensions: number | undefined,
  provider: string,
  model: string
): Float32Array {
  if (!Array.isArray(raw) && !(raw instanceof Float32Array)) {
    throw new EmbeddingProviderError(
      `${provider} returned non-array embedding`,
      {
        code: "MALFORMED_RESPONSE",
        provider,
        model,
        retryable: true,
      }
    );
  }

  if (raw.length === 0) {
    throw new EmbeddingProviderError(
      `${provider} returned an empty embedding vector`,
      {
        code: "MALFORMED_RESPONSE",
        provider,
        model,
        retryable: true,
      }
    );
  }

  if (
    expectedDimensions !== undefined &&
    expectedDimensions > 0 &&
    raw.length !== expectedDimensions
  ) {
    throw new EmbeddingProviderError(
      `${provider} returned ${raw.length} dimensions, expected ${expectedDimensions}`,
      {
        code: "MALFORMED_RESPONSE",
        provider,
        model,
        retryable: true,
      }
    );
  }

  const vec = new Float32Array(raw.length);
  let sumSq = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const val = Number(raw[i]);
    if (!Number.isFinite(val)) {
      throw new EmbeddingProviderError(
        `${provider} returned non-finite value at index ${i}`,
        {
          code: "MALFORMED_RESPONSE",
          provider,
          model,
          retryable: true,
        }
      );
    }
    vec[i] = val;
    sumSq += val * val;
  }

  if (sumSq === 0 || !Number.isFinite(sumSq)) {
    throw new EmbeddingProviderError(
      `${provider} returned a zero-norm embedding vector`,
      {
        code: "MALFORMED_RESPONSE",
        provider,
        model,
        retryable: true,
      }
    );
  }

  return l2Normalize(vec);
}

export function combineAbortSignals(
  timeoutMs: number,
  callerSignal?: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Timed out after ${timeoutMs}ms`, "TimeoutError"));
  }, timeoutMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? new DOMException("Aborted", "AbortError"));
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}
