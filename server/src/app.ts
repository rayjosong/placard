import { createHash } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { Hono, type Context } from "hono";
import { secureHeaders } from "hono/secure-headers";
import type { AppDeps } from "./context.js";
import { EmbeddingOrchestrator } from "./pipeline/orchestrator.js";
import { createAdminRoutes } from "./routes/admin.js";
import { createPublicRoutes } from "./routes/public.js";
import { readSiteConfig } from "./siteConfig.js";
import { DEFAULT_SITE_CONFIG, type SiteConfig } from "./siteConfigTypes.js";
import { applySiteConfigToHtml, buildWebManifest } from "./themeHead.js";

const SAFE_MEDIA_FILENAME = /^[a-zA-Z0-9._-]+$/;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

function getStaticCacheControl(relPath: string): string {
  if (relPath.startsWith("assets/")) {
    return "public, max-age=31536000, immutable";
  }
  if (relPath === "index.html" || relPath === "sw.js") {
    return "no-cache";
  }
  return "public, max-age=86400";
}

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

function computeWeakEtag(stat: fs.Stats): string {
  return `W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`;
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) {
    return false;
  }
  const trimmed = header.trim();
  if (trimmed === "*") {
    return true;
  }
  const targetOpaque = etag.replace(/^W\//, "");
  return trimmed
    .split(",")
    .map((part) => part.trim())
    .some((part) => part === etag || part.replace(/^W\//, "") === targetOpaque);
}

function computeBodyEtag(body: string): string {
  const hash = createHash("sha256").update(body).digest("hex").slice(0, 32);
  return `W/"${hash}"`;
}

function parseByteRange(
  rangeHeader: string,
  totalSize: number
): { start: number; end: number } | "invalid" | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return null;
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return "invalid";
  if (totalSize === 0) return "invalid";

  let start: number;
  let end: number;

  if (!startStr && endStr) {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Math.min(Number(endStr), totalSize - 1) : totalSize - 1;
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start > end ||
    start >= totalSize
  ) {
    return "invalid";
  }

  return { start, end };
}

function serveStreamedFile(
  c: Context,
  filePath: string,
  stat: fs.Stats,
  cacheControl: string
): Response {
  const etag = computeWeakEtag(stat);
  const baseHeaders: Record<string, string> = {
    "Cache-Control": cacheControl,
    ETag: etag,
    "Accept-Ranges": "bytes",
  };

  const rangeHeader = c.req.header("range");
  if (rangeHeader) {
    const parsedRange = parseByteRange(rangeHeader, stat.size);
    if (parsedRange === "invalid") {
      return new Response(null, {
        status: 416,
        headers: {
          ...baseHeaders,
          "Content-Range": `bytes */${stat.size}`,
        },
      });
    }
    if (parsedRange !== null) {
      const { start, end } = parsedRange;
      const webStream = Readable.toWeb(
        fs.createReadStream(filePath, { start, end })
      ) as unknown as ReadableStream<Uint8Array>;

      return new Response(webStream, {
        status: 206,
        headers: {
          ...baseHeaders,
          "Content-Type": getMimeType(filePath),
          "Content-Length": String(end - start + 1),
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        },
      });
    }
  }

  if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
    return new Response(null, {
      status: 304,
      headers: baseHeaders,
    });
  }

  const webStream = Readable.toWeb(
    fs.createReadStream(filePath)
  ) as unknown as ReadableStream<Uint8Array>;

  return new Response(webStream, {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Type": getMimeType(filePath),
      "Content-Length": String(stat.size),
    },
  });
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const uploadsRoot = path.resolve(deps.config.uploadsDir);
  const webDistRoot = path.resolve(deps.config.webDistDir);

  if (deps.vectorIndex.activeModelKey === "__default__") {
    deps.vectorIndex.setActiveModelKey(deps.embeddingProvider.id);
  }

  const orchestrator =
    deps.orchestrator ??
    new EmbeddingOrchestrator({
      slots: [
        {
          id: deps.embeddingProvider.id,
          provider: deps.embeddingProvider,
          maxConcurrency:
            deps.embeddingProvider.providerName === "local-dinov2" ||
            deps.embeddingProvider.providerName === "dev-local"
              ? deps.config.resilience.localMaxConcurrency
              : deps.config.resilience.remoteMaxConcurrency,
          timeoutMs: deps.config.embeddingTimeoutMs,
        },
      ],
      resilience: deps.config.resilience,
    });
  const effectiveDeps: AppDeps = { ...deps, orchestrator };

  // Site config drives the document head, theme variables and manifest
  // (P0 issue 2). Read per request so admin edits apply on next load
  // with no rebuild. A config read failure must not take the public
  // site down: fall back to the default document and log.
  function loadSiteConfig(): SiteConfig {
    try {
      return readSiteConfig(deps.db);
    } catch (err) {
      console.error("Failed to read site config, using defaults:", err);
      return structuredClone(DEFAULT_SITE_CONFIG);
    }
  }

  // The built index.html shell only changes on deploy; cache its raw
  // contents keyed by size+mtime and rewrite the head per request.
  let indexCache: { key: string; html: string } | null = null;

  async function serveIndex(c: Context): Promise<Response> {
    const indexPath = path.join(webDistRoot, "index.html");
    let stat: fs.Stats;
    try {
      stat = await fsPromises.stat(indexPath);
    } catch {
      return c.text("Not found", 404);
    }
    if (!stat.isFile()) {
      return c.text("Not found", 404);
    }
    const cacheKey = `${stat.size}-${Math.trunc(stat.mtimeMs)}`;
    if (!indexCache || indexCache.key !== cacheKey) {
      indexCache = {
        key: cacheKey,
        html: await fsPromises.readFile(indexPath, "utf8"),
      };
    }
    const html = applySiteConfigToHtml(loadSiteConfig(), indexCache.html);
    const etag = computeBodyEtag(html);
    const headers: Record<string, string> = {
      "Cache-Control": "no-cache",
      ETag: etag,
    };
    if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(html, {
      status: 200,
      headers: {
        ...headers,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(html)),
      },
    });
  }

  app.use(
    "*",
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        // React attaches handlers via addEventListener; no inline
        // event-handler attributes are ever legitimate here.
        scriptSrcAttr: ["'none'"],
        // 'unsafe-inline' covers the server-injected theme <style>
        // (issue 2) as well as React inline styles. The injected
        // values are validated hex colours and contract constants
        // (themeHead.ts), so this does not widen what stored config
        // can do; script execution stays 'self'-only.
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        imgSrc: ["'self'", "data:", "blob:"],
        mediaSrc: ["'self'", "blob:", "https:"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", "https://fonts.gstatic.com"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        frameSrc: ["'none'"],
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
        formAction: ["'self'"],
      },
      // The scanner needs the camera on this origin only; everything
      // else the app never uses is switched off. Fullscreen and web
      // share stay available to the story/timelapse views.
      permissionsPolicy: {
        camera: ["self"],
        microphone: [],
        geolocation: [],
        payment: [],
        usb: [],
        serial: [],
        bluetooth: [],
        hid: [],
        displayCapture: [],
        fullscreen: ["self"],
        webShare: ["self"],
      },
      referrerPolicy: "strict-origin-when-cross-origin",
      strictTransportSecurity: "max-age=31536000",
      xFrameOptions: "DENY",
    })
  );

  app.onError((err, c) => {
    console.error("Unhandled server error:", err);
    return c.json({ error: "Internal server error" }, 500);
  });

  app.route("/", createPublicRoutes(effectiveDeps));
  app.route("/", createAdminRoutes(effectiveDeps));

  // Generated from site_config; registered before static serving so it
  // wins over any stale manifest.webmanifest left in the web dist.
  // no-cache + ETag: name/colours must follow config edits immediately,
  // revalidation is cheap.
  app.get("/manifest.webmanifest", (c) => {
    const body = `${JSON.stringify(buildWebManifest(loadSiteConfig()), null, 2)}\n`;
    const etag = computeBodyEtag(body);
    const headers: Record<string, string> = {
      "Cache-Control": "no-cache",
      ETag: etag,
    };
    if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(body, {
      status: 200,
      headers: {
        ...headers,
        "Content-Type": "application/manifest+json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(body)),
      },
    });
  });

  app.get("/media/:filename", async (c) => {
    const filename = c.req.param("filename");
    if (!filename || !SAFE_MEDIA_FILENAME.test(filename) || filename.includes("..")) {
      return c.json({ error: "Invalid filename" }, 400);
    }

    const resolved = path.resolve(uploadsRoot, filename);
    if (!resolved.startsWith(uploadsRoot + path.sep)) {
      return c.json({ error: "Invalid path" }, 400);
    }

    try {
      const stat = await fsPromises.stat(resolved);
      if (!stat.isFile()) {
        return c.json({ error: "Not found" }, 404);
      }
      return serveStreamedFile(
        c,
        resolved,
        stat,
        "public, max-age=31536000, immutable"
      );
    } catch {
      return c.json({ error: "Not found" }, 404);
    }
  });

  app.all("/api/*", (c) => {
    return c.json({ error: "Not found" }, 404);
  });

  app.get("*", async (c) => {
    const indexPath = path.join(webDistRoot, "index.html");
    if (!fs.existsSync(indexPath)) {
      return c.text("Not found", 404);
    }

    const reqPath = c.req.path;
    if (reqPath.startsWith("/api/") || reqPath.startsWith("/media/")) {
      return c.json({ error: "Not found" }, 404);
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(reqPath);
    } catch {
      return c.text("Bad Request", 400);
    }
    const relPath = decoded.replace(/^\/+/, "");
    if (relPath === "" || relPath === "index.html") {
      return serveIndex(c);
    }
    if (relPath && !relPath.includes("\0")) {
      const candidate = path.resolve(webDistRoot, relPath);
      if (candidate.startsWith(webDistRoot + path.sep)) {
        try {
          const stat = await fsPromises.stat(candidate);
          if (stat.isFile()) {
            return serveStreamedFile(
              c,
              candidate,
              stat,
              getStaticCacheControl(relPath)
            );
          }
        } catch {
          // Fall back to index.html for SPA routes
        }
      }
    }

    // A path whose last segment has a file extension but matched no real file
    // is a missing static asset, not an SPA route
    const lastSegment = relPath.split("/").pop() ?? "";
    if (/\.[a-zA-Z0-9]+$/.test(lastSegment)) {
      return c.text("Not found", 404);
    }

    return serveIndex(c);
  });

  return app;
}
