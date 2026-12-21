import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { hasDefaultSecrets, loadConfig } from "./config.js";
import { openDatabase } from "./db.js";
import { ensureUploadsDir } from "./images.js";
import { logStructured } from "./logger.js";
import { EmbeddingOrchestrator } from "./pipeline/orchestrator.js";
import {
  createEmbeddingProvider,
  createRankedEmbeddingProviders,
  createTieBreakerProvider,
} from "./providers/factory.js";
import { closeSharedHttpDispatcher } from "./providers/httpClient.js";
import { VectorIndex } from "./vectorIndex.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const defaults = hasDefaultSecrets(config);
  if (defaults.defaultAdminPassword || defaults.defaultSessionSecret) {
    const which = [
      defaults.defaultAdminPassword ? "ADMIN_PASSWORD" : null,
      defaults.defaultSessionSecret ? "SESSION_SECRET" : null,
    ]
      .filter(Boolean)
      .join(" and ");
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        `${which} still set to the published default value. ` +
          "Set strong unique values in the environment before deploying."
      );
    }
    console.warn(
      `WARNING: ${which} still set to the default value. ` +
        "This is only safe for local development."
    );
  }
  await ensureUploadsDir(config.uploadsDir);

  const db = openDatabase(config.dbPath);
  const embeddingProvider = createEmbeddingProvider(config);
  const rankedProviders = createRankedEmbeddingProviders(config);
  const tieBreakerProvider = createTieBreakerProvider(config);

  const slots =
    rankedProviders.length > 0
      ? rankedProviders.map((r) => ({
          id: r.config.id,
          provider: r.provider,
          maxConcurrency: r.config.maxConcurrency,
          timeoutMs: r.config.timeoutMs,
        }))
      : [
          {
            id: embeddingProvider.id,
            provider: embeddingProvider,
            maxConcurrency:
              embeddingProvider.providerName === "local-dinov2" ||
              embeddingProvider.providerName === "dev-local"
                ? config.resilience.localMaxConcurrency
                : config.resilience.remoteMaxConcurrency,
            timeoutMs: config.embeddingTimeoutMs,
          },
        ];

  const orchestrator = new EmbeddingOrchestrator({
    slots,
    resilience: config.resilience,
  });

  const vectorIndex = new VectorIndex();
  const loadedCount = vectorIndex.reloadAllFromDb(db, embeddingProvider.id);

  const app = createApp({
    config,
    db,
    vectorIndex,
    embeddingProvider,
    tieBreakerProvider,
    orchestrator,
  });

  const server = serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: config.host,
      // Keep the native Response global so headers set by middleware after the
      // handler (secureHeaders) are not lost on HEAD requests
      overrideGlobalObjects: false,
    },
    (info) => {
      console.log(
        `Placard server listening on http://${config.host}:${info.port} ` +
          `(provider=${embeddingProvider.id}, ranked=${slots.length}, tieBreaker=${tieBreakerProvider.id}, indexed=${loadedCount})`
      );
      logStructured("info", "server.started", {
        port: info.port,
        primaryProvider: embeddingProvider.id,
        rankedSlots: slots.map((s) => ({
          id: s.id,
          provider: s.provider.providerName,
          modelKey: s.provider.id,
          hasIndex: vectorIndex.hasCompatibleIndex(s.provider.id),
        })),
        indexedCount: loadedCount,
      });
    }
  );

  orchestrator.warmup().catch((err) => {
    console.warn("Background embedding model warmup failed:", err);
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    const forceExitTimer = setTimeout(() => {
      console.warn("Forcing server exit after 5s shutdown timeout.");
      try {
        db.close();
      } catch {
        // Ignore DB close errors during forced exit
      }
      process.exit(1);
    }, 5000);
    forceExitTimer.unref();

    server.close(async () => {
      try {
        await orchestrator.shutdown(4000);
        await closeSharedHttpDispatcher();
      } catch {
        // Ignore shutdown errors
      }
      clearTimeout(forceExitTimer);
      db.close();
      process.exit(0);
    });
    (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("unhandledRejection", (reason) => {
    logStructured("error", "process.unhandled_rejection", {
      error: reason instanceof Error ? reason.message : String(reason),
    });
    console.error("Unhandled promise rejection:", reason);
  });
  process.on("uncaughtException", (err) => {
    logStructured("error", "process.uncaught_exception", {
      error: err instanceof Error ? err.message : String(err),
    });
    console.error("Uncaught exception:", err);
    void shutdown();
  });
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
