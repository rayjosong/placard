import { beforeEach, describe, expect, it, vi } from "vitest";
import { markAdminSessionHint } from "../src/lib/adminPreview";
import {
  getAnalyticsSessionId,
  track,
} from "../src/lib/analytics";

describe("analytics lib", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("keeps a stable session id per tab", () => {
    const first = getAnalyticsSessionId();
    expect(first.length).toBeGreaterThanOrEqual(8);
    expect(getAnalyticsSessionId()).toBe(first);
    expect(
      window.sessionStorage.getItem("image-to-link:analytics-session"),
    ).toBe(first);
  });

  it("sends events via sendBeacon with session and device props", async () => {
    const beacon = vi.fn(() => true);
    Object.defineProperty(window.navigator, "sendBeacon", {
      value: beacon,
      configurable: true,
    });
    track("story_view", { source: "scan", slug: "piece" }, {
      artworkId: "art-1",
      scanId: 7,
    });
    expect(beacon).toHaveBeenCalledTimes(1);
    const [url, blob] = beacon.mock.calls[0] as unknown as [string, Blob];
    expect(url).toBe("/api/events");
    const payload = JSON.parse(await blob.text()) as {
      events: Array<Record<string, unknown>>;
    };
    expect(payload.events[0].eventType).toBe("story_view");
    expect(payload.events[0].artworkId).toBe("art-1");
    expect(payload.events[0].scanId).toBe(7);
    expect(payload.events[0].sessionId).toBe(getAnalyticsSessionId());
    expect(
      (payload.events[0].props as Record<string, unknown>).source,
    ).toBe("scan");
  });

  it("suppresses tracking when the admin hint is present", () => {
    const beacon = vi.fn(() => true);
    Object.defineProperty(window.navigator, "sendBeacon", {
      value: beacon,
      configurable: true,
    });
    markAdminSessionHint();
    track("page_view", { route: "home" });
    expect(beacon).not.toHaveBeenCalled();
  });

  it("never throws when transport fails", () => {
    Object.defineProperty(window.navigator, "sendBeacon", {
      value: () => {
        throw new Error("beacon down");
      },
      configurable: true,
    });
    expect(() => track("page_view", { route: "home" })).not.toThrow();
  });
});
