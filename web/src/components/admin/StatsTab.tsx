import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import {
  ApiError,
  getAdminAnalytics,
  getAdminStats,
  getExhibitionSettings,
  reindexArtworks,
  updateExhibitionSettings,
  type AdminAnalyticsResponse,
  type AdminStatsResponse,
  type ReindexResponse,
} from "../../api";

interface StatsTabProps {
  onChanged: () => Promise<void>;
  onUnauthorized: () => void;
}

type Preset =
  | "exhibition"
  | "1h"
  | "6h"
  | "24h"
  | "today"
  | "7d"
  | "all"
  | "custom";

const PRESETS: Array<{ key: Preset; label: string }> = [
  { key: "1h", label: "Last 1h" },
  { key: "6h", label: "6h" },
  { key: "24h", label: "24h" },
  { key: "today", label: "Today" },
  { key: "7d", label: "7d" },
  { key: "all", label: "All" },
];

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;

function formatUtcOffsetLabel(offsetMinutes: number): string {
  if (!Number.isFinite(offsetMinutes) || offsetMinutes === 0) return "UTC";
  const sign = offsetMinutes > 0 ? "+" : "-";
  const abs = Math.abs(Math.trunc(offsetMinutes));
  const hours = Math.floor(abs / 60);
  const mins = abs % 60;
  return mins === 0
    ? `UTC${sign}${hours}`
    : `UTC${sign}${hours}:${String(mins).padStart(2, "0")}`;
}

function rangeForPreset(
  preset: Preset,
  now = Date.now(),
  exhibitionStartMs: number | null = null,
  offsetMinutes = 0
): { from: number; to: number } {
  switch (preset) {
    case "exhibition": {
      if (exhibitionStartMs === null) {
        return { from: now - 24 * 60 * 60 * 1000, to: now };
      }
      // API caps ranges at 92 days; a future start shows an empty window.
      const from = Math.max(exhibitionStartMs, now - 92 * MS_PER_DAY);
      return { from, to: Math.max(now, from + 60000) };
    }
    case "1h":
      return { from: now - 60 * 60 * 1000, to: now };
    case "6h":
      return { from: now - 6 * 60 * 60 * 1000, to: now };
    case "24h":
      return { from: now - 24 * 60 * 60 * 1000, to: now };
    case "today": {
      const offsetMs = offsetMinutes * MS_PER_MINUTE;
      const localMidnight =
        Math.floor((now + offsetMs) / MS_PER_DAY) * MS_PER_DAY - offsetMs;
      return { from: localMidnight, to: Math.max(now, localMidnight + 60000) };
    }
    case "7d":
      return { from: now - 7 * MS_PER_DAY, to: now };
    case "all":
      // API caps ranges at 92 days.
      return { from: now - 92 * MS_PER_DAY, to: now };
    default:
      return { from: now - 24 * 60 * 60 * 1000, to: now };
  }
}

const offsetTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const offsetDateTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatOffsetTime(epochMs: number, offsetMinutes: number): string {
  return offsetTimeFormatter.format(
    new Date(epochMs + offsetMinutes * MS_PER_MINUTE)
  );
}

function formatOffsetDateTime(epochMs: number, offsetMinutes: number): string {
  return offsetDateTimeFormatter.format(
    new Date(epochMs + offsetMinutes * MS_PER_MINUTE)
  );
}

/** ISO timestamp -> datetime-local value in fixed UTC-offset wall time. */
function toOffsetInputValue(iso: string, offsetMinutes: number): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  return new Date(ms + offsetMinutes * MS_PER_MINUTE).toISOString().slice(0, 16);
}

/** datetime-local value read as fixed UTC-offset wall time -> epoch ms (NaN if invalid). */
function parseOffsetInputValue(value: string, offsetMinutes: number): number {
  if (!value) return NaN;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(
    value.trim()
  );
  if (!match) return NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? "0");
  const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(wallUtcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return NaN;
  }
  return wallUtcMs - offsetMinutes * MS_PER_MINUTE;
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

const DEVICE_LABELS: Record<string, string> = {
  ios: "iOS",
  android: "Android",
  other: "Other",
  unknown: "Unknown",
};

const RETRY_METHOD_LABELS: Record<string, string> = {
  scan_again: "Scan again",
  retry_photo: "Retry photo",
};

const SOURCE_LABELS: Record<string, string> = {
  scan: "Scan",
  gallery: "Gallery",
  direct: "Direct",
  unknown: "Unknown",
};

