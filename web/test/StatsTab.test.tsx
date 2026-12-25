import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import StatsTab from "../src/components/admin/StatsTab";
import {
  getAdminAnalytics,
  getAdminStats,
  getExhibitionSettings,
  updateExhibitionSettings,
  type AdminAnalyticsResponse,
} from "../src/api";

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return {
    ...actual,
    getAdminAnalytics: vi.fn(),
    getAdminStats: vi.fn(),
    getExhibitionSettings: vi.fn(),
    updateExhibitionSettings: vi.fn(),
    reindexArtworks: vi.fn(),
  };
});

// uPlot needs canvas; the dashboard logic under test does not.
vi.mock("uplot", () => ({
  default: class MockUPlot {
    width = 640;
    cursor = { idx: null, left: -1 };
    select = { left: 0, width: 0 };
    constructor() {}
    setSize() {}
    setSelect() {}
    posToVal() {
      return 0;
    }
    destroy() {}
  },
}));
vi.mock("uplot/dist/uPlot.min.css", () => ({}));

const analyticsMock = vi.mocked(getAdminAnalytics);
const statsMock = vi.mocked(getAdminStats);
const exhibitionMock = vi.mocked(getExhibitionSettings);
const updateExhibitionMock = vi.mocked(updateExhibitionSettings);

