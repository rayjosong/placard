import type {
  TieBreakerCandidate,
  TieBreakerProvider,
  TieBreakerResult,
} from "./types.js";

export class DisabledTieBreakerProvider implements TieBreakerProvider {
  readonly id = "disabled";

  async rerank(
    _queryImage: Buffer,
    _candidates: TieBreakerCandidate[]
  ): Promise<TieBreakerResult> {
    return { bestArtworkId: null, confidence: "low" };
  }
}

export interface OpenAiCompatTieBreakerOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function buildCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

function parseTieBreakerJson(rawContent: string): {
  matchIndex: number | null;
  confidence: "high" | "medium" | "low";
} | null {
  const cleaned = rawContent
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  const target = jsonMatch ? jsonMatch[0] : cleaned;

  const parsed = JSON.parse(target) as {
    matchIndex?: unknown;
    confidence?: unknown;
  };

  const matchIndex =
    parsed.matchIndex === null || parsed.matchIndex === undefined
      ? null
      : typeof parsed.matchIndex === "number" &&
          Number.isInteger(parsed.matchIndex)
        ? parsed.matchIndex
        : null;

  const conf =
    parsed.confidence === "high" ||
    parsed.confidence === "medium" ||
    parsed.confidence === "low"
      ? parsed.confidence
      : "low";

  return { matchIndex, confidence: conf };
}

export class OpenAiCompatTieBreakerProvider implements TieBreakerProvider {
  readonly id = "openai-compat";
  private readonly apiKey: string;
  private readonly endpointUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAiCompatTieBreakerOptions) {
    this.apiKey = options.apiKey;
    this.endpointUrl = buildCompletionsUrl(options.baseUrl);
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 3000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async rerank(
    queryImage: Buffer,
    candidates: TieBreakerCandidate[]
  ): Promise<TieBreakerResult> {
    if (candidates.length === 0) {
      return { bestArtworkId: null, confidence: "low" };
    }

    const limited = candidates.slice(0, 3);
    const contentParts: Array<
      | { type: "text"; text: string }
      | { type: "image_url"; image_url: { url: string } }
    > = [
      {
        type: "text",
        text:
          "You are matching a visitor's photo of an illustration against candidate reference artworks. " +
          "The visitor photo may have glare, angle tilt, or cropping. " +
          "First image is the VISITOR PHOTO. Next are candidates numbered 1 to " +
          `${limited.length}. Reply ONLY with strict JSON: ` +
          '{"matchIndex": 1|2|3|null, "confidence": "high"|"medium"|"low"}.',
      },
      {
        type: "image_url",
        image_url: {
          url: `data:image/jpeg;base64,${queryImage.toString("base64")}`,
        },
      },
    ];

    for (let i = 0; i < limited.length; i += 1) {
      const candidate = limited[i];
      const mime = candidate.mimeType ?? "image/webp";
      contentParts.push({
        type: "text",
        text: `Candidate ${i + 1}: "${candidate.title}"`,
      });
      contentParts.push({
        type: "image_url",
        image_url: {
          url: `data:${mime};base64,${candidate.imageBuffer.toString("base64")}`,
        },
      });
    }

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }

      const res = await this.fetchImpl(this.endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.model,
          max_tokens: 50,
          temperature: 0,
          messages: [
            {
              role: "user",
              content: contentParts,
            },
          ],
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!res.ok) {
        return { bestArtworkId: null, confidence: "low" };
      }

      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      const rawContent = json?.choices?.[0]?.message?.content;
      if (typeof rawContent !== "string" || !rawContent.trim()) {
        return { bestArtworkId: null, confidence: "low" };
      }

      const parsed = parseTieBreakerJson(rawContent);
      if (
        !parsed ||
        parsed.matchIndex === null ||
        parsed.matchIndex < 1 ||
        parsed.matchIndex > limited.length
      ) {
        return { bestArtworkId: null, confidence: "low" };
      }

      return {
        bestArtworkId: limited[parsed.matchIndex - 1].artworkId,
        confidence: parsed.confidence,
      };
    } catch {
      return { bestArtworkId: null, confidence: "low" };
    }
  }
}