function relativeTime(iso: string, now = Date.now()): string {
  const diffSec = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function Sparkline({ values, color }: { values: number[]; color: string }) {
  const w = 96;
  const h = 28;
  const max = Math.max(1, ...values);
  const points = values
    .map((v, i) => {
      const x = values.length <= 1 ? w / 2 : (i / (values.length - 1)) * (w - 2) + 1;
      const y = h - 2 - (v / max) * (h - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg
      className="analytics-sparkline"
      viewBox={`0 0 ${w} ${h}`}
      width={w}
      height={h}
      aria-hidden="true"
    >
      <polyline points={points} fill="none" stroke={color} strokeWidth="1.5" />
    </svg>
  );
}

interface ChartSeriesDef {
  label: string;
  color: string;
  values: number[];
  visible: boolean;
}

function TimeChart({
  times,
  seriesDefs,
  height,
  syncKey,
  yLabel,
  utcOffsetMinutes,
  onZoom,
}: {
  times: number[];
  seriesDefs: ChartSeriesDef[];
  height: number;
  syncKey: string;
  yLabel: string;
  utcOffsetMinutes: number;
  onZoom?: (fromMs: number, toMs: number) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const zoomRef = useRef(onZoom);
  zoomRef.current = onZoom;
  const dataKey = useMemo(
    () =>
      JSON.stringify([
        times,
        seriesDefs.map((s) => [s.label, s.visible, s.values]),
      ]),
    [times, seriesDefs]
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let cleanup: (() => void) | null = null;
    // Lazy-load uPlot so importing StatsTab (e.g. in jsdom tests) does not
    // evaluate uPlot's top-level matchMedia/canvas code.
    void import("uplot").then(({ default: UPlot }) => {
      if (cancelled) return;
    const data: uPlot.AlignedData = [
      times,
      ...seriesDefs.map((s) => s.values),
    ] as uPlot.AlignedData;
    const width = Math.max(280, host.clientWidth || 640);
    const opts: uPlot.Options = {
      width,
      height,
      legend: { show: false },
      cursor: {
        sync: { key: syncKey },
        drag: { x: Boolean(onZoom), y: false, setScale: false },
      },
      scales: { x: { time: true } },
      axes: [
        {
          values: (_u, ticks) =>
            ticks.map((t) => formatOffsetTime(t * 1000, utcOffsetMinutes)),
          stroke: "#71717a",
          grid: { stroke: "rgba(228,228,231,0.7)" },
        },
        {
          label: yLabel,
          stroke: "#71717a",
          grid: { stroke: "rgba(228,228,231,0.7)" },
          size: 44,
        },
      ],
      series: [
        {},
        ...seriesDefs.map((s) => ({
          label: s.label,
          stroke: s.color,
          width: 2,
          show: s.visible,
          points: { show: false },
        })),
      ],
      hooks: {
        setCursor: [
          (u) => {
            const tip = tooltipRef.current;
            if (!tip) return;
            const idx = u.cursor.idx;
            if (idx === null || idx === undefined || u.cursor.left === undefined || u.cursor.left < 0) {
              tip.style.display = "none";
              return;
            }
            const t = times[idx];
            const lines = seriesDefs
              .filter((s) => s.visible)
              .map(
                (s) =>
                  `<div><span style="color:${s.color}">●</span> ${s.label}: <strong>${s.values[idx] ?? 0}</strong></div>`
              )
              .join("");
            const tzLabel = formatUtcOffsetLabel(utcOffsetMinutes);
            tip.innerHTML = `<div class="analytics-tooltip-time">${formatOffsetDateTime(t * 1000, utcOffsetMinutes)} ${tzLabel}</div>${lines}`;
            tip.style.display = "block";
            const hostWidth = host.clientWidth;
            const left = Math.min(
              Math.max(0, (u.cursor.left ?? 0) + 52),
              Math.max(0, hostWidth - 170)
            );
            tip.style.left = `${left}px`;
            tip.style.top = "8px";
          },
        ],
        setSelect: [
          (u) => {
            if (!zoomRef.current) return;
            const { left, width: selWidth } = u.select;
            if (selWidth < 12) return;
            const fromSec = u.posToVal(left, "x");
            const toSec = u.posToVal(left + selWidth, "x");
            u.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
            if (toSec > fromSec) {
              zoomRef.current(fromSec * 1000, toSec * 1000);
            }
          },
        ],
      },
    };
    const plot = new UPlot(opts, data, host);
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            const w = Math.max(280, host.clientWidth || width);
            if (Math.abs(w - plot.width) > 4) plot.setSize({ width: w, height });
          })
        : null;
    observer?.observe(host);
    cleanup = () => {
      observer?.disconnect();
      plot.destroy();
    };
    });
    return () => {
      cancelled = true;
      cleanup?.();
    };
    // dataKey captures times + series values/visibility.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataKey, height, syncKey, yLabel, utcOffsetMinutes]);

  return (
    <div className="analytics-chart-wrap">
      <div ref={hostRef} className="analytics-chart" />
      <div ref={tooltipRef} className="analytics-tooltip" style={{ display: "none" }} />
    </div>
  );
}

function DeltaNote({
  delta,
}: {
  delta: { delta: number; deltaPct: number | null; previous: number };
}) {
  if (delta.previous === 0 && delta.delta === 0) {
    return <span className="analytics-delta muted-text">vs prev: 0</span>;
  }
  if (delta.deltaPct === null) {
    return <span className="analytics-delta analytics-delta-up">new vs prev period</span>;
  }
  const up = delta.delta >= 0;
  return (
    <span className={`analytics-delta ${up ? "analytics-delta-up" : "analytics-delta-down"}`}>
      {up ? "▲" : "▼"} {Math.abs(delta.delta)} ({fmtPct(Math.abs(delta.deltaPct))}) vs prev
    </span>
  );
}

const FUNNEL_LABELS: Record<string, string> = {
  page_view: "Page view",
  scan_result: "Scanned",
  scan_confirmed: "Confirmed match",
  story_view: "Read story",
  external_link_click: "External click",
};

export default function StatsTab({ onChanged, onUnauthorized }: StatsTabProps) {
  const [stats, setStats] = useState<AdminStatsResponse | null>(null);
  const [analytics, setAnalytics] = useState<AdminAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reindexing, setReindexing] = useState(false);
  const [reindexResult, setReindexResult] = useState<ReindexResponse | null>(null);
  const [preset, setPreset] = useState<Preset>("24h");
  const [range, setRange] = useState(() => rangeForPreset("24h"));
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [utcOffsetMinutes, setUtcOffsetMinutes] = useState(0);
  const [exhibitionStartAt, setExhibitionStartAt] = useState<string | null>(null);
  const [exhibitionLoaded, setExhibitionLoaded] = useState(false);
  const [exhibitionInput, setExhibitionInput] = useState("");
  const [exhibitionSaving, setExhibitionSaving] = useState(false);
  const [exhibitionMessage, setExhibitionMessage] = useState<string | null>(null);
  const [zoomed, setZoomed] = useState(false);
  const [artworkFilter, setArtworkFilter] = useState<{ id: string; title: string } | null>(null);
  const [autoRefreshSec, setAutoRefreshSec] = useState(0);
  const [visibleSeries, setVisibleSeries] = useState<Record<string, boolean>>({
    Scans: true,
    Confirms: true,
    "Story views": true,
    Errors: true,
  });
  const fetchSeq = useRef(0);
  const tzLabel = formatUtcOffsetLabel(utcOffsetMinutes);

  const loadAnalytics = useCallback(
    async (r: { from: number; to: number }, artworkId: string | null) => {
      const seq = ++fetchSeq.current;
      setLoading(true);
      setError(null);
      try {
        const data = await getAdminAnalytics({
          from: new Date(r.from).toISOString(),
          to: new Date(r.to).toISOString(),
          artworkId,
        });
        if (fetchSeq.current === seq) {
          setAnalytics(data);
          if (
            typeof data.utcOffsetMinutes === "number" &&
            Number.isFinite(data.utcOffsetMinutes)
          ) {
            setUtcOffsetMinutes(data.utcOffsetMinutes);
          }
        }
      } catch (err) {
        if (fetchSeq.current !== seq) return;
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to load analytics.");
      } finally {
        if (fetchSeq.current === seq) setLoading(false);
      }
    },
    [onUnauthorized]
  );

  const loadStats = useCallback(async () => {
    try {
      setStats(await getAdminStats());
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    }
  }, [onUnauthorized]);

  const exhibitionStartMs = exhibitionStartAt
    ? Date.parse(exhibitionStartAt)
    : null;

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  // A saved exhibition start becomes the default range, so resolve it
  // before the first analytics fetch instead of loading 24h then refetching.
  useEffect(() => {
    let cancelled = false;
    getExhibitionSettings()
      .then((res) => {
        if (cancelled) return;
        const nextOffset =
          typeof res.utcOffsetMinutes === "number" &&
          Number.isFinite(res.utcOffsetMinutes)
            ? res.utcOffsetMinutes
            : 0;
        if (
          typeof res.utcOffsetMinutes === "number" &&
          Number.isFinite(res.utcOffsetMinutes)
        ) {
          setUtcOffsetMinutes(res.utcOffsetMinutes);
        }
        if (res.startAt && !Number.isNaN(Date.parse(res.startAt))) {
          setExhibitionStartAt(res.startAt);
          setExhibitionInput(toOffsetInputValue(res.startAt, nextOffset));
          setPreset("exhibition");
          setRange(
            rangeForPreset(
              "exhibition",
              Date.now(),
              Date.parse(res.startAt),
              nextOffset
            )
          );
        }
      })
      .catch((err) => {
        if (!cancelled && err instanceof ApiError && err.status === 401) {
          onUnauthorized();
        }
      })
      .finally(() => {
        if (!cancelled) setExhibitionLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [onUnauthorized]);

  useEffect(() => {
    if (exhibitionStartAt && !Number.isNaN(Date.parse(exhibitionStartAt))) {
      setExhibitionInput(toOffsetInputValue(exhibitionStartAt, utcOffsetMinutes));
    }
  }, [exhibitionStartAt, utcOffsetMinutes]);

  useEffect(() => {
    if (!exhibitionLoaded) return;
    void loadAnalytics(range, artworkFilter?.id ?? null);
  }, [exhibitionLoaded, range, artworkFilter, loadAnalytics]);

  useEffect(() => {
    if (autoRefreshSec <= 0) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      // Rolling presets slide forward; custom/zoomed ranges stay fixed.
      if (preset !== "custom" && !zoomed) {
        setRange(
          rangeForPreset(preset, Date.now(), exhibitionStartMs, utcOffsetMinutes)
        );
      } else {
        void loadAnalytics(range, artworkFilter?.id ?? null);
      }
    }, autoRefreshSec * 1000);
    return () => window.clearInterval(timer);
  }, [
    autoRefreshSec,
    preset,
    zoomed,
    range,
    artworkFilter,
    loadAnalytics,
    exhibitionStartMs,
    utcOffsetMinutes,
  ]);

  const applyPreset = (next: Preset) => {
    setPreset(next);
    setZoomed(false);
    if (next !== "custom")
      setRange(
        rangeForPreset(next, Date.now(), exhibitionStartMs, utcOffsetMinutes)
      );
  };

  const applyCustom = () => {
    const from = Date.parse(customFrom);
    const to = Date.parse(customTo);
    if (Number.isNaN(from) || Number.isNaN(to) || from >= to) {
      setError("Custom range needs a valid from before to.");
      return;
    }
    setPreset("custom");
    setZoomed(false);
    setRange({ from, to });
  };

  const saveExhibitionStart = async () => {
    const ms = parseOffsetInputValue(exhibitionInput, utcOffsetMinutes);
    if (Number.isNaN(ms)) {
      setExhibitionMessage("Pick a valid exhibition start date and time.");
      return;
    }
    setExhibitionSaving(true);
    setExhibitionMessage(null);
    try {
      const res = await updateExhibitionSettings(new Date(ms).toISOString());
      const nextOffset =
        typeof res.utcOffsetMinutes === "number" &&
        Number.isFinite(res.utcOffsetMinutes)
          ? res.utcOffsetMinutes
          : utcOffsetMinutes;
      if (nextOffset !== utcOffsetMinutes) {
        setUtcOffsetMinutes(nextOffset);
      }
      setExhibitionStartAt(res.startAt);
      if (res.startAt) {
        setExhibitionInput(toOffsetInputValue(res.startAt, nextOffset));
      }
      setPreset("exhibition");
      setZoomed(false);
      setRange(rangeForPreset("exhibition", Date.now(), ms, nextOffset));
      setExhibitionMessage(
        "Saved. Stats now default to exhibition start → now, on any device."
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setExhibitionMessage(
        err instanceof Error ? err.message : "Failed to save exhibition start."
      );
    } finally {
      setExhibitionSaving(false);
    }
  };

  const clearExhibitionStart = async () => {
    setExhibitionSaving(true);
    setExhibitionMessage(null);
    try {
      await updateExhibitionSettings(null);
      setExhibitionStartAt(null);
      setExhibitionInput("");
      if (preset === "exhibition") {
        setPreset("24h");
        setRange(rangeForPreset("24h"));
      }
      setExhibitionMessage("Exhibition start cleared.");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setExhibitionMessage(
        err instanceof Error ? err.message : "Failed to clear exhibition start."
      );
    } finally {
      setExhibitionSaving(false);
    }
  };

  const handleZoom = useCallback((fromMs: number, toMs: number) => {
    setPreset("custom");
    setZoomed(true);
    setRange({ from: Math.floor(fromMs), to: Math.ceil(toMs) });
  }, []);

  const resetZoom = () => {
    setZoomed(false);
    setPreset("24h");
    setRange(rangeForPreset("24h"));
  };

  const handleReindex = async (onlyStale: boolean) => {
    setReindexing(true);
    setError(null);
    setReindexResult(null);
    try {
      const result = await reindexArtworks(onlyStale);
      setReindexResult(result);
      await Promise.all([loadStats(), onChanged()]);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(err instanceof Error ? err.message : "Re-index failed.");
    } finally {
      setReindexing(false);
    }
  };

  const times = useMemo(
    () => (analytics?.series ?? []).map((b) => Date.parse(b.t) / 1000),
    [analytics]
  );
  const mainSeries: ChartSeriesDef[] = useMemo(() => {
    const s = analytics?.series ?? [];
    return [
      { label: "Scans", color: "#0f766e", values: s.map((b) => b.scans), visible: visibleSeries.Scans },
      { label: "Confirms", color: "#7c3aed", values: s.map((b) => b.confirms), visible: visibleSeries.Confirms },
      { label: "Story views", color: "#d97706", values: s.map((b) => b.storyViews), visible: visibleSeries["Story views"] },
      { label: "Errors", color: "#dc2626", values: s.map((b) => b.errors), visible: visibleSeries.Errors },
    ];
  }, [analytics, visibleSeries]);
  const latencySeries: ChartSeriesDef[] = useMemo(() => {
    const s = analytics?.latencySeries ?? [];
    return [
      { label: "p50 ms", color: "#0f766e", values: s.map((b) => b.p50), visible: true },
      { label: "p95 ms", color: "#dc2626", values: s.map((b) => b.p95), visible: true },
    ];
  }, [analytics]);

  const kpis = analytics?.kpis;
  const hasData = Boolean(
    analytics &&
      (kpis!.scans > 0 ||
        kpis!.storyViews > 0 ||
        analytics.series.some((b) => b.pageViews > 0 || b.errors > 0) ||
        analytics.recentEvents.length > 0)
  );
  const funnelMax = Math.max(1, ...(analytics?.funnel.map((f) => f.sessions) ?? [1]));
  const histMax = Math.max(1, ...(analytics?.confidenceHistogram.map((b) => b.count) ?? [1]));
  const outcomeEntries = Object.entries(analytics?.outcomeCounts ?? {}).sort(
    (a, b) => b[1] - a[1]
  );
  const outcomeMax = Math.max(1, ...outcomeEntries.map(([, n]) => n));
  const retryMax = Math.max(
    1,
    ...(analytics?.wrongMatch.retries.byMethod.map((m) => m.count) ?? [1])
  );
  const sourceMax = Math.max(
    1,
    ...(analytics?.trafficSources.map((s) => s.count) ?? [1])
  );
  const deviceMax = Math.max(
    1,
    ...(analytics?.captureFriction.devices.map((d) => d.sessions) ?? [1])
  );
  const hostMax = Math.max(
    1,
    ...(analytics?.secondaryFeatures.externalLinksByHost.map((h) => h.count) ?? [1])
  );
  const galleryViewMax = Math.max(
    1,
    ...(analytics?.secondaryFeatures.galleryViews.map((g) => g.count) ?? [1])
  );
  const seriesFilterMax = Math.max(
    1,
    ...(analytics?.secondaryFeatures.seriesFilters.map((g) => g.count) ?? [1])
  );

  return (
    <section className="admin-section analytics-section">
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      <div className="card admin-form analytics-controls-card">
        <div className="section-header-row">
          <h2>Booth analytics</h2>
          <span className="mono-meta">
            {formatOffsetDateTime(range.from, utcOffsetMinutes)} →{" "}
            {formatOffsetDateTime(range.to, utcOffsetMinutes)} {tzLabel}
            {analytics ? ` · bucket ${analytics.range.bucketSeconds / 60}m` : ""}
            {loading ? " · loading…" : ""}
          </span>
        </div>
        <div className="analytics-controls">
          <div className="analytics-presets" role="group" aria-label="Time range">
            {exhibitionStartAt && (
              <button
                type="button"
                className={`btn btn-sm ${preset === "exhibition" ? "btn-primary" : "btn-secondary"}`}
                onClick={() => applyPreset("exhibition")}
              >
                Exhibition
              </button>
            )}
            {PRESETS.map((p) => (
              <button
                key={p.key}
                type="button"
                className={`btn btn-sm ${preset === p.key ? "btn-primary" : "btn-secondary"}`}
                onClick={() => applyPreset(p.key)}
              >
                {p.label}
              </button>
            ))}
            {zoomed && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={resetZoom}>
                Reset zoom
              </button>
            )}
          </div>
          <div className="analytics-custom">
            <label>
              From
              <input
                type="datetime-local"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
              />
            </label>
            <label>
              To
              <input
                type="datetime-local"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
              />
            </label>
            <button type="button" className="btn btn-secondary btn-sm" onClick={applyCustom}>
              Apply
            </button>
          </div>
          <div className="analytics-refresh">
            <label>
              Auto-refresh
              <select
                value={autoRefreshSec}
                onChange={(e) => setAutoRefreshSec(Number(e.target.value))}
              >
                <option value={0}>Off</option>
                <option value={15}>15s</option>
                <option value={30}>30s</option>
                <option value={60}>60s</option>
              </select>
            </label>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                if (preset !== "custom" && !zoomed) {
                  setRange(
                    rangeForPreset(
                      preset,
                      Date.now(),
                      exhibitionStartMs,
                      utcOffsetMinutes
                    )
                  );
                } else {
                  void loadAnalytics(range, artworkFilter?.id ?? null);
                }
                void loadStats();
              }}
            >
              Refresh
            </button>
          </div>
        </div>
        <div className="analytics-custom analytics-exhibition">
          <label>
            Exhibition start ({tzLabel})
            <input
              type="datetime-local"
              value={exhibitionInput}
              onChange={(e) => setExhibitionInput(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={exhibitionSaving}
            onClick={() => void saveExhibitionStart()}
          >
            {exhibitionSaving
              ? "Saving…"
              : exhibitionStartAt
                ? "Change start"
                : "Set start"}
          </button>
          {exhibitionStartAt && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={exhibitionSaving}
              onClick={() => void clearExhibitionStart()}
            >
              Clear
            </button>
          )}
          <span className="muted-text analytics-exhibition-note" role="status">
            {exhibitionMessage ??
              (exhibitionStartAt
                ? `Saved start: ${formatOffsetDateTime(Date.parse(exhibitionStartAt), utcOffsetMinutes)} ${tzLabel}. Stats default to start → now; change it any time.`
                : "Set once and stats default to exhibition start → now. Saved on the server, so it applies on any device.")}
          </span>
        </div>
        {artworkFilter && (
          <div className="analytics-filter-chip">
            <span>
              Artwork: <strong>{artworkFilter.title}</strong>
              <span className="muted-text">
                {" "}
                (page views, errors, retries, capture &amp; gallery stay global)
              </span>
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setArtworkFilter(null)}
            >
              Clear filter
            </button>
          </div>
        )}
      </div>

      {loading && !analytics ? (
        <div className="card">
          <p className="muted-text">Loading analytics…</p>
        </div>
      ) : analytics && kpis ? (
        <>
          {!hasData && (
            <div className="card analytics-empty" role="status">
              <strong>No data in range.</strong>{" "}
              <span className="muted-text">
                No scans, story views or page views were recorded in this window.
                Try a wider range, or check the booth build is deployed with
                instrumentation.
              </span>
            </div>
          )}

          <div className="stats-grid analytics-kpis">
            <div className="stat-box">
              <span className="stat-label">Scans</span>
              <strong className="stat-value">{kpis.scans}</strong>
              <DeltaNote delta={analytics.deltas.scans} />
              <Sparkline values={analytics.series.map((b) => b.scans)} color="#0f766e" />
            </div>
            <div className="stat-box">
              <span className="stat-label">Confirmed</span>
              <strong className="stat-value">
                {kpis.confirms}{" "}
                <span className="analytics-kpi-sub">({fmtPct(kpis.conversionRate)} of scans)</span>
              </strong>
              <DeltaNote delta={analytics.deltas.confirms} />
              <Sparkline values={analytics.series.map((b) => b.confirms)} color="#7c3aed" />
            </div>
            <div className="stat-box">
              <span className="stat-label">Unique visitors</span>
              <strong className="stat-value">{kpis.uniqueSessions}</strong>
              <DeltaNote delta={analytics.deltas.uniqueSessions} />
            </div>
            <div className="stat-box">
              <span className="stat-label">Story views</span>
              <strong className="stat-value">{kpis.storyViews}</strong>
              <DeltaNote delta={analytics.deltas.storyViews} />
              <Sparkline values={analytics.series.map((b) => b.storyViews)} color="#d97706" />
            </div>
            <div className="stat-box">
              <span className="stat-label">p95 latency</span>
              <strong className="stat-value">{Math.round(kpis.p95LatencyMs)} ms</strong>
              <span className="analytics-delta muted-text">
                p50 {Math.round(kpis.p50LatencyMs)} ms · tie-breaker {fmtPct(kpis.tieBreakerRate)}
              </span>
            </div>
            <div className="stat-box">
              <span className="stat-label">Correction rate</span>
              <strong className="stat-value">
                {fmtPct(kpis.correctionRate)}{" "}
                <span className="analytics-kpi-sub">
                  ({kpis.corrections} of {kpis.confirms} confirms)
                </span>
              </strong>
              <span className="analytics-delta muted-text">
                external clicks {kpis.externalClicks}
              </span>
            </div>
            <div className="stat-box">
              <span className="stat-label">Story completion</span>
              <strong className="stat-value">
                {kpis.storyCompletionRate !== null
                  ? fmtPct(kpis.storyCompletionRate)
                  : "—"}
              </strong>
              <span className="analytics-delta muted-text">
                {kpis.storyCompletionTrackedSessions > 0
                  ? `${kpis.storyCompletedSessions} of ${kpis.storyCompletionTrackedSessions} reads`
                  : "no chapter data"}
              </span>
            </div>
            <div className="stat-box">
              <span className="stat-label">Median dwell</span>
              <strong className="stat-value">{fmtDuration(kpis.medianDwellMs)}</strong>
              <span className="analytics-delta muted-text">
                {kpis.dwellCount} dwell sample{kpis.dwellCount === 1 ? "" : "s"}
              </span>
            </div>
          </div>

          <div className="card admin-form analytics-panel">
            <div className="section-header-row">
              <h3>Activity</h3>
              <span className="muted-text small-note">Drag on chart to zoom</span>
            </div>
            <div className="analytics-legend">
              {mainSeries.map((s) => (
                <button
                  key={s.label}
                  type="button"
                  className={`analytics-legend-chip ${s.visible ? "" : "is-off"}`}
                  onClick={() =>
                    setVisibleSeries((prev) => ({ ...prev, [s.label]: !prev[s.label] }))
                  }
                  aria-pressed={s.visible}
                >
                  <span style={{ color: s.color }}>●</span> {s.label}
                </button>
              ))}
            </div>
            {hasData ? (
              <TimeChart
                times={times}
                seriesDefs={mainSeries}
                height={260}
                syncKey="booth-analytics"
                yLabel="count"
                utcOffsetMinutes={utcOffsetMinutes}
                onZoom={handleZoom}
              />
            ) : (
              <p className="muted-text analytics-panel-empty">No data in range.</p>
            )}
          </div>

          <div className="analytics-grid-2">
            <div className="card admin-form analytics-panel">
              <h3>Scan latency</h3>
              {hasData && kpis.scans > 0 ? (
                <TimeChart
                  times={times}
                  seriesDefs={latencySeries}
                  height={180}
                  syncKey="booth-analytics"
                  yLabel="ms"
                  utcOffsetMinutes={utcOffsetMinutes}
                />
              ) : (
                <p className="muted-text analytics-panel-empty">No scans in range.</p>
              )}
            </div>

            <div className="card admin-form analytics-panel">
              <h3>Funnel (unique visitors)</h3>
              {analytics.funnel.map((stage, i) => {
                const prev = i > 0 ? analytics.funnel[i - 1].sessions : null;
                const conv =
                  prev !== null && prev > 0 ? stage.sessions / prev : null;
                return (
                  <div key={stage.stage} className="analytics-bar-row">
                    <span className="analytics-bar-label">
                      {FUNNEL_LABELS[stage.stage] ?? stage.stage}
                    </span>
                    <span className="analytics-bar-track">
                      <span
                        className="analytics-bar-fill"
                        style={{ width: `${(stage.sessions / funnelMax) * 100}%` }}
                      />
                    </span>
                    <span className="analytics-bar-value">
                      {stage.sessions}
                      <span className="muted-text">
                        {" "}
                        ({stage.count} total{conv !== null ? `, ${fmtPct(conv)} of prev` : ""})
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>

            <div className="card admin-form analytics-panel">
              <h3>Match confidence (top-1 score)</h3>
              <div className="analytics-histogram">
                {analytics.confidenceHistogram.map((bin) => (
                  <div
                    key={bin.min}
                    className="analytics-hist-col"
                    title={`${bin.min.toFixed(1)}–${bin.max.toFixed(1)}: ${bin.count} scans`}
                  >
                    <span className="analytics-hist-count">{bin.count || ""}</span>
                    <span
                      className="analytics-hist-bar"
                      style={{ height: `${(bin.count / histMax) * 100}%` }}
                    />
                    <span className="analytics-hist-label">{bin.min.toFixed(1)}</span>
                  </div>
                ))}
              </div>
              <p className="muted-text small-note">
                High {analytics.confidenceCounts.high ?? 0} · Medium{" "}
                {analytics.confidenceCounts.medium ?? 0} · Low{" "}
                {analytics.confidenceCounts.low ?? 0}
              </p>
            </div>

            <div className="card admin-form analytics-panel">
              <h3>Scan outcomes</h3>
              {outcomeEntries.length === 0 ? (
                <p className="muted-text analytics-panel-empty">No scans in range.</p>
              ) : (
                outcomeEntries.map(([outcome, count]) => (
                  <div key={outcome} className="analytics-bar-row">
                    <span className="analytics-bar-label">{outcome}</span>
                    <span className="analytics-bar-track">
                      <span
                        className={`analytics-bar-fill ${outcome === "matched" ? "" : "is-warn"}`}
                        style={{ width: `${(count / outcomeMax) * 100}%` }}
                      />
                    </span>
                    <span className="analytics-bar-value">{count}</span>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="analytics-grid-2">
            <div className="card admin-form analytics-panel">
              <h3>Top artworks in range</h3>
              <p className="muted-text small-note">Click a row to filter every panel.</p>
              {analytics.topArtworks.length === 0 ? (
                <p className="muted-text analytics-panel-empty">No artwork activity in range.</p>
              ) : (
                <div className="table-scroll">
                  <table className="stats-table analytics-top-table">
                    <thead>
                      <tr>
                        <th>Artwork</th>
                        <th>Scans</th>
                        <th>Confirms</th>
                        <th>Corrections</th>
                        <th>Story views</th>
                        <th>Timelapse</th>
                        <th>Shares</th>
                      </tr>
                    </thead>
                    <tbody>
                      {analytics.topArtworks.map((item) => (
                        <tr
                          key={item.id}
                          className={item.selected ? "is-selected" : ""}
                          onClick={() =>
                            setArtworkFilter(
                              item.selected ? null : { id: item.id, title: item.title }
                            )
                          }
                          title="Filter by this artwork"
                        >
                          <td>
                            <strong>{item.title}</strong>
                            <div className="muted-text small-note">/{item.slug}</div>
                          </td>
                          <td>{item.scans}</td>
                          <td>{item.confirms}</td>
                          <td>{item.corrections}</td>
                          <td>{item.storyViews}</td>
                          <td>{item.timelapsePlays}</td>
                          <td>{item.shareClicks}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="card admin-form analytics-panel">
              <h3>Live feed</h3>
              {analytics.recentEvents.length === 0 ? (
                <p className="muted-text analytics-panel-empty">No events in range.</p>
              ) : (
                <ul className="analytics-feed">
                  {analytics.recentEvents.map((e, i) => {
                    const detail = [
                      e.artworkTitle,
                      typeof e.props.outcome === "string" ? e.props.outcome : null,
                      typeof e.props.rank === "number" ? `rank ${e.props.rank}` : null,
                      typeof e.props.source === "string" ? e.props.source : null,
                      typeof e.props.route === "string" ? e.props.route : null,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <li key={`${e.createdAt}-${i}`}>
                        <span className="mono-meta">{relativeTime(e.createdAt)}</span>
                        <span className="analytics-feed-type">{e.eventType}</span>
                        <span className="muted-text">{detail}</span>
                        {e.sessionId && <span className="mono-meta">#{e.sessionId}</span>}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          <div className="card admin-form analytics-panel">
            <h3>Story engagement</h3>
            {analytics.storyEngagement.length === 0 ? (
              <p className="muted-text analytics-panel-empty">No story views in range.</p>
            ) : (
              <div className="table-scroll">
                <table className="stats-table">
                  <thead>
                    <tr>
                      <th>Artwork</th>
                      <th>Views</th>
                      <th>Median dwell</th>
                      <th>Completion</th>
                      <th>Deepest chapter reached</th>
                    </tr>
                  </thead>
                  <tbody>
                    {analytics.storyEngagement.map((item) => {
                      const histMaxCount = Math.max(
                        1,
                        ...item.chapterHistogram.map((b) => b.sessions)
                      );
                      return (
                        <tr key={item.artworkId}>
                          <td>
                            <strong>{item.title}</strong>
                            <div className="muted-text small-note">/{item.slug}</div>
                          </td>
                          <td>{item.views}</td>
                          <td>
                            {fmtDuration(item.medianDwellMs)}
                            {item.dwellCount > 0 && (
                              <div className="muted-text small-note">
                                n={item.dwellCount}
                              </div>
                            )}
                          </td>
                          <td>
                            {item.completionRate !== null ? (
                              <>
                                {fmtPct(item.completionRate)}
                                <div className="muted-text small-note">
                                  {item.completedSessions}/{item.completionTrackedSessions}
                                </div>
                              </>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td>
                            {item.chapterHistogram.length === 0 ? (
                              <span className="muted-text">—</span>
                            ) : (
                              <div className="analytics-chapter-hist">
                                {item.chapterHistogram.map((bin) => (
                                  <div
                                    key={`${bin.chapterIndex}/${bin.chapterCount}`}
                                    className="analytics-chapter-col"
                                    title={`chapterIndex=${bin.chapterIndex} / chapterCount=${bin.chapterCount}: ${bin.sessions} session${bin.sessions === 1 ? "" : "s"}`}
                                  >
                                    <span className="analytics-hist-count">
                                      {bin.sessions}
                                    </span>
                                    <span
                                      className="analytics-hist-bar"
                                      style={{
                                        height: `${(bin.sessions / histMaxCount) * 100}%`,
                                      }}
                                    />
                                    <span className="analytics-hist-label">
                                      {bin.chapterIndex + 1}/{bin.chapterCount}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="analytics-grid-2">
            <div className="card admin-form analytics-panel">
              <h3>Wrong-match report</h3>
              {analytics.wrongMatch.byArtwork.length === 0 ? (
                <p className="muted-text analytics-panel-empty">
                  No wrong-match signals in range.
                </p>
              ) : (
                <div className="table-scroll">
                  <table className="stats-table">
                    <thead>
                      <tr>
                        <th>Artwork</th>
                        <th>Not this piece</th>
                        <th>Rate</th>
                        <th>Corrections</th>
                        <th>Confirms</th>
                      </tr>
                    </thead>
                    <tbody>
                      {analytics.wrongMatch.byArtwork.map((item) => (
                        <tr key={item.artworkId}>
                          <td>
                            <strong>{item.title}</strong>
                            <div className="muted-text small-note">/{item.slug}</div>
                          </td>
                          <td>{item.notThisPiece}</td>
                          <td>{fmtPct(item.notThisPieceRate)}</td>
                          <td>{item.corrections}</td>
                          <td>{item.confirms}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="card admin-form analytics-panel">
              <h3>Confusion pairs (top 10)</h3>
              {analytics.wrongMatch.confusionPairs.length === 0 ? (
                <p className="muted-text analytics-panel-empty">
                  No confusion pairs in range.
                </p>
              ) : (
                <div className="table-scroll">
                  <table className="stats-table">
                    <thead>
                      <tr>
                        <th>Originally matched</th>
                        <th className="is-left">Confirmed instead</th>
                        <th>Count</th>
                      </tr>
                    </thead>
                    <tbody>
                      {analytics.wrongMatch.confusionPairs.map((pair) => (
                        <tr key={`${pair.matchedArtworkId}-${pair.confirmedArtworkId}`}>
                          <td>
                            <strong>{pair.matchedTitle}</strong>
                            <div className="muted-text small-note">/{pair.matchedSlug}</div>
                          </td>
                          <td className="is-left">
                            <strong>{pair.confirmedTitle}</strong>
                            <div className="muted-text small-note">/{pair.confirmedSlug}</div>
                          </td>
                          <td>{pair.count}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="card admin-form analytics-panel">
              <div className="section-header-row">
                <h3>Scan retries</h3>
                {artworkFilter && <span className="muted-text small-note">global</span>}
              </div>
              {analytics.wrongMatch.retries.total === 0 ? (
                <p className="muted-text analytics-panel-empty">No scan retries in range.</p>
              ) : (
                <>
                  <p className="muted-text small-note">
                    {analytics.wrongMatch.retries.total} retries (
                    {fmtPct(analytics.wrongMatch.retries.ratePerScan)} per processed scan)
                  </p>
                  {analytics.wrongMatch.retries.byMethod.map((item) => (
                    <div key={item.method} className="analytics-bar-row">
                      <span className="analytics-bar-label">
                        {RETRY_METHOD_LABELS[item.method] ?? item.method}
                      </span>
                      <span className="analytics-bar-track">
                        <span
                          className="analytics-bar-fill is-warn"
                          style={{ width: `${(item.count / retryMax) * 100}%` }}
                        />
                      </span>
                      <span className="analytics-bar-value">
                        {item.count}
                        <span className="muted-text"> ({fmtPct(item.ratePerScan)})</span>
                      </span>
                    </div>
                  ))}
                </>
              )}
            </div>

            <div className="card admin-form analytics-panel">
              <h3>Traffic sources</h3>
              {analytics.trafficSources.length === 0 ? (
                <p className="muted-text analytics-panel-empty">No story views in range.</p>
              ) : (
                analytics.trafficSources.map((src) => (
                  <div key={src.source} className="analytics-bar-row">
                    <span className="analytics-bar-label">
                      {SOURCE_LABELS[src.source] ?? src.source}
                    </span>
                    <span className="analytics-bar-track">
                      <span
                        className="analytics-bar-fill"
                        style={{ width: `${(src.count / sourceMax) * 100}%` }}
                      />
                    </span>
                    <span className="analytics-bar-value">
                      {src.count}
                      <span className="muted-text"> ({src.sessions} sessions)</span>
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="analytics-grid-2">
            <div className="card admin-form analytics-panel">
              <div className="section-header-row">
                <h3>Camera errors</h3>
                {artworkFilter && <span className="muted-text small-note">global</span>}
              </div>
              {analytics.captureFriction.cameraErrors.total === 0 ? (
                <p className="muted-text analytics-panel-empty">No camera errors in range.</p>
              ) : (
                <>
                  <p className="muted-text small-note">
                    {analytics.captureFriction.cameraErrors.total} total errors
                  </p>
                  <div className="table-scroll">
                    <table className="stats-table">
                      <thead>
                        <tr>
                          <th>Reason</th>
                          <th>Total</th>
                          <th>iOS</th>
                          <th>Android</th>
                          <th>Other</th>
                        </tr>
                      </thead>
                      <tbody>
                        {analytics.captureFriction.cameraErrors.byReason.map((row) => (
                          <tr key={row.reason}>
                            <td>{row.reason}</td>
                            <td>{row.count}</td>
                            <td>{row.byDevice.ios}</td>
                            <td>{row.byDevice.android}</td>
                            <td>{row.byDevice.other}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>

            <div className="card admin-form analytics-panel">
              <div className="section-header-row">
                <h3>Upload fallback</h3>
                {artworkFilter && <span className="muted-text small-note">global</span>}
              </div>
              {analytics.captureFriction.uploadFallback.total === 0 ? (
                <p className="muted-text analytics-panel-empty">
                  No upload fallbacks in range.
                </p>
              ) : (
                <>
                  <p className="muted-text small-note">
                    {analytics.captureFriction.uploadFallback.total} uploads (
                    {fmtPct(analytics.captureFriction.uploadFallback.ratePerScan)} per scan) ·{" "}
                    {analytics.captureFriction.uploadFallback.forcedCount} forced (
                    {fmtPct(analytics.captureFriction.uploadFallback.forcedRatePerScan)})
                  </p>
                  <div className="table-scroll">
                    <table className="stats-table">
                      <thead>
                        <tr>
                          <th>Device</th>
                          <th>Uploads</th>
                          <th>Forced</th>
                          <th>Scans</th>
                          <th>Rate</th>
                        </tr>
                      </thead>
                      <tbody>
                        {analytics.captureFriction.uploadFallback.byDevice.map((row) => (
                          <tr key={row.device}>
                            <td>{DEVICE_LABELS[row.device] ?? row.device}</td>
                            <td>{row.count}</td>
                            <td>{row.forcedCount}</td>
                            <td>{row.scans}</td>
                            <td>{fmtPct(row.ratePerScan)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>

            <div className="card admin-form analytics-panel">
              <h3>Devices (unique visitors)</h3>
              {analytics.captureFriction.devices.length === 0 ? (
                <p className="muted-text analytics-panel-empty">No sessions in range.</p>
              ) : (
                analytics.captureFriction.devices.map((d) => (
                  <div key={d.device} className="analytics-bar-row">
                    <span className="analytics-bar-label">
                      {DEVICE_LABELS[d.device] ?? d.device}
                    </span>
                    <span className="analytics-bar-track">
                      <span
                        className="analytics-bar-fill"
                        style={{ width: `${(d.sessions / deviceMax) * 100}%` }}
                      />
                    </span>
                    <span className="analytics-bar-value">
                      {d.sessions}
                      <span className="muted-text"> ({fmtPct(d.share)})</span>
                    </span>
                  </div>
                ))
              )}
            </div>

            <div className="card admin-form analytics-panel">
              <h3>External links by host</h3>
              {analytics.secondaryFeatures.externalLinksByHost.length === 0 ? (
                <p className="muted-text analytics-panel-empty">
                  No external link clicks in range.
                </p>
              ) : (
                analytics.secondaryFeatures.externalLinksByHost.map((item) => (
                  <div key={item.host} className="analytics-bar-row">
                    <span className="analytics-bar-label" title={item.host}>
                      {item.host}
                    </span>
                    <span className="analytics-bar-track">
                      <span
                        className="analytics-bar-fill"
                        style={{ width: `${(item.count / hostMax) * 100}%` }}
                      />
                    </span>
                    <span className="analytics-bar-value">
                      {item.count}
                      <span className="muted-text"> ({item.sessions} sessions)</span>
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="analytics-grid-2">
            <div className="card admin-form analytics-panel">
              <h3>Timelapse &amp; shares</h3>
              {analytics.secondaryFeatures.byArtwork.length === 0 ? (
                <p className="muted-text analytics-panel-empty">
                  No timelapse plays or shares in range.
                </p>
              ) : (
                <div className="table-scroll">
                  <table className="stats-table">
                    <thead>
                      <tr>
                        <th>Artwork</th>
                        <th>Timelapse plays</th>
                        <th>Shares</th>
                      </tr>
                    </thead>
                    <tbody>
                      {analytics.secondaryFeatures.byArtwork.map((item) => (
                        <tr key={item.artworkId}>
                          <td>
                            <strong>{item.title}</strong>
                            <div className="muted-text small-note">/{item.slug}</div>
                          </td>
                          <td>{item.timelapsePlays}</td>
                          <td>{item.shareClicks}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="card admin-form analytics-panel">
              <div className="section-header-row">
                <h3>Gallery &amp; series filters</h3>
                {artworkFilter && <span className="muted-text small-note">global</span>}
              </div>
              <h4 className="analytics-subhead">Gallery views</h4>
              {analytics.secondaryFeatures.galleryViews.length === 0 ? (
                <p className="muted-text small-note">No gallery views in range.</p>
              ) : (
                analytics.secondaryFeatures.galleryViews.map((g) => (
                  <div key={g.seriesSlug ?? "__all__"} className="analytics-bar-row">
                    <span className="analytics-bar-label">
                      {g.seriesSlug ?? "All series"}
                    </span>
                    <span className="analytics-bar-track">
                      <span
                        className="analytics-bar-fill"
                        style={{ width: `${(g.count / galleryViewMax) * 100}%` }}
                      />
                    </span>
                    <span className="analytics-bar-value">
                      {g.count}
                      <span className="muted-text"> ({g.sessions} sessions)</span>
                    </span>
                  </div>
                ))
              )}
              <h4 className="analytics-subhead">Series filters</h4>
              {analytics.secondaryFeatures.seriesFilters.length === 0 ? (
                <p className="muted-text small-note">No series filters in range.</p>
              ) : (
                analytics.secondaryFeatures.seriesFilters.map((g) => (
                  <div key={g.seriesSlug ?? "__all__"} className="analytics-bar-row">
                    <span className="analytics-bar-label">
                      {g.seriesSlug ?? "All series"}
                    </span>
                    <span className="analytics-bar-track">
                      <span
                        className="analytics-bar-fill"
                        style={{ width: `${(g.count / seriesFilterMax) * 100}%` }}
                      />
                    </span>
                    <span className="analytics-bar-value">
                      {g.count}
                      <span className="muted-text"> ({g.sessions} sessions)</span>
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </>
      ) : null}

      {stats && (
        <div className="card admin-form">
          <div className="section-header-row">
            <h2>Provider and vector index</h2>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void loadStats()}
            >
              Refresh
            </button>
          </div>
          <div className="stats-grid">
            <div className="stat-box">
              <span className="stat-label">Active provider</span>
              <strong className="stat-value">{stats.activeProvider}</strong>
            </div>
            <div className="stat-box">
              <span className="stat-label">Tie-breaker</span>
              <strong className="stat-value">{stats.tieBreakerProvider}</strong>
            </div>
            <div className="stat-box">
              <span className="stat-label">Reference images</span>
              <strong className="stat-value">{stats.totalReferenceImages}</strong>
            </div>
            <div className="stat-box">
              <span className="stat-label">Stale embeddings</span>
              <strong
                className={`stat-value${stats.staleImageCount > 0 ? " text-warn" : ""}`}
              >
                {stats.staleImageCount}
              </strong>
            </div>
            <div className="stat-box">
              <span className="stat-label">Artworks (all time)</span>
              <strong className="stat-value">{stats.totalArtworks}</strong>
            </div>
            <div className="stat-box">
              <span className="stat-label">Total scans (all time)</span>
              <strong className="stat-value">{stats.totalScanRequests}</strong>
            </div>
            {stats.modelIndexes && stats.modelIndexes.length > 0 && (
              <div className="stat-box">
                <span className="stat-label">Model indexes</span>
                <strong className="stat-value">
                  {stats.modelIndexes
                    .map((idx) => `${idx.modelKey} (${idx.count})`)
                    .join(", ")}
                </strong>
              </div>
            )}
          </div>
          <div className="reindex-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={reindexing}
              onClick={() => void handleReindex(false)}
            >
              {reindexing ? "Re-indexing…" : "Re-index all"}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={reindexing || stats.staleImageCount === 0}
              onClick={() => void handleReindex(true)}
            >
              Re-index stale only ({stats.staleImageCount})
            </button>
          </div>
          {stats.pipeline && (
            <div className="stats-grid" style={{ marginTop: "1rem" }}>
              <div className="stat-box">
                <span className="stat-label">Pipeline requests</span>
                <strong className="stat-value">
                  {stats.pipeline.requestsSucceeded}/{stats.pipeline.requestsReceived} ok
                  {stats.pipeline.requestsFailed > 0
                    ? ` (${stats.pipeline.requestsFailed} failed)`
                    : ""}
                </strong>
              </div>
              <div className="stat-box">
                <span className="stat-label">Retries / Failovers</span>
                <strong className="stat-value">
                  {stats.pipeline.retries} / {stats.pipeline.failovers}
                </strong>
              </div>
              <div className="stat-box">
                <span className="stat-label">Embed latency (p50 / p95)</span>
                <strong className="stat-value">
                  {stats.pipeline.latency?.totalMs?.p50 ?? 0}ms /{" "}
                  {stats.pipeline.latency?.totalMs?.p95 ?? 0}ms
                </strong>
              </div>
              <div className="stat-box">
                <span className="stat-label">Circuit breakers</span>
                <strong className="stat-value">
                  {stats.pipeline.circuitBreakers.length === 0
                    ? "none"
                    : stats.pipeline.circuitBreakers
                        .map((cb) => `${cb.id}: ${cb.state}`)
                        .join(", ")}
                </strong>
              </div>
            </div>
          )}
          {reindexResult && (
            <div
              className={`alert ${
                reindexResult.failed > 0 ||
                (reindexResult.models?.some((m) => m.failed > 0) ?? false)
                  ? "alert-error"
                  : "alert-ok"
              }`}
              role="status"
            >
              Re-indexed {reindexResult.reindexed} image(s) with {reindexResult.provider}.
              Failed: {reindexResult.failed}.
              {reindexResult.models && reindexResult.models.length > 1 && (
                <div>
                  All models:{" "}
                  {reindexResult.models
                    .map(
                      (m) =>
                        `${m.provider}: ${m.reindexed} ok${m.failed > 0 ? `, ${m.failed} failed` : ""}`
                    )
                    .join(" · ")}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
