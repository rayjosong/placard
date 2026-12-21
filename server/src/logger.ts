export type LogLevel = "debug" | "info" | "warn" | "error";

const REDACTED_KEYS = new Set([
  "apikey",
  "api_key",
  "authorization",
  "password",
  "secret",
  "token",
  "image",
  "imagebuffer",
  "base64",
  "datauri",
]);

function sanitizeLogValue(key: string, value: unknown): unknown {
  const lower = key.toLowerCase();
  if (REDACTED_KEYS.has(lower)) {
    return "[REDACTED]";
  }
  if (Buffer.isBuffer(value)) {
    return `[Buffer ${value.byteLength} bytes]`;
  }
  if (typeof value === "string" && value.startsWith("data:image/")) {
    return `[data:image/... len=${value.length}]`;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(key, item));
  }
  if (value && typeof value === "object" && !(value instanceof Error)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeLogValue(k, v);
    }
    return out;
  }
  return value;
}

export function logStructured(
  level: LogLevel,
  event: string,
  fields: Record<string, unknown> = {}
): void {
  if (process.env.NODE_ENV === "test" && process.env.LOG_IN_TESTS !== "1") {
    return;
  }
  const sanitized = sanitizeLogValue("", fields) as Record<string, unknown>;
  const payload = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...sanitized,
  });

  if (level === "error") {
    console.error(payload);
  } else if (level === "warn") {
    console.warn(payload);
  } else {
    console.log(payload);
  }
}
