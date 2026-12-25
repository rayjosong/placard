import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { makeTempDir } from "./helpers.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = makeTempDir("art-booth-config-");
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadConfig provider config file", () => {
  it("uses safe defaults when no provider config file exists", () => {
    const tmpDir = createTempDir();
    const config = loadConfig({ DATA_DIR: tmpDir });

    expect(config.providerConfigPath).toBeNull();
    expect(config.embeddingProvider).toBe("dev-local");
    expect(config.embeddingApiKey).toBe("");
    expect(config.embeddingBaseUrl).toBe("");
    expect(config.embeddingModel).toBe("");
    expect(config.tieBreakerProvider).toBe("disabled");
    expect(config.tieBreakerApiKey).toBe("");
    expect(config.tieBreakerBaseUrl).toBe("https://openrouter.ai/api/v1");
    expect(config.tieBreakerModel).toBe("qwen/qwen-vl-flash");
    expect(config.tieBreakerTimeoutMs).toBe(3000);
    expect(config.matchMinConfidence).toBe(0.65);
    expect(config.matchMarginThreshold).toBe(0.06);
    expect(config.scanRateLimitMax).toBe(120);
    expect(config.scanRateLimitWindowMs).toBe(60000);
    expect(config.trustProxy).toBe(false);
  });

  it("parses TRUST_PROXY boolean values", () => {
    const tmpDir = createTempDir();

    for (const truthy of ["1", "true", "TRUE", "True", "yes", "YES", " true "]) {
      const config = loadConfig({ DATA_DIR: tmpDir, TRUST_PROXY: truthy });
      expect(config.trustProxy).toBe(true);
    }

    for (const falsy of ["0", "false", "FALSE", "no", "NO", "", "   ", "invalid"]) {
      const config = loadConfig({ DATA_DIR: tmpDir, TRUST_PROXY: falsy });
      expect(config.trustProxy).toBe(false);
    }
  });

  it("loads provider settings from PROVIDER_CONFIG_PATH", () => {
    const tmpDir = createTempDir();
    const configPath = path.join(tmpDir, "custom-providers.yaml");
    fs.writeFileSync(
      configPath,
      [
        "embedding:",
        "  provider: qwen3-vl",
        "  apiKey: sk-test-123",
        "  baseUrl: https://dashscope-intl.aliyuncs.com/api/v1",
        "  model: qwen3-vl-embedding",
        "tieBreaker:",
        "  provider: openai-compat",
        "  apiKey: tb-key-456",
        "  baseUrl: https://example.com/v1",
        "  model: glm-4.6v-flash",
        "  timeoutMs: 4500",
        "",
      ].join("\n"),
      "utf8"
    );

    const config = loadConfig({
      DATA_DIR: tmpDir,
      PROVIDER_CONFIG_PATH: configPath,
    });

    expect(config.providerConfigPath).toBe(configPath);
    expect(config.embeddingProvider).toBe("qwen3-vl");
    expect(config.embeddingApiKey).toBe("sk-test-123");
    expect(config.embeddingBaseUrl).toBe(
      "https://dashscope-intl.aliyuncs.com/api/v1"
    );
    expect(config.embeddingModel).toBe("qwen3-vl-embedding");
    expect(config.tieBreakerProvider).toBe("openai-compat");
    expect(config.tieBreakerApiKey).toBe("tb-key-456");
    expect(config.tieBreakerBaseUrl).toBe("https://example.com/v1");
    expect(config.tieBreakerModel).toBe("glm-4.6v-flash");
    expect(config.tieBreakerTimeoutMs).toBe(4500);
    // File omits matching and rateLimits -> safe defaults
    expect(config.matchMinConfidence).toBe(0.65);
    expect(config.matchMarginThreshold).toBe(0.06);
    expect(config.scanRateLimitMax).toBe(120);
    expect(config.scanRateLimitWindowMs).toBe(60000);
  });

  it("reads matching thresholds and scan rate limits from the provider config file", () => {
    const tmpDir = createTempDir();
    const configPath = path.join(tmpDir, "providers.config.yaml");
    fs.writeFileSync(
      configPath,
      [
        "matching:",
        "  minConfidence: 0.4",
        "  marginThreshold: 0.12",
        "rateLimits:",
        "  scan:",
        "    max: 25",
        "    windowMs: 30000",
        "",
      ].join("\n"),
      "utf8"
    );

    const config = loadConfig({ DATA_DIR: tmpDir });

    expect(config.matchMinConfidence).toBe(0.4);
    expect(config.matchMarginThreshold).toBe(0.12);
    expect(config.scanRateLimitMax).toBe(25);
    expect(config.scanRateLimitWindowMs).toBe(30000);
  });

  it("falls back to defaults for missing matching or rateLimits values", () => {
    const tmpDir = createTempDir();
    const configPath = path.join(tmpDir, "providers.config.yaml");
    fs.writeFileSync(
      configPath,
      [
        "matching:",
        "  minConfidence: 0.5",
        "rateLimits:",
        "  scan:",
        "    windowMs: 45000",
        "",
      ].join("\n"),
      "utf8"
    );

    const config = loadConfig({ DATA_DIR: tmpDir });

    expect(config.matchMinConfidence).toBe(0.5);
    expect(config.matchMarginThreshold).toBe(0.06);
    expect(config.scanRateLimitMax).toBe(120);
    expect(config.scanRateLimitWindowMs).toBe(45000);
  });

  it("loads providers.config.yaml from DATA_DIR when PROVIDER_CONFIG_PATH is not set", () => {
    const tmpDir = createTempDir();
    const configPath = path.join(tmpDir, "providers.config.yaml");
    fs.writeFileSync(
      configPath,
      [
        "embedding:",
        "  provider: local-dinov2",
        "tieBreaker:",
        "  provider: disabled",
        "",
      ].join("\n"),
      "utf8"
    );

    const config = loadConfig({ DATA_DIR: tmpDir });
    expect(config.providerConfigPath).toBe(configPath);
    expect(config.embeddingProvider).toBe("local-dinov2");
    expect(config.tieBreakerProvider).toBe("disabled");
  });

  it("treats an empty or comment-only YAML file as defaults", () => {
    const tmpDir = createTempDir();
    const configPath = path.join(tmpDir, "providers.config.yaml");
    fs.writeFileSync(configPath, "# empty provider config\n", "utf8");

    const config = loadConfig({ DATA_DIR: tmpDir });
    expect(config.providerConfigPath).toBe(configPath);
    expect(config.embeddingProvider).toBe("dev-local");
    expect(config.tieBreakerProvider).toBe("disabled");
  });

  it("ignores legacy EMBEDDING_* and TIEBREAKER_* env vars", () => {
    const tmpDir = createTempDir();
    const config = loadConfig({
      DATA_DIR: tmpDir,
      EMBEDDING_PROVIDER: "qwen3-vl",
      EMBEDDING_API_KEY: "should-be-ignored",
      TIEBREAKER_PROVIDER: "openai-compat",
      TIEBREAKER_API_KEY: "should-also-be-ignored",
    });

    expect(config.embeddingProvider).toBe("dev-local");
    expect(config.embeddingApiKey).toBe("");
    expect(config.tieBreakerProvider).toBe("disabled");
    expect(config.tieBreakerApiKey).toBe("");
  });

  it("applies explicit LoadConfigOptions overrides on top of file settings", () => {
    const tmpDir = createTempDir();
    const configPath = path.join(tmpDir, "providers.config.yaml");
    fs.writeFileSync(
      configPath,
      [
        "embedding:",
        "  provider: qwen3-vl",
        "  apiKey: file-key",
        "",
      ].join("\n"),
      "utf8"
    );

    const config = loadConfig(
      { DATA_DIR: tmpDir },
      {
        providerConfigPath: configPath,
        embedding: { provider: "dev-local", apiKey: "override-key" },
        tieBreaker: { timeoutMs: 1500 },
        matching: { minConfidence: 0.55 },
        rateLimits: { scan: { max: 7 } },
      }
    );

    expect(config.embeddingProvider).toBe("dev-local");
    expect(config.embeddingApiKey).toBe("override-key");
    expect(config.tieBreakerTimeoutMs).toBe(1500);
    expect(config.matchMinConfidence).toBe(0.55);
    expect(config.matchMarginThreshold).toBe(0.06);
    expect(config.scanRateLimitMax).toBe(7);
    expect(config.scanRateLimitWindowMs).toBe(60000);
  });

  it("rejects invalid matching and rateLimits sections with clear errors", () => {
    const tmpDir = createTempDir();

    const badMatchingPath = path.join(tmpDir, "bad-matching.yaml");
    fs.writeFileSync(badMatchingPath, "matching: 42\n", "utf8");
    expect(() =>
      loadConfig({ DATA_DIR: tmpDir, PROVIDER_CONFIG_PATH: badMatchingPath })
    ).toThrow(/Invalid "matching" section/);

    const badConfidencePath = path.join(tmpDir, "bad-confidence.yaml");
    fs.writeFileSync(
      badConfidencePath,
      "matching:\n  minConfidence: not-a-number\n",
      "utf8"
    );
    expect(() =>
      loadConfig({ DATA_DIR: tmpDir, PROVIDER_CONFIG_PATH: badConfidencePath })
    ).toThrow(/Invalid matching\.minConfidence="not-a-number"/);

    const badRateLimitsPath = path.join(tmpDir, "bad-rate-limits.yaml");
    fs.writeFileSync(badRateLimitsPath, "rateLimits: 42\n", "utf8");
    expect(() =>
      loadConfig({ DATA_DIR: tmpDir, PROVIDER_CONFIG_PATH: badRateLimitsPath })
    ).toThrow(/Invalid "rateLimits" section/);

    const badScanPath = path.join(tmpDir, "bad-scan-section.yaml");
    fs.writeFileSync(badScanPath, "rateLimits:\n  scan: 42\n", "utf8");
    expect(() =>
      loadConfig({ DATA_DIR: tmpDir, PROVIDER_CONFIG_PATH: badScanPath })
    ).toThrow(/Invalid "rateLimits\.scan" section/);

    const badMaxPath = path.join(tmpDir, "bad-rate-limit-max.yaml");
    fs.writeFileSync(badMaxPath, "rateLimits:\n  scan:\n    max: -5\n", "utf8");
    expect(() =>
      loadConfig({ DATA_DIR: tmpDir, PROVIDER_CONFIG_PATH: badMaxPath })
    ).toThrow(/Invalid rateLimits\.scan\.max="-5"/);

    const badWindowPath = path.join(tmpDir, "bad-rate-limit-window.yaml");
    fs.writeFileSync(
      badWindowPath,
      "rateLimits:\n  scan:\n    windowMs: not-a-number\n",
      "utf8"
    );
    expect(() =>
      loadConfig({ DATA_DIR: tmpDir, PROVIDER_CONFIG_PATH: badWindowPath })
    ).toThrow(/Invalid rateLimits\.scan\.windowMs="not-a-number"/);
  });

  it("throws clear errors for missing explicit file, invalid YAML, non-mapping YAML, or invalid provider", () => {
    const tmpDir = createTempDir();

    expect(() =>
      loadConfig({
        DATA_DIR: tmpDir,
        PROVIDER_CONFIG_PATH: path.join(tmpDir, "missing.yaml"),
      })
    ).toThrow(/Provider config file not found/);

    const badYamlPath = path.join(tmpDir, "bad.yaml");
    fs.writeFileSync(badYamlPath, "embedding:\n  provider: [unclosed\n", "utf8");
    expect(() =>
      loadConfig({
        DATA_DIR: tmpDir,
        PROVIDER_CONFIG_PATH: badYamlPath,
      })
    ).toThrow(/Invalid YAML in provider config file/);

    const listYamlPath = path.join(tmpDir, "list.yaml");
    fs.writeFileSync(listYamlPath, "- item1\n- item2\n", "utf8");
    expect(() =>
      loadConfig({
        DATA_DIR: tmpDir,
        PROVIDER_CONFIG_PATH: listYamlPath,
      })
    ).toThrow(/must contain a top-level YAML mapping/);

    const badProviderPath = path.join(tmpDir, "bad-provider.yaml");
    fs.writeFileSync(
      badProviderPath,
      "embedding:\n  provider: unknown-model\n",
      "utf8"
    );
    expect(() =>
      loadConfig({
        DATA_DIR: tmpDir,
        PROVIDER_CONFIG_PATH: badProviderPath,
      })
    ).toThrow(/Unsupported embedding\.provider="unknown-model"/);

    const badTimeoutPath = path.join(tmpDir, "bad-timeout.yaml");
    fs.writeFileSync(
      badTimeoutPath,
      "tieBreaker:\n  timeoutMs: -10\n",
      "utf8"
    );
    expect(() =>
      loadConfig({
        DATA_DIR: tmpDir,
        PROVIDER_CONFIG_PATH: badTimeoutPath,
      })
    ).toThrow(/Invalid tieBreaker\.timeoutMs/);
  });
});