function fixture(overrides: Partial<AdminAnalyticsResponse> = {}): AdminAnalyticsResponse {
  const bucket = {
    t: "2026-12-19T02:00:00.000Z",
    pageViews: 3,
    scans: 2,
    confirms: 1,
    storyViews: 1,
    errors: 0,
  };
  return {
    range: {
      from: "2026-12-18T16:00:00.000Z",
      to: "2026-12-19T16:00:00.000Z",
      bucketSeconds: 3600,
    },
    artworkId: null,
    series: [bucket],
    latencySeries: [
      { t: bucket.t, p50: 300, p95: 900, tieBreakerRate: 0.1 },
    ],
    kpis: {
      scans: 2,
      confirms: 1,
      conversionRate: 0.5,
      uniqueSessions: 2,
      storyViews: 1,
      externalClicks: 1,
      p50LatencyMs: 300,
      p95LatencyMs: 900,
      tieBreakerRate: 0.1,
      corrections: 1,
      correctionRate: 1,
      storyCompletionRate: 0.5,
      storyCompletedSessions: 1,
      storyCompletionTrackedSessions: 2,
      medianDwellMs: 24500,
      dwellCount: 2,
    },
    deltas: {
      scans: { current: 2, previous: 1, delta: 1, deltaPct: 1 },
      confirms: { current: 1, previous: 1, delta: 0, deltaPct: 0 },
      storyViews: { current: 1, previous: 0, delta: 1, deltaPct: null },
      uniqueSessions: { current: 2, previous: 2, delta: 0, deltaPct: 0 },
    },
    funnel: [
      { stage: "page_view", sessions: 2, count: 3 },
      { stage: "scan_result", sessions: 2, count: 2 },
      { stage: "scan_confirmed", sessions: 1, count: 1 },
      { stage: "story_view", sessions: 1, count: 1 },
      { stage: "external_link_click", sessions: 1, count: 1 },
    ],
    confidenceHistogram: Array.from({ length: 10 }, (_, i) => ({
      min: i / 10,
      max: (i + 1) / 10,
      count: i === 9 ? 2 : 0,
    })),
    outcomeCounts: { matched: 2 },
    confidenceCounts: { high: 2, medium: 0, low: 0 },
    topArtworks: [
      {
        id: "art-1",
        slug: "piece-one",
        title: "Piece One",
        thumbUrl: null,
        scans: 2,
        confirms: 1,
        corrections: 0,
        storyViews: 1,
        timelapsePlays: 1,
        shareClicks: 2,
        selected: false,
      },
    ],
    storyEngagement: [
      {
        artworkId: "art-1",
        slug: "piece-one",
        title: "Piece One",
        views: 2,
        uniqueSessions: 2,
        medianDwellMs: 24500,
        dwellCount: 2,
        chapterCount: 4,
        completedSessions: 1,
        completionTrackedSessions: 2,
        completionRate: 0.5,
        chapterHistogram: [
          { chapterIndex: 0, chapterCount: 4, sessions: 1 },
          { chapterIndex: 3, chapterCount: 4, sessions: 1 },
        ],
      },
    ],
    wrongMatch: {
      byArtwork: [
        {
          artworkId: "art-1",
          slug: "piece-one",
          title: "Piece One",
          confirms: 1,
          corrections: 1,
          notThisPiece: 1,
          notThisPieceRate: 0.5,
        },
      ],
      confusionPairs: [
        {
          matchedArtworkId: "art-2",
          matchedSlug: "piece-two",
          matchedTitle: "Piece Two",
          confirmedArtworkId: "art-1",
          confirmedSlug: "piece-one",
          confirmedTitle: "Piece One",
          count: 3,
        },
      ],
      retries: {
        total: 2,
        ratePerScan: 1,
        byMethod: [{ method: "scan_again", count: 2, ratePerScan: 1 }],
      },
    },
    captureFriction: {
      totalProcessedScans: 2,
      cameraErrors: {
        total: 1,
        byReason: [
          {
            reason: "permission",
            count: 1,
            byDevice: { ios: 1, android: 0, other: 0 },
          },
        ],
      },
      uploadFallback: {
        total: 1,
        forcedCount: 1,
        ratePerScan: 0.5,
        forcedRatePerScan: 0.5,
        byDevice: [
          { device: "ios", count: 1, forcedCount: 1, scans: 1, ratePerScan: 1 },
          { device: "android", count: 0, forcedCount: 0, scans: 1, ratePerScan: 0 },
          { device: "other", count: 0, forcedCount: 0, scans: 0, ratePerScan: 0 },
        ],
      },
      devices: [
        { device: "ios", sessions: 1, share: 0.5 },
        { device: "android", sessions: 1, share: 0.5 },
      ],
    },
    trafficSources: [{ source: "scan", count: 2, sessions: 2 }],
    secondaryFeatures: {
      byArtwork: [
        {
          artworkId: "art-1",
          slug: "piece-one",
          title: "Piece One",
          timelapsePlays: 1,
          shareClicks: 2,
        },
      ],
      galleryViews: [{ seriesSlug: null, count: 2, sessions: 2 }],
      seriesFilters: [{ seriesSlug: "coastal", count: 1, sessions: 1 }],
      externalLinksByHost: [{ host: "shop.example.com", count: 1, sessions: 1 }],
    },
    recentEvents: [
      {
        createdAt: new Date().toISOString(),
        eventType: "story_view",
        artworkTitle: "Piece One",
        artworkSlug: "piece-one",
        sessionId: "session-",
        props: { source: "scan" },
      },
    ],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

beforeEach(() => {
  statsMock.mockResolvedValue({
    totalArtworks: 1,
    totalReferenceImages: 2,
    staleImageCount: 0,
    totalViews: 1,
    totalConfirmedScans: 1,
    totalScanRequests: 2,
    avgLatencyMs: 400,
    p95LatencyMs: 900,
    tieBreakerRate: 0.1,
    activeProvider: "dev-local",
    tieBreakerProvider: "disabled",
    topArtworks: [],
  });
  analyticsMock.mockResolvedValue(fixture());
  exhibitionMock.mockResolvedValue({ startAt: null });
  updateExhibitionMock.mockImplementation(async (startAt) => ({ startAt }));
});

describe("StatsTab analytics dashboard", () => {
  it("renders KPIs and refetches when a preset changes", async () => {
    render(<StatsTab onChanged={async () => {}} onUnauthorized={() => {}} />);
    expect(await screen.findByText("Unique visitors")).toBeTruthy();
    expect(analyticsMock).toHaveBeenCalledTimes(1);
    const firstRange =
      Date.parse(analyticsMock.mock.calls[0][0].to) -
      Date.parse(analyticsMock.mock.calls[0][0].from);
    expect(firstRange).toBe(24 * 3600 * 1000);

    fireEvent.click(screen.getByRole("button", { name: "Last 1h" }));
    await waitFor(() => expect(analyticsMock).toHaveBeenCalledTimes(2));
    const secondRange =
      Date.parse(analyticsMock.mock.calls[1][0].to) -
      Date.parse(analyticsMock.mock.calls[1][0].from);
    expect(secondRange).toBe(3600 * 1000);
  });

  it("clicking a top artwork filters, clear removes the filter", async () => {
    render(<StatsTab onChanged={async () => {}} onUnauthorized={() => {}} />);
    const row = await screen.findByTitle("Filter by this artwork");
    fireEvent.click(row);
    await waitFor(() =>
      expect(
        analyticsMock.mock.calls.some((c) => c[0].artworkId === "art-1")
      ).toBe(true)
    );
    expect(await screen.findByText(/Artwork:/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    await waitFor(() =>
      expect(analyticsMock.mock.calls.at(-1)?.[0].artworkId).toBeNull()
    );
  });

  it("renders Tier 1 analytics panels and KPIs", async () => {
    render(<StatsTab onChanged={async () => {}} onUnauthorized={() => {}} />);
    expect(await screen.findByText("Story completion")).toBeTruthy();
    expect(screen.getByText("Median dwell", { selector: ".stat-label" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Median dwell" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Story engagement" })).toBeTruthy();
    expect(screen.getByText("1/4")).toBeTruthy();
    expect(screen.getByText("4/4")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Wrong-match report" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Confusion pairs (top 10)" })).toBeTruthy();
    expect(screen.getByText("Piece Two")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Scan retries" })).toBeTruthy();
    expect(screen.getByText("Scan again")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Traffic sources" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Camera errors" })).toBeTruthy();
    expect(screen.getByText("permission")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Upload fallback" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Devices (unique visitors)" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "External links by host" })).toBeTruthy();
    expect(screen.getByText("shop.example.com")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Timelapse & shares" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Gallery & series filters" })).toBeTruthy();
    expect(screen.getByText("coastal")).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Timelapse" })).toBeTruthy();
    expect(screen.getAllByRole("columnheader", { name: "Shares" })).toHaveLength(2);
  });

  it("shows an empty state when the range has no data", async () => {
    const empty = fixture({
      series: [
        {
          t: "2026-12-19T02:00:00.000Z",
          pageViews: 0,
          scans: 0,
          confirms: 0,
          storyViews: 0,
          errors: 0,
        },
      ],
      kpis: {
        scans: 0,
        confirms: 0,
        conversionRate: 0,
        uniqueSessions: 0,
        storyViews: 0,
        externalClicks: 0,
        p50LatencyMs: 0,
        p95LatencyMs: 0,
        tieBreakerRate: 0,
        corrections: 0,
        correctionRate: 0,
        storyCompletionRate: null,
        storyCompletedSessions: 0,
        storyCompletionTrackedSessions: 0,
        medianDwellMs: null,
        dwellCount: 0,
      },
      topArtworks: [],
      storyEngagement: [],
      wrongMatch: {
        byArtwork: [],
        confusionPairs: [],
        retries: { total: 0, ratePerScan: 0, byMethod: [] },
      },
      captureFriction: {
        totalProcessedScans: 0,
        cameraErrors: { total: 0, byReason: [] },
        uploadFallback: {
          total: 0,
          forcedCount: 0,
          ratePerScan: 0,
          forcedRatePerScan: 0,
          byDevice: [
            { device: "ios", count: 0, forcedCount: 0, scans: 0, ratePerScan: 0 },
            { device: "android", count: 0, forcedCount: 0, scans: 0, ratePerScan: 0 },
            { device: "other", count: 0, forcedCount: 0, scans: 0, ratePerScan: 0 },
          ],
        },
        devices: [],
      },
      trafficSources: [],
      secondaryFeatures: {
        byArtwork: [],
        galleryViews: [],
        seriesFilters: [],
        externalLinksByHost: [],
      },
      recentEvents: [],
      outcomeCounts: {},
    });
    analyticsMock.mockResolvedValue(empty);
    render(<StatsTab onChanged={async () => {}} onUnauthorized={() => {}} />);
    expect((await screen.findAllByText(/No data in range/)).length).toBeGreaterThan(0);
    expect(screen.getByText("No artwork activity in range.")).toBeTruthy();
    expect(screen.getAllByText("No story views in range.")).toHaveLength(2);
    expect(screen.getByText("No wrong-match signals in range.")).toBeTruthy();
    expect(screen.getByText("No confusion pairs in range.")).toBeTruthy();
    expect(screen.getByText("No scan retries in range.")).toBeTruthy();
    expect(screen.getByText("No camera errors in range.")).toBeTruthy();
    expect(screen.getByText("No upload fallbacks in range.")).toBeTruthy();
    expect(screen.getByText("No sessions in range.")).toBeTruthy();
    expect(screen.getByText("No external link clicks in range.")).toBeTruthy();
    expect(screen.getByText("No timelapse plays or shares in range.")).toBeTruthy();
    expect(screen.getByText("No gallery views in range.")).toBeTruthy();
    expect(screen.getByText("No series filters in range.")).toBeTruthy();
  });

  it("defaults to the saved exhibition start range", async () => {
    const startAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    exhibitionMock.mockResolvedValue({ startAt });
    render(<StatsTab onChanged={async () => {}} onUnauthorized={() => {}} />);
    expect(await screen.findByText("Unique visitors")).toBeTruthy();
    expect(analyticsMock).toHaveBeenCalledTimes(1);
    expect(analyticsMock.mock.calls[0][0].from).toBe(startAt);
    expect(
      screen.getByRole("button", { name: "Exhibition" }).className
    ).toContain("btn-primary");
    expect(screen.getByText(/Saved start:/)).toBeTruthy();
  });

  it("sets, changes and clears the exhibition start", async () => {
    render(<StatsTab onChanged={async () => {}} onUnauthorized={() => {}} />);
    expect(await screen.findByText("Unique visitors")).toBeTruthy();

    const utcInput = (ms: number) =>
      new Date(ms).toISOString().slice(0, 16);
    const startMs = Math.floor((Date.now() - 2 * 3600 * 1000) / 60000) * 60000;
    const startIso = new Date(startMs).toISOString();
    const input = screen.getByLabelText(/Exhibition start \(UTC\)/);
    fireEvent.change(input, { target: { value: utcInput(startMs) } });
    fireEvent.click(screen.getByRole("button", { name: "Set start" }));
    await waitFor(() =>
      expect(updateExhibitionMock).toHaveBeenCalledWith(startIso)
    );
    await waitFor(() =>
      expect(analyticsMock.mock.calls.at(-1)?.[0].from).toBe(startIso)
    );
    expect(await screen.findByText(/Stats now default/)).toBeTruthy();

    const changedMs = startMs + 3600 * 1000;
    fireEvent.change(input, { target: { value: utcInput(changedMs) } });
    fireEvent.click(screen.getByRole("button", { name: "Change start" }));
    await waitFor(() =>
      expect(updateExhibitionMock).toHaveBeenLastCalledWith(
        new Date(changedMs).toISOString()
      )
    );

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() =>
      expect(updateExhibitionMock).toHaveBeenLastCalledWith(null)
    );
    expect(await screen.findByText(/Exhibition start cleared/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Exhibition" })).toBeNull();
  });

  it("formats exhibition start and labels using server utcOffsetMinutes", async () => {
    const startIso = "2026-12-19T02:00:00.000Z";
    exhibitionMock.mockResolvedValue({ startAt: startIso, utcOffsetMinutes: 480 });
    analyticsMock.mockResolvedValue(fixture({ utcOffsetMinutes: 480 }));
    updateExhibitionMock.mockImplementation(async (startAt) => ({
      startAt,
      utcOffsetMinutes: 480,
    }));

    render(<StatsTab onChanged={async () => {}} onUnauthorized={() => {}} />);
    const input = (await screen.findByLabelText(
      /Exhibition start \(UTC\+8\)/
    )) as HTMLInputElement;
    expect(input.value).toBe("2026-12-19T10:00");
    expect(screen.getByText(/Saved start:.*UTC\+8/)).toBeTruthy();
    expect(screen.getByText(/→.*UTC\+8/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Today" })).toBeTruthy();

    fireEvent.change(input, { target: { value: "2026-12-19T11:30" } });
    fireEvent.click(screen.getByRole("button", { name: "Change start" }));
    await waitFor(() =>
      expect(updateExhibitionMock).toHaveBeenCalledWith(
        "2026-12-19T03:30:00.000Z"
      )
    );
  });

  it("updates offset label when negative utcOffsetMinutes arrives from analytics", async () => {
    const startIso = "2026-12-19T02:00:00.000Z";
    exhibitionMock.mockResolvedValue({ startAt: startIso });
    analyticsMock.mockResolvedValue(fixture({ utcOffsetMinutes: -300 }));

    render(<StatsTab onChanged={async () => {}} onUnauthorized={() => {}} />);
    const input = (await screen.findByLabelText(
      /Exhibition start \(UTC-5\)/
    )) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("2026-12-18T21:00"));
    expect(screen.getByText(/Saved start:.*UTC-5/)).toBeTruthy();
  });
});
