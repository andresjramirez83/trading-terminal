import ScannerNewsBadge from "./ScannerNewsBadge";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useActiveSymbol } from "./chart/ActiveSymbolContext";
import { useWatchlists } from "./watchlists/WatchlistContext";

import {
  fetchOvernightSnapshots,
  fetchScannerCache,
  fetchScannerDefinitions,
  refreshScannerCache,
  saveAfterhoursSnapshot,
  fetchSelectedAlertSymbols,
  saveSelectedAlertSymbols,
  toggleSelectedAlertSymbol,
  fetchVwap3SetupHistory,
  type Vwap3SetupHistoryCounts,
  type ScannerCacheResponse,
} from "../services/api";

type ScannerPanelProps = {
  selectedSymbol?: string;
  onSelectSymbol?: (symbol: string) => void;
  onWatchlistChange?: (symbols: string[]) => void;
  mode?: "sidebar" | "workspace";
};

type Workflow = "auto" | "combined" | "live";
type RunnerTypeFilter = "all" | "momentum" | "overnight";
type PresetKey = "custom" | "early" | "breakout" | "momentum" | "lowfloat";

type ScannerDefinition = {
  id: string;
  name: string;
  description?: string;
};

const VWAP3_SCANNER_DEFINITION: ScannerDefinition = {
  id: "vwap3_target",
  name: "VWAP +3 Target",
  description: "VWAP +3 Target scanner.",
};

type ScannerMeta = {
  latest_saved_ah_date?: string | null;
  snapshot_dates?: string[];
  ah_trade_date?: string | null;
  candidate_count?: number;
  workflow_requested?: string;
  workflow_resolved?: string;
  workflow_auto_rule?: string;
  runner_type_counts?: {
    momentum?: number;
    overnight?: number;
  };
  active_filters?: Record<string, unknown>;
  combined_fallback?: boolean;
  combined_fallback_reason?: string;
};

type ScannerRow = {
  expansion_pct?: number;
  major_runner?: boolean;
  poc?: number;
  midpoint?: number;
  range_high?: number;
  range_low?: number;
  poc_distance_pct?: number;
  poc_mid_separation_pct?: number;
  pullback_volume_ratio?: number | null;
  stale?: boolean;
  symbol: string;
  runner_type?: string;
  price?: number;
  change_pct?: number;
  volume?: number;
  range_pct?: number;
  score?: number;
  last_price?: number;
  prev_close?: number;
  ah_gap_pct?: number;
  ah_range_pct?: number;
  ah_volume?: number;
  ah_dollar_volume?: number;
  ah_score?: number;
  pm_gap_pct?: number;
  gap_pct?: number;
  pm_volume?: number;
  pm_dollar_volume?: number;
  pm_range_pct?: number;
  compression_score?: number;
  breakout_score?: number;
  volume_accel_pct?: number;
  runner_score?: number;
  pm_runner_score?: number;
  score_at_freeze?: number;
  original_score?: number;
  current_score?: number;
  outcome?: string;
  invalidation_time?: string | null;
  target_hit_after_invalidation?: boolean;
  valid_target_hit?: boolean;
  float_shares?: number | null;
  short_interest_pct?: number | null;
  short_interest_rank?: number | null;
  turnover_pct?: number | null;
  turnover_rank?: number | null;
  squeeze_rank?: number | null;
  has_saved_ah?: boolean;
  notes?: string[];
  source?: string;
  created_at?: string;
  setup_key?: string;
  setup_stage?: string;
  signal?: "LS" | "pLS";
  timeframe?: string;
  signal_time?: number;
  swept_levels_text?: string;
  sweep_events?: ScannerRow[];
  direction?: "bullish" | "bearish";
  liquidity_level?: number;
  touch_count?: number;
  trigger_level?: number;
  grade?: "A+" | "A" | string;
  live_rank?: number | null;
  rank_at_freeze?: number | null;
  session?: "PM" | "AH" | string;
  confirmation_status?: string;
  confirmed?: boolean;
  strong_confirmed?: boolean;
  target_hit?: boolean;
  target_hit_time?: string;
  freeze_price?: number;
  target_price?: number;
  frozen_target?: number;
  lower_3std_price?: number;
  lower_3std_distance_pct?: number;
  std_band_width?: number;
  std_band_width_pct?: number;
  target_method?: string;
  target_distance_pct?: number;
  target_distance_bucket?: string;
  target_distance_quality?: string;
  target_distance_penalty?: number;
  grade_base_score?: number;
  displacement_pct?: number;
  displacement_open?: number;
  displacement_high?: number;
  displacement_low?: number;
  displacement_close?: number;
  displacement_volume?: number;
  displacement_time?: string;
  freeze_time?: string;
  projection_peak_time?: string;
  freeze_reason?: string;
  bars_to_freeze?: number;
  is_live_top20_now?: boolean;
  is_live_top50_now?: boolean;
  scanner_detected_at?: string;
  detection_delay_minutes?: number | null;
  last_updated_at?: string;
  discovery_sources?: string[];
};

type ScannerResponse = {
  scanner_id?: string;
  scanner_name?: string;
  description?: string;
  workflow?: string;
  trade_day?: string;
  count?: number;
  rows?: ScannerRow[];
  target_hits?: ScannerRow[];
  meta?: ScannerMeta;
};

type SnapshotResponse =
  | string[]
  | { snapshot_dates?: string[]; dates?: string[]; latest?: string | null };

const VWAP3_SELECTED_SETUP_STORAGE_KEY = "trading.vwap3Chart.selectedSetup.v1";

function formatVolume(value?: number | null): string {
  const safe = value ?? 0;
  if (safe >= 1_000_000_000) return `${(safe / 1_000_000_000).toFixed(2)}B`;
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(2)}M`;
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(1)}K`;
  return String(Math.round(safe));
}

function formatMaybe(value: number | null | undefined, digits = 2): string {
  if (value == null || Number.isNaN(value)) return "-";
  return value.toFixed(digits);
}

function formatPrice(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return "-";
  const digits = Math.abs(value) < 1 ? 4 : 2;
  return `$${value.toFixed(digits)}`;
}

function formatPacificDateTime(value?: string | null): string {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleString("en-US", {
    timeZone: "America/Los_Angeles",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function pacificTodayIso(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function shiftIsoDate(value: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return pacificTodayIso();
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12),
  );
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function formatDelayMinutes(value?: number | null): string {
  if (value == null || Number.isNaN(value)) return "-";
  if (value < 1) return "<1m";
  if (value < 60) return `${Math.round(value)}m`;
  const hours = Math.floor(value / 60);
  const minutes = Math.round(value % 60);
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => item === b[index]);
}

function normalizeSymbol(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toUpperCase();
}

function normalizeWatchlistId(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function titleCaseWatchlistName(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "Scanner";

  return raw
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function getScannerRowScore(row: ScannerRow): number {
  const score = Number(
    row.score ??
      row.ah_score ??
      row.runner_score ??
      row.pm_runner_score ??
      row.compression_score ??
      row.breakout_score ??
      row.squeeze_rank ??
      0
  );

  if (!Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(100, Math.round(score)));
}

function getScannerRowTone(score: number): "ready" | "watch" | "weak" {
  if (score >= 70) return "ready";
  if (score <= 45) return "weak";
  return "watch";
}

function buildWatchlistSymbol(row: ScannerRow) {
  const symbol = normalizeSymbol(row.symbol);
  const score = getScannerRowScore(row);
  const setup = titleCaseWatchlistName(row.runner_type ?? row.source ?? "Scanner");

  return {
    symbol,
    score,
    tone: getScannerRowTone(score),
    setup,
    scanner: setup,
    note: row.notes?.join(" · ") ?? "",
    lastPrice: row.last_price ?? row.price,
    percentChange: row.pm_gap_pct ?? row.gap_pct ?? row.change_pct,
    volume: row.pm_volume ?? row.ah_volume ?? row.volume,
    source: String(row.source ?? row.runner_type ?? "scanner"),
  };
}

function dedupeScannerRows(items: ScannerRow[]): ScannerRow[] {
  const seen = new Set<string>();
  const unique: ScannerRow[] = [];

  for (const item of items) {
    const symbol = normalizeSymbol(item.symbol);
    if (!symbol) continue;

    // VWAP +3 can create multiple independent setups for the same symbol
    // during one trading day.  setup_key is unique per frozen projection
    // (symbol + session + freeze time), so preserve every setup instead of
    // collapsing the list to one row per symbol.  Other scanners that do not
    // provide setup_key keep the original one-row-per-symbol behavior.
    const setupKey = String(item.setup_key ?? "").trim();
    const dedupeKey = setupKey ? `setup:${setupKey}` : `symbol:${symbol}`;

    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    unique.push({ ...item, symbol });
  }

  return unique;
}

function normalizeSnapshotInfo(raw: SnapshotResponse): {
  dates: string[];
  latest: string;
} {
  if (Array.isArray(raw)) {
    return { dates: raw, latest: raw[0] ?? "" };
  }
  const dates = raw?.snapshot_dates ?? raw?.dates ?? [];
  const latest = raw?.latest ?? dates[0] ?? "";
  return { dates, latest };
}

const SCANNER_AUTO_REFRESH_STORAGE_KEY = "scannerPanel.autoRefresh.v1";
const SCANNER_REFRESH_SECONDS_STORAGE_KEY = "scannerPanel.refreshSeconds.v1";
const SCANNER_SELECTED_ID_STORAGE_KEY = "scannerPanel.selectedScannerId.v1";
const BACKEND_ALERT_SELECTED_SYMBOLS_STORAGE_KEY =
  "backendAlertSelectedSymbols";

function readStoredBoolean(key: string, fallback: boolean): boolean {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    return raw === "true" || raw === "1" || raw === "yes";
  } catch {
    return fallback;
  }
}

function readStoredNumber(
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, Math.min(max, parsed));
  } catch {
    return fallback;
  }
}

function readStoredString(key: string, fallback: string): string {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw && raw.trim() ? raw.trim() : fallback;
  } catch {
    return fallback;
  }
}

function readStoredAlertSymbols(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(
      BACKEND_ALERT_SELECTED_SYMBOLS_STORAGE_KEY,
    );
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(parsed.map((item) => normalizeSymbol(item)).filter(Boolean)),
    );
  } catch {
    return [];
  }
}

