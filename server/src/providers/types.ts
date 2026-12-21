export interface EmbeddingResult {
  vector: Float32Array;
  provider: string;
  model: string;
  modelKey: string;
  dimensions: number;
  durationMs: number;
}

export interface EmbedImageOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ProviderHealthInfo {
  healthy: boolean;
  provider: string;
  model: string;
  modelKey: string;
  dimensions: number;
  latencyMs?: number;
  message?: string;
}

export interface EmbeddingProvider {
  /**
   * Canonical model/index identifier persisted in `reference_images.embedding_model`
   * (e.g., `local:Xenova/dinov2-small`, `google/gemini-embedding-2`, `dev-local`).
   */
  readonly id: string;
  /** Provider implementation name (e.g., `openrouter`, `local-dinov2`, `jina-clip-v2`). */
  readonly providerName: string;
  /** Model identifier within the provider. */
  readonly model: string;
  /** Expected embedding vector dimensions. */
  readonly dimensions: number;
  /** Optional model warmup (used by local inference). */
  warmup?(): Promise<void>;
  /** Embed an image buffer and return a validated, L2-normalized EmbeddingResult. */
  embedImage(
    imageBuffer: Buffer,
    mimeType: string,
    options?: EmbedImageOptions
  ): Promise<EmbeddingResult>;
  /** Optional health check. */
  healthCheck?(): Promise<ProviderHealthInfo>;
}

export interface TieBreakerCandidate {
  artworkId: string;
  title: string;
  imageBuffer: Buffer;
  mimeType?: string;
}

export interface TieBreakerResult {
  bestArtworkId: string | null;
  confidence: "high" | "medium" | "low";
}

export interface TieBreakerProvider {
  readonly id: string;
  rerank(
    queryImage: Buffer,
    candidates: TieBreakerCandidate[]
  ): Promise<TieBreakerResult>;
}
