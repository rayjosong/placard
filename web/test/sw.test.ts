import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, it, expect, vi } from "vitest";

interface FakeCache {
  store: Map<string, Response>;
  put: (req: Request, res: Response) => Promise<void>;
  match: (req: Request | string) => Promise<Response | undefined>;
  keys: () => Promise<Request[]>;
  delete: (req: Request) => Promise<boolean>;
  addAll: (urls: string[]) => Promise<void>;
}

function createSwHarness() {
  const cacheMap = new Map<string, FakeCache>();
  const listeners = new Map<string, (event: unknown) => void>();

  function getOrCreateCache(name: string): FakeCache {
    let cache = cacheMap.get(name);
    if (!cache) {
      const store = new Map<string, Response>();
      cache = {
        store,
        put: vi.fn(async (req: Request, res: Response) => {
          store.set(req.url, res);
        }),
        match: vi.fn(async (req: Request | string) => {
          const key = typeof req === "string" ? `https://booth.test${req}` : req.url;
          return store.get(key);
        }),
        keys: vi.fn(async () =>
          Array.from(store.keys()).map((url) => new Request(url))
        ),
        delete: vi.fn(async (req: Request) => store.delete(req.url)),
        addAll: vi.fn(async () => undefined),
      };
      cacheMap.set(name, cache);
    }
    return cache;
  }

  const cachesApi = {
    open: vi.fn(async (name: string) => getOrCreateCache(name)),
    match: vi.fn(async (req: Request | string) => {
      const key = typeof req === "string" ? `https://booth.test${req}` : req.url;
      for (const cache of cacheMap.values()) {
        const hit = cache.store.get(key);
        if (hit) return hit;
      }
      return undefined;
    }),
    keys: vi.fn(async () => Array.from(cacheMap.keys())),
    delete: vi.fn(async (name: string) => cacheMap.delete(name)),
  };

  const fetchMock = vi.fn<typeof fetch>();

  const selfMock = {
    location: { origin: "https://booth.test" },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(async () => undefined) },
    addEventListener: (type: string, handler: (event: unknown) => void) => {
      listeners.set(type, handler);
    },
  };

  const swPath = path.resolve(__dirname, "../public/sw.js");
  const swSource = fs.readFileSync(swPath, "utf8");

  vm.runInNewContext(swSource, {
    self: selfMock,
    caches: cachesApi,
    fetch: fetchMock,
    URL,
    Request,
    Response,
    Set,
    Promise,
  });

  async function dispatchFetch(request: Request) {
    let respondedWith: Promise<Response> | undefined;
    const handler = listeners.get("fetch");
    expect(handler).toBeDefined();
    handler!({
      request,
      respondWith: (p: Promise<Response>) => {
        respondedWith = p;
      },
    });
    return respondedWith;
  }

  return { cacheMap, cachesApi, fetchMock, listeners, dispatchFetch };
}

describe("Service Worker caching (public/sw.js)", () => {
  it("does not intercept Range requests", async () => {
    const { dispatchFetch, fetchMock } = createSwHarness();
    const req = new Request("https://booth.test/media/video.mp4", {
      headers: { Range: "bytes=0-1023" },
    });
    const res = await dispatchFetch(req);
    expect(res).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not cache video /media/*.mp4 or /media/*.webm files", async () => {
    const { dispatchFetch, fetchMock, cacheMap } = createSwHarness();
    fetchMock.mockResolvedValueOnce(new Response("video-bytes", { status: 200 }));

    const req = new Request("https://booth.test/media/timelapse.mp4");
    const res = await dispatchFetch(req);
    expect(res).toBeUndefined();
    expect(cacheMap.size).toBe(0);
  });

  it("never calls cache.put on 206 Partial Content responses", async () => {
    const { dispatchFetch, fetchMock, cacheMap } = createSwHarness();
    fetchMock.mockResolvedValueOnce(
      new Response("partial", { status: 206 })
    );

    const req = new Request("https://booth.test/media/photo.webp");
    const res = await dispatchFetch(req);
    expect(res?.status).toBe(206);
    await new Promise((r) => setTimeout(r, 0));
    const mediaCache = cacheMap.get("placard-media-v1");
    expect(mediaCache).toBeUndefined();
  });

  it("caches 200 /media/* images in MEDIA_CACHE and trims excess entries", async () => {
    const { dispatchFetch, fetchMock, cacheMap } = createSwHarness();

    for (let i = 0; i < 125; i++) {
      fetchMock.mockResolvedValueOnce(new Response(`img-${i}`, { status: 200 }));
      const req = new Request(`https://booth.test/media/img-${i}.webp`);
      const res = await dispatchFetch(req);
      expect(res?.status).toBe(200);
      await new Promise((r) => setTimeout(r, 0));
    }

    const mediaCache = cacheMap.get("placard-media-v1");
    expect(mediaCache).toBeDefined();
    expect(mediaCache!.store.size).toBe(120);
    expect(mediaCache!.store.has("https://booth.test/media/img-0.webp")).toBe(false);
    expect(mediaCache!.store.has("https://booth.test/media/img-124.webp")).toBe(true);
  });

  it("uses cache-first for /assets/* in APP_CACHE", async () => {
    const { dispatchFetch, fetchMock, cacheMap } = createSwHarness();
    fetchMock.mockResolvedValueOnce(new Response("js-code", { status: 200 }));

    const url = "https://booth.test/assets/index-abc123.js";
    const first = await dispatchFetch(new Request(url));
    expect(await first?.text()).toBe("js-code");
    await new Promise((r) => setTimeout(r, 0));
    expect(cacheMap.get("placard-app-v1")?.store.has(url)).toBe(true);

    const second = await dispatchFetch(new Request(url));
    expect(await second?.text()).toBe("js-code");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not intercept /api/admin or /api/scan", async () => {
    const { dispatchFetch, fetchMock } = createSwHarness();
    expect(
      await dispatchFetch(new Request("https://booth.test/api/admin/artworks"))
    ).toBeUndefined();
    expect(
      await dispatchFetch(new Request("https://booth.test/api/scan"))
    ).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("caches 200 /api/site responses in APP_CACHE", async () => {
    const { dispatchFetch, fetchMock, cacheMap } = createSwHarness();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ version: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const url = "https://booth.test/api/site";
    const res = await dispatchFetch(new Request(url));
    expect(res?.status).toBe(200);
    await new Promise((r) => setTimeout(r, 0));
    expect(cacheMap.get("placard-app-v1")?.store.has(url)).toBe(true);
  });
});
