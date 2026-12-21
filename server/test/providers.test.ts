import { describe, expect, it } from "vitest";
import { DevLocalEmbeddingProvider } from "../src/providers/devLocal.js";
import { DoubaoVisionEmbeddingProvider } from "../src/providers/doubaoVision.js";
import {
  EmbeddingProviderError,
  validateAndNormalizeEmbedding,
} from "../src/providers/errors.js";
import { JinaClipEmbeddingProvider } from "../src/providers/jinaClip.js";
import { OpenAiCompatTieBreakerProvider } from "../src/providers/openaiCompatTieBreaker.js";
import { Qwen3VlEmbeddingProvider } from "../src/providers/qwen3Vl.js";

describe("Cloud embedding providers", () => {
  const sampleBuf = Buffer.from("fake-jpeg-bytes");

  it("Qwen3VlEmbeddingProvider formats request and parses output.embeddings[0].embedding", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};
    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          output: { embeddings: [{ embedding: [3, 4] }] },
        }),
        { status: 200 }
      );
    };

    const provider = new Qwen3VlEmbeddingProvider({
      apiKey: "qwen-key",
      dimensions: 2,
      fetchImpl: mockFetch,
    });
    const res = await provider.embedImage(sampleBuf, "image/jpeg");
    expect(capturedUrl).toContain("dashscope-intl.aliyuncs.com");
    expect(capturedBody.model).toBe("qwen3-vl-embedding");
    expect(res.provider).toBe("qwen3-vl");
    expect(res.model).toBe("qwen3-vl-embedding");
    expect(res.dimensions).toBe(2);
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
    expect(res.vector[0]).toBeCloseTo(0.6, 5);
    expect(res.vector[1]).toBeCloseTo(0.8, 5);
  });

  it("JinaClipEmbeddingProvider formats request and parses data[0].embedding", async () => {
    let capturedBody: Record<string, unknown> = {};
    const mockFetch: typeof fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          data: [{ embedding: [0, 5] }],
        }),
        { status: 200 }
      );
    };

    const provider = new JinaClipEmbeddingProvider({
      apiKey: "jina-key",
      dimensions: 2,
      fetchImpl: mockFetch,
    });
    const res = await provider.embedImage(sampleBuf, "image/jpeg");
    expect(capturedBody.model).toBe("jina-clip-v2");
    expect(capturedBody.input).toEqual([{ image: sampleBuf.toString("base64") }]);
    expect(res.vector[1]).toBeCloseTo(1, 5);
  });

  it("DoubaoVisionEmbeddingProvider supports both data.embedding and data[0].embedding", async () => {
    const mockFetchObj: typeof fetch = async () =>
      new Response(JSON.stringify({ data: { embedding: [1, 0] } }), {
        status: 200,
      });
    const p1 = new DoubaoVisionEmbeddingProvider({
      apiKey: "ark-key",
      dimensions: 2,
      fetchImpl: mockFetchObj,
    });
    expect((await p1.embedImage(sampleBuf, "image/jpeg")).vector[0]).toBeCloseTo(
      1,
      5
    );

    const mockFetchArr: typeof fetch = async () =>
      new Response(JSON.stringify({ data: [{ embedding: [0, 1] }] }), {
        status: 200,
      });
    const p2 = new DoubaoVisionEmbeddingProvider({
      apiKey: "ark-key",
      dimensions: 2,
      fetchImpl: mockFetchArr,
    });
    expect((await p2.embedImage(sampleBuf, "image/jpeg")).vector[1]).toBeCloseTo(
      1,
      5
    );
  });
});

