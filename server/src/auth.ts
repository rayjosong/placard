import crypto from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

export const SESSION_COOKIE_NAME = "admin_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface SessionPayload {
  role: "admin";
  iat: number;
  exp: number;
}

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

export function verifyPassword(input: string, expected: string): boolean {
  if (!input || !expected) return false;
  return crypto.timingSafeEqual(sha256(input), sha256(expected));
}

function signPayload(payloadB64: string, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(payloadB64, "utf8")
    .digest("base64url");
}

export function createSessionToken(secret: string, nowMs = Date.now()): string {
  const payload: SessionPayload = {
    role: "admin",
    iat: nowMs,
    exp: nowMs + SESSION_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url"
  );
  const sig = signPayload(payloadB64, secret);
  return `${payloadB64}.${sig}`;
}

export function verifySessionToken(
  token: string | undefined,
  secret: string,
  nowMs = Date.now()
): boolean {
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return false;

  const expectedSig = signPayload(payloadB64, secret);
  const providedBuf = Buffer.from(sigB64, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");

  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return false;
  }

  try {
    const raw = Buffer.from(payloadB64, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as Partial<SessionPayload>;
    if (parsed.role !== "admin") return false;
    if (typeof parsed.exp !== "number" || parsed.exp <= nowMs) return false;
    return true;
  } catch {
    return false;
  }
}

export function isHttpsRequest(c: Context): boolean {
  const forwardedProto = c.req.header("x-forwarded-proto");
  if (forwardedProto) {
    const first = forwardedProto.split(",")[0]?.trim().toLowerCase();
    if (first === "https") return true;
  }
  return c.req.url.toLowerCase().startsWith("https://");
}

export function setAdminSessionCookie(c: Context, secret: string): void {
  const token = createSessionToken(secret);
  setCookie(c, SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    secure: isHttpsRequest(c),
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

export function clearAdminSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE_NAME, {
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure: isHttpsRequest(c),
  });
}

export function isAdminAuthenticated(c: Context, secret: string): boolean {
  const token = getCookie(c, SESSION_COOKIE_NAME);
  return verifySessionToken(token, secret);
}

export function requireAdmin(secret: string): MiddlewareHandler {
  return async (c, next) => {
    if (!isAdminAuthenticated(c, secret)) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    await next();
  };
}

export function getClientIp(
  c: Context,
  options?: { trustProxy?: boolean }
): string {
  if (options?.trustProxy === true) {
    const cfConnectingIp = c.req.header("cf-connecting-ip")?.trim();
    if (cfConnectingIp) return cfConnectingIp;

    const forwardedFor = c.req.header("x-forwarded-for");
    if (forwardedFor) {
      const first = forwardedFor.split(",")[0]?.trim();
      if (first) return first;
    }

    const realIp = c.req.header("x-real-ip")?.trim();
    if (realIp) return realIp;
  }

  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const remoteAddr = env?.incoming?.socket?.remoteAddress?.trim();
  if (remoteAddr) return remoteAddr;

  return "unknown";
}

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const DEFAULT_RATE_LIMITER_MAX_ENTRIES = 10_000;

export interface LoginRateLimiterOptions {
  maxAttempts?: number;
  windowMs?: number;
  maxEntries?: number;
  now?: () => number;
}

export class LoginRateLimiter {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly attempts = new Map<string, RateLimitEntry>();

  constructor(options: LoginRateLimiterOptions = {}) {
    this.maxAttempts = options.maxAttempts ?? 10;
    this.windowMs = options.windowMs ?? 15 * 60 * 1000;
    this.maxEntries = Math.max(
      1,
      Math.floor(options.maxEntries ?? DEFAULT_RATE_LIMITER_MAX_ENTRIES)
    );
    this.now = options.now ?? Date.now;
  }

  check(ip: string, nowMs = this.now()): {
    allowed: boolean;
    retryAfterSeconds: number;
  } {
    const entry = this.attempts.get(ip);
    if (!entry) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (nowMs >= entry.resetAt) {
      this.attempts.delete(ip);
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (entry.count >= this.maxAttempts) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((entry.resetAt - nowMs) / 1000)
      );
      return { allowed: false, retryAfterSeconds };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  recordFailure(ip: string, nowMs = this.now()): void {
    const existing = this.attempts.get(ip);
    if (!existing || nowMs >= existing.resetAt) {
      if (existing) {
        this.attempts.delete(ip);
      }
      this.ensureCapacity(nowMs);
      this.attempts.set(ip, {
        count: 1,
        resetAt: nowMs + this.windowMs,
      });
      return;
    }
    existing.count += 1;
  }

  reset(ip: string): void {
    this.attempts.delete(ip);
  }

  private ensureCapacity(nowMs: number): void {
    if (this.attempts.size >= 1000 || this.attempts.size >= this.maxEntries) {
      for (const [key, entry] of this.attempts.entries()) {
        if (nowMs >= entry.resetAt) {
          this.attempts.delete(key);
        }
      }
    }
    while (this.attempts.size >= this.maxEntries) {
      const oldestKey = this.attempts.keys().next().value;
      if (oldestKey === undefined) break;
      this.attempts.delete(oldestKey);
    }
  }
}

export interface ScanRateLimiterOptions {
  maxRequests?: number;
  windowMs?: number;
  maxEntries?: number;
  now?: () => number;
}

export class ScanRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly requests = new Map<string, RateLimitEntry>();

  constructor(options: ScanRateLimiterOptions = {}) {
    this.maxRequests = options.maxRequests ?? 120;
    this.windowMs = options.windowMs ?? 60 * 1000;
    this.maxEntries = Math.max(
      1,
      Math.floor(options.maxEntries ?? DEFAULT_RATE_LIMITER_MAX_ENTRIES)
    );
    this.now = options.now ?? Date.now;
  }

  check(ip: string, nowMs = this.now()): {
    allowed: boolean;
    retryAfterSeconds: number;
  } {
    const entry = this.requests.get(ip);
    if (!entry) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (nowMs >= entry.resetAt) {
      this.requests.delete(ip);
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (entry.count >= this.maxRequests) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((entry.resetAt - nowMs) / 1000)
      );
      return { allowed: false, retryAfterSeconds };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  record(ip: string, nowMs = this.now()): void {
    const existing = this.requests.get(ip);
    if (!existing || nowMs >= existing.resetAt) {
      if (existing) {
        this.requests.delete(ip);
      }
      this.ensureCapacity(nowMs);
      this.requests.set(ip, {
        count: 1,
        resetAt: nowMs + this.windowMs,
      });
      return;
    }
    existing.count += 1;
  }

  private ensureCapacity(nowMs: number): void {
    if (this.requests.size >= 1000 || this.requests.size >= this.maxEntries) {
      for (const [key, entry] of this.requests.entries()) {
        if (nowMs >= entry.resetAt) {
          this.requests.delete(key);
        }
      }
    }
    while (this.requests.size >= this.maxEntries) {
      const oldestKey = this.requests.keys().next().value;
      if (oldestKey === undefined) break;
      this.requests.delete(oldestKey);
    }
  }
}
