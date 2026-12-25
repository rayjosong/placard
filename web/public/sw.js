const APP_CACHE = "placard-app-v1";
const MEDIA_CACHE = "placard-media-v1";
const VALID_CACHES = new Set([APP_CACHE, MEDIA_CACHE]);
const MAX_MEDIA_ENTRIES = 120;

const APP_SHELL_URLS = [
  "/",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/apple-touch-icon.png",
];

function isVideoMedia(pathname) {
  return /\.(mp4|webm)$/i.test(pathname);
}

function isCacheableGet(url) {
  if (url.pathname.startsWith("/assets/")) return true;
  if (url.pathname.startsWith("/media/")) {
    return !isVideoMedia(url.pathname);
  }
  if (url.pathname === "/api/artworks") return true;
  if (url.pathname.startsWith("/api/artworks/")) return true;
  if (url.pathname === "/api/about") return true;
  if (url.pathname === "/api/site") return true;
  return false;
}

function cacheNameForUrl(url) {
  return url.pathname.startsWith("/media/") ? MEDIA_CACHE : APP_CACHE;
}

function putInCache(cacheName, request, response, maxEntries) {
  if (!response || response.status !== 200) {
    return Promise.resolve();
  }
  const copy = response.clone();
  return caches
    .open(cacheName)
    .then(async (cache) => {
      await cache.put(request, copy);
      if (maxEntries) {
        const keys = await cache.keys();
        if (keys.length > maxEntries) {
          const excess = keys.slice(0, keys.length - maxEntries);
          await Promise.all(excess.map((key) => cache.delete(key)));
        }
      }
    })
    .catch(() => undefined);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(APP_CACHE)
      .then((cache) => cache.addAll(APP_SHELL_URLS))
      .catch(() => undefined),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => !VALID_CACHES.has(key))
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  if (request.headers.has("range")) return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/admin") || url.pathname === "/api/scan") {
    return;
  }

  // Immutable Vite assets: cache-first
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => {
            putInCache(APP_CACHE, request, response);
            return response;
          }),
      ),
    );
    return;
  }

  // Navigation & cacheable API/image GETs: network-first with cache fallback
  if (request.mode === "navigate" || isCacheableGet(url)) {
    const targetCache = cacheNameForUrl(url);
    const maxEntries = targetCache === MEDIA_CACHE ? MAX_MEDIA_ENTRIES : undefined;
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (isCacheableGet(url)) {
            putInCache(targetCache, request, response, maxEntries);
          }
          return response;
        })
        .catch(() =>
          caches.match(request).then((cached) => {
            if (cached) return cached;
            if (request.mode === "navigate") {
              return caches.match("/");
            }
            return new Response(
              JSON.stringify({ error: "You appear to be offline." }),
              {
                status: 503,
                headers: { "Content-Type": "application/json" },
              },
            );
          }),
        ),
    );
  }
});