describe("Embedding validation and error classification", () => {
  it("rejects empty buffers and unsupported MIME types as INVALID_INPUT", async () => {
    const dev = new DevLocalEmbeddingProvider();
    await expect(dev.embedImage(Buffer.alloc(0), "image/jpeg")).rejects.toMatchObject({
      code: "INVALID_INPUT",
      retryable: false,
    });
    await expect(
      dev.embedImage(Buffer.from("abc"), "text/plain")
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      retryable: false,
    });
  });

  it("rejects unexpected dimensions, NaN, and zero-norm vectors as MALFORMED_RESPONSE", () => {
    expect(() =>
      validateAndNormalizeEmbedding([1, 2, 3], 4, "test", "m1")
    ).toThrowError(EmbeddingProviderError);

    try {
      validateAndNormalizeEmbedding([1, 2, 3], 4, "test", "m1");
    } catch (err) {
      expect((err as EmbeddingProviderError).code).toBe("MALFORMED_RESPONSE");
    }

    expect(() =>
      validateAndNormalizeEmbedding([1, Number.NaN], 2, "test", "m1")
    ).toThrowError(/non-finite/);

    expect(() =>
      validateAndNormalizeEmbedding([0, 0], 2, "test", "m1")
    ).toThrowError(/zero-norm/);
  });

  it("classifies 429, 5xx, 401, and timeout errors distinctly", async () => {
    const rateLimited = new JinaClipEmbeddingProvider({
      apiKey: "k",
      dimensions: 2,
      fetchImpl: async () =>
        new Response("slow down", { status: 429, headers: { "Retry-After": "3" } }),
    });
    await expect(
      rateLimited.embedImage(Buffer.from("x"), "image/jpeg")
    ).rejects.toMatchObject({
      code: "RATE_LIMITED",
      retryable: true,
      retryAfterMs: 3000,
    });

    const authErr = new JinaClipEmbeddingProvider({
      apiKey: "bad",
      dimensions: 2,
      fetchImpl: async () => new Response("unauthorized", { status: 401 }),
    });
    await expect(
      authErr.embedImage(Buffer.from("x"), "image/jpeg")
    ).rejects.toMatchObject({
      code: "AUTH_ERROR",
      retryable: false,
    });

    const serverErr = new JinaClipEmbeddingProvider({
      apiKey: "k",
      dimensions: 2,
      fetchImpl: async () => new Response("oops", { status: 503 }),
    });
    await expect(
      serverErr.embedImage(Buffer.from("x"), "image/jpeg")
    ).rejects.toMatchObject({
      code: "UPSTREAM_ERROR",
      retryable: true,
      statusCode: 503,
    });

    const timeoutErr = new JinaClipEmbeddingProvider({
      apiKey: "k",
      dimensions: 2,
      timeoutMs: 25,
      fetchImpl: async (_u, init) =>
        new Promise((_res, rej) => {
          init?.signal?.addEventListener("abort", () =>
            rej(init.signal?.reason ?? new DOMException("Aborted", "TimeoutError"))
          );
        }),
    });
    await expect(
      timeoutErr.embedImage(Buffer.from("x"), "image/jpeg")
    ).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true,
    });
  });
});

describe("OpenAiCompatTieBreakerProvider", () => {
  const candidates = [
    { artworkId: "a1", title: "One", imageBuffer: Buffer.from("img1") },
    { artworkId: "a2", title: "Two", imageBuffer: Buffer.from("img2") },
    { artworkId: "a3", title: "Three", imageBuffer: Buffer.from("img3") },
  ];

  it("parses strict JSON (including markdown-fenced JSON) and returns winning artworkId", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '```json\n{"matchIndex": 2, "confidence": "high"}\n```',
              },
            },
          ],
        }),
        { status: 200 }
      );

    const tb = new OpenAiCompatTieBreakerProvider({
      apiKey: "tb-key",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "qwen/qwen-vl-flash",
      fetchImpl: mockFetch,
    });

    const result = await tb.rerank(Buffer.from("query"), candidates);
    expect(result).toEqual({ bestArtworkId: "a2", confidence: "high" });
  });

  it("falls back gracefully on timeout or error without throwing", async () => {
    const timeoutFetch: typeof fetch = async (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "TimeoutError"));
        });
      });

    const tbTimeout = new OpenAiCompatTieBreakerProvider({
      apiKey: "tb-key",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "qwen/qwen-vl-flash",
      timeoutMs: 30,
      fetchImpl: timeoutFetch,
    });

    const timeoutRes = await tbTimeout.rerank(Buffer.from("query"), candidates);
    expect(timeoutRes).toEqual({ bestArtworkId: null, confidence: "low" });

    const errorFetch: typeof fetch = async () =>
      new Response("upstream error", { status: 500 });
    const tbError = new OpenAiCompatTieBreakerProvider({
      apiKey: "tb-key",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "qwen/qwen-vl-flash",
      fetchImpl: errorFetch,
    });
    const errorRes = await tbError.rerank(Buffer.from("query"), candidates);
    expect(errorRes).toEqual({ bestArtworkId: null, confidence: "low" });
  });
});
