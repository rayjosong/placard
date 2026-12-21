/**
 * Anonymous booth analytics. One random session id per tab
 * (sessionStorage), no IP, no fingerprinting, no images or free text.
 * Fire-and-forget: tracking must never break or slow the visitor flow.
 */

import { hasAdminSessionHint } from "./adminPreview";

export type AnalyticsEventType =
  | "page_view"
  | "scan_retry"
  | "not_this_piece"
  | "camera_error"
  | "story_view"
  | "story_chapter_reached"
  | "story_dwell"
  | "external_link_click"
  | "share_click"
  | "gallery_view"
  | "series_filter"
  | "timelapse_play"
  | "upload_fallback";

export type AnalyticsProps = Record<
  string,
  string | number | boolean | null
>;

const SESSION_KEY = "image-to-link:analytics-session";

let memorySessionId: string | null = null;

function storage(kind: "local" | "session"): Storage | null {
  try {
    return kind === "local" ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

export function getAnalyticsSessionId(): string {
  if (memorySessionId) return memorySessionId;
  const store = storage("session");
  const existing = store?.getItem(SESSION_KEY);
  if (existing) {
    memorySessionId = existing;
    return existing;
  }
  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `s-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  memorySessionId = id;
  try {
    store?.setItem(SESSION_KEY, id);
  } catch {
    // Private mode etc. The in-memory id still joins this tab's events.
  }
  return id;
}

export function isAdminHintPresent(): boolean {
  // Same hint the admin preview bar uses; the server also drops events
  // that arrive with a valid admin cookie, this just saves the request.
  try {
    return hasAdminSessionHint();
  } catch {
    return false;
  }
}

function deviceClass(): string {
  try {
    const ua = navigator.userAgent;
    if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
    if (/Android/i.test(ua)) return "android";
    return "other";
  } catch {
    return "other";
  }
}

export function track(
  eventType: AnalyticsEventType,
  props: AnalyticsProps = {},
  options?: { artworkId?: string | null; scanId?: number | null },
): void {
  try {
    if (typeof window === "undefined") return;
    if (isAdminHintPresent()) return;
    const body = JSON.stringify({
      events: [
        {
          eventType,
          sessionId: getAnalyticsSessionId(),
          artworkId: options?.artworkId ?? null,
          scanId: options?.scanId ?? null,
          props: { device: deviceClass(), ...props },
        },
      ],
    });
    // sendBeacon survives pagehide/navigation and carries cookies, so
    // the server can drop admin events. Browsers without it simply do
    // not report analytics; the visitor flow is never affected.
    if (typeof navigator === "undefined" || !navigator.sendBeacon) return;
    const blob = new Blob([body], { type: "application/json" });
    navigator.sendBeacon("/api/events", blob);
  } catch {
    // Analytics must never break the visitor flow.
  }
}
