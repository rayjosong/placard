import path from "node:path";
import type { AppConfig, RankedProviderConfig } from "../config.js";
import { DevLocalEmbeddingProvider } from "./devLocal.js";
import { DoubaoVisionEmbeddingProvider } from "./doubaoVision.js";
import { JinaClipEmbeddingProvider } from "./jinaClip.js";
import { LocalDinov2EmbeddingProvider } from "./localDinov2.js";
import {
  DisabledTieBreakerProvider,
  OpenAiCompatTieBreakerProvider,
} from "./openaiCompatTieBreaker.js";
import { OpenRouterEmbeddingProvider } from "./openrouter.js";
import { Qwen3VlEmbeddingProvider } from "./qwen3Vl.js";
import type { EmbeddingProvider, TieBreakerProvider } from "./types.js";

export interface RankedProviderInstance {
  config: RankedProviderConfig;
  provider: EmbeddingProvider;
}

export function createEmbeddingProvider(config: AppConfig): EmbeddingProvider {
  switch (config.embeddingProvider) {
    case "dev-local":
      return new DevLocalEmbeddingProvider();
    case "local-dinov2":
      return new LocalDinov2EmbeddingProvider({
        model: config.embeddingModel || undefined,
        cacheDir: path.join(config.dataDir, "models"),
        dimensions: config.embeddingDimensions || undefined,
      });
    case "openrouter":
      return new OpenRouterEmbeddingProvider({
        apiKey: config.embeddingApiKey,
        baseUrl: config.embeddingBaseUrl || undefined,
        model: config.embeddingModel || undefined,
        dimensions: config.embeddingDimensions || undefined,
        timeoutMs: config.embeddingTimeoutMs,
      });
    case "qwen3-vl":
      return new Qwen3VlEmbeddingProvider({
        apiKey: config.embeddingApiKey,
        baseUrl: config.embeddingBaseUrl || undefined,
        model: config.embeddingModel || undefined,
        dimensions: config.embeddingDimensions || undefined,
        timeoutMs: config.embeddingTimeoutMs,
      });
    case "jina-clip-v2":
      return new JinaClipEmbeddingProvider({
        apiKey: config.embeddingApiKey,
        baseUrl: config.embeddingBaseUrl || undefined,
        model: config.embeddingModel || undefined,
        dimensions: config.embeddingDimensions || undefined,
        timeoutMs: config.embeddingTimeoutMs,
      });
    case "doubao-vision":
      return new DoubaoVisionEmbeddingProvider({
        apiKey: config.embeddingApiKey,
        baseUrl: config.embeddingBaseUrl || undefined,
        model: config.embeddingModel || undefined,
        dimensions: config.embeddingDimensions || undefined,
        timeoutMs: config.embeddingTimeoutMs,
      });
  }
}

export function createRankedEmbeddingProviders(
  config: AppConfig
): RankedProviderInstance[] {
  const instances: RankedProviderInstance[] = [];
  const localSingletons = new Map<string, LocalDinov2EmbeddingProvider>();

  for (const entry of config.embeddingRanking) {
    if (!entry.enabled) continue;

    try {
      let provider: EmbeddingProvider;
      switch (entry.provider) {
        case "dev-local":
          provider = new DevLocalEmbeddingProvider();
          break;
        case "local-dinov2": {
          const modelKey = entry.model || "Xenova/dinov2-small";
          let existing = localSingletons.get(modelKey);
          if (!existing) {
            existing = new LocalDinov2EmbeddingProvider({
              model: entry.model || undefined,
              cacheDir: path.join(config.dataDir, "models"),
              dimensions: entry.dimensions || undefined,
            });
            localSingletons.set(modelKey, existing);
          }
          provider = existing;
          break;
        }
        case "openrouter":
          if (!entry.apiKey) continue;
          provider = new OpenRouterEmbeddingProvider({
            apiKey: entry.apiKey,
            baseUrl: entry.baseUrl || undefined,
            model: entry.model || undefined,
            dimensions: entry.dimensions || undefined,
            timeoutMs: entry.timeoutMs,
          });
          break;
        case "qwen3-vl":
          if (!entry.apiKey) continue;
          provider = new Qwen3VlEmbeddingProvider({
            apiKey: entry.apiKey,
            baseUrl: entry.baseUrl || undefined,
            model: entry.model || undefined,
            dimensions: entry.dimensions || undefined,
            timeoutMs: entry.timeoutMs,
          });
          break;
        case "jina-clip-v2":
          if (!entry.apiKey) continue;
          provider = new JinaClipEmbeddingProvider({
            apiKey: entry.apiKey,
            baseUrl: entry.baseUrl || undefined,
            model: entry.model || undefined,
            dimensions: entry.dimensions || undefined,
            timeoutMs: entry.timeoutMs,
          });
          break;
        case "doubao-vision":
          if (!entry.apiKey) continue;
          provider = new DoubaoVisionEmbeddingProvider({
            apiKey: entry.apiKey,
            baseUrl: entry.baseUrl || undefined,
            model: entry.model || undefined,
            dimensions: entry.dimensions || undefined,
            timeoutMs: entry.timeoutMs,
          });
          break;
      }
      instances.push({ config: entry, provider });
    } catch {
      // Skip misconfigured optional fallback entries; primary validation is handled at startup if needed.
    }
  }

  return instances;
}

export function createTieBreakerProvider(config: AppConfig): TieBreakerProvider {
  if (config.tieBreakerProvider === "openai-compat" && config.tieBreakerApiKey) {
    return new OpenAiCompatTieBreakerProvider({
      apiKey: config.tieBreakerApiKey,
      baseUrl: config.tieBreakerBaseUrl,
      model: config.tieBreakerModel,
      timeoutMs: config.tieBreakerTimeoutMs,
    });
  }
  return new DisabledTieBreakerProvider();
}
