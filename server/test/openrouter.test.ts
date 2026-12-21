import { describe, expect, it, vi } from "vitest";
import { OpenRouterEmbeddingProvider } from "../src/providers/openrouter.js";

describe("OpenRouterEmbeddingProvider", () => {
  const sampleBuf = Buffer.from("fake-jpeg-bytes");

  it("formats multimodal image embedding request with latency routing and parses vector", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers as Record<string, string>) ?? {};
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          data: [{ embedding: [3, 4, 0, 0], index: 0 }],
          model: "google/gemini-embedding-2",
        }),
        { status: 200 }
      );
    };

    const provider = new OpenRouterEmbeddingProvider({
      apiKey: "or-secret-key",
      model: "google/gemini-embedding-2",
      dimensions: 4,
      fetchImpl: mockFetch,
    });

    const result = await provider.embedImage(sampleBuf, "image/jpeg");

    expect(capturedUrl).toBe("https://openrouter.ai/api/v1/embeddings");
    expect(capturedHeaders.Authorization).toBe("Bearer or-secret-key");
    expect(capturedBody.model).toBe("google/gemini-embedding-2");
    expect(capturedBody.encoding_format).toBe("float");
    expect(capturedBody.dimensions).toBe(4);
    expect(capturedBody.provider).toEqual({
      sort: "latency",
      allow_fallbacks: true,
    });
    expect(capturedBody.input).toEqual([
      {
        content: [
          {
            type: "image_url",
            image_url: {
              url: `data:image/jpeg;base64,${sampleBuf.toString("base64")}`,
            },
          },
        ],
      },
    ]);

    expect(result.provider).toBe("openrouter");
    expect(result.model).toBe("google/gemini-embedding-2");
    expect(result.modelKey).toBe("google/gemini-embedding-2");
    expect(result.dimensions).toBe(4);
    expect(result.vector[0]).toBeCloseTo(0.6, 5);
    expect(result.vector[1]).toBeCloseTo(0.8, 5);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("classifies 429 with Retry-After, 5xx, 401, timeout, and malformed responses", async () => {
    const p429 = new OpenRouterEmbeddingProvider({
      apiKey: "or-key",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { code: 429, message: "Rate limit exceeded" } }),
          { status: 429, headers: { "Retry-After": "4" } }
        ),
    });
    await expect(p429.embedImage(sampleBuf, "image/jpeg")).rejects.toMatchObject({
      code: "RATE_LIMITED",
      retryable: true,
      retryAfterMs: 4000,
    });

    const p5xx = new OpenRouterEmbeddingProvider({
      apiKey: "or-key",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { code: 502, message: "Bad Gateway" } }),
          { status: 502 }
        ),
    });
    await expect(p5xx.embedImage(sampleBuf, "image/jpeg")).rejects.toMatchObject({
      code: "UPSTREAM_ERROR",
      retryable: true,
      statusCode: 502,
    });

    const p401 = new OpenRouterEmbeddingProvider({
      apiKey: "or-bad-key",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { code: 401, message: "Invalid API key" } }),
          { status: 401 }
        ),
    });
    await expect(p401.embedImage(sampleBuf, "image/jpeg")).rejects.toMatchObject({
      code: "AUTH_ERROR",
      retryable: false,
      statusCode: 401,
    });

    const pTimeout = new OpenRouterEmbeddingProvider({
      apiKey: "or-key",
      timeoutMs: 20,
      fetchImpl: async (_url, init) =>
        new Promise((_res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            rej(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError"));
          });
        }),
    });
    await expect(pTimeout.embedImage(sampleBuf, "image/jpeg")).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true,
    });

    const pMalformed = new OpenRouterEmbeddingProvider({
      apiKey: "or-key",
      dimensions: 4,
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: [{ embedding: [1, 2] }] }), {
          status: 200,
        }),
    });
    await expect(pMalformed.embedImage(sampleBuf, "image/jpeg")).rejects.toMatchObject({
      code: "MALFORMED_RESPONSE",
      retryable: true,
    });

    const pBadJson = new OpenRouterEmbeddingProvider({
      apiKey: "or-key",
      fetchImpl: async () => new Response("not-json", { status: 200 }),
    });
    await expect(pBadJson.embedImage(sampleBuf, "image/jpeg")).rejects.toMatchObject({
      code: "MALFORMED_RESPONSE",
      retryable: true,
    });
  });

  it("never leaks API key or image bytes in logs", async () => {
    const prevEnv = process.env.LOG_IN_TESTS;
    process.env.LOG_IN_TESTS = "1";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const p = new OpenRouterEmbeddingProvider({
        apiKey: "sk-or-v1-super-secret-token",
        fetchImpl: async () => new Response("upstream failure", { status: 503 }),
      });
      await expect(p.embedImage(sampleBuf, "image/jpeg")).rejects.toThrow();
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logged).not.toContain("sk-or-v1-super-secret-token");
      expect(logged).not.toContain(sampleBuf.toString("base64"));
    } finally {
      warnSpy.mockRestore();
      if (prevEnv === undefined) {
        delete process.env.LOG_IN_TESTS;
      } else {
        process.env.LOG_IN_TESTS = prevEnv;
      }
    }
  });
});