function writeStoredAlertSymbols(symbols: string[]) {
  if (typeof window === "undefined") return;
  const clean = Array.from(
    new Set(symbols.map((item) => normalizeSymbol(item)).filter(Boolean)),
  );
  window.localStorage.setItem(
    BACKEND_ALERT_SELECTED_SYMBOLS_STORAGE_KEY,
    JSON.stringify(clean),
  );
  window.dispatchEvent(
    new CustomEvent<string[]>("backend-alert-symbols-change", {
      detail: clean,
    }),
  );
}

export default function ScannerPanel({
  selectedSymbol,
  onSelectSymbol,
  onWatchlistChange,
  mode = "sidebar",
}: ScannerPanelProps) {
  const isWorkspace = mode === "workspace";
  const { activeSymbol, setActiveSymbol } = useActiveSymbol();
  const { replaceSymbols, syncScannerWatchlists } = useWatchlists();
  const currentSelectedSymbol = normalizeSymbol(selectedSymbol || activeSymbol);

  const [definitions, setDefinitions] = useState<ScannerDefinition[]>([VWAP3_SCANNER_DEFINITION]);
  const [selectedScannerId, setSelectedScannerId] = useState("vwap3_target");
  useEffect(() => {
    let cancelled = false;
    void fetchScannerDefinitions()
      .then((items) => {
        if (!cancelled && items.length) setDefinitions(items);
      })
      .catch((error) => console.warn("[ScannerPanel] scanner definitions unavailable", error));
    return () => { cancelled = true; };
  }, []);
  const [data, setData] = useState<ScannerResponse | null>(null);
  const [snapshotDates, setSnapshotDates] = useState<string[]>([]);
  const [latestSnapshot, setLatestSnapshot] = useState("");

  const [loading, setLoading] = useState(false);
  const [savingAh, setSavingAh] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [cacheStatus, setCacheStatus] = useState<ScannerCacheResponse | null>(
    null,
  );
  const [armedAlertSymbols, setArmedAlertSymbols] = useState<Set<string>>(
    () => new Set(),
  );
  const [alertSymbolsLoading, setAlertSymbolsLoading] = useState(false);

  const [autoRefresh, setAutoRefresh] = useState(() =>
    readStoredBoolean(SCANNER_AUTO_REFRESH_STORAGE_KEY, true),
  );
  const [refreshSeconds, setRefreshSeconds] = useState(() =>
    readStoredNumber(SCANNER_REFRESH_SECONDS_STORAGE_KEY, 45, 5, 300),
  );

  const [workflow, setWorkflow] = useState<Workflow>("auto");
  const [ahDate, setAhDate] = useState("");
  const [runnerTypeFilter, setRunnerTypeFilter] =
    useState<RunnerTypeFilter>("all");
  const [preset, setPreset] = useState<PresetKey>("custom");

  const [maxSymbols, setMaxSymbols] = useState(25);
  const [minPrice, setMinPrice] = useState(0.5);
  const [maxPrice, setMaxPrice] = useState(20);
  const [minVolume, setMinVolume] = useState(500_000);
  const [minGapPct, setMinGapPct] = useState(3);
  const [minPmRangePct, setMinPmRangePct] = useState(4.5);
  const [minPmDollarVolume, setMinPmDollarVolume] = useState(500_000);
  const [minAhDollarVolume, setMinAhDollarVolume] = useState(100_000);
  const [hoursBack, setHoursBack] = useState(96);
  const [minCompressionScore, setMinCompressionScore] = useState(0);
  const [minBreakoutScore, setMinBreakoutScore] = useState(0);
  const [maxFloatShares, setMaxFloatShares] = useState<string>("");
  const [lowFloatOnly, setLowFloatOnly] = useState(false);

  const [sortKey, setSortKey] = useState<keyof ScannerRow>("runner_score");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [vwap3ResultTab, setVwap3ResultTab] = useState<
    "setups" | "all" | "hits" | "after_invalid" | "invalidated" | "expired"
  >("setups");
  const [vwap3HitDate, setVwap3HitDate] = useState(() => pacificTodayIso());
  const [vwap3SetupHistoryRows, setVwap3SetupHistoryRows] = useState<ScannerRow[]>([]);
  const [vwap3HistoryCounts, setVwap3HistoryCounts] = useState<Vwap3SetupHistoryCounts | null>(null);
  const [vwap3HitsLoading, setVwap3HitsLoading] = useState(false);
  const [vwap3HistoryError, setVwap3HistoryError] = useState("");
  const vwap3PacificToday = pacificTodayIso();

  const lastPushedWatchlistRef = useRef<string[]>([]);
  const scannerLoadRequestRef = useRef(0);

  const selectedDefinition = useMemo(
    () => definitions.find((item) => item.id === selectedScannerId) ?? null,
    [definitions, selectedScannerId],
  );

  const isVwap3TargetScanner = selectedScannerId === "vwap3_target";
  const isUnifiedLiquidityPreview =
    selectedScannerId === "liquidity_reclaim" &&
    data?.workflow === "unified_liquidity_preview";

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(
      SCANNER_AUTO_REFRESH_STORAGE_KEY,
      String(autoRefresh),
    );
  }, [autoRefresh]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(
      SCANNER_REFRESH_SECONDS_STORAGE_KEY,
      String(refreshSeconds),
    );
  }, [refreshSeconds]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(
      SCANNER_SELECTED_ID_STORAGE_KEY,
      selectedScannerId,
    );
  }, [selectedScannerId]);

  async function loadSnapshots(nextScannerId?: string) {
    if (!isWorkspace) return;
    try {
      const raw = (await fetchOvernightSnapshots(
        nextScannerId ?? selectedScannerId,
      )) as SnapshotResponse;
      const info = normalizeSnapshotInfo(raw);
      setSnapshotDates(info.dates);
      setLatestSnapshot(info.latest);
      setAhDate((current) => current || info.latest || "");
    } catch {
      setSnapshotDates([]);
      setLatestSnapshot("");
    }
  }

  const refreshArmedAlertSymbols = async () => {
    setAlertSymbolsLoading(true);
    try {
      const payload = await fetchSelectedAlertSymbols();
      const remoteSymbols = Array.from(
        new Set(
          (payload.symbols || [])
            .map((item) => normalizeSymbol(item))
            .filter(Boolean),
        ),
      );
      // Backend selected-symbols endpoint is the source of truth.
      // Empty means empty. Never restore old localStorage symbols back to backend.
      setArmedAlertSymbols(new Set(remoteSymbols));
      writeStoredAlertSymbols(remoteSymbols);
    } catch (exc) {
      console.error("Failed to fetch selected alert symbols", exc);
      // Do not fall back to localStorage here; stale browser symbols were the cause
      // of unwanted alerts being resurrected. Keep current UI state until backend responds.
    } finally {
      setAlertSymbolsLoading(false);
    }
  };

  useEffect(() => {
    refreshArmedAlertSymbols();

    const handleStorage = (event: StorageEvent) => {
      if (event.key === BACKEND_ALERT_SELECTED_SYMBOLS_STORAGE_KEY)
        refreshArmedAlertSymbols();
    };

    const handleCustom = (event: Event) => {
      const detail = (event as CustomEvent<string[]>).detail;
      if (Array.isArray(detail)) {
        setArmedAlertSymbols(
          new Set(detail.map((item) => normalizeSymbol(item)).filter(Boolean)),
        );
      } else {
        refreshArmedAlertSymbols();
      }
    };

    window.addEventListener("storage", handleStorage);
    window.addEventListener("backend-alert-symbols-change", handleCustom);

    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener("backend-alert-symbols-change", handleCustom);
    };
  }, []);

  const toggleArmedAlertSymbol = async (symbol: string) => {
    const clean = normalizeSymbol(symbol);
    if (!clean) return;

    const currentlyArmed = armedAlertSymbols.has(clean);
    const optimistic = new Set(armedAlertSymbols);
    if (currentlyArmed) optimistic.delete(clean);
    else optimistic.add(clean);
    setArmedAlertSymbols(optimistic);

    try {
      const payload = await toggleSelectedAlertSymbol(clean, !currentlyArmed);
      const nextSymbols = (payload.symbols || [])
        .map((item) => normalizeSymbol(item))
        .filter(Boolean);
      const nextSet = new Set(nextSymbols);
      setArmedAlertSymbols(nextSet);
      try {
        writeStoredAlertSymbols(nextSymbols);
      } catch {
        // localStorage is only for same-browser sync. Backend remains source of truth.
      }
    } catch (exc) {
      console.error("Failed to toggle backend alert symbol", exc);
      setArmedAlertSymbols(new Set(armedAlertSymbols));
      setError(`Could not update alert symbol ${clean}.`);
    }
  };

  const renderAlertArmButton = (symbol: string) => {
    const clean = normalizeSymbol(symbol);
    const isArmed = armedAlertSymbols.has(clean);
    const title = isArmed
      ? `Alerts armed for ${clean}. Click to disarm.`
      : `Alerts off for ${clean}. Click to arm backend alerts.`;

    return (
      <span
        role="button"
        tabIndex={0}
        title={title}
        aria-label={title}
        onClick={(event) => {
          event.stopPropagation();
          toggleArmedAlertSymbol(clean);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            toggleArmedAlertSymbol(clean);
          }
        }}
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          minWidth: 28,
          height: 24,
          marginRight: 8,
          borderRadius: 999,
          border: isArmed
            ? "1px solid rgba(34,197,94,0.65)"
            : "1px solid rgba(148,163,184,0.25)",
          background: isArmed ? "rgba(22,163,74,0.22)" : "rgba(15,23,42,0.65)",
          color: isArmed ? "#86efac" : "#94a3b8",
          fontSize: 13,
          cursor: alertSymbolsLoading ? "wait" : "pointer",
          userSelect: "none",
        }}
      >
        {isArmed ? "🔔" : "🔕"}
      </span>
    );
  };

  useEffect(() => {
    // Sync the scanner menu without erasing previously cached symbol lists.
    syncScannerWatchlists(definitions);
  }, [definitions, syncScannerWatchlists]);

  useEffect(() => {
    setData(null);
    setCacheStatus(null);
  }, [selectedScannerId]);

  useEffect(() => {
    if (!isWorkspace) return;
    loadSnapshots(selectedScannerId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isWorkspace, selectedScannerId]);

  function applyPreset(next: PresetKey) {
    setPreset(next);

    if (next === "early") {
      setMinVolume(250_000);
      setMinGapPct(2);
      setMinPmRangePct(3);
      setMinPmDollarVolume(250_000);
      setMinAhDollarVolume(75_000);
      setMinCompressionScore(0);
      setMinBreakoutScore(0);
      setMaxFloatShares("");
      setLowFloatOnly(false);
      return;
    }

    if (next === "breakout") {
      setMinVolume(500_000);
      setMinGapPct(3);
      setMinPmRangePct(4.5);
      setMinPmDollarVolume(500_000);
      setMinAhDollarVolume(100_000);
      setMinCompressionScore(60);
      setMinBreakoutScore(60);
      setMaxFloatShares("");
      setLowFloatOnly(false);
      return;
    }

    if (next === "momentum") {
      setMinVolume(750_000);
      setMinGapPct(1.5);
      setMinPmRangePct(5);
      setMinPmDollarVolume(1_000_000);
      setMinAhDollarVolume(150_000);
      setMinCompressionScore(0);
      setMinBreakoutScore(70);
      setMaxFloatShares("");
      setLowFloatOnly(false);
      return;
    }

    if (next === "lowfloat") {
      setMinVolume(500_000);
      setMinGapPct(3);
      setMinPmRangePct(4.5);
      setMinPmDollarVolume(500_000);
      setMinAhDollarVolume(100_000);
      setMinCompressionScore(0);
      setMinBreakoutScore(60);
      setMaxFloatShares("50000000");
      setLowFloatOnly(true);
      return;
    }
  }

  function scannerRequestParams() {
    return {
      scanner_id: selectedScannerId,
      workflow,
      ah_date: ahDate || undefined,
      max_symbols: maxSymbols,
      min_price: minPrice,
      max_price: maxPrice,
      min_volume: minVolume,
      min_change_pct: minGapPct,
      min_gap_pct: minGapPct,
      min_pm_range_pct: minPmRangePct,
      min_pm_dollar_volume: minPmDollarVolume,
      min_compression_score: minCompressionScore,
      min_breakout_score: minBreakoutScore,
      max_float_shares: maxFloatShares.trim()
        ? Number(maxFloatShares)
        : undefined,
      low_float_only: lowFloatOnly,
      hours_back: hoursBack,
      ...(selectedScannerId === "liquidity_reclaim"
        ? {
            unified_preview: true,
            recent_minutes: 30,
            include_potential: true,
            preview_max_candidates: Math.min(100, maxSymbols),
          }
        : {}),
    };
  }

  async function loadScanner(options?: { forceRefresh?: boolean }) {
    const requestId = ++scannerLoadRequestRef.current;
    const requestedScannerId = selectedScannerId;

    try {
      setLoading(true);
      setError("");
      setStatus("");

      const cacheResponse = options?.forceRefresh
        ? await refreshScannerCache(scannerRequestParams() as any)
        : await fetchScannerCache(selectedScannerId);

      if (requestId !== scannerLoadRequestRef.current) return;

      setCacheStatus(cacheResponse);

      const responseData = cacheResponse.data as ScannerResponse | null;
      const responseScannerId = responseData?.scanner_id;

      // The backend cache is shared and is normally populated by the automatic
      // overnight runner. Never show those rows under a different module name.
      if (!responseData || !responseScannerId || responseScannerId === requestedScannerId) {
        setData(responseData ?? null);
      } else {
        setData(null);
      }

      const activeError = cacheResponse.last_error;
      if (activeError) {
        setError(activeError);
      }

      if (isWorkspace) {
        await loadSnapshots(selectedScannerId);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load scanner cache",
      );
    } finally {
      setLoading(false);
    }
  }

  async function handleSaveAfterhours() {
    try {
      setSavingAh(true);
      setError("");
      setStatus("");

      const result = (await saveAfterhoursSnapshot({
        scanner_id: selectedScannerId,
        max_symbols: Math.max(maxSymbols, 40),
        min_price: minPrice,
        max_price: maxPrice,
        min_volume: Math.min(minVolume, 100_000),
        min_gap_pct: 0,
        min_dollar_volume: minAhDollarVolume,
        hours_back: hoursBack,
      } as any)) as any;

      if (!result?.saved) {
        const rejectCounts = result?.debug?.reject_counts;
        const reasonText = rejectCounts
          ? ` | Checked ${rejectCounts.checked ?? 0}: no AH bars ${rejectCounts.no_afterhours_bars ?? 0}, price ${rejectCounts.price ?? 0}, volume ${rejectCounts.ah_volume ?? 0}, gap ${rejectCounts.ah_gap_pct ?? 0}, dollar volume ${rejectCounts.ah_dollar_volume ?? 0}`
          : "";
        setStatus(
          `${result?.message ?? "No AH snapshot was saved."}${reasonText}`,
        );
      } else {
        setStatus(
          `Saved AH snapshot for ${result.trade_date} with ${result.count} rows.`,
        );
      }

      await loadSnapshots(selectedScannerId);
      if (result?.trade_date) {
        setAhDate(result.trade_date);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed to save afterhours snapshot",
      );
    } finally {
      setSavingAh(false);
    }
  }

  useEffect(() => {
    // Every module is refreshed by the backend. Selecting a module only reads
    // that scanner's independent cache; it must never start the scan.
    loadScanner();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isWorkspace, selectedScannerId, workflow]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      )
        return;
      loadScanner();
    }, refreshSeconds * 1000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    autoRefresh,
    refreshSeconds,
    isWorkspace,
    selectedScannerId,
    workflow,
    ahDate,
    maxSymbols,
    minPrice,
    maxPrice,
    minVolume,
    minGapPct,
    minPmRangePct,
    minPmDollarVolume,
    minAhDollarVolume,
    hoursBack,
    minCompressionScore,
    minBreakoutScore,
    maxFloatShares,
    lowFloatOnly,
  ]);

  useEffect(() => {
    // Preload VWAP3 archived hits whenever the VWAP3 scanner is selected.
    // This keeps the Target Hits count accurate even while Active Targets is open.
    if (!isWorkspace || !isVwap3TargetScanner) {
      return;
    }

    let cancelled = false;
    setVwap3HitsLoading(true);
    setVwap3HistoryError("");

    fetchVwap3SetupHistory(vwap3HitDate)
      .then((payload) => {
        if (cancelled) return;
        setVwap3SetupHistoryRows((payload.rows ?? []) as ScannerRow[]);
        setVwap3HistoryCounts(payload.counts ?? null);
      })
      .catch((err) => {
        if (cancelled) return;
        setVwap3SetupHistoryRows([]);
        setVwap3HistoryCounts(null);
        setVwap3HistoryError(
          err instanceof Error
            ? err.message
            : "Failed to load VWAP +3 setup history",
        );
      })
      .finally(() => {
        if (!cancelled) setVwap3HitsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    isWorkspace,
    isVwap3TargetScanner,
    vwap3HitDate,
    data?.target_hits,
  ]);

  const rows = useMemo(() => dedupeScannerRows(data?.rows ?? []), [data]);

  const filteredRows = useMemo(() => {
    const byRunner = rows.filter((row) => {
      if (isUnifiedLiquidityPreview || isVwap3TargetScanner || runnerTypeFilter === "all") return true;
      return String(row.runner_type ?? "").toLowerCase() === runnerTypeFilter;
    });

    const sorted = [...byRunner].sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      const aNum = typeof av === "number" ? av : Number(av ?? -Infinity);
      const bNum = typeof bv === "number" ? bv : Number(bv ?? -Infinity);

      if (Number.isFinite(aNum) && Number.isFinite(bNum)) {
        return sortDir === "asc" ? aNum - bNum : bNum - aNum;
      }

      const aStr = String(av ?? "");
      const bStr = String(bv ?? "");
      return sortDir === "asc"
        ? aStr.localeCompare(bStr)
        : bStr.localeCompare(aStr);
    });

    return sorted;
  }, [rows, runnerTypeFilter, sortKey, sortDir, isVwap3TargetScanner, isUnifiedLiquidityPreview]);

  const sortVwap3Rows = (items: ScannerRow[]) => {
    return [...items].sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      const aNum = typeof av === "number" ? av : Number(av ?? -Infinity);
      const bNum = typeof bv === "number" ? bv : Number(bv ?? -Infinity);
      if (Number.isFinite(aNum) && Number.isFinite(bNum)) {
        return sortDir === "asc" ? aNum - bNum : bNum - aNum;
      }
      const aStr = String(av ?? "");
      const bStr = String(bv ?? "");
      return sortDir === "asc" ? aStr.localeCompare(bStr) : bStr.localeCompare(aStr);
    });
  };

  const vwap3ActiveRows = useMemo(
    () => filteredRows.filter((row) => String(row.outcome ?? "active") === "active"),
    [filteredRows],
  );

  const vwap3HistoryRows = useMemo(
    () => dedupeScannerRows(vwap3SetupHistoryRows),
    [vwap3SetupHistoryRows],
  );
  const vwap3TargetHitRows = useMemo(
    () => sortVwap3Rows(vwap3HistoryRows.filter((row) => String(row.outcome ?? "") === "target_hit")),
    [vwap3HistoryRows, sortKey, sortDir],
  );
  const vwap3AfterInvalidRows = useMemo(
    () => sortVwap3Rows(vwap3HistoryRows.filter((row) => String(row.outcome ?? "") === "target_hit_after_invalidation")),
    [vwap3HistoryRows, sortKey, sortDir],
  );
  const vwap3InvalidatedRows = useMemo(
    () => sortVwap3Rows(vwap3HistoryRows.filter((row) => String(row.outcome ?? "") === "invalidated")),
    [vwap3HistoryRows, sortKey, sortDir],
  );
  const vwap3ExpiredRows = useMemo(
    () => sortVwap3Rows(vwap3HistoryRows.filter((row) => String(row.outcome ?? "") === "expired")),
    [vwap3HistoryRows, sortKey, sortDir],
  );

  // "All Setups" is intentionally history + any currently actionable setup.
  // This keeps an unresolved setup visible across the 9 PM Pacific / midnight
  // Eastern market-date rollover instead of making Refresh appear to erase it.
  const vwap3AllRows = useMemo(
    () => sortVwap3Rows(dedupeScannerRows([...vwap3ActiveRows, ...vwap3HistoryRows])),
    [vwap3ActiveRows, vwap3HistoryRows, sortKey, sortDir],
  );

  const vwap3DisplayedRows =
    vwap3ResultTab === "setups"
      ? vwap3ActiveRows
      : vwap3ResultTab === "all"
        ? vwap3AllRows
        : vwap3ResultTab === "hits"
        ? vwap3TargetHitRows
        : vwap3ResultTab === "after_invalid"
          ? vwap3AfterInvalidRows
          : vwap3ResultTab === "invalidated"
            ? vwap3InvalidatedRows
            : vwap3ResultTab === "expired"
              ? vwap3ExpiredRows
              : vwap3ActiveRows;

  const runnerCounts = useMemo(() => {
    const momentum = rows.filter(
      (row) => String(row.runner_type ?? "").toLowerCase() === "momentum",
    ).length;
    const overnight = rows.filter(
      (row) => String(row.runner_type ?? "").toLowerCase() === "overnight",
    ).length;
    return { all: rows.length, momentum, overnight };
  }, [rows]);

  useEffect(() => {
    const watchlistRows = rows
      .map((row) => buildWatchlistSymbol(row))
      .filter((item) => Boolean(item.symbol));

    const cachedScannerEntries = Object.entries(
      (cacheStatus?.all_data ?? {}) as Record<string, ScannerResponse>,
    );
    const combinedWatchlistRows = cachedScannerEntries.filter(([id]) => id !== "historical_range_rebound").flatMap(
      ([, response]) =>
        dedupeScannerRows(response?.rows ?? [])
          .map((row) => buildWatchlistSymbol(row))
          .filter((item) => Boolean(item.symbol)),
    );
    const combinedSymbols = Array.from(
      new Set(combinedWatchlistRows.map((item) => item.symbol)),
    );

    if (!arraysEqual(lastPushedWatchlistRef.current, combinedSymbols)) {
      lastPushedWatchlistRef.current = combinedSymbols;
      replaceSymbols("scanner", combinedWatchlistRows, {
        name: "Scanner Watchlist",
        type: "scanner",
        description: "Combined matches from automatic scanners, excluding monitoring-only Historical Range Rebound.",
        allowEmpty: true,
      });
      onWatchlistChange?.(combinedSymbols);
    }

    cachedScannerEntries.forEach(([scannerId, response]) => {
      const scannerWatchlistRows = dedupeScannerRows(response?.rows ?? [])
        .map((row) => buildWatchlistSymbol(row))
        .filter((item) => Boolean(item.symbol));
      const watchlistId = normalizeWatchlistId(scannerId);
      if (!watchlistId || watchlistId === "scanner") return;
      replaceSymbols(watchlistId, scannerWatchlistRows, {
        name: response?.scanner_name ?? titleCaseWatchlistName(scannerId),
        type: "scanner",
        description:
          response?.description ??
          `Scanner-generated symbols for ${titleCaseWatchlistName(scannerId)}.`,
        allowEmpty: true,
      });
    });

    const selectedScannerWatchlistId = normalizeWatchlistId(
      data?.scanner_id ?? selectedScannerId
    );

    if (selectedScannerWatchlistId && selectedScannerWatchlistId !== "scanner" && !cachedScannerEntries.some(([id]) => normalizeWatchlistId(id) === selectedScannerWatchlistId)) {
      replaceSymbols(selectedScannerWatchlistId, watchlistRows, {
        name: data?.scanner_name ?? titleCaseWatchlistName(selectedScannerId),
        type: "scanner",
        description:
          data?.description ??
          `Scanner-generated symbols for ${titleCaseWatchlistName(
            selectedScannerId
          )}.`,
        allowEmpty: true,
      });
    }

    const grouped = new Map<string, typeof watchlistRows>();

    rows.forEach((row) => {
      const groupKey = normalizeWatchlistId(row.source ?? row.runner_type);
      if (!groupKey || groupKey === "scanner") return;

      const item = buildWatchlistSymbol(row);
      if (!item.symbol) return;

      const existing = grouped.get(groupKey) ?? [];
      grouped.set(groupKey, [...existing, item]);
    });

    grouped.forEach((items, groupKey) => {
      if (cachedScannerEntries.some(([id]) => normalizeWatchlistId(id) === groupKey)) return;
      replaceSymbols(groupKey, items, {
        name: titleCaseWatchlistName(groupKey),
        type: "scanner",
        description: `Auto-generated ${titleCaseWatchlistName(
          groupKey
        )} scanner list.`,
      });
    });

    // Scanner refreshes should only update scanner/watchlist data.
    // Never auto-select the first scanner row here. The chart symbol should change
    // only when the user explicitly clicks a scanner row or watchlist symbol.
  }, [
    rows,
    data?.scanner_id,
    data?.scanner_name,
    data?.description,
    selectedScannerId,
    replaceSymbols,
    onWatchlistChange,
    cacheStatus?.all_data,
  ]);

  function handleScannerSymbolSelect(symbol: string, row?: ScannerRow) {
    const clean = normalizeSymbol(symbol);
    if (!clean) return;

    if (isVwap3TargetScanner && row) {
      try {
        window.localStorage.setItem(
          VWAP3_SELECTED_SETUP_STORAGE_KEY,
          JSON.stringify({ ...row, symbol: clean }),
        );
      } catch {
        // Chart overlay persistence is best-effort only.
      }
    }

    if (selectedScannerId === "fib_hl_liquidity") { const hit = (data?.rows ?? []).find(r => String(r.symbol ?? "").toUpperCase() === clean); if (hit) { window.sessionStorage.setItem("fib-hl-chart-request", JSON.stringify(hit)); window.localStorage.setItem("chartv2.timeframe", String((hit as {timeframe?:string}).timeframe || "15m")); setActiveSymbol(clean, "scanner"); onSelectSymbol?.(clean); window.location.assign("/chart"); return; } }
    setActiveSymbol(clean, "scanner");
    onSelectSymbol?.(clean);
  }

  function toggleSort(nextKey: keyof ScannerRow) {
    if (sortKey === nextKey) {
      setSortDir((prev) => (prev === "desc" ? "asc" : "desc"));
      return;
    }
    setSortKey(nextKey);
    setSortDir("desc");
  }

  const activeFilterChips = useMemo(() => {
    const chips: string[] = [];
    if (minCompressionScore > 0)
      chips.push(`Compression ≥ ${minCompressionScore}`);
    if (minBreakoutScore > 0) chips.push(`Breakout ≥ ${minBreakoutScore}`);
    if (maxFloatShares.trim())
      chips.push(`Float ≤ ${formatVolume(Number(maxFloatShares))}`);
    if (lowFloatOnly) chips.push("Low float only");
    chips.push(`AH save $Vol ≥ ${formatVolume(minAhDollarVolume)}`);
    chips.push(`Lookback ${hoursBack}h`);
    return chips;
  }, [
    minCompressionScore,
    minBreakoutScore,
    maxFloatShares,
    lowFloatOnly,
    minAhDollarVolume,
    hoursBack,
  ]);

  const lastRunText = cacheStatus?.last_run
    ? formatPacificDateTime(cacheStatus.last_run)
    : "waiting";
  const cacheSummary = `Cache: ${cacheStatus?.status ?? "loading"} | Last PT: ${lastRunText} | Count: ${data?.count ?? rows.length}`;

  const summaryText = isWorkspace
    ? isVwap3TargetScanner && vwap3ResultTab !== "setups"
      ? `History PT: ${vwap3HitDate} | ${cacheSummary}`
      : `Live setups | ${cacheSummary}`
    : cacheSummary;

  return (
    <div
      style={{
        display: "grid",
        gridTemplateRows: isWorkspace ? undefined : "auto auto 1fr",
        gridAutoRows: isWorkspace ? "auto" : undefined,
        gap: 12,
        height: isWorkspace ? "auto" : "100%",
        minHeight: 0,
        width: "100%",
        minWidth: 0,
        alignContent: "start",
      }}
    >
      <div style={panelStyle}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            alignItems: "center",
          }}
        >
          <div>
            <div style={{ fontSize: 18, fontWeight: 700 }}>
              {isWorkspace
                ? (selectedDefinition?.name ?? "Scanner Workspace")
                : "Scanner"}
            </div>
            <div style={{ fontSize: 12, opacity: 0.75 }}>{summaryText}</div>
            {cacheStatus && cacheStatus.enabled === false ? (
              <div style={{ fontSize: 12, color: "#facc15", marginTop: 6 }}>
                Background scan not enabled. No automatic updates for this scanner.
              </div>
            ) : null}
            {data?.meta?.combined_fallback ? (
              <div style={{ fontSize: 12, color: "#facc15", marginTop: 6 }}>
                Combined fallback → Live:{" "}
                {data.meta.combined_fallback_reason ?? "No AH snapshot"}
              </div>
            ) : null}
          </div>

          {!isWorkspace ? (
            <label style={{ ...labelStyle, minWidth: 0, flex: "1 1 100%" }}>
              <div style={labelTextStyle}>Scanner</div>
              <select
                value={selectedScannerId}
                onChange={(e) => setSelectedScannerId(e.target.value)}
                style={inputStyle}
              >
                {definitions.length === 0 ? (
                  <option value={selectedScannerId}>
                    {selectedDefinition?.name ?? selectedScannerId}
                  </option>
                ) : null}
                {definitions.map((item, index) => (
                  <option
                    key={`sidebar-scanner-${item.id}-${index}`}
                    value={item.id}
                  >
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <div
            style={{
              display: "flex",
              gap: 8,
              alignItems: "center",
              flexWrap: "wrap",
            }}
          >
            <label
              style={{
                fontSize: 12,
                display: "flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
              />
              Auto
            </label>
            <input
              type="number"
              min={5}
              step={1}
              value={refreshSeconds}
              onChange={(e) => setRefreshSeconds(Number(e.target.value) || 20)}
              style={{ ...inputStyle, width: 72 }}
            />
            <button
              onClick={() => loadScanner({ forceRefresh: true })}
              disabled={loading}
              style={buttonStyle}
            >
              {loading ? "Refreshing..." : "Manual Refresh"}
            </button>
          </div>
        </div>
      </div>

      {isWorkspace ? (
        <div
          style={{
            ...panelStyle,
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
            gap: 12,
            alignItems: "end",
          }}
        >
          <label style={labelStyle}>
            <div style={labelTextStyle}>Scanner Module</div>
            <select
              value={selectedScannerId}
              onChange={(e) => setSelectedScannerId(e.target.value)}
              style={inputStyle}
            >
              {definitions.map((item, index) => (
                <option
                  key={`workspace-scanner-${item.id}-${index}`}
                  value={item.id}
                >
                  {item.name}
                </option>
              ))}
            </select>
          </label>

          <label style={labelStyle}>
            <div style={labelTextStyle}>Workflow</div>
            <select
              value={isVwap3TargetScanner ? "live" : workflow}
              onChange={(e) => setWorkflow(e.target.value as Workflow)}
              style={inputStyle}
              disabled={isVwap3TargetScanner}
            >
              {isVwap3TargetScanner ? (
                <option value="live">Live PM + AH</option>
              ) : (
                <>
                  <option value="auto">Auto</option>
                  <option value="combined">Combined (Saved AH + PM)</option>
                  <option value="live">Live PM Only</option>
                </>
              )}
            </select>
          </label>

          <label style={labelStyle}>
            <div style={labelTextStyle}>Saved AH Date</div>
            <select
              value={ahDate}
              onChange={(e) => setAhDate(e.target.value)}
              style={inputStyle}
              disabled={isVwap3TargetScanner || workflow !== "combined"}
            >
              {isVwap3TargetScanner ? (
                <option value="">Not used by VWAP +3</option>
              ) : snapshotDates.length ? (
                snapshotDates.map((dateValue, index) => (
                  <option
                    key={`snapshot-${dateValue}-${index}`}
                    value={dateValue}
                  >
                    {dateValue}
                  </option>
                ))
              ) : (
                <option value="">No saved AH snapshot</option>
              )}
            </select>
          </label>

          <div
            style={{
              border: "1px solid #1f2631",
              borderRadius: 10,
              padding: 10,
              background: "#0b0f14",
              fontSize: 13,
              opacity: 0.95,
              minWidth: 0,
              gridColumn: isVwap3TargetScanner ? "span 2" : undefined,
            }}
          >
            <div style={{ fontWeight: 700, marginBottom: 6 }}>
              {isVwap3TargetScanner ? "VWAP +3 Target" : "Overnight Workflow"}
            </div>
            <div>
              {selectedDefinition?.description ?? "Loading scanner module..."}
            </div>
            {!isVwap3TargetScanner ? (
              <div style={{ marginTop: 8, fontSize: 12, opacity: 0.8 }}>
                Latest saved AH: {latestSnapshot || "none"}
              </div>
            ) : (
              <div style={{ marginTop: 8, fontSize: 12, opacity: 0.8 }}>
                Automatic live Top-20 scan. No saved AH snapshot is required.
              </div>
            )}
            {data?.meta?.workflow_auto_rule ? (
              <div style={{ marginTop: 6, fontSize: 12, opacity: 0.8 }}>
                {data.meta.workflow_auto_rule}
              </div>
            ) : null}
          </div>

          {isVwap3TargetScanner ? (
            <div
              style={{
                ...buttonStyle,
                minWidth: 150,
                cursor: "default",
                opacity: 0.8,
                textAlign: "center",
              }}
            >
              Auto Live
            </div>
          ) : (
            <button
              onClick={handleSaveAfterhours}
              disabled={savingAh}
              style={{ ...buttonStyle, minWidth: 150 }}
            >
              {savingAh ? "Saving AH..." : "Save AH Snapshot"}
            </button>
          )}
        </div>
      ) : null}

      {isWorkspace && isVwap3TargetScanner ? (
        <div style={panelStyle}>
          <div style={{ fontWeight: 800, marginBottom: 8 }}>VWAP +3 Target Rules</div>
          <div style={{ display: "flex", gap: 14, flexWrap: "wrap", fontSize: 13 }}>
            <span><strong>Displacement</strong> = 5m range ≥7%, body ≥3%, volume ≥50K, close in upper 35%</span>
            <span><strong>Alert</strong> = first scan after the completed 5m candle; stale detections over 10 min are not pushed</span>
            <span><strong>A+</strong> = frozen target 1-10% from freeze close</span>
            <span><strong>A+ Prime</strong> = 5-10% (full score)</span>
            <span><strong>3-5%</strong> = -6 score</span>
            <span><strong>1-3%</strong> = -24 score</span>
            <span><strong>&lt;1%</strong> = target too close / rejected</span>
            <span><strong>A</strong> = frozen target 10-15%</span>
            <span><strong>Confirmed</strong> = 5m close above displacement close/body</span>
            <span><strong>Strong</strong> = 5m close above displacement high/wick</span>
            <span><strong>Invalidated</strong> = later 5m low touches/breaks displacement low → live score 0</span>
          </div>
        </div>
      ) : isWorkspace ? (
        <div style={panelStyle}>
          <div
            style={{
              display: "flex",
              gap: 8,
              flexWrap: "wrap",
              marginBottom: 10,
            }}
          >
            <button
              onClick={() => applyPreset("early")}
              style={preset === "early" ? activeButtonStyle : buttonStyle}
            >
              Early Detection
            </button>
            <button
              onClick={() => applyPreset("breakout")}
              style={preset === "breakout" ? activeButtonStyle : buttonStyle}
            >
              Clean Breakouts
            </button>
            <button
              onClick={() => applyPreset("momentum")}
              style={preset === "momentum" ? activeButtonStyle : buttonStyle}
            >
              Momentum Hunt
            </button>
            <button
              onClick={() => applyPreset("lowfloat")}
              style={preset === "lowfloat" ? activeButtonStyle : buttonStyle}
            >
              Low Float Focus
            </button>
            <button
              onClick={() => setPreset("custom")}
              style={preset === "custom" ? activeButtonStyle : buttonStyle}
            >
              Custom
            </button>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(7, minmax(110px, 1fr))",
              gap: 10,
            }}
          >
            <label style={labelStyle}>
              <div style={labelTextStyle}>Max Symbols</div>
              <input
                type="number"
                value={maxSymbols}
                onChange={(e) => setMaxSymbols(Number(e.target.value) || 25)}
                style={inputStyle}
              />
            </label>
            <label style={labelStyle}>
              <div style={labelTextStyle}>Min Price</div>
              <input
                type="number"
                value={minPrice}
                onChange={(e) => {
                  setPreset("custom");
                  setMinPrice(Number(e.target.value) || 0);
                }}
                style={inputStyle}
              />
            </label>
            <label style={labelStyle}>
              <div style={labelTextStyle}>Max Price</div>
              <input
                type="number"
                value={maxPrice}
                onChange={(e) => {
                  setPreset("custom");
                  setMaxPrice(Number(e.target.value) || 0);
                }}
                style={inputStyle}
              />
            </label>
            <label style={labelStyle}>
              <div style={labelTextStyle}>Min PM Volume</div>
              <input
                type="number"
                value={minVolume}
                onChange={(e) => {
                  setPreset("custom");
                  setMinVolume(Number(e.target.value) || 0);
                }}
                style={inputStyle}
              />
            </label>
            <label style={labelStyle}>
              <div style={labelTextStyle}>Min PM Gap %</div>
              <input
                type="number"
                value={minGapPct}
                onChange={(e) => {
                  setPreset("custom");
                  setMinGapPct(Number(e.target.value) || 0);
                }}
                style={inputStyle}
              />
            </label>
            <label style={labelStyle}>
              <div style={labelTextStyle}>Min PM Range %</div>
              <input
                type="number"
                value={minPmRangePct}
                onChange={(e) => {
                  setPreset("custom");
                  setMinPmRangePct(Number(e.target.value) || 0);
                }}
                style={inputStyle}
              />
            </label>
            <label style={labelStyle}>
              <div style={labelTextStyle}>Min $ Volume</div>
              <input
                type="number"
                value={minPmDollarVolume}
                onChange={(e) => {
                  setPreset("custom");
                  setMinPmDollarVolume(Number(e.target.value) || 0);
                }}
                style={inputStyle}
              />
            </label>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(6, minmax(140px, 1fr))",
              gap: 10,
              marginTop: 10,
            }}
          >
            <label style={labelStyle}>
              <div style={labelTextStyle}>Min Compression</div>
              <input
                type="number"
                value={minCompressionScore}
                onChange={(e) => {
                  setPreset("custom");
                  setMinCompressionScore(Number(e.target.value) || 0);
                }}
                style={inputStyle}
              />
            </label>
            <label style={labelStyle}>
              <div style={labelTextStyle}>Min Breakout</div>
              <input
                type="number"
                value={minBreakoutScore}
                onChange={(e) => {
                  setPreset("custom");
                  setMinBreakoutScore(Number(e.target.value) || 0);
                }}
                style={inputStyle}
              />
            </label>
            <label style={labelStyle}>
              <div style={labelTextStyle}>Max Float Shares</div>
              <input
                type="number"
                value={maxFloatShares}
                onChange={(e) => {
                  setPreset("custom");
                  setMaxFloatShares(e.target.value);
                }}
                style={inputStyle}
                placeholder="optional"
              />
            </label>
            <label style={labelStyle}>
              <div style={labelTextStyle}>AH Save Min $Vol</div>
              <input
                type="number"
                value={minAhDollarVolume}
                onChange={(e) => {
                  setPreset("custom");
                  setMinAhDollarVolume(Number(e.target.value) || 0);
                }}
                style={inputStyle}
              />
            </label>
            <label style={labelStyle}>
              <div style={labelTextStyle}>Lookback Hours</div>
              <input
                type="number"
                min={24}
                value={hoursBack}
                onChange={(e) => {
                  setPreset("custom");
                  setHoursBack(Math.max(24, Number(e.target.value) || 96));
                }}
                style={inputStyle}
              />
            </label>
            <label style={{ ...labelStyle, justifyContent: "flex-end" }}>
              <div style={labelTextStyle}>Low Float Only</div>
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  height: 42,
                }}
              >
                <input
                  type="checkbox"
                  checked={lowFloatOnly}
                  onChange={(e) => {
                    setPreset("custom");
                    setLowFloatOnly(e.target.checked);
                  }}
                />
                Only ≤ 50M
              </label>
            </label>
          </div>
        </div>
      ) : null}

      {isWorkspace && isVwap3TargetScanner ? (
        <div style={{ ...panelStyle, display: "grid", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
            <div style={{ fontWeight: 800 }}>VWAP +3 Outcome Feedback · {vwap3HitDate} PT</div>
            <div style={{ fontSize: 12, opacity: 0.72 }}>
              Valid win rate uses resolved setups only. Hit-after-invalidation counts as a failure.
            </div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 8 }}>
            {[
              ["Active Now", vwap3ActiveRows.length],
              ["Total Setups", vwap3HistoryCounts?.total ?? vwap3HistoryRows.length],
              ["Resolved", vwap3HistoryCounts?.resolved ?? 0],
              ["Valid Hits", vwap3HistoryCounts?.valid_hits ?? vwap3TargetHitRows.length],
              ["Failed", vwap3HistoryCounts?.failed ?? 0],
              ["Hit After Invalid", vwap3HistoryCounts?.target_hits_after_invalidation ?? vwap3AfterInvalidRows.length],
              ["Invalidated", vwap3HistoryCounts?.invalidated ?? vwap3InvalidatedRows.length],
              ["Expired", vwap3HistoryCounts?.expired ?? vwap3ExpiredRows.length],
              ["Valid Hit Rate", `${formatMaybe(vwap3HistoryCounts?.valid_hit_rate_pct ?? 0)}%`],
              ["Failure Rate", `${formatMaybe(vwap3HistoryCounts?.failure_rate_pct ?? 0)}%`],
            ].map(([label, value]) => (
              <div key={String(label)} style={{ border: "1px solid #2a2f3a", borderRadius: 9, padding: "9px 10px", background: "#0b0f14" }}>
                <div style={{ fontSize: 11, opacity: 0.68, marginBottom: 4 }}>{label}</div>
                <div style={{ fontSize: 17, fontWeight: 900 }}>{value}</div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {status ? (
        <div
          style={{
            ...panelStyle,
            borderColor: "#2f5c2a",
            background: "rgba(67,132,57,0.15)",
            color: "#b7f0af",
            fontSize: 13,
          }}
        >
          {status}
        </div>
      ) : null}

      {isWorkspace ? (
        <div style={panelStyle}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
            }}
          >
            {!isVwap3TargetScanner ? (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button
                onClick={() => setRunnerTypeFilter("all")}
                style={
                  runnerTypeFilter === "all" ? activeButtonStyle : buttonStyle
                }
              >
                All ({runnerCounts.all})
              </button>
              <button
                onClick={() => setRunnerTypeFilter("momentum")}
                style={
                  runnerTypeFilter === "momentum"
                    ? activeButtonStyle
                    : buttonStyle
                }
              >
                Momentum ({runnerCounts.momentum})
              </button>
              <button
                onClick={() => setRunnerTypeFilter("overnight")}
                style={
                  runnerTypeFilter === "overnight"
                    ? activeButtonStyle
                    : buttonStyle
                }
              >
                Overnight ({runnerCounts.overnight})
              </button>
            </div>
            ) : (
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <button
                  type="button"
                  onClick={() => setVwap3ResultTab("setups")}
                  style={vwap3ResultTab === "setups" ? activeButtonStyle : buttonStyle}
                >
                  Setups ({vwap3ActiveRows.length})
                </button>
                <button
                  type="button"
                  onClick={() => setVwap3ResultTab("all")}
                  style={vwap3ResultTab === "all" ? activeButtonStyle : buttonStyle}
                >
                  All Results ({vwap3AllRows.length})
                </button>
                <button
                  type="button"
                  onClick={() => setVwap3ResultTab("hits")}
                  style={vwap3ResultTab === "hits" ? activeButtonStyle : buttonStyle}
                >
                  Valid Hits ({vwap3TargetHitRows.length})
                </button>
                <button
                  type="button"
                  onClick={() => setVwap3ResultTab("after_invalid")}
                  style={vwap3ResultTab === "after_invalid" ? activeButtonStyle : buttonStyle}
                >
                  Hit After Invalid ({vwap3AfterInvalidRows.length})
                </button>
                <button
                  type="button"
                  onClick={() => setVwap3ResultTab("invalidated")}
                  style={vwap3ResultTab === "invalidated" ? activeButtonStyle : buttonStyle}
                >
                  Invalidated ({vwap3InvalidatedRows.length})
                </button>
                <button
                  type="button"
                  onClick={() => setVwap3ResultTab("expired")}
                  style={vwap3ResultTab === "expired" ? activeButtonStyle : buttonStyle}
                >
                  Expired ({vwap3ExpiredRows.length})
                </button>
                {vwap3ResultTab !== "setups" ? (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        setVwap3HitDate((current) => shiftIsoDate(current, -1))
                      }
                      style={buttonStyle}
                    >
                      ← Previous Day
                    </button>
                    <input
                      type="date"
                      value={vwap3HitDate}
                      max={vwap3PacificToday}
                      onChange={(event) => {
                        const next = event.target.value;
                        if (next) setVwap3HitDate(next);
                      }}
                      style={{ ...inputStyle, width: 150, minWidth: 150 }}
                      title="VWAP +3 target-hit history date in Pacific Time"
                    />
                    <button
                      type="button"
                      onClick={() => setVwap3HitDate(vwap3PacificToday)}
                      disabled={vwap3HitDate === vwap3PacificToday}
                      style={
                        vwap3HitDate === vwap3PacificToday
                          ? { ...buttonStyle, opacity: 0.5, cursor: "default" }
                          : buttonStyle
                      }
                    >
                      Today PT
                    </button>
                    <span style={{ fontSize: 12, opacity: 0.72 }}>
                      {vwap3HitsLoading
                        ? "Loading PT history..."
                        : `Review date: ${vwap3HitDate} PT`}
                    </span>
                  </>
                ) : null}
                <span style={{ fontSize: 12, opacity: 0.72 }}>
                  All displayed clock times are Pacific. Invalidated setups leave Active and their actionable score becomes 0.
                </span>
              </div>
            )}
            {isVwap3TargetScanner &&
            vwap3ResultTab !== "setups" &&
            vwap3HistoryError ? (
              <div style={{ color: "#ff7b7b", fontSize: 12, marginTop: 8 }}>
                {vwap3HistoryError}
              </div>
            ) : null}
            <div style={{ fontSize: 12, opacity: 0.8 }}>
              Sort: {String(sortKey)} ({sortDir})
            </div>
          </div>
          {!isVwap3TargetScanner && activeFilterChips.length ? (
            <div
              style={{
                display: "flex",
                gap: 8,
                flexWrap: "wrap",
                marginTop: 10,
              }}
            >
              {activeFilterChips.map((chip, index) => (
                <div
                  key={`filter-chip-${chip}-${index}`}
                  style={{
                    padding: "6px 10px",
                    borderRadius: 999,
                    background: "#0b0f14",
                    border: "1px solid #2a2f3a",
                    fontSize: 12,
                  }}
                >
                  {chip}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      <div
        style={{
          ...panelStyle,
          overflowX: "auto",
          overflowY: isWorkspace ? "auto" : "visible",
          WebkitOverflowScrolling: "touch",
          overscrollBehavior: isWorkspace ? "contain" : undefined,
          scrollbarGutter: isWorkspace ? "stable" : undefined,
          width: "100%",
          maxWidth: "100%",
          maxHeight: isWorkspace ? "60vh" : undefined,
          minWidth: 0,
          minHeight: isWorkspace ? 320 : 0,
          padding: isWorkspace ? 0 : 10,
        }}
      >
        {error ? (
          <div style={{ color: "#ff7b7b", padding: 14 }}>{error}</div>
        ) : !isWorkspace ? (
          <div style={{ display: "grid", gap: 8 }}>
            {filteredRows.length === 0 && !loading ? (
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: 8,
                  border: "1px dashed rgba(255,255,255,0.12)",
                  background: "rgba(7,23,49,0.55)",
                  color: "rgba(255,255,255,0.6)",
                  fontSize: 12,
                }}
              >
                Scanner watchlist is empty. Run or refresh the scanner.
              </div>
            ) : null}

            {filteredRows.map((row, index) => {
              const symbol = normalizeSymbol(row.symbol);
              const isSelected = symbol === currentSelectedSymbol;
              return (
                <button
                  key={`scanner-card-${symbol}-${index}`}
                  type="button"
                  onClick={() => handleScannerSymbolSelect(symbol, row)}
                  style={{
                    textAlign: "left",
                    padding: "10px 12px",
                    borderRadius: 8,
                    border: isSelected
                      ? "1px solid #4ea1ff"
                      : "1px solid rgba(255,255,255,0.08)",
                    background: isSelected ? "#12396b" : "#071731",
                    color: "white",
                    cursor: "pointer",
                    fontWeight: isSelected ? 800 : 700,
                    letterSpacing: 0.2,
                  }}
                >
                  <span
                    style={{ display: "flex", alignItems: "center", gap: 4 }}
                  >
                    {renderAlertArmButton(symbol)}
                    <span>{symbol}<span style={{ marginLeft: 6 }}><ScannerNewsBadge symbol={symbol} compact /></span></span>
                  </span>
                </button>
              );
            })}
          </div>
        ) : isVwap3TargetScanner ? (
          <table
            style={{
              width: "max-content",
              minWidth: "100%",
              borderCollapse: "collapse",
              fontSize: 13,
            }}
          >
            <thead
              style={{
                position: "sticky",
                top: 0,
                background: "#161d29",
                zIndex: 6,
              }}
            >
              <tr>
                {[
                  ["alert", "Alert"],
                  ["symbol", "Symbol"],
                  ["grade", "Grade"],
                  ["rank_at_freeze", "Rank@Freeze"],
                  ["session", "Session"],
                  ["confirmation_status", "Status"],
                  ["score_at_freeze", "Score@Freeze"],
                  ["current_score", "Live Score"],
                  ["last_price", "Last"],
                  ["freeze_price", "Hist Freeze"],
                  ["target_price", "+3 TARGET"],
                  ["lower_3std_price", "-3 STD"],
                  ["std_band_width_pct", "+3/-3 Range"],
                  ["target_distance_pct", "Target Dist"],
                  ["target_distance_quality", "Target Fit"],
                  ["displacement_pct", "Displacement"],
                  ["displacement_close", "Disp Close"],
                  ["displacement_high", "Disp High"],
                  ["displacement_time", "Disp Time PT"],
                  ["freeze_time", "Freeze Time PT"],
                  ["invalidation_time", "Invalid PT"],
                  ["target_hit_time", "Hit Time PT"],
                  ["scanner_detected_at", "Detected PT"],
                  ["detection_delay_minutes", "Delay"],
                  ["notes", "Notes"],
                ].map(([key, header], index) => (
                  <th
                    key={`vwap3-header-${String(key)}-${index}`}
                    onClick={() =>
                      key !== "notes" && key !== "alert"
                        ? toggleSort(key as keyof ScannerRow)
                        : undefined
                    }
                    style={getStickyHeaderCellStyle(
                      String(key),
                      header === "Symbol" ||
                        header === "Grade" ||
                        header === "Session" ||
                        header === "Status" ||
                        header === "Notes" ||
                        header === "Alert"
                          ? "left"
                          : "right",
                      key !== "notes" && key !== "alert",
                    )}
                  >
                    {header}
                  </th>
                ))}
              <th style={{ padding: "6px 8px", whiteSpace: "nowrap", textAlign: "left" }}>News / catalyst</th>
</tr>
            </thead>
            <tbody>
              {vwap3DisplayedRows.map((row, index) => {
                const symbol = normalizeSymbol(row.symbol);
                const isSelected = symbol === currentSelectedSymbol;
                const statusText = String(row.confirmation_status ?? "WAITING");
                const statusColor =
                  statusText === "TARGET HIT"
                    ? "#66d17a"
                    : statusText === "TARGET HIT AFTER INVALIDATION"
                      ? "#f59e0b"
                      : statusText === "INVALIDATED"
                        ? "#ff6b6b"
                        : statusText === "STRONG CONFIRMED"
                          ? "#79c7ff"
                          : statusText === "CONFIRMED"
                            ? "#b9e679"
                            : "#f0c36a";
                const isAplusplus = "experimental_grade" in row && row.experimental_grade === "A++";
                const gradeColor = isAplusplus ? "#2dd4bf" : row.grade === "A+" ? "#66d17a" : "#f0c36a";
                return (
                  <tr
                    key={`vwap3-row-${symbol}-${index}`}
                    onClick={() => handleScannerSymbolSelect(symbol, row)}
                    style={{
                      cursor: "pointer",
                      background: isSelected
                        ? "rgba(120, 90, 255, 0.18)"
                        : "transparent",
                    }}
                  >
                    <td
                      style={getStickyBodyCellStyle(
                        cellLeft,
                        "alert",
                        isSelected ? "rgba(120, 90, 255, 0.18)" : "#0b1220",
                      )}
                    >
                      {renderAlertArmButton(symbol)}
                    </td>
                    <td
                      style={getStickyBodyCellStyle(
                        cellLeft,
                        "symbol",
                        isSelected ? "rgba(120, 90, 255, 0.18)" : "#0b1220",
                      )}
                    >
                      <strong>{symbol}</strong>
                    </td>
                    <td style={{ ...cellLeft, color: gradeColor, fontWeight: 900 }}>
                      {isAplusplus ? "A++" : (row.grade ?? "-")}
                    </td>
                    <td style={cellRight}>{row.rank_at_freeze ?? "-"}</td>
                    <td style={cellLeft}>{row.session ?? "-"}</td>
                    <td style={{ ...cellLeft, color: statusColor, fontWeight: 800 }}>
                      {statusText}
                    </td>
                    <td style={cellRight}>{row.score_at_freeze ?? row.original_score ?? "-"}</td>
                    <td style={{ ...cellRight, fontWeight: 900, color: Number(row.current_score ?? row.score ?? 0) === 0 ? "#ff6b6b" : "#e5e7eb" }}>
                      {row.current_score ?? row.score ?? "-"}
                    </td>
                    <td style={cellRight}>{formatPrice(row.last_price ?? row.price)}</td>
                    <td style={cellRight}>{formatPrice(row.freeze_price)}</td>
                    <td style={{ ...cellRight, color: "#79c7ff", fontWeight: 900, fontSize: 14 }}>
                      {formatPrice(row.target_price ?? row.frozen_target)}
                    </td>
                    <td style={{ ...cellRight, color: "#ff8a8a", fontWeight: 800 }}>
                      {formatPrice(row.lower_3std_price)}
                    </td>
                    <td style={cellRight}>
                      {formatMaybe(row.std_band_width_pct)}%
                    </td>
                    <td style={cellRight}>
                      {formatMaybe(row.target_distance_pct)}%
                    </td>
                    <td
                      style={{
                        ...cellLeft,
                        fontWeight: 800,
                        color:
                          row.target_distance_quality === "PRIME"
                            ? "#66d17a"
                            : row.target_distance_quality === "TIGHT"
                              ? "#f0c36a"
                              : row.target_distance_quality === "VERY TIGHT" ||
                                  row.target_distance_quality === "TARGET TOO CLOSE"
                                ? "#ff8a8a"
                                : "#cbd5e1",
                      }}
                      title={
                        Number(row.target_distance_penalty ?? 0) > 0
                          ? `Target-distance penalty: -${row.target_distance_penalty} score`
                          : undefined
                      }
                    >
                      {row.target_distance_quality ?? "-"}
                    </td>
                    <td style={cellRight}>
                      {formatMaybe(row.displacement_pct)}%
                    </td>
                    <td style={cellRight}>{formatPrice(row.displacement_close)}</td>
                    <td style={cellRight}>{formatPrice(row.displacement_high)}</td>
                    <td style={cellRight}>
                      {formatPacificDateTime(row.displacement_time)}
                    </td>
                    <td style={cellRight}>
                      {formatPacificDateTime(row.freeze_time)}
                    </td>
                    <td style={cellRight}>
                      {formatPacificDateTime(row.invalidation_time)}
                    </td>
                    <td style={cellRight}>
                      {formatPacificDateTime(row.target_hit_time)}
                    </td>
                    <td style={cellRight}>
                      {formatPacificDateTime(row.scanner_detected_at ?? row.created_at)}
                    </td>
                    <td style={cellRight}>
                      {formatDelayMinutes(row.detection_delay_minutes)}
                    </td>
                    <td style={cellLeft}>{(row.notes ?? []).join(", ") || "-"}</td>
                  <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}><ScannerNewsBadge symbol={symbol} /></td>
</tr>
                );
              })}
              {!loading && vwap3DisplayedRows.length === 0 ? (
                <tr>
                  <td colSpan={30} style={{ padding: 16, opacity: 0.7 }}>
                    {vwap3ResultTab === "setups"
                      ? "No live VWAP +3 setups are actionable right now. New WAITING / CONFIRMED / STRONG CONFIRMED picks will appear here automatically."
                      : vwap3ResultTab === "all"
                        ? `No VWAP +3 results saved for ${vwap3HitDate} PT and no unresolved setups are currently active.`
                        : vwap3ResultTab === "hits"
                        ? `No valid VWAP +3 target hits saved for ${vwap3HitDate} PT.`
                        : vwap3ResultTab === "after_invalid"
                          ? `No target hits after invalidation saved for ${vwap3HitDate} PT.`
                          : vwap3ResultTab === "invalidated"
                            ? `No invalidated VWAP +3 setups saved for ${vwap3HitDate} PT.`
                            : vwap3ResultTab === "expired"
                              ? `No expired VWAP +3 setups saved for ${vwap3HitDate} PT.`
                              : "No unresolved VWAP +3 target setups are active right now."}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        ) : (
          <table
            style={{
              width: "max-content",
              minWidth: "100%",
              borderCollapse: "collapse",
              fontSize: 13,
            }}
          >
            <thead
              style={{
                position: "sticky",
                top: 0,
                background: "#161d29",
                zIndex: 6,
              }}
            >
              <tr>
                {(selectedScannerId === "historical_range_rebound" ? [
                  ["alert", "Alert"],
                  ["symbol", "Symbol"],
                  ["last_price", "Last"],
                  ["expansion_pct", "Expansion %"],
                  ["poc", "POC"],
                  ["midpoint", "Midpoint"],
                  ["poc_mid_separation_pct", "Confluence %"],
                  ["poc_distance_pct", "POC Distance %"],
                  ["pullback_volume_ratio", "Pullback Vol"],
                  ["range_high", "HR High"],
                  ["range_low", "HR Low"],
                  ["setup_stage", "Status"],
                  ["signal_time", "Breakout (PT)"],
                ] : isUnifiedLiquidityPreview ? [
                  ["alert", "Alert"],
                  ["symbol", "Symbol"],
                  ["setup_stage", "Signal"],
                  ["direction", "Direction"],
                  ["timeframe", "TF"],
                  ["swept_levels_text", "Swept Levels"],
                  ["signal_time", "Time (PT)"],
                  ["last_price", "Last"],
                  ["volume", "Volume"],
                  ["runner_score", "Score"],
                ] : [
                  ["alert", "Alert"],
                  ["symbol", "Symbol"],
                  ["runner_type", "Type"],
                  ["setup_stage", "Stage"],
                  ["liquidity_level", "Level"],
                  ["touch_count", "Touches"],
                  ["trigger_level", "Trigger"],
                  ["last_price", "Last"],
                  ["pm_gap_pct", "Change%"],
                  ["pm_range_pct", "Range%"],
                  ["pm_volume", "Volume"],
                  ["pm_dollar_volume", "$Vol"],
                  ["compression_score", "Compression"],
                  ["breakout_score", "Breakout"],
                  ["volume_accel_pct", "Vol Accel%"],
                  ["float_shares", "Float"],
                  ["short_interest_pct", "Short %"],
                  ["short_interest_rank", "Short Rank"],
                  ["turnover_pct", "Turnover %"],
                  ["squeeze_rank", "Squeeze"],
                  ["runner_score", "Runner"],
                  ["notes", "Notes"],
                ]).map(([key, header], index) => (
                  <th
                    key={`scanner-header-${String(key)}-${index}`}
                    onClick={() =>
                      key !== "notes" && key !== "alert"
                        ? toggleSort(key as keyof ScannerRow)
                        : undefined
                    }
                    style={getStickyHeaderCellStyle(
                      String(key),
                      header === "Symbol" ||
                        header === "Type" ||
                        header === "Notes" ||
                        header === "Alert"
                          ? "left"
                          : "right",
                      key !== "notes" && key !== "alert",
                    )}
                  >
                    {header}
                  </th>
                ))}
              <th style={{ padding: "6px 8px", whiteSpace: "nowrap", textAlign: "left" }}>News / catalyst</th>
</tr>
            </thead>
            <tbody>
              {filteredRows.map((row, index) => {
                const symbol = normalizeSymbol(row.symbol);
                const isSelected = symbol === currentSelectedSymbol;
                const squeezeValue = row.squeeze_rank ?? null;
                const squeezeColor =
                  squeezeValue != null && squeezeValue > 80
                    ? "#ff4d4f"
                    : squeezeValue != null && squeezeValue > 60
                      ? "#fa8c16"
                      : "#fff";
                return (
                  <tr
                    key={`scanner-row-${symbol}-${index}`}
                    onClick={() => handleScannerSymbolSelect(symbol, row)}
                    style={{
                      cursor: "pointer",
                      background: isSelected
                        ? "rgba(120, 90, 255, 0.18)"
                        : "transparent",
                    }}
                  >
                    <td
                      style={getStickyBodyCellStyle(
                        cellLeft,
                        "alert",
                        isSelected ? "rgba(120, 90, 255, 0.18)" : "#0b1220",
                      )}
                    >
                      {renderAlertArmButton(symbol)}
                    </td>
                    <td
                      style={getStickyBodyCellStyle(
                        cellLeft,
                        "symbol",
                        isSelected ? "rgba(120, 90, 255, 0.18)" : "#0b1220",
                      )}
                    >
                      <strong>{symbol}</strong>
                    </td>
                    {selectedScannerId === "historical_range_rebound" ? (
                      <>
                        <td style={cellRight}>{formatMaybe(row.last_price ?? row.price, 4)}</td>
                        <td style={{...cellRight, color: row.major_runner ? "#66d17a" : "#e5e7eb", fontWeight: row.major_runner ? 800 : 400}}>{formatMaybe(row.expansion_pct)}%</td>
                        <td style={{...cellRight, color:"#22c55e", fontWeight:800}}>{formatMaybe(row.poc,4)}</td>
                        <td style={cellRight}>{formatMaybe(row.midpoint,4)}</td>
                        <td style={cellRight}>{formatMaybe(row.poc_mid_separation_pct)}%</td>
                        <td style={cellRight}>{formatMaybe(row.poc_distance_pct)}%</td>
                        <td style={cellRight}>{row.pullback_volume_ratio == null ? "-" : `${row.pullback_volume_ratio.toFixed(2)}x`}</td>
                        <td style={cellRight}>{formatMaybe(row.range_high,4)}</td>
                        <td style={cellRight}>{formatMaybe(row.range_low,4)}</td>
                        <td style={{...cellLeft, color:row.stale ? "#94a3b8" : row.setup_stage === "HR BROKEN" ? "#ff7b7b" : row.setup_stage === "NEAR POC" ? "#fbbf24" : "#e5e7eb"}}>{row.stale ? "STALE / " : ""}{row.setup_stage ?? "-"}</td>
                        <td style={cellRight}>{row.signal_time ? new Date(row.signal_time*1000).toLocaleTimeString("en-US",{timeZone:"America/Los_Angeles",hour:"2-digit",minute:"2-digit"}) : "-"}</td>
                      </>
                    ) : isUnifiedLiquidityPreview ? (
                      <>
                        <td style={{ ...cellLeft, fontWeight: 800,
                          color: row.signal === "LS" ? "#66d17a" : "#fbbf24" }}>
                          {row.signal ?? row.setup_stage ?? "-"}
                        </td>
                        <td style={{ ...cellLeft,
                          color: row.direction === "bullish" ? "#66d17a" : "#ff7b7b" }}>
                          {row.direction ?? "-"}
                        </td>
                        <td style={cellLeft}>{row.timeframe ?? "-"}</td>
                        <td style={cellLeft}
                          title={row.sweep_events?.map(e =>
                            `${e.timeframe}: ${e.signal} - ${e.swept_levels_text}`
                          ).join("\n")}>
                          {row.swept_levels_text ?? "-"}
                          {(row.sweep_events?.length ?? 0) > 1
                            ? ` (+${(row.sweep_events?.length ?? 1) - 1} more)`
                            : ""}
                        </td>
                        <td style={cellRight}>
                          {row.signal_time
                            ? new Date(row.signal_time * 1000).toLocaleTimeString("en-US", {
                                timeZone: "America/Los_Angeles",
                                hour: "2-digit",
                                minute: "2-digit",
                              })
                            : "-"}
                        </td>
                        <td style={cellRight}>{formatPrice(row.last_price ?? row.price)}</td>
                        <td style={cellRight}>{formatVolume(row.volume)}</td>
                        <td style={{ ...cellRight, color: "#9dd8ff", fontWeight: 800 }}>
                          {formatMaybe(row.runner_score ?? row.score)}
                        </td>
                      </>
                    ) : (
                      <>
                    <td style={cellLeft}>
                      {String(row.runner_type ?? row.source ?? "scanner")}
                    </td>
                    <td style={cellLeft}>{row.setup_stage ?? "-"}</td>
                    <td style={cellRight}>{formatMaybe(row.liquidity_level, 4)}</td>
                    <td style={cellRight}>{row.touch_count ?? "-"}</td>
                    <td style={cellRight}>{formatMaybe(row.trigger_level, 4)}</td>
                    <td style={cellRight}>
                      {formatMaybe(row.last_price ?? row.price)}
                    </td>
                    <td
                      style={{
                        ...cellRight,
                        color:
                          (row.pm_gap_pct ??
                            row.gap_pct ??
                            row.change_pct ??
                            0) >= 0
                            ? "#66d17a"
                            : "#ff7b7b",
                      }}
                    >
                      {formatMaybe(
                        row.pm_gap_pct ?? row.gap_pct ?? row.change_pct,
                      )}
                      %
                    </td>
                    <td style={cellRight}>
                      {formatMaybe(row.pm_range_pct ?? row.range_pct)}%
                    </td>
                    <td style={cellRight}>
                      {formatVolume(row.pm_volume ?? row.volume)}
                    </td>
                    <td style={cellRight}>
                      {formatVolume(
                        row.pm_dollar_volume ??
                          (row.price ?? row.last_price ?? 0) *
                            (row.volume ?? row.pm_volume ?? 0),
                      )}
                    </td>
                    <td style={cellRight}>
                      {formatMaybe(row.compression_score)}
                    </td>
                    <td style={cellRight}>{formatMaybe(row.breakout_score)}</td>
                    <td style={cellRight}>
                      {formatMaybe(row.volume_accel_pct)}%
                    </td>
                    <td style={cellRight}>
                      {row.float_shares == null
                        ? "-"
                        : formatVolume(row.float_shares)}
                    </td>
                    <td style={cellRight}>
                      {formatMaybe(row.short_interest_pct)}
                    </td>
                    <td style={cellRight}>
                      {formatMaybe(row.short_interest_rank)}
                    </td>
                    <td style={cellRight}>{formatMaybe(row.turnover_pct)}%</td>
                    <td
                      style={{
                        ...cellRight,
                        color: squeezeColor,
                        fontWeight: 700,
                      }}
                    >
                      {formatMaybe(row.squeeze_rank)}
                    </td>
                    <td
                      style={{
                        ...cellRight,
                        color: "#9dd8ff",
                        fontWeight: 700,
                      }}
                    >
                      {formatMaybe(row.runner_score ?? row.score)}
                    </td>
                    <td style={cellLeft}>
                      {(row.notes ?? []).join(", ") || "-"}
                    </td>
                      </>
                    )}
                  <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}><ScannerNewsBadge symbol={symbol} /></td>
</tr>
                );
              })}
              {!loading && filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={isUnifiedLiquidityPreview ? 10 : 22} style={{ padding: 16, opacity: 0.7 }}>
                    No results for the current filter set.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

const panelStyle: React.CSSProperties = {
  border: "1px solid #2a2f3a",
  borderRadius: 12,
  padding: 12,
  background: "#11161f",
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  background: "#0b0f14",
  color: "white",
  border: "1px solid #2a2f3a",
  borderRadius: 8,
  padding: "8px 10px",
  boxSizing: "border-box",
};

const buttonStyle: React.CSSProperties = {
  padding: "8px 12px",
  borderRadius: 8,
  border: "1px solid #2a2f3a",
  background: "#1a2332",
  color: "white",
  cursor: "pointer",
};

const activeButtonStyle: React.CSSProperties = {
  ...buttonStyle,
  background: "#243b6b",
  border: "1px solid #4f7ddb",
};

const labelStyle: React.CSSProperties = {
  fontSize: 12,
};

const labelTextStyle: React.CSSProperties = {
  marginBottom: 4,
};

const stickyAlertWidth = 52;
const stickySymbolWidth = 108;

function getStickyColumnMeta(
  key: string,
): { left: number; width: number } | null {
  if (key === "alert") return { left: 0, width: stickyAlertWidth };
  if (key === "symbol") return { left: stickyAlertWidth, width: stickySymbolWidth };
  return null;
}

function getStickyHeaderCellStyle(
  key: string,
  textAlign: React.CSSProperties["textAlign"],
  isSortable: boolean,
): React.CSSProperties {
  const sticky = getStickyColumnMeta(key);
  return {
    textAlign,
    padding: "10px 12px",
    borderBottom: "1px solid #2a2f3a",
    whiteSpace: "nowrap",
    cursor: isSortable ? "pointer" : "default",
    position: "sticky",
    top: 0,
    background: "#161d29",
    zIndex: sticky ? 9 : 7,
    boxShadow: sticky
      ? "2px 2px 0 rgba(17, 24, 39, 0.95)"
      : "0 2px 0 rgba(17, 24, 39, 0.95)",
    ...(sticky
      ? {
          left: sticky.left,
          width: sticky.width,
          minWidth: sticky.width,
          maxWidth: sticky.width,
          boxSizing: "border-box",
        }
      : {}),
  };
}

function getStickyBodyCellStyle(
  base: React.CSSProperties,
  key: string,
  background: string,
): React.CSSProperties {
  const sticky = getStickyColumnMeta(key);
  if (!sticky) return base;
  return {
    ...base,
    position: "sticky",
    left: sticky.left,
    zIndex: 2,
    background,
    width: sticky.width,
    minWidth: sticky.width,
    maxWidth: sticky.width,
    boxSizing: "border-box",
    boxShadow: "2px 0 0 rgba(17, 24, 39, 0.95)",
  };
}

const cellLeft: React.CSSProperties = {
  textAlign: "left",
  padding: "10px 12px",
  borderBottom: "1px solid #1f2631",
};

const cellRight: React.CSSProperties = {
  textAlign: "right",
  padding: "10px 12px",
  borderBottom: "1px solid #1f2631",
};
