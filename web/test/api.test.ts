import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, getHealth, scanArtwork } from "../src/api";

describe("web api client resilience", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("retries transient 503 responses on idempotent GET requests", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Unavailable" }), { status: 503 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            status: "ok",
            provider: "dev-local",
            tieBreaker: "disabled",
            artworkCount: 1,
            indexedImageCount: 1,
            staleImageCount: 0,
          }),
          { status: 200 },
        ),
      );

    const health = await getHealth();
    expect(health.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry POST /api/scan on 503", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "Service unavailable" }), {
        status: 503,
      }),
    );

    const blob = new Blob(["fake"], { type: "image/jpeg" });
    await expect(scanArtwork(blob)).rejects.toThrow(ApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts and throws ApiError(408) when a request times out", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const promise = scanArtwork(new Blob(["fake"], { type: "image/jpeg" }));
    const rejection = expect(promise).rejects.toMatchObject({
      name: "ApiError",
      status: 408,
    });
    await vi.advanceTimersByTimeAsync(25_500);
    await rejection;
  });
});
