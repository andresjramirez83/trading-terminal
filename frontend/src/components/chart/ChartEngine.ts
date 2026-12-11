import { analyzeClassifiedLiquidity, type ClassifiedLiquidityAnalysis, type ExternalLiquidityLevel } from "./analysis/LiquiditySweepEngine";
// src/components/chart/ChartEngine.ts

import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  TickMarkType,
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type IPriceLine,
  type ISeriesMarkersPluginApi,
  type LineData,
  type MouseEventParams,
  type Time,
} from "lightweight-charts";

import type { ChartState } from "./ChartState";

import { buildEmaBars, getCurrentEMA } from "./studies/EmaStudy";
import {
  DEFAULT_CHART_SETTINGS,
  type ChartSessionBandKey,
  type ChartSettings,
} from "./ChartSettingsTypes";
import { getSmartSnapPrice } from "./SnapManager";
import { StudyRenderer } from "./studies/StudyRenderer";
import { ChartInteractionManager } from "./interaction/ChartInteractionManager";
import type { ChartTool, ChartToolId } from "./interaction/ChartTool";
import type { FocusSelection } from "./interaction/ToolContext";
import { ChartAutoScaleManager } from "./ChartAutoScaleManager";
import { getCurrentVWAP } from "./studies/VWAPStudy";
import { getCurrentATR } from "./studies/ATRStudy";
import {
  buildPocStdDevLines,
  shouldResetPocEachSession,
} from "./studies/PocStdDevStudy";

import { buildCanonicalStructureSnapshot, summarizeCanonicalMarketStructure } from "./studies/StructureStudy";
import { buildCompression } from "./analysis/CompressionEngine";
import { buildMomentum } from "./analysis/MomentumEngine";
import {
  AnalysisRenderer,
  AnalysisStore,
  DEFAULT_FX_ANALYSIS_SETTINGS,
  buildFxAnalysisResult,
  type FxAnalysisSettings,
  type FxAnalysisToolId,
} from "./analysis";
import type {
  ChartSeriesBundle,
  CleanBar,
  CrosshairInfo,
  StudyVisibility,
} from "./ChartTypes";
import { PositionOverlayEngine } from "../../trading/overlay/PositionOverlayEngine";
import { PositionOverlayRenderer } from "../../trading/overlay/PositionOverlayRenderer";
import { marketObjectRegistry } from "./analysis/market-objects/MarketObjectRegistry";
import type { MarketObject } from "./analysis/market-objects/MarketObjectTypes";
import type { HistoricalTradeReplayOverlay } from "../../trading/replay/HistoricalTradeOverlayTypes";


export type Vwap3ChartSetupOverlay = {
  symbol: string;
  setupKey?: string;
  grade?: string;
  status?: string;
  outcome?: string;
  displacementTime?: string;
  displacementHigh?: number;
  displacementLow?: number;
  freezeUpper3Std?: number;
  freezeLower3Std?: number;
  targetPrice?: number;
  currentScore?: number;
  scoreAtFreeze?: number;
};

function volumeColor(bar: CleanBar): string {
  return bar.close >= bar.open
    ? "rgba(34, 197, 94, 0.35)"
    : "rgba(239, 68, 68, 0.35)";
}


const PACIFIC_TIME_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const PACIFIC_AXIS_DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  month: "short",
  day: "numeric",
});

const PACIFIC_AXIS_YEAR_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
});

function chartTimeToTimestampMs(time: Time): number | null {
  if (typeof time === "number") return time * 1000;

  if (typeof time === "string") {
    const parsed = Date.parse(time);
    return Number.isFinite(parsed) ? parsed : null;
  }

  if (time && typeof time === "object" && "year" in time) {
    return Date.UTC(time.year, time.month - 1, time.day);
  }

  return null;
}

function formatPacificChartTime(time: Time): string {
  const timestamp = chartTimeToTimestampMs(time);
  if (timestamp == null) return "";

  return PACIFIC_TIME_FORMATTER.format(new Date(timestamp));
}

function formatPacificTimeScaleTick(time: Time, tickMarkType: TickMarkType): string {
  const timestamp = chartTimeToTimestampMs(time);
  if (timestamp == null) return "";

  const date = new Date(timestamp);

  if (tickMarkType === TickMarkType.Year) {
    return PACIFIC_AXIS_YEAR_FORMATTER.format(date);
  }

  if (
    tickMarkType === TickMarkType.Month ||
    tickMarkType === TickMarkType.DayOfMonth
  ) {
    return PACIFIC_AXIS_DATE_FORMATTER.format(date);
  }

  return PACIFIC_TIME_FORMATTER.format(date);
}

const NEW_YORK_TIME_PARTS_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const NEW_YORK_MARKET_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function getMarketDateKey(time: Time): string | null {
  const timestamp = chartTimeToTimestampMs(time);
  if (timestamp == null) return null;

  return NEW_YORK_MARKET_DATE_FORMATTER.format(new Date(timestamp));
}

function getTradingDayLimit(timeframe?: string): number | null {
  const normalized = String(timeframe ?? "").trim().toLowerCase();

  if (normalized === "1m" || normalized === "1min") return 3;
  if (normalized === "5m" || normalized === "5min") return 5;

  return null;
}

function trimBarsForTimeframe(
  bars: CleanBar[],
  timeframe?: string,
): CleanBar[] {
  const tradingDayLimit = getTradingDayLimit(timeframe);

  if (tradingDayLimit == null) {
    return bars.slice(-500);
  }

  const keptDates = new Set<string>();
  let startIndex = bars.length;

  for (let index = bars.length - 1; index >= 0; index -= 1) {
    const dateKey = getMarketDateKey(bars[index].time);
    if (!dateKey) continue;

    if (!keptDates.has(dateKey)) {
      if (keptDates.size >= tradingDayLimit) {
        break;
      }

      keptDates.add(dateKey);
    }

    startIndex = index;
  }

  return bars.slice(startIndex);
}

function getEasternMinutes(time: Time): number | null {
  const timestamp =
    typeof time === "number"
      ? time * 1000
      : typeof time === "string"
        ? Date.parse(time)
        : time && typeof time === "object" && "year" in time
          ? Date.UTC(time.year, time.month - 1, time.day)
          : NaN;

  if (!Number.isFinite(timestamp)) return null;

  const parts = NEW_YORK_TIME_PARTS_FORMATTER.formatToParts(new Date(timestamp));
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? NaN);
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? NaN);

  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;

  const normalizedHour = hour === 24 ? 0 : hour;
  return normalizedHour * 60 + minute;
}

const SESSION_WEEKDAY_FORMATTER = new Intl.DateTimeFormat("en-US", {timeZone:"America/New_York",weekday:"short"});
function getSessionBandKey(time: Time): ChartSessionBandKey | "closed" | null {
  if(typeof time !== "number" || !Number.isFinite(time)) return null;
  const weekday = SESSION_WEEKDAY_FORMATTER.format(new Date(time * 1000));
  if(weekday === "Sat" || weekday === "Sun") return "closed";
  const minutes = getEasternMinutes(time);
  if (minutes == null) return null;

  if (minutes >= 4 * 60 && minutes < 9 * 60 + 30) return "premarket";
  if (minutes >= 9 * 60 + 30 && minutes < 16 * 60) return "regular";
  if (minutes >= 16 * 60 && minutes < 20 * 60) return "afterHours";

  return "closed";
}

function getSessionBandColor(
  key: ChartSessionBandKey | "closed",
  opacity: number,
): string {
  if (key === "premarket") return `rgba(59, 130, 246, ${opacity})`;
  if (key === "regular") return "transparent"; if (key === "closed") return `rgba(192, 192, 192, ${opacity})`;
  return `rgba(168, 85, 247, ${opacity})`;
}

export type ChartPointerPoint = {
  time: number;
  price: number;
  rawPrice: number;
  x: number;
  y: number;
  snappedTo: "high" | "low" | "open" | "close" | null;
  bar: CleanBar | null;
  nativeEvent?: PointerEvent | MouseEvent;
};

export type ChartStudyHit = {
  id: "vwap" | "ema9" | "ema20" | "ema50";
  label: string;
  value: number;
  distancePx: number;
};

function chartTimeToNumber(time: Time): number | null {
  if (typeof time === "number") return time;

  if (typeof time === "string") {
    const parsed = Date.parse(time);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
  }

  if (time && typeof time === "object" && "year" in time) {
    const date = Date.UTC(time.year, time.month - 1, time.day);
    return Math.floor(date / 1000);
  }

  return null;
}


function buildCrosshairInfoFromBar(bar: CleanBar): CrosshairInfo & { range: number } {
  return {
    time: bar.time,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    range: bar.high - bar.low,
  } as CrosshairInfo & { range: number };
}

function buildVwapBars(bars: CleanBar[]): LineData<Time>[] {
  let cumulativePV = 0;
  let cumulativeVolume = 0;

  return bars
    .map((bar) => {
      const typicalPrice = (bar.high + bar.low + bar.close) / 3;

      cumulativePV += typicalPrice * bar.volume;
      cumulativeVolume += bar.volume;

      if (cumulativeVolume <= 0) return null;

      return {
        time: bar.time,
        value: cumulativePV / cumulativeVolume,
      };
    })
    .filter(Boolean) as LineData<Time>[];
}

const LIVE_STUDY_THROTTLE_MS = 750;

function cleanSymbolForTradeOverlay(value: unknown): string {
  return String(value ?? "").trim().toUpperCase();
}

function formatTradeOverlayPrice(value: number): string {
  if (!Number.isFinite(value)) return "ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â";
  return value >= 1 ? `$${value.toFixed(2)}` : `$${value.toFixed(4)}`;
}

export class ChartEngine {
  readonly chart: IChartApi;
  readonly series: ChartSeriesBundle;

  private bars: CleanBar[] = [];
  private container: HTMLDivElement;
  private crosshairListeners = new Set<(info: CrosshairInfo | null) => void>();
  private interactionManager: ChartInteractionManager;
  private handleCrosshairMove: (param: MouseEventParams<Time>) => void;
  private lastCrosshairInfo: (CrosshairInfo & { range: number }) | null = null;
  private analysisRenderer: AnalysisRenderer;
  private studyRenderer: StudyRenderer;
  private analysisStore = new AnalysisStore();
  private autoScaleManager = new ChartAutoScaleManager();
  private fxAnalysisSettings: FxAnalysisSettings = DEFAULT_FX_ANALYSIS_SETTINGS;
  private chartSettings: ChartSettings = DEFAULT_CHART_SETTINGS;
  private symbol?: string;
  private timeframe?: string;
  private sessionOverlay: HTMLDivElement;
  private sessionRenderFrame: number | null = null;
  private handleVisibleRangeChange: () => void;
  private positionOverlayEngine: PositionOverlayEngine;
  private positionOverlayRenderer: PositionOverlayRenderer;
  private unsubscribePositionOverlay: (() => void) | null = null;
  private unsubscribeAnalysisStore: (() => void) | null = null;
  private fxAutoScaleRangeKey = "none";
  private forceNextFxAutoScale = false;
  private vwap3SetupOverlay: Vwap3ChartSetupOverlay | null = null;
  private vwap3UpperPriceLine: IPriceLine | null = null;
  private vwap3LowerPriceLine: IPriceLine | null = null;
  private vwap3TargetPriceLine: IPriceLine | null = null;
  private vwap3ExpansionOverlay: HTMLDivElement;
  private vwap3OverlayRenderFrame: number | null = null;
  private historicalTradeOverlay: HistoricalTradeReplayOverlay | null = null;
  private historicalTradeOverlayLayer: HTMLDivElement;
  private historicalTradeOverlayRenderFrame: number | null = null;

  // Live candle updates can arrive many times per second. Keep the expensive
  // study algorithms off the hot path and update EMA/VWAP from cached prefix
  // state instead of rebuilding every historical value on each tick.
  private vwapPrefixPriceVolume = 0;
  private vwapPrefixVolume = 0;
  private ema9PreviousValue: number | null = null;
  private ema20PreviousValue: number | null = null;
  private ema50PreviousValue: number | null = null;
  private currentVwapValue: number | null = null;
  private currentEma9Value: number | null = null;
  private currentEma20Value: number | null = null;
  private currentEma50Value: number | null = null;
  private vwap3ExpansionVisible = true;
  private pocStdDevVisible = true;
  private lastLiveStudyRenderAt = 0;
  private liveStudyRenderTimer: number | null = null;

  // MOBILE_CHART_GESTURES_PHASE4
  // Mobile-only interaction state. Desktop mouse behavior is not changed.
  private mobileResetButton: HTMLButtonElement | null = null;
  private mobileGestureHint: HTMLDivElement | null = null;
  private lastMobileTapAt = 0;
  private lastMobileTapX = 0;
  private lastMobileTapY = 0;
  private mobileViewNeedsReset = true;

  // MOBILE_CHART_TOUCH_PHASE8
  // Mobile interaction now relies on Lightweight Charts native gestures.

  // MOBILE_CHART_PRICEPAN_PHASE9
  // Touching the right price axis gets a dedicated vertical pan gesture.
  private mobilePricePanPointerId: number | null = null;
  private mobilePricePanLastY = 0;
  private readonly handleMobilePricePanPointerDown = (event: PointerEvent) => {
    if (!this.isMobileChartViewport() || event.pointerType !== "touch") return;

    const rect = this.container.getBoundingClientRect();
    const localX = event.clientX - rect.left;
    const priceScaleTouchWidth = Math.min(92, Math.max(72, rect.width * 0.12));

    if (localX < rect.width - priceScaleTouchWidth) return;

    this.mobilePricePanPointerId = event.pointerId;
    this.mobilePricePanLastY = event.clientY;
    this.container.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  };

  private readonly handleMobilePricePanPointerMove = (event: PointerEvent) => {
    if (this.mobilePricePanPointerId !== event.pointerId) return;

    const deltaY = event.clientY - this.mobilePricePanLastY;
    this.mobilePricePanLastY = event.clientY;

    if (Math.abs(deltaY) >= 0.5) {
      this.panPriceScale(deltaY);
    }

    event.preventDefault();
  };

  private readonly handleMobilePricePanPointerUp = (event: PointerEvent) => {
    if (this.mobilePricePanPointerId !== event.pointerId) return;

    this.mobilePricePanPointerId = null;
    try {
      this.container.releasePointerCapture?.(event.pointerId);
    } catch {
      // Pointer capture may already have been released by Safari.
    }
    event.preventDefault();
  };
  private readonly handleMobilePointerUp = (event: PointerEvent) => {
    if (!this.isMobileChartViewport() || event.pointerType !== "touch") return;

    const now = performance.now();
    const elapsed = now - this.lastMobileTapAt;
    const distance = Math.hypot(
      event.clientX - this.lastMobileTapX,
      event.clientY - this.lastMobileTapY,
    );

    if (elapsed > 0 && elapsed <= 325 && distance <= 34) {
      this.lastMobileTapAt = 0;
      this.resetMobileView();
      return;
    }

    this.lastMobileTapAt = now;
    this.lastMobileTapX = event.clientX;
    this.lastMobileTapY = event.clientY;
  };

  // Decision Center / intelligence can request ChartState on every live tick.
  // Structure, compression and momentum only need a full recalculation when a
  // new bar arrives (or historical data/context is replaced).
  private derivedStateCacheKey = "";
  private externalLiquidityLevels:ExternalLiquidityLevel[]=[];
  private liquiditySnapshotCache:{structure:ReturnType<typeof buildCanonicalStructureSnapshot>;levels:ExternalLiquidityLevel[];result:ClassifiedLiquidityAnalysis}|null=null;
  private cachedCanonicalStructure: ReturnType<typeof buildCanonicalStructureSnapshot> | null = null;
  private cachedStructure: ReturnType<typeof summarizeCanonicalMarketStructure> | null = null;
  private cachedCompression: ReturnType<typeof buildCompression> | null = null;
  private cachedMomentum: ReturnType<typeof buildMomentum> | null = null;

  constructor(container: HTMLDivElement) {
    this.container = container;
    this.container.style.position = this.container.style.position || "relative";

    this.sessionOverlay = document.createElement("div");
    this.sessionOverlay.style.position = "absolute";
    this.sessionOverlay.style.inset = "0";
    this.sessionOverlay.style.pointerEvents = "none";
    this.sessionOverlay.style.overflow = "hidden";
    this.sessionOverlay.style.zIndex = "2";
    this.container.appendChild(this.sessionOverlay);

    this.vwap3ExpansionOverlay = document.createElement("div");
    this.vwap3ExpansionOverlay.style.position = "absolute";
    this.vwap3ExpansionOverlay.style.inset = "0";
    this.vwap3ExpansionOverlay.style.pointerEvents = "none";
    this.vwap3ExpansionOverlay.style.overflow = "hidden";
    this.vwap3ExpansionOverlay.style.zIndex = "5";
    this.container.appendChild(this.vwap3ExpansionOverlay);

    this.historicalTradeOverlayLayer = document.createElement("div");
    this.historicalTradeOverlayLayer.style.position = "absolute";
    this.historicalTradeOverlayLayer.style.inset = "0";
    this.historicalTradeOverlayLayer.style.pointerEvents = "none";
    this.historicalTradeOverlayLayer.style.overflow = "hidden";
    this.historicalTradeOverlayLayer.style.zIndex = "7";
    this.container.appendChild(this.historicalTradeOverlayLayer);

    this.chart = createChart(container, {
      width: Math.max(1, container.clientWidth),
      height: Math.max(1, container.clientHeight),
      layout: {
        background: {
          type: ColorType.Solid,
          color: "#000000",
        },
        textColor: "#d0d0d0",
      },
      grid: {
        vertLines: {
          color: "rgba(255,255,255,.04)",
        },
        horzLines: {
          color: "rgba(255,255,255,.04)",
        },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          visible: true,
          labelVisible: true,
          style: LineStyle.Dashed,
          color: "rgba(255,255,255,.55)",
        },
        horzLine: {
          visible: true,
          labelVisible: true,
          style: LineStyle.Dashed,
          color: "rgba(255,255,255,.35)",
        },
      },
      rightPriceScale: {
        borderVisible: false,
        scaleMargins: {
          top: 0.08,
          bottom: 0.25,
        },
      },
      localization: {
        locale: "en-US",
        timeFormatter: (time: Time) => formatPacificChartTime(time),
      },
      timeScale: {
        visible: true,
        borderVisible: false,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 12,
        barSpacing: 8,
        tickMarkFormatter: (time: Time, tickMarkType: TickMarkType) =>
          formatPacificTimeScaleTick(time, tickMarkType),
      },
    });

    if (this.isMobileChartViewport()) {
      this.chart.applyOptions({
        handleScroll: {
          mouseWheel: true,
          pressedMouseMove: false,
          horzTouchDrag: true,
          vertTouchDrag: true,
        },
        handleScale: {
          axisPressedMouseMove: false,
          mouseWheel: true,
          pinch: true,
        },
        kineticScroll: {
          mouse: false,
          touch: true,
        },
      });

      this.chart.timeScale().applyOptions({
        rightOffset: 5,
        barSpacing: 3.2,
        minBarSpacing: 2.0,
      });

      this.chart.priceScale("right").applyOptions({
        autoScale: true,
        scaleMargins: {
          top: 0.10,
          bottom: 0.12,
        },
      });
    }

    const candles = this.chart.addSeries(CandlestickSeries);

    if (this.isMobileChartViewport()) {
      candles.applyOptions({
        wickVisible: true,
        borderVisible: false,
      });
    }

    const volume = this.chart.addSeries(HistogramSeries, {
      priceScaleId: "volume",
      priceFormat: {
        type: "volume",
      },
      lastValueVisible: false,
      priceLineVisible: false,
    });

    this.chart.priceScale("volume").applyOptions({
      scaleMargins: {
        top: 0.78,
        bottom: 0,
      },
    });

    const vwap = this.chart.addSeries(LineSeries, {
      color: "#38bdf8",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      title: "V",
    });

    const ema9 = this.chart.addSeries(LineSeries, {
      color: "#facc15",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      title: "E9",
    });

    const ema20 = this.chart.addSeries(LineSeries, {
      color: "#a855f7",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      title: "E20",
    });

    const ema50 = this.chart.addSeries(LineSeries, {
      color: "#f97316",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      title: "E50",
    });

    const poc = this.chart.addSeries(LineSeries, {
      color: "#f8fafc",
      lineWidth: 2,
      lineStyle: LineStyle.Solid,
      priceLineVisible: false,
      lastValueVisible: true,
      title: "P",
    });

    const pocUpper1 = this.chart.addSeries(LineSeries, {
      color: "rgba(56, 189, 248, 0.82)",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
      title: "POC +1ÃƒÆ’Ã‚ÂÃƒâ€ Ã¢â‚¬â„¢",
    });

    const pocLower1 = this.chart.addSeries(LineSeries, {
      color: "rgba(56, 189, 248, 0.82)",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
      title: "POC -1ÃƒÆ’Ã‚ÂÃƒâ€ Ã¢â‚¬â„¢",
    });

    const pocUpper2 = this.chart.addSeries(LineSeries, {
      color: "rgba(250, 204, 21, 0.84)",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
      title: "POC +2ÃƒÆ’Ã‚ÂÃƒâ€ Ã¢â‚¬â„¢",
    });

    const pocLower2 = this.chart.addSeries(LineSeries, {
      color: "rgba(250, 204, 21, 0.84)",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
      title: "POC -2ÃƒÆ’Ã‚ÂÃƒâ€ Ã¢â‚¬â„¢",
    });

    const pocUpper3 = this.chart.addSeries(LineSeries, {
      color: "rgba(248, 113, 113, 0.90)",
      lineWidth: 2,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: true,
      title: "P+3ÃƒÆ’Ã‚ÂÃƒâ€ Ã¢â‚¬â„¢",
    });

    const pocLower3 = this.chart.addSeries(LineSeries, {
      color: "rgba(248, 113, 113, 0.90)",
      lineWidth: 2,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: true,
      title: "P-3ÃƒÆ’Ã‚ÂÃƒâ€ Ã¢â‚¬â„¢",
    });

    this.series = {
      candles,
      volume,
      vwap,
      ema9,
      ema20,
      ema50,
      poc,
      pocUpper1,
      pocLower1,
      pocUpper2,
      pocLower2,
      pocUpper3,
      pocLower3,
    };

    this.analysisRenderer = new AnalysisRenderer(this.chart);
    this.studyRenderer = new StudyRenderer(this.chart, this.container, this.series.candles);
    this.unsubscribeAnalysisStore = this.analysisStore.subscribe(() => {
      this.renderFxAnalysis();
      this.synchronizeFxAnalysisMarketObjects();
      this.refreshFxAutoScaleIfNeeded(this.forceNextFxAutoScale);
      this.forceNextFxAutoScale = false;
    });
    this.positionOverlayEngine = new PositionOverlayEngine();
    this.positionOverlayRenderer = new PositionOverlayRenderer(
      this.container,
    );
    this.unsubscribePositionOverlay = this.positionOverlayEngine.subscribe((state) => {
      this.positionOverlayRenderer.update(state);
    });

    // Keep the chart fast: this autoscale provider only scans the current
    // in-memory 500 bars and the small FX analysis store. No DOM work, no
    // recalculation of algorithms, and no series creation happens here.
    const autoScaleInfoProvider = (baseImplementation: () => {
        priceRange?: { minValue: number; maxValue: number } | null;
        margins?: unknown;
      } | null) => {
        const base = baseImplementation?.() ?? null;
        const priceRange = this.buildAutoScalePriceRange(base?.priceRange ?? null);

        if (!priceRange) {
          return base;
        }

        return {
          ...(base ?? {}),
          priceRange,
        };
      };

    // Every visible price series must use the same shifted range. Otherwise
    // VWAP or an EMA could keep the scale anchored while the candles move.
    for (const priceSeries of [
      this.series.candles,
      this.series.vwap,
      this.series.ema9,
      this.series.ema20,
      this.series.ema50,
      this.series.poc,
      this.series.pocUpper1,
      this.series.pocLower1,
      this.series.pocUpper2,
      this.series.pocLower2,
      this.series.pocUpper3,
      this.series.pocLower3,
    ]) {
      (priceSeries as unknown as {
        applyOptions?: (options: Record<string, unknown>) => void;
      }).applyOptions?.({
        autoscaleInfoProvider: autoScaleInfoProvider,
      });
    }

    this.handleVisibleRangeChange = () => {
      this.scheduleSessionBandsRender();
      this.studyRenderer.scheduleOverlayRender();
      this.scheduleVwap3OverlayRender();
      this.scheduleHistoricalTradeOverlayRender();
    };

    this.handleCrosshairMove = (param) => {
      // When the cursor is between candles or outside the plot area,
      // Lightweight Charts can send no time or no matching candle.
      // Keep showing the last valid candle so O/H/L/C/R/V do not fall
      // back to zero/blank while the user is moving around the chart.
      if (!param.time) {
        this.emitCrosshairInfo(this.lastCrosshairInfo ?? this.getLastBarInfo());
        return;
      }

      const bar = this.bars.find(
        (item) => Number(item.time) === Number(param.time),
      );

      if (!bar) {
        this.emitCrosshairInfo(this.lastCrosshairInfo ?? this.getLastBarInfo());
        return;
      }

      const nextInfo = buildCrosshairInfoFromBar(bar);
      this.lastCrosshairInfo = nextInfo;

      this.emitCrosshairInfo(nextInfo);
    };


    this.interactionManager = new ChartInteractionManager({
      container: this.container,
      chart: this.chart,
      buildPointFromClick: (param) => this.buildPointFromChartClick(param),
      buildPointFromPointerEvent: (event) => this.buildPointFromPointerEvent(event),
      buildFallbackPointFromMouseEvent: (event) =>
        this.buildFallbackPointFromMouseEvent(event),
      focusSelection: (selection) => this.focusSelection(selection),
      resetFocus: () => this.resetFocus(),
      panPriceScale: (deltaY) => this.panPriceScale(deltaY),
      panTimeScale: (deltaX) => this.panTimeScale(deltaX),
      setChartNavigationEnabled: (enabled) =>
        this.setChartNavigationEnabled(enabled),
    });

    this.chart.timeScale().subscribeVisibleLogicalRangeChange(this.handleVisibleRangeChange);
    this.chart.subscribeCrosshairMove(this.handleCrosshairMove);

    if (this.isMobileChartViewport()) {
      this.container.classList.add("mobile-touch-chart");
      this.container.addEventListener("pointerup", this.handleMobilePointerUp, {
        passive: true,
      });
      this.container.addEventListener("pointerdown", this.handleMobilePricePanPointerDown, {
        passive: false,
      });
      this.container.addEventListener("pointermove", this.handleMobilePricePanPointerMove, {
        passive: false,
      });
      this.container.addEventListener("pointerup", this.handleMobilePricePanPointerUp, {
        passive: false,
      });
      this.container.addEventListener("pointercancel", this.handleMobilePricePanPointerUp, {
        passive: false,
      });
      this.installMobileChartControls();
    }
  }

  private isMobileChartViewport(): boolean {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }

    return window.matchMedia(
      "(max-width: 767px), (hover: none) and (pointer: coarse) and (max-width: 1024px)",
    ).matches;
  }

  private installMobileChartControls(): void {
    if (!this.isMobileChartViewport() || this.mobileResetButton) return;

    const resetButton = document.createElement("button");
    resetButton.type = "button";
    resetButton.className = "mobile-chart-reset";
    resetButton.setAttribute("aria-label", "Reset chart view");
    resetButton.title = "Reset chart view";
    resetButton.textContent = "ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â Ãƒâ€šÃ‚Âº";
    resetButton.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.resetMobileView();
    });

    this.container.appendChild(resetButton);
    this.mobileResetButton = resetButton;

    try {
      const hintSeen = window.localStorage.getItem(
        "trading.mobileChartGesturesHint.v1",
      );

      if (!hintSeen) {
        const hint = document.createElement("div");
        hint.className = "mobile-chart-gesture-hint";
        hint.textContent =
          "Drag to pan ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· Pinch to zoom ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· Double-tap to reset ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· Hold for crosshair";
        this.container.appendChild(hint);
        this.mobileGestureHint = hint;

        window.setTimeout(() => {
          hint.classList.add("mobile-chart-gesture-hint--hide");
        }, 4200);

        window.setTimeout(() => {
          hint.remove();
          if (this.mobileGestureHint === hint) {
            this.mobileGestureHint = null;
          }
        }, 5000);

        window.localStorage.setItem(
          "trading.mobileChartGesturesHint.v1",
          "true",
        );
      }
    } catch {
      // Storage can be unavailable in private/restricted modes; gestures still work.
    }
  }

  public resetMobileView(): void {
    if (!this.bars.length) {
      this.chart.timeScale().fitContent();
      return;
    }

    const lastIndex = this.bars.length - 1;
    const width = Math.max(1, this.container.clientWidth);
    // MOBILE_CHART_STORY_VIEW_PHASE6
    // Wider phone context: enough history to read the full setup / price story.
    // Pinch remains available for close inspection.
    const visibleCandles = width <= 430 ? 180 : width <= 600 ? 200 : 220;
    const futureBars = width <= 430 ? 5 : 7;
    const from = Math.max(0, lastIndex - visibleCandles + 1);
    const to = lastIndex + futureBars;

    this.autoScaleManager.clearFocusedPriceRange();
    this.autoScaleManager.clearVerticalPan();
    this.chart.priceScale("right").applyOptions({
      autoScale: true,
      scaleMargins: {
        top: 0.10,
        bottom: 0.12,
      },
    });
    this.chart.timeScale().setVisibleLogicalRange({ from, to });
    this.studyRenderer.scheduleOverlayRender();
    this.scheduleSessionBandsRender();
    this.scheduleVwap3OverlayRender();
    this.scheduleHistoricalTradeOverlayRender();
  }

  public setChartTradeCrosshairMode(enabled: boolean): void {
    this.chart.applyOptions({
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          visible: !enabled,
          labelVisible: !enabled,
          style: LineStyle.Dashed,
          color: "rgba(255,255,255,.55)",
        },
        horzLine: {
          visible: true,
          labelVisible: true,
          style: LineStyle.Dashed,
          color: enabled
            ? "rgba(96,165,250,.95)"
            : "rgba(255,255,255,.35)",
          width: enabled ? 2 : 1,
        },
      },
    });
  }

  // MOBILE_CHART_TRADE_PHASE14_SYNC
  // Returns the exact price represented by the visible horizontal crosshair.
  public subscribeChartTradeCrosshairPrice(
    listener: (price: number | null) => void,
  ): () => void {
    const handler = (param: MouseEventParams<Time>) => {
      if (!param.point) {
        listener(null);
        return;
      }

      const price = this.series.candles.coordinateToPrice(param.point.y);

      if (price == null || !Number.isFinite(Number(price))) {
        listener(null);
        return;
      }

      listener(Number(price));
    };

    this.chart.subscribeCrosshairMove(handler);

    return () => {
      this.chart.unsubscribeCrosshairMove(handler);
    };
  }

  subscribeCrosshairInfo(
    listener: (info: CrosshairInfo | null) => void,
  ): () => void {
    this.crosshairListeners.add(listener);

    return () => {
      this.crosshairListeners.delete(listener);
    };
  }


  registerInteractionTool(tool: ChartTool): void {
    this.interactionManager.registerTool(tool);
  }

  activateInteractionTool(toolId: ChartToolId): boolean {
    return this.interactionManager.activateTool(toolId);
  }

  subscribeClick(listener: (point: ChartPointerPoint) => void): () => void {
    return this.interactionManager.subscribeClick(listener);
  }

  subscribePointerDown(
    listener: (point: ChartPointerPoint) => void,
  ): () => void {
    return this.interactionManager.subscribePointerDown(listener);
  }

  subscribePointerMove(
    listener: (point: ChartPointerPoint) => void,
  ): () => void {
    return this.interactionManager.subscribePointerMove(listener);
  }

  subscribePointerUp(listener: (point: ChartPointerPoint) => void): () => void {
    return this.interactionManager.subscribePointerUp(listener);
  }

  subscribeContextMenu(
    listener: (point: ChartPointerPoint) => void,
  ): () => void {
    return this.interactionManager.subscribeContextMenu(listener);
  }

  getContainer(): HTMLDivElement {
    return this.container;
  }

  hitTestStudyAt(
    point: ChartPointerPoint,
    visibility: StudyVisibility,
    tolerancePx = 10,
  ): ChartStudyHit | null {
    if (!this.bars.length || !Number.isFinite(point.y)) return null;

    const targetTime = Number(point.time);
    const findValue = (rows: LineData<Time>[]): number | null => {
      let best: { delta: number; value: number } | null = null;
      for (const row of rows) {
        const rowTime = chartTimeToNumber(row.time);
        if (rowTime == null || !Number.isFinite(Number(row.value))) continue;
        const delta = Math.abs(rowTime - targetTime);
        if (best == null || delta < best.delta) {
          best = { delta, value: Number(row.value) };
        }
      }
      return best?.value ?? null;
    };

    const candidates: Array<{
      id: ChartStudyHit["id"];
      label: string;
      enabled: boolean;
      value: number | null;
    }> = [
      { id: "vwap", label: "VWAP", enabled: visibility.vwap, value: findValue(buildVwapBars(this.bars)) },
      { id: "ema9", label: "EMA 9", enabled: visibility.ema9, value: findValue(buildEmaBars(this.bars, 9)) },
      { id: "ema20", label: "EMA 20", enabled: visibility.ema20, value: findValue(buildEmaBars(this.bars, 20)) },
      { id: "ema50", label: "EMA 50", enabled: visibility.ema50, value: findValue(buildEmaBars(this.bars, 50)) },
    ];

    let best: ChartStudyHit | null = null;
    for (const candidate of candidates) {
      if (!candidate.enabled || candidate.value == null || candidate.value <= 0) continue;
      const y = this.series.candles.priceToCoordinate(candidate.value);
      if (y == null) continue;
      const distancePx = Math.abs(Number(point.y) - Number(y));
      if (distancePx > tolerancePx) continue;
      if (best == null || distancePx < best.distancePx) {
        best = {
          id: candidate.id,
          label: candidate.label,
          value: candidate.value,
          distancePx,
        };
      }
    }

    return best;
  }

  private emitCrosshairInfo(info: CrosshairInfo | null): void {
    for (const listener of this.crosshairListeners) {
      listener(info);
    }
  }

  private findNearestBar(time: number): CleanBar | null {
    if (!this.bars.length) return null;

    let best = this.bars[0];
    let bestDistance = Math.abs(Number(best.time) - time);

    for (const bar of this.bars) {
      const distance = Math.abs(Number(bar.time) - time);
      if (distance < bestDistance) {
        best = bar;
        bestDistance = distance;
      }
    }

    return best;
  }

  private findBarByXCoordinate(x: number): CleanBar | null {
    if (!this.bars.length) return null;

    // For drawing tools, we want the actual candle under the mouse, not an
    // interpolated timestamp. Lightweight Charts maps x pixels to logical
    // bar indexes, so snapping should start from the rounded logical index.
    const timeScale = this.chart.timeScale() as unknown as {
      coordinateToLogical?: (coordinate: number) => number | null;
    };

    const logical = timeScale.coordinateToLogical?.(x);

    if (logical == null || !Number.isFinite(Number(logical))) {
      return null;
    }

    const index = Math.max(
      0,
      Math.min(this.bars.length - 1, Math.round(Number(logical))),
    );

    return this.bars[index] ?? null;
  }

  private buildPointFromChartClick(
    param: MouseEventParams<Time>,
  ): ChartPointerPoint | null {
    if (!param.time || !param.point) return null;

    const time = chartTimeToNumber(param.time);
    if (time == null) return null;

    const seriesBar = param.seriesData.get(this.series.candles) as
      | CandlestickData<Time>
      | undefined;

    const forcedBar = seriesBar
      ? ({
          time: time as Time,
          open: Number(seriesBar.open),
          high: Number(seriesBar.high),
          low: Number(seriesBar.low),
          close: Number(seriesBar.close),
          volume: 0,
        } as CleanBar)
      : null;

    return this.buildPointFromCoordinates(
      param.point.x,
      param.point.y,
      time,
      forcedBar,
    );
  }

  private buildPointFromPointerEvent(
    event: PointerEvent,
  ): ChartPointerPoint | null {
    return this.buildPointFromMouseEvent(event);
  }

  private buildPointFromMouseEvent(
    event: PointerEvent | MouseEvent,
  ): ChartPointerPoint | null {
    const rect = this.container.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;

    if (x < 0 || y < 0 || x > rect.width || y > rect.height) {
      return null;
    }

    const rawTime = this.chart.timeScale().coordinateToTime(x);
    if (rawTime == null) return null;

    const time = chartTimeToNumber(rawTime);
    if (time == null) return null;

    const point = this.buildPointFromCoordinates(x, y, time);
    if (!point) return null;

    return {
      ...point,
      nativeEvent: event,
    };
  }

  private buildPointFromCoordinates(
    x: number,
    y: number,
    fallbackTime?: number,
    forcedBar?: CleanBar | null,
  ): ChartPointerPoint | null {
    const rawPrice = this.series.candles.coordinateToPrice(y);
    if (rawPrice == null || !Number.isFinite(rawPrice)) return null;

    const bar =
      forcedBar ??
      this.findBarByXCoordinate(x) ??
      (fallbackTime != null ? this.findNearestBar(fallbackTime) : null);

    if (!bar) return null;

    const snap = getSmartSnapPrice({
      bar,
      mousePrice: rawPrice,
      mouseY: y,
      tolerancePx: 18,
      priceToCoordinate: (targetPrice) =>
        this.series.candles.priceToCoordinate(targetPrice),
    });

    return {
      // Store the exact candle timestamp from the rounded logical bar. This
      // keeps the x-position and the snapped OHLC price from the same candle.
      time: Number(bar.time),
      price: snap.price,
      rawPrice,
      x,
      y,
      snappedTo: snap.snapped ? (snap.target ?? null) : null,
      bar,
    };
  }

  private buildFallbackPointFromMouseEvent(
    event: PointerEvent | MouseEvent,
  ): ChartPointerPoint | null {
    const lastBar = this.bars[this.bars.length - 1];
    if (!lastBar) return null;

    const rect = this.container.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
    const y = Math.max(0, Math.min(rect.height, event.clientY - rect.top));
    const rawPrice = this.series.candles.coordinateToPrice(y) ?? lastBar.close;

    return {
      time: Number(lastBar.time),
      price: Number(rawPrice),
      rawPrice: Number(rawPrice),
      x,
      y,
      snappedTo: null,
      bar: lastBar,
      nativeEvent: event,
    };
  }

  setDrawingMode(_active: boolean): void {
    // Keep chart navigation enabled for normal drawing tools.
    // Temporary tools such as Focus Box can disable navigation through
    // setChartNavigationEnabled while their gesture is active.
    this.setChartNavigationEnabled(true);
  }

  setChartNavigationEnabled(enabled: boolean): void {
    const mobile = this.isMobileChartViewport();

    this.chart.applyOptions({
      handleScroll: enabled
        ? {
            mouseWheel: true,
            pressedMouseMove: false,
            horzTouchDrag: true,
            vertTouchDrag: true,
          }
        : false,
      handleScale: enabled
        ? {
            axisPressedMouseMove: false,
            mouseWheel: true,
            pinch: true,
          }
        : false,
      ...(mobile && enabled
        ? {
            kineticScroll: {
              mouse: false,
              touch: true,
            },
          }
        : {}),
    });
  }


  private rebuildLiveIndicatorState(): void {
    this.vwapPrefixPriceVolume = 0;
    this.vwapPrefixVolume = 0;
    this.ema9PreviousValue = null;
    this.ema20PreviousValue = null;
    this.ema50PreviousValue = null;
    this.currentVwapValue = null;
    this.currentEma9Value = null;
    this.currentEma20Value = null;
    this.currentEma50Value = null;

    if (!this.bars.length) return;

    const ema9Multiplier = 2 / 10;
    const ema20Multiplier = 2 / 21;
    const ema50Multiplier = 2 / 51;
    let ema9: number | null = null;
    let ema20: number | null = null;
    let ema50: number | null = null;

    for (let index = 0; index < this.bars.length - 1; index += 1) {
      const bar = this.bars[index];
      const typicalPrice = (bar.high + bar.low + bar.close) / 3;

      this.vwapPrefixPriceVolume += typicalPrice * bar.volume;
      this.vwapPrefixVolume += bar.volume;

      ema9 =
        ema9 == null
          ? bar.close
          : bar.close * ema9Multiplier + ema9 * (1 - ema9Multiplier);
      ema20 =
        ema20 == null
          ? bar.close
          : bar.close * ema20Multiplier + ema20 * (1 - ema20Multiplier);
      ema50 =
        ema50 == null
          ? bar.close
          : bar.close * ema50Multiplier + ema50 * (1 - ema50Multiplier);
    }

    this.ema9PreviousValue = ema9;
    this.ema20PreviousValue = ema20;
    this.ema50PreviousValue = ema50;
    this.updateLiveIndicatorValues(this.bars[this.bars.length - 1]);
  }

  private updateLiveIndicatorValues(bar: CleanBar): void {
    const ema9Multiplier = 2 / 10;
    const ema20Multiplier = 2 / 21;
    const ema50Multiplier = 2 / 51;

    this.currentEma9Value =
      this.ema9PreviousValue == null
        ? bar.close
        : bar.close * ema9Multiplier +
          this.ema9PreviousValue * (1 - ema9Multiplier);

    this.currentEma20Value =
      this.ema20PreviousValue == null
        ? bar.close
        : bar.close * ema20Multiplier +
          this.ema20PreviousValue * (1 - ema20Multiplier);

    this.currentEma50Value =
      this.ema50PreviousValue == null
        ? bar.close
        : bar.close * ema50Multiplier +
          this.ema50PreviousValue * (1 - ema50Multiplier);

    const typicalPrice = (bar.high + bar.low + bar.close) / 3;
    const cumulativePriceVolume =
      this.vwapPrefixPriceVolume + typicalPrice * bar.volume;
    const cumulativeVolume = this.vwapPrefixVolume + bar.volume;

    this.currentVwapValue =
      cumulativeVolume > 0
        ? cumulativePriceVolume / cumulativeVolume
        : null;
  }

  private scheduleLiveStudiesRender(force = false): void {
    const now = performance.now();

    if (force || now - this.lastLiveStudyRenderAt >= LIVE_STUDY_THROTTLE_MS) {
      if (this.liveStudyRenderTimer != null) {
        window.clearTimeout(this.liveStudyRenderTimer);
        this.liveStudyRenderTimer = null;
      }

      this.lastLiveStudyRenderAt = now;
      this.renderStudies();
      return;
    }

    if (this.liveStudyRenderTimer != null) return;

    const delay = Math.max(0, LIVE_STUDY_THROTTLE_MS - (now - this.lastLiveStudyRenderAt));

    this.liveStudyRenderTimer = window.setTimeout(() => {
      this.liveStudyRenderTimer = null;
      this.lastLiveStudyRenderAt = performance.now();
      this.renderStudies();
    }, delay);
  }

  private invalidateDerivedStateCache(): void {
    this.derivedStateCacheKey = "";
    this.cachedStructure = null;
    this.cachedCanonicalStructure = null;
    this.cachedCompression = null;
    this.cachedMomentum = null;
  }

  private getDerivedStateAnalysis(): {
    structure: ReturnType<typeof summarizeCanonicalMarketStructure>;
    canonicalStructure: ReturnType<typeof buildCanonicalStructureSnapshot>;
    compression: ReturnType<typeof buildCompression>;
    momentum: ReturnType<typeof buildMomentum>;
  } {
    const lastBar = this.bars[this.bars.length - 1];
    const cacheKey = [
      this.symbol ?? "",
      this.timeframe ?? "",
      this.bars.length,
      lastBar ? String(lastBar.time) : "none",
    ].join("|");

    if (
      cacheKey !== this.derivedStateCacheKey ||
      !this.cachedStructure ||
      !this.cachedCanonicalStructure ||
      !this.cachedCompression ||
      !this.cachedMomentum
    ) {
      this.derivedStateCacheKey = cacheKey;
      this.cachedCanonicalStructure = buildCanonicalStructureSnapshot(this.bars);
      this.cachedStructure = summarizeCanonicalMarketStructure(this.cachedCanonicalStructure);
      this.cachedCompression = buildCompression(this.bars);
      this.cachedMomentum = buildMomentum(this.bars);
    }

    return {
      structure: this.cachedStructure!,
      canonicalStructure: this.cachedCanonicalStructure!,
      compression: this.cachedCompression!,
      momentum: this.cachedMomentum!,
    };
  }

  private buildCandleSeriesData(): CandlestickData<Time>[] {
    return this.bars.map((bar) => ({
      time: bar.time,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
    }));
  }

  private clearPocStdDevBands(): void {
    this.series.poc.setData([]);
    this.series.pocUpper1.setData([]);
    this.series.pocLower1.setData([]);
    this.series.pocUpper2.setData([]);
    this.series.pocLower2.setData([]);
    this.series.pocUpper3.setData([]);
    this.series.pocLower3.setData([]);
  }

  private renderPocStdDevBands(): void {
    if (!this.pocStdDevVisible) return;
    if (!this.bars.length) {
      this.clearPocStdDevBands();
      return;
    }

    const bands = buildPocStdDevLines(this.bars, {
      resetEachSession: shouldResetPocEachSession(this.timeframe),
    });

    this.series.poc.setData(bands.poc);
    this.series.pocUpper1.setData(bands.upper1);
    this.series.pocLower1.setData(bands.lower1);
    this.series.pocUpper2.setData(bands.upper2);
    this.series.pocLower2.setData(bands.lower2);
    this.series.pocUpper3.setData(bands.upper3);
    this.series.pocLower3.setData(bands.lower3);
  }

  private historicalBattleZones:import("./studies/BattleZonesStudy").HistoricalBattleZone[]=[];
  private historicalRanges:import("./studies/HistoricalRangeStudy").HistoricalRange[]=[];
  setLiquidityContextLevels(symbol:string,timeframe:string,levels:ExternalLiquidityLevel[],redraw=true,historicalBattleZones:import("./studies/BattleZonesStudy").HistoricalBattleZone[]=[],historicalRanges:import("./studies/HistoricalRangeStudy").HistoricalRange[]=[]):void {
    if(String(this.symbol??"").toUpperCase()!==symbol.toUpperCase() || String(this.timeframe??"").toLowerCase()!==timeframe.toLowerCase()) return;
    this.externalLiquidityLevels=levels.slice();
    this.historicalBattleZones=historicalBattleZones.slice();
    this.historicalRanges=historicalRanges.slice();
    if(redraw && this.bars.length) this.renderStudies();
  }

  private getClassifiedLiquidity(structure:ReturnType<typeof buildCanonicalStructureSnapshot>):ClassifiedLiquidityAnalysis|null {
    if(new URLSearchParams(window.location.search).get("liquidityPreview")==="0") return null;
    const cached=this.liquiditySnapshotCache;
    if(cached&&cached.structure===structure&&cached.levels===this.externalLiquidityLevels) return cached.result;
    const minutes:Record<string,number>={"1m":1,"5m":5,"15m":15,"30m":30,"1h":60,"4h":240,"1d":1440,"1w":10080};
    const chartMinutes=minutes[String(this.timeframe??"").toLowerCase()];
    const levels=this.externalLiquidityLevels.filter(level=>{
      if(level.source!=="htf-swing") return true;
      const sourceMinutes=minutes[level.label.split(" ")[0].toLowerCase()];
      return !chartMinutes||!sourceMinutes||sourceMinutes>chartMinutes;
    });
    const result=analyzeClassifiedLiquidity(this.bars,levels,(chartMinutes||0)*60,structure);
    this.liquiditySnapshotCache={structure,levels:this.externalLiquidityLevels,result};
    return result;
  }

  private visualStudiesSuspended = false;
  setVisualStudiesSuspended(suspended: boolean): void {
    if (this.visualStudiesSuspended === suspended) return;
    this.visualStudiesSuspended = suspended;
    this.studyRenderer.setSuspended(suspended);
    if (!suspended) { this.resize(); this.renderStudies(); }
  }
  private renderStudies(): void {
    this.lastLiveStudyRenderAt = performance.now();
    if (this.visualStudiesSuspended) return;
    const canonicalStructure = this.getDerivedStateAnalysis().canonicalStructure;
    this.studyRenderer.render({
      canonicalStructure,
      classifiedLiquidity: this.getClassifiedLiquidity(canonicalStructure),
      premarketTimeframe:String(this.timeframe??""),
      premarketLevels:this.externalLiquidityLevels,
      historicalBattleZones:this.historicalBattleZones,
      historicalRanges:this.historicalRanges,
      bars: this.bars,
      settings:this.chartSettings,
    });
    this.renderPocStdDevBands();
  }

  private scheduleSessionBandsRender(): void {
    if (this.sessionRenderFrame != null) return;

    this.sessionRenderFrame = window.requestAnimationFrame(() => {
      this.sessionRenderFrame = null;
      this.renderSessionBands();
    });
  }

  private clearSessionBands(): void {
    this.sessionOverlay.replaceChildren();
  }

  private isSessionBandEnabled(key: ChartSessionBandKey | "closed"): boolean {
    const settings = this.chartSettings.sessionBands;

    if (!settings.enabled) return false;
    if (key === "premarket") return settings.premarket;
    if (key === "regular") return settings.regular; if (key === "closed") return true;
    return settings.afterHours;
  }

  private renderSessionBands(): void {
    const settings = this.chartSettings.sessionBands;

    this.clearSessionBands();

    if (!settings.enabled || !this.bars.length || !/^\d+(m|min|h|hour)$/i.test(String(this.timeframe))) return;

    const timeScale = this.chart.timeScale();
    const points = this.bars
      .map((bar) => {
        const x = timeScale.timeToCoordinate(bar.time);
        const key = getSessionBandKey(bar.time);

        if (x == null || key == null || !this.isSessionBandEnabled(key)) {
          return null;
        }

        return { x, key };
      })
      .filter(Boolean) as Array<{ x: number; key: ChartSessionBandKey | "closed" }>;

    if (!points.length) return;
    const halfSpacing = timeScale.options().barSpacing / 2;
    if (!Number.isFinite(halfSpacing) || halfSpacing <= 0) return;

    const segments: Array<{
      left: number;
      right: number;
      key: ChartSessionBandKey | "closed";
    }> = [];

    for (let index = 0; index < points.length; index += 1) {
      const current = points[index];
      const left = current.x - halfSpacing;
      const right = current.x + halfSpacing;

      const last = segments[segments.length - 1];

      if (last && last.key === current.key && Math.abs(left - last.right) <= Math.min(0.01, halfSpacing / 4)) {
        last.right = right;
      } else {
        segments.push({
          left,
          right,
          key: current.key,
        });
      }
    }

    const opacity = Math.max(0, Math.min(0.25, settings.opacity));

    for (const segment of segments) {
      const width = segment.right - segment.left;
      if (width <= 0) continue;

      const band = document.createElement("div");
      band.style.position = "absolute";
      band.style.top = "0";
      band.style.bottom = "0";
      band.style.left = `${segment.left}px`;
      band.style.width = `${width}px`;
      band.style.background = getSessionBandColor(segment.key, opacity);

      this.sessionOverlay.appendChild(band);
    }
  }

  setChartSettings(settings: ChartSettings): void {
    this.chartSettings = settings;

    this.chart.applyOptions({
      grid: {
        vertLines: {
          color: settings.gridVisible ? "rgba(255,255,255,.04)" : "transparent",
        },
        horzLines: {
          color: settings.gridVisible ? "rgba(255,255,255,.04)" : "transparent",
        },
      },
      crosshair: {
        vertLine: {
          visible: settings.crosshairVisible,
          labelVisible: settings.crosshairVisible,
          style: LineStyle.Dashed,
          color: "rgba(255,255,255,.55)",
        },
        horzLine: {
          visible: settings.crosshairVisible,
          labelVisible: settings.crosshairVisible,
          style: LineStyle.Dashed,
          color: "rgba(255,255,255,.35)",
        },
      },
    });

    this.series.candles.setData(this.buildCandleSeriesData());
    this.renderStudies();
    this.scheduleSessionBandsRender();
  }

  resize(): void {
    this.chart.applyOptions({
      width: Math.max(1, this.container.clientWidth),
      height: Math.max(1, this.container.clientHeight),
    });

    this.studyRenderer.scheduleOverlayRender();
    this.scheduleSessionBandsRender();
    this.scheduleVwap3OverlayRender();
  }

  private newsEvents: { at: number; tone: "risk" | "review" | "neutral" }[] = [];
  private newsContext = "";
  private newsInterval = 0;
  private newsBarsReady = false;
  private newsMarkersEnabled = false;
  private newsToggle: HTMLButtonElement | null = null;
  private newsReplayCheck: () => boolean = () => false;

  setChartNews(context: string, timeframe: string, events: { at: number; tone: "risk" | "review" | "neutral" }[], replayCheck: () => boolean): void {
    if (context !== this.newsContext) {
      this.newsContext = context;
      this.newsBarsReady = false;
    }
    const match = /^([1-9][0-9]*)\s*(m|min|minute|h|hour)s?$/i.exec(timeframe.trim());
    this.newsInterval = match ? Number(match[1]) * (/^h/i.test(match[2]) ? 3600 : 60) : 0;
    this.newsEvents = events.filter(e => Number.isFinite(e.at));
    this.newsReplayCheck = replayCheck;
    if (!this.newsToggle) {
      const button = document.createElement("button");
      button.type = "button";
      Object.assign(button.style, { position: "absolute", right: "78px", top: "8px", zIndex: "8", padding: "3px 7px", border: "1px solid #64748b", borderRadius: "5px", background: "#102238", color: "#e2e8f0", fontSize: "11px", cursor: "pointer" });
      button.title = "Toggle cached 24h news publication markers on intraday candles; disabled in replay. Red: risk, yellow: review, blue: general.";
      button.addEventListener("pointerdown", e => e.stopPropagation());
      button.addEventListener("pointerup", e => e.stopPropagation());
      button.addEventListener("click", e => { e.stopPropagation(); this.newsMarkersEnabled = !this.newsMarkersEnabled; this.updateNewsToggle(); this.refreshFibMarker(); });
      this.container.appendChild(button);
      this.newsToggle = button;
    }
    this.updateNewsToggle();
    this.refreshFibMarker();
  }

  private updateNewsToggle(): void {
    if (!this.newsToggle) return;
    this.newsToggle.textContent = this.newsMarkersEnabled ? "News: ON" : "News: OFF";
    this.newsToggle.setAttribute("aria-pressed", String(this.newsMarkersEnabled));
  }

  private fibLines: IPriceLine[] = [];
  private fibSweepAt: number | null = null;
  private fibMarkers: ISeriesMarkersPluginApi<Time> | null = null;
  setFibHlSweepOverlay(v: {hl_price:number;sweep_low:number;sweep_time:string} | null): void {
    for (const line of this.fibLines) this.series.candles.removePriceLine(line);
    this.fibLines = [];
    this.fibSweepAt = v ? Date.parse(v.sweep_time) / 1000 : null;
    if (v) for (const [price,color,title] of [[v.hl_price,"#eab308","FIB HL SUPPORT"],[v.sweep_low,"#fb7185","SWEEP LOW"]] as const) if (Number.isFinite(price) && price > 0) this.fibLines.push(this.series.candles.createPriceLine({price,color,lineWidth:2,lineStyle:LineStyle.Dashed,axisLabelVisible:true,title}));
    if (!this.fibMarkers) this.fibMarkers = createSeriesMarkers(this.series.candles, []);
    this.refreshFibMarker();
  }
  private refreshFibMarker(): void {
    const t = this.fibSweepAt;
    const candle = t === null ? undefined : this.bars.find(b => Math.abs(Number(b.time) - t) < 2);
    const markers: {time: Time; position: "aboveBar" | "belowBar"; shape: "arrowUp" | "circle"; color: string; text: string}[] = [];
    if (candle) markers.push({time:candle.time,position:"belowBar",shape:"arrowUp",color:"#fb7185",text:"HL SWEEP"});
    if (this.newsMarkersEnabled && this.newsBarsReady && this.newsInterval > 0 && !this.newsReplayCheck()) {
      // Only the actual publication interval is eligible, never a nearest candle across a session gap.
      const rank = { neutral: 0, review: 1, risk: 2 };
      const group = new Map<number, {time: Time; tone: "risk" | "review" | "neutral"; count: number}>();
      for (const event of this.newsEvents) {
        const bar = this.bars.find(b => Number(b.time) <= event.at && event.at < Number(b.time) + this.newsInterval);
        if (!bar) continue;
        const key = Number(bar.time);
        const old = group.get(key);
        group.set(key, {time: bar.time, tone: old && rank[old.tone] > rank[event.tone] ? old.tone : event.tone, count: (old?.count || 0) + 1});
      }
      for (const row of Array.from(group.values()).sort((a,b) => Number(a.time)-Number(b.time)).slice(-20)) {
        markers.push({time:row.time, position:"aboveBar", shape:"circle", color:row.tone === "risk" ? "#f87171" : row.tone === "review" ? "#facc15" : "#60a5fa", text:row.count > 1 ? `N${row.count}` : "N"});
      }
    }
    markers.sort((a,b) => Number(a.time)-Number(b.time));
    if (markers.length && !this.fibMarkers) this.fibMarkers = createSeriesMarkers(this.series.candles, []);
    this.fibMarkers?.setMarkers(markers);
  }
  setBars(bars: CleanBar[]): void {
    this.bars = trimBarsForTimeframe(bars, this.timeframe);
    this.invalidateDerivedStateCache();
    this.rebuildLiveIndicatorState();
    this.lastCrosshairInfo = this.getLastBarInfo();

    const newestBar = this.bars[this.bars.length - 1];
    if (newestBar) {
      this.positionOverlayEngine.updateMarketPrice(newestBar.close);
    }

    const candleBars = this.buildCandleSeriesData();

    const volumeBars: HistogramData<Time>[] = this.bars.map((bar) => ({
      time: bar.time,
      value: bar.volume,
      color: volumeColor(bar),
    }));

    this.series.candles.setData(candleBars);
    this.newsBarsReady = true;
    this.refreshFibMarker();
    this.series.volume.setData(volumeBars);
    this.series.vwap.setData(buildVwapBars(this.bars));
    this.series.ema9.setData(buildEmaBars(this.bars, 9));
    this.series.ema20.setData(buildEmaBars(this.bars, 20));
    this.series.ema50.setData(buildEmaBars(this.bars, 50));
    this.renderStudies();
    this.renderFxAnalysis();
    this.scheduleSessionBandsRender();
    this.scheduleVwap3OverlayRender();
    this.scheduleHistoricalTradeOverlayRender();
    if (this.isMobileChartViewport() && this.mobileViewNeedsReset) {
      this.mobileViewNeedsReset = false;
      window.requestAnimationFrame(() => this.resetMobileView());
    }

  }

  updateBar(bar: CleanBar): void {
    const lastBar = this.bars[this.bars.length - 1];
    const lastTime = lastBar ? Number(lastBar.time) : null;
    const incomingTime = Number(bar.time);

    // Never append an older websocket candle after a newer chart candle. Late
    // SIP prints/corrections are reconciled by historical bars instead of
    // corrupting the time order of the live series.
    if (lastTime != null && incomingTime < lastTime) {
      return;
    }

    const isSameBar = lastTime != null && lastTime === incomingTime;

    // A websocket subscription can begin in the middle of a candle. The live
    // aggregator therefore only knows trades observed after subscription,
    // while the historical bar already contains the true beginning of the
    // interval. Merge same-time updates instead of replacing that OHLC history.
    const nextBar: CleanBar = isSameBar && lastBar
      ? {
          time: bar.time,
          open: lastBar.open,
          high: Math.max(lastBar.high, bar.high, bar.open, bar.close),
          low: Math.min(lastBar.low, bar.low, bar.open, bar.close),
          close: bar.close,
          volume: Math.max(lastBar.volume, bar.volume),
        }
      : bar;

    if (isSameBar) {
      this.bars[this.bars.length - 1] = nextBar;
    } else {
      this.bars.push(nextBar);
    }

    this.bars = trimBarsForTimeframe(this.bars, this.timeframe);

    if (isSameBar) {
      this.updateLiveIndicatorValues(nextBar);
    } else {
      // Rebuild once per completed candle so any timeframe trimming remains
      // exactly consistent with the historical calculation.
      this.invalidateDerivedStateCache();
      this.rebuildLiveIndicatorState();
    }

    this.lastCrosshairInfo = buildCrosshairInfoFromBar(nextBar);
    this.positionOverlayEngine.updateMarketPrice(nextBar.close);
    this.scheduleHistoricalTradeOverlayRender();

    this.series.candles.update({
      time: nextBar.time,
      open: nextBar.open,
      high: nextBar.high,
      low: nextBar.low,
      close: nextBar.close,
    });

    if (!isSameBar && this.newsMarkersEnabled) this.refreshFibMarker();
    this.series.volume.update({
      time: nextBar.time,
      value: nextBar.volume,
      color: volumeColor(nextBar),
    });

    if (this.currentVwapValue != null) {
      this.series.vwap.update({
        time: nextBar.time,
        value: this.currentVwapValue,
      });
    }

    if (this.currentEma9Value != null) {
      this.series.ema9.update({
        time: nextBar.time,
        value: this.currentEma9Value,
      });
    }

    if (this.currentEma20Value != null) {
      this.series.ema20.update({
        time: nextBar.time,
        value: this.currentEma20Value,
      });
    }

    if (this.currentEma50Value != null) {
      this.series.ema50.update({
        time: nextBar.time,
        value: this.currentEma50Value,
      });
    }

    // Structure, demand-zone and liquidity calculations are expensive. Run
    // immediately on a new candle, but throttle repeated updates to the same
    // live candle.
    this.scheduleLiveStudiesRender(!isSameBar);

    if (!isSameBar) {
      this.scheduleSessionBandsRender();
    }
    this.scheduleVwap3OverlayRender();
  }

  setStudyVisibility(visibility: StudyVisibility): void {
    this.studyRenderer.setStructureVisible(visibility.marketStructure);
    this.studyRenderer.setPatternsVisible(visibility.patterns !== false);
    this.studyRenderer.setSwingFailureVisible(visibility.swingFailurePatterns);
    this.studyRenderer.setLiquidityVisibility(visibility.liquiditySweeps !== false, visibility.liquidityTargets !== false, visibility.liquidityTrapSetup !== false, visibility.liquidityBlocks !== false);
    this.studyRenderer.setBattleZonesVisible(visibility.battleZones === true);
    this.studyRenderer.setHistoricalRangeVisible(visibility.historicalRange === true);
    this.studyRenderer.setFlankDefenseVisible(visibility.flankDefense === true);
    this.studyRenderer.setBattleFlagsVisible(visibility.battleFlags === true);
    this.studyRenderer.setDemandZonesVisible(visibility.demandZones);
    this.studyRenderer.setFvgVisibility(visibility.bullishFvg, visibility.bearishFvg);
    this.series.vwap.applyOptions({ visible: visibility.vwap });
    this.series.ema9.applyOptions({ visible: visibility.ema9 });
    this.series.ema20.applyOptions({ visible: visibility.ema20 });
    this.series.ema50.applyOptions({ visible: visibility.ema50 });
    this.series.volume.applyOptions({ visible: visibility.volume });

    const pocVisibilityChanged = this.pocStdDevVisible !== visibility.pocStdDev;
    this.pocStdDevVisible = visibility.pocStdDev;
    for (const pocSeries of [
      this.series.poc,
      this.series.pocUpper1,
      this.series.pocLower1,
      this.series.pocUpper2,
      this.series.pocLower2,
      this.series.pocUpper3,
      this.series.pocLower3,
    ]) {
      pocSeries.applyOptions({ visible: visibility.pocStdDev });
    }
    if (pocVisibilityChanged && visibility.pocStdDev) {
      this.renderPocStdDevBands();
    }

    this.vwap3ExpansionVisible = visibility.vwap3Expansion;
    this.scheduleVwap3OverlayRender();
  }

  fitContent(): void {
    this.chart.timeScale().fitContent();
  }

  focusSelection(selection: FocusSelection): void {
    const leftX = Number(selection.leftX);
    const rightX = Number(selection.rightX);

    if (
      !Number.isFinite(leftX) ||
      !Number.isFinite(rightX) ||
      rightX <= leftX ||
      !this.bars.length
    ) {
      return;
    }

    const timeScale = this.chart.timeScale() as unknown as {
      coordinateToLogical?: (coordinate: number) => number | null;
      setVisibleLogicalRange?: (range: { from: number; to: number }) => void;
    };

    const leftLogical = timeScale.coordinateToLogical?.(leftX);
    const rightLogical = timeScale.coordinateToLogical?.(rightX);

    if (
      leftLogical == null ||
      rightLogical == null ||
      !Number.isFinite(Number(leftLogical)) ||
      !Number.isFinite(Number(rightLogical))
    ) {
      return;
    }

    const from = Math.min(Number(leftLogical), Number(rightLogical));
    const to = Math.max(Number(leftLogical), Number(rightLogical));

    if (to - from < 0.5) {
      return;
    }

    // Logical indexes map directly to the candle order supplied through
    // setData(). Include partially selected candles at both edges.
    const firstIndex = Math.max(
      0,
      Math.min(this.bars.length - 1, Math.floor(from)),
    );
    const lastIndex = Math.max(
      firstIndex,
      Math.min(this.bars.length - 1, Math.ceil(to)),
    );
    const selectedBars = this.bars.slice(firstIndex, lastIndex + 1);

    if (!selectedBars.length) {
      return;
    }

    // The vertical height of the Shift-drag rectangle is visual only.
    // Focus the price scale on the actual highest high and lowest low of
    // the candles contained in the selected time range.
    if (!this.autoScaleManager.setFocusedBars(selectedBars)) {
      return;
    }

    timeScale.setVisibleLogicalRange?.({ from, to });
    this.refreshCandleAutoscale();
    this.scheduleSessionBandsRender();
    this.studyRenderer.scheduleOverlayRender();
  }

  resetFocus(): void {
    this.autoScaleManager.clearFocusedPriceRange();
    this.autoScaleManager.clearVerticalPan();
    this.chart.priceScale("right").applyOptions({ autoScale: true });
    this.refreshCandleAutoscale();
    this.chart.timeScale().fitContent();
  }

  private panPriceScale(deltaY: number): void {
    if (
      !this.autoScaleManager.panVertically(
        deltaY,
        this.container.clientHeight,
      )
    ) {
      return;
    }

    this.chart.priceScale("right").applyOptions({ autoScale: true });
    this.series.candles.setData(this.buildCandleSeriesData());
    this.studyRenderer.scheduleOverlayRender();
  }

  // MOBILE_STUDIES_ZOOM_PHASE19
  public zoomTimeScale(direction: "in" | "out"): void {
    const timeScale = this.chart.timeScale();
    const current = Number(timeScale.options().barSpacing);

    if (!Number.isFinite(current) || current <= 0) return;

    const factor = direction === "in" ? 1.28 : 1 / 1.28;
    const minSpacing = this.isMobileChartViewport() ? 1.5 : 2;
    const maxSpacing = this.isMobileChartViewport() ? 18 : 30;
    const next = Math.max(
      minSpacing,
      Math.min(maxSpacing, current * factor),
    );

    timeScale.applyOptions({ barSpacing: next });

    this.scheduleSessionBandsRender();
    this.studyRenderer.scheduleOverlayRender();
  }

  private panTimeScale(deltaX: number): void {
    if (!Number.isFinite(deltaX) || deltaX === 0) return;

    const timeScale = this.chart.timeScale();
    const barSpacing = Math.max(1, timeScale.options().barSpacing);
    timeScale.scrollToPosition(
      timeScale.scrollPosition() - deltaX / barSpacing,
      false,
    );
    this.scheduleSessionBandsRender();
    this.studyRenderer.scheduleOverlayRender();
  }

  private refreshCandleAutoscale(): void {
    this.series.candles.setData(this.buildCandleSeriesData());
    this.renderFxAnalysis();
  }

  getLastBarInfo(): (CrosshairInfo & { range: number }) | null {
    const lastBar = this.bars[this.bars.length - 1];

    if (!lastBar) {
      return null;
    }

    return buildCrosshairInfoFromBar(lastBar);
  }

  getBars(): CleanBar[] {
    return this.bars;
  }

setMarketContext(symbol?: string, timeframe?: string): void {
  const nextSymbol = symbol;
  const nextTimeframe = timeframe;

  if (this.symbol === nextSymbol && this.timeframe === nextTimeframe) {
    return;
  }

  const symbolChanged = this.symbol !== nextSymbol;
  this.symbol = nextSymbol;
  this.timeframe = nextTimeframe;
  this.studyRenderer.resetBattlefieldContext();
  this.historicalRanges=[];
  this.studyRenderer.resetHistoricalRangeContext();
  this.externalLiquidityLevels=[];
  this.invalidateDerivedStateCache();
  this.mobileViewNeedsReset = true;

  if (symbolChanged && this.vwap3SetupOverlay?.symbol !== nextSymbol) {
    this.setVwap3SetupOverlay(null);
  }

  this.autoScaleManager.clearFocusedPriceRange();
  this.autoScaleManager.clearVerticalPan();
  this.chart.priceScale("right").applyOptions({ autoScale: true });

  this.positionOverlayEngine.setSymbol(symbol);
  this.analysisStore.setWorkspace(symbol, timeframe);
}
  setVwap3SetupOverlay(setup: Vwap3ChartSetupOverlay | null): void {
    this.vwap3SetupOverlay = setup;

    if (this.vwap3UpperPriceLine) {
      this.series.candles.removePriceLine(this.vwap3UpperPriceLine);
      this.vwap3UpperPriceLine = null;
    }
    if (this.vwap3LowerPriceLine) {
      this.series.candles.removePriceLine(this.vwap3LowerPriceLine);
      this.vwap3LowerPriceLine = null;
    }
    if (this.vwap3TargetPriceLine) {
      this.series.candles.removePriceLine(this.vwap3TargetPriceLine);
      this.vwap3TargetPriceLine = null;
    }

    const upper = Number(setup?.freezeUpper3Std ?? 0);
    const lower = Number(setup?.freezeLower3Std ?? 0);
    const target = Number(setup?.targetPrice ?? 0);
    const targetMatchesUpper =
      Number.isFinite(target) &&
      target > 0 &&
      Number.isFinite(upper) &&
      upper > 0 &&
      Math.abs(target - upper) <= Math.max(0.000001, Math.abs(upper) * 0.000001);

    if (setup && Number.isFinite(upper) && upper > 0) {
      const isExtremeRunner = String(setup.grade ?? "")
        .toUpperCase()
        .includes("EXTREME");
      this.vwap3UpperPriceLine = this.series.candles.createPriceLine({
        price: upper,
        color: "#38bdf8",
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: targetMatchesUpper
          ? "+3 TARGET"
          : isExtremeRunner
            ? "+3 T2"
            : "+3 VWAP",
      });
    }
    if (setup && Number.isFinite(lower) && lower > 0) {
      this.vwap3LowerPriceLine = this.series.candles.createPriceLine({
        price: lower,
        color: "#fb7185",
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: "-3 VWAP",
      });
    }
    if (
      setup &&
      Number.isFinite(target) &&
      target > 0 &&
      !targetMatchesUpper
    ) {
      const isExtremeRunner = String(setup.grade ?? "")
        .toUpperCase()
        .includes("EXTREME");
      this.vwap3TargetPriceLine = this.series.candles.createPriceLine({
        price: target,
        color: "#22c55e",
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: isExtremeRunner ? "T1 TARGET" : "TARGET",
      });
    }

    this.scheduleVwap3OverlayRender();
  }

  private scheduleVwap3OverlayRender(): void {
    if (this.vwap3OverlayRenderFrame != null) return;
    this.vwap3OverlayRenderFrame = window.requestAnimationFrame(() => {
      this.vwap3OverlayRenderFrame = null;
      this.renderVwap3ExpansionMarker();
    });
  }

  private renderVwap3ExpansionMarker(): void {
    this.vwap3ExpansionOverlay.replaceChildren();
    if (!this.vwap3ExpansionVisible) return;
    const setup = this.vwap3SetupOverlay;
    if (!setup || !setup.displacementTime || !this.bars.length) return;

    // The scanner displacement is always a native 5-minute candle. On 5m the
    // marker lands on the exact candle. On other chart timeframes, mark the bar
    // that contains the 5m displacement time and label it "5m EXP" so we do not
    // imply the larger/smaller chart candle itself qualified as the setup.
    const normalizedTimeframe = String(this.timeframe ?? "").trim().toLowerCase();
    const targetMs = Date.parse(setup.displacementTime);
    if (!Number.isFinite(targetMs)) return;
    const targetSeconds = Math.floor(targetMs / 1000);

    let markerBar = this.bars[0];
    let markerIndex = 0;
    for (let index = 0; index < this.bars.length; index += 1) {
      const barTime = Number(this.bars[index].time);
      if (!Number.isFinite(barTime)) continue;
      if (barTime <= targetSeconds) {
        markerBar = this.bars[index];
        markerIndex = index;
        continue;
      }
      break;
    }

    const markerSeconds = Number(markerBar.time);
    const nextSeconds =
      markerIndex + 1 < this.bars.length
        ? Number(this.bars[markerIndex + 1].time)
        : Number.NaN;
    const inferredBarSeconds =
      Number.isFinite(nextSeconds) && nextSeconds > markerSeconds
        ? nextSeconds - markerSeconds
        : this.bars.length > 1
          ? Math.max(60, Number(this.bars[1].time) - Number(this.bars[0].time))
          : 5 * 60;

    // Reject markers whose displacement time is outside the loaded chart data.
    if (
      targetSeconds < Number(this.bars[0].time) - inferredBarSeconds ||
      targetSeconds > Number(this.bars[this.bars.length - 1].time) + inferredBarSeconds
    ) {
      return;
    }

    const x = this.chart.timeScale().timeToCoordinate(markerBar.time);
    const markerPrice = Number(setup.displacementHigh ?? markerBar.high);
    const y = this.series.candles.priceToCoordinate(markerPrice);
    if (x == null || y == null) return;

    const badge = document.createElement("div");
    const invalid =
      String(setup.outcome ?? "") === "invalidated" ||
      String(setup.status ?? "") === "INVALIDATED" ||
      String(setup.outcome ?? "") === "target_hit_after_invalidation";
    const expPrefix = normalizedTimeframe === "5m" ? "EXP" : "5m EXP";
    badge.textContent = invalid
      ? `${expPrefix} ${setup.grade ?? ""} ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· INVALID`
      : `${expPrefix} ${setup.grade ?? ""}`;
    badge.style.position = "absolute";
    badge.style.left = `${Math.round(x)}px`;
    badge.style.top = `${Math.max(4, Math.round(y) - 30)}px`;
    badge.style.transform = "translateX(-50%)";
    badge.style.padding = "3px 6px";
    badge.style.borderRadius = "5px";
    badge.style.border = invalid
      ? "1px solid rgba(248,113,113,0.95)"
      : "1px solid rgba(56,189,248,0.95)";
    badge.style.background = "rgba(8,15,28,0.92)";
    badge.style.color = invalid ? "#fca5a5" : "#bae6fd";
    badge.style.fontSize = "10px";
    badge.style.fontWeight = "800";
    badge.style.whiteSpace = "nowrap";
    badge.style.boxShadow = "0 1px 4px rgba(0,0,0,0.35)";

    const stem = document.createElement("div");
    stem.style.position = "absolute";
    stem.style.left = `${Math.round(x)}px`;
    stem.style.top = `${Math.max(18, Math.round(y) - 10)}px`;
    stem.style.height = "10px";
    stem.style.borderLeft = invalid
      ? "1px dotted rgba(248,113,113,0.9)"
      : "1px dotted rgba(56,189,248,0.9)";

    this.vwap3ExpansionOverlay.appendChild(badge);
    this.vwap3ExpansionOverlay.appendChild(stem);
  }

  setHistoricalTradeOverlay(
    overlay: HistoricalTradeReplayOverlay | null,
  ): void {
    this.historicalTradeOverlay = overlay;
    this.scheduleHistoricalTradeOverlayRender();
  }

  private scheduleHistoricalTradeOverlayRender(): void {
    if (this.historicalTradeOverlayRenderFrame != null) return;

    this.historicalTradeOverlayRenderFrame =
      window.requestAnimationFrame(() => {
        this.historicalTradeOverlayRenderFrame = null;
        this.renderHistoricalTradeOverlay();
      });
  }

  private renderHistoricalTradeOverlay(): void {
    this.historicalTradeOverlayLayer.replaceChildren();

    const trade = this.historicalTradeOverlay;
    if (
      !trade ||
      !this.bars.length ||
      cleanSymbolForTradeOverlay(trade.symbol) !==
        cleanSymbolForTradeOverlay(this.symbol)
    ) {
      return;
    }

    const firstBarSeconds = Number(this.bars[0]?.time);
    const lastBarSeconds = Number(this.bars[this.bars.length - 1]?.time);
    if (!Number.isFinite(firstBarSeconds) || !Number.isFinite(lastBarSeconds)) {
      return;
    }

    const inferredBarSeconds =
      this.bars.length > 1
        ? Math.max(
            60,
            Number(this.bars[this.bars.length - 1].time) -
              Number(this.bars[this.bars.length - 2].time),
          )
        : 60;

    const locateTradeTime = (timestamp?: string) => {
      if (!timestamp) return null;

      const targetMs = Date.parse(timestamp);
      if (!Number.isFinite(targetMs)) return null;
      const targetSeconds = Math.floor(targetMs / 1000);

      if (
        targetSeconds < firstBarSeconds ||
        targetSeconds >= lastBarSeconds + inferredBarSeconds
      ) {
        return null;
      }

      let markerBar = this.bars[0];
      for (const bar of this.bars) {
        const barTime = Number(bar.time);
        if (!Number.isFinite(barTime)) continue;
        if (barTime <= targetSeconds) {
          markerBar = bar;
          continue;
        }
        break;
      }

      const x = this.chart.timeScale().timeToCoordinate(markerBar.time);
      if (x == null) return null;

      return {
        x: Number(x),
        timeLabel: new Date(targetMs).toLocaleTimeString("en-US", {
          timeZone: "America/Los_Angeles",
          hour: "numeric",
          minute: "2-digit",
          second: "2-digit",
          hour12: true,
        }),
      };
    };

    const makeBadge = (
      text: string,
      x: number,
      y: number,
      tone: "entry" | "exit",
    ) => {
      const badge = document.createElement("div");
      badge.textContent = text;
      badge.style.position = "absolute";
      badge.style.left = `${Math.round(x)}px`;
      badge.style.top = `${Math.max(4, Math.round(y) - 34)}px`;
      badge.style.transform = "translateX(-50%)";
      badge.style.padding = "4px 7px";
      badge.style.borderRadius = "6px";
      badge.style.border =
        tone === "entry"
          ? "1px solid rgba(250,204,21,.95)"
          : "1px solid rgba(34,197,94,.95)";
      badge.style.background = "rgba(8,15,28,.95)";
      badge.style.color = tone === "entry" ? "#fde047" : "#86efac";
      badge.style.fontSize = "10px";
      badge.style.fontWeight = "900";
      badge.style.whiteSpace = "nowrap";
      badge.style.boxShadow = "0 2px 7px rgba(0,0,0,.45)";
      this.historicalTradeOverlayLayer.appendChild(badge);

      const stem = document.createElement("div");
      stem.style.position = "absolute";
      stem.style.left = `${Math.round(x)}px`;
      stem.style.top = `${Math.max(20, Math.round(y) - 12)}px`;
      stem.style.height = "14px";
      stem.style.borderLeft =
        tone === "entry"
          ? "2px solid rgba(250,204,21,.9)"
          : "2px solid rgba(34,197,94,.9)";
      this.historicalTradeOverlayLayer.appendChild(stem);
    };

    const makeHorizontalLevel = (
      label: string,
      price: number | undefined,
      x: number,
      border: string,
      color: string,
    ) => {
      if (!Number.isFinite(price) || Number(price) <= 0) return;

      const y = this.series.candles.priceToCoordinate(Number(price));
      if (y == null) return;

      const line = document.createElement("div");
      line.style.position = "absolute";
      line.style.left = `${Math.max(0, Math.round(x))}px`;
      line.style.right = "62px";
      line.style.top = `${Math.round(y)}px`;
      line.style.borderTop = border;
      this.historicalTradeOverlayLayer.appendChild(line);

      const tag = document.createElement("div");
      tag.textContent = `${label} ${formatTradeOverlayPrice(Number(price))}`;
      tag.style.position = "absolute";
      tag.style.right = "64px";
      tag.style.top = `${Math.round(y) - 10}px`;
      tag.style.padding = "2px 4px";
      tag.style.borderRadius = "4px";
      tag.style.background = "rgba(8,15,28,.9)";
      tag.style.color = color;
      tag.style.fontSize = "9px";
      tag.style.fontWeight = "800";
      this.historicalTradeOverlayLayer.appendChild(tag);
    };

    const entry = locateTradeTime(trade.entryTimestamp);
    if (!entry) return;

    const entryY =
      this.series.candles.priceToCoordinate(trade.entryPrice);
    if (entryY == null) return;

    makeBadge(
      `ACTUAL ${trade.side.toUpperCase()} ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· ${entry.timeLabel} ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· ${formatTradeOverlayPrice(trade.entryPrice)}`,
      entry.x,
      Number(entryY),
      "entry",
    );

    makeHorizontalLevel(
      "ENTRY",
      trade.entryPrice,
      entry.x,
      "2px solid rgba(250,204,21,.8)",
      "#fde047",
    );
    makeHorizontalLevel(
      "TARGET",
      trade.targetPrice,
      entry.x,
      "1px dashed rgba(34,197,94,.75)",
      "#86efac",
    );
    makeHorizontalLevel(
      "STOP",
      trade.stopPrice,
      entry.x,
      "1px dashed rgba(248,113,113,.8)",
      "#fca5a5",
    );

    const infoCard = document.createElement("div");
    infoCard.style.position = "absolute";
    infoCard.style.left = "48px";
    infoCard.style.top = "12px";
    infoCard.style.maxWidth = "390px";
    infoCard.style.padding = "9px 11px";
    infoCard.style.border = "1px solid rgba(250,204,21,.55)";
    infoCard.style.borderRadius = "8px";
    infoCard.style.background = "rgba(8,15,28,.94)";
    infoCard.style.boxShadow = "0 5px 18px rgba(0,0,0,.4)";
    infoCard.style.fontFamily =
      "Inter, system-ui, -apple-system, BlinkMacSystemFont, sans-serif";

    const title = document.createElement("div");
    title.textContent = `ACTUAL TRADE ENTRY ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· ${entry.timeLabel}`;
    title.style.color = "#fde047";
    title.style.fontSize = "11px";
    title.style.fontWeight = "900";
    title.style.letterSpacing = ".04em";
    infoCard.appendChild(title);

    const details = document.createElement("div");
    details.textContent =
      `${trade.side.toUpperCase()} ${Math.max(0, Math.floor(trade.shares))} @ ` +
      `${formatTradeOverlayPrice(trade.entryPrice)}`;
    details.style.marginTop = "3px";
    details.style.color = "#f8fafc";
    details.style.fontSize = "12px";
    details.style.fontWeight = "800";
    infoCard.appendChild(details);

    const trigger = document.createElement("div");
    trigger.style.marginTop = "6px";
    trigger.style.fontSize = "10px";
    trigger.style.lineHeight = "1.35";
    trigger.style.color = "#cbd5e1";
    trigger.textContent = trade.recordedTrigger
      ? `Recorded trigger: ${trade.recordedTrigger}`
      : "Recorded trigger: no exact trigger snapshot was saved with this older broker fill.";
    infoCard.appendChild(trigger);

    if (trade.entrySnapshot?.grade || Number.isFinite(trade.entrySnapshot?.score)) {
      const snapshot = document.createElement("div");
      snapshot.style.marginTop = "4px";
      snapshot.style.fontSize = "10px";
      snapshot.style.color = "#93c5fd";
      const grade = trade.entrySnapshot?.grade
        ? `Grade ${trade.entrySnapshot.grade}`
        : "Decision snapshot";
      const score = Number.isFinite(trade.entrySnapshot?.score)
        ? ` ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· Score ${Math.round(Number(trade.entrySnapshot?.score))}/100`
        : "";
      snapshot.textContent = `${grade}${score}`;
      infoCard.appendChild(snapshot);
    }

    if ((trade.coachContext ?? []).length > 0) {
      const coach = document.createElement("div");
      coach.style.marginTop = "6px";
      coach.style.paddingTop = "5px";
      coach.style.borderTop = "1px solid rgba(148,163,184,.18)";
      coach.style.fontSize = "9px";
      coach.style.lineHeight = "1.35";
      coach.style.color = "#94a3b8";
      coach.textContent = `Coach entry context: ${(trade.coachContext ?? []).join(" ")}`;
      infoCard.appendChild(coach);
    }

    this.historicalTradeOverlayLayer.appendChild(infoCard);

    const exit = locateTradeTime(trade.exitTimestamp);
    if (
      exit &&
      Number.isFinite(trade.exitPrice) &&
      Number(trade.exitPrice) > 0
    ) {
      const exitY =
        this.series.candles.priceToCoordinate(Number(trade.exitPrice));
      if (exitY != null) {
        makeBadge(
          `ACTUAL EXIT ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· ${exit.timeLabel} ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· ${formatTradeOverlayPrice(Number(trade.exitPrice))}`,
          exit.x,
          Number(exitY),
          "exit",
        );
      }
    }
  }

  private getVisibleAutoscaleBars(): CleanBar[] {
    const range = this.chart.timeScale().getVisibleLogicalRange();
    if (!range || !this.bars.length) {
      return this.bars.slice(-120);
    }

    // Lightweight Charts logical indexes correspond to the chronological
    // candle array. Include partially visible candles at either edge.
    const first = Math.max(0, Math.floor(range.from));
    const last = Math.min(this.bars.length - 1, Math.ceil(range.to));
    return last >= first ? this.bars.slice(first, last + 1) : [];
  }

  private getSelectedAnalysisPriceRange(): {
    minValue: number;
    maxValue: number;
  } | null {
    const id = this.analysisStore.getSelectedId();
    if (!id) return null;
    const selected = this.analysisStore.getAll().find((item) => item.id === id);
    if (!selected) return null;

    const prices: number[] = [];
    for (const line of selected.lines) {
      const price = Number(line.price);
      if (Number.isFinite(price) && price > 0) prices.push(price);
    }
    if (selected.zone) {
      for (const price of [selected.zone.low, selected.zone.high]) {
        if (Number.isFinite(price) && price > 0) prices.push(price);
      }
    }
    return prices.length
      ? { minValue: Math.min(...prices), maxValue: Math.max(...prices) }
      : null;
  }

  private buildAutoScalePriceRange(
    baseRange: { minValue: number; maxValue: number } | null,
  ): { minValue: number; maxValue: number } | null {
    return this.autoScaleManager.buildPriceScaleRange({
      baseRange,
      bars: this.getVisibleAutoscaleBars(),
      // In ordinary Price mode prioritize visible candles and the selected
      // level, not every historic analysis object far off-screen.
      analysisRange: this.getSelectedAnalysisPriceRange(),
    });
  }

  private refreshFxAutoScaleIfNeeded(force = false): void {
    const range = this.analysisStore.getAutoScalePriceRange(
      this.fxAnalysisSettings,
    );
    const selectedId = this.analysisStore.getSelectedId() ?? "none";
    const nextKey = range
      ? `${range.minValue}:${range.maxValue}:${selectedId}`
      : `none:${selectedId}`;

    if (!force && nextKey === this.fxAutoScaleRangeKey) return;

    this.fxAutoScaleRangeKey = nextKey;
    this.chart.priceScale("right").applyOptions({ autoScale: true });
  }

  fitFxAnalysisLevels(): void {
    // Re-applying the candle data forces Lightweight Charts to ask the
    // autoscale provider for the latest candle + FX analysis range.
    const candleBars = this.buildCandleSeriesData();

    this.series.candles.setData(candleBars);
    this.chart.timeScale().fitContent();
    this.renderFxAnalysis();
  }

  public getState(): ChartState {
    const lastBar =
      this.bars.length > 0
        ? this.bars[this.bars.length - 1]
        : undefined;

    const recentVolumeBars = this.bars.slice(-20);
    const avgVolume =
      recentVolumeBars.length > 0
        ? recentVolumeBars.reduce((sum, bar) => sum + bar.volume, 0) /
          recentVolumeBars.length
        : undefined;

    const ema9 = this.currentEma9Value ?? getCurrentEMA(this.bars, 9);
    const ema20 = this.currentEma20Value ?? getCurrentEMA(this.bars, 20);
    const ema50 = getCurrentEMA(this.bars, 50);
    const ema200 = getCurrentEMA(this.bars, 200);
    const vwap = this.currentVwapValue ?? getCurrentVWAP(this.bars);
    const atr = getCurrentATR(this.bars);
    const { structure, canonicalStructure, compression, momentum } = this.getDerivedStateAnalysis();


    return {
      symbol: this.symbol,
      timeframe: this.timeframe,
      bars: this.bars,
      lastBar,
      price: lastBar?.close,
      studies: { ema: {}, vwap: {}, atr: {} },
      ema: {
        ema9,
        ema20,
        ema50,
        ema200,
        bullish: ema9 != null && ema20 != null ? ema9 > ema20 : undefined,
      },
      vwap: {
        value: vwap,
        above: lastBar && vwap != null ? lastBar.close > vwap : undefined,
        slope: "flat",
        distance: lastBar && vwap != null ? lastBar.close - vwap : undefined,
        reclaimed: undefined,
      },
      atr: {
        value: atr,
        expanding: undefined,
      },
      volume: {
        current: lastBar?.volume,
        average: avgVolume,
        relative: lastBar && avgVolume ? lastBar.volume / avgVolume : undefined,
      },
      canonicalStructure,
      classifiedLiquidity:this.getClassifiedLiquidity(canonicalStructure),
      structure: {
        trend: structure.trend,
        bos: structure.bos,
        choch: structure.choch,
        higherHighs: structure.higherHighs,
        higherLows: structure.higherLows,
        lowerHighs: structure.lowerHighs,
        lowerLows: structure.lowerLows,
        swingHigh: structure.swingHigh,
        swingLow: structure.swingLow,
        lastSwingHigh: structure.lastSwingHigh,
        lastSwingLow: structure.lastSwingLow,
        bullishCount: structure.bullishCount,
        bearishCount: structure.bearishCount,
        strength: structure.strength,
      },
      compression: {
  	score: compression.score,
  	breaking: compression.breaking,
	},
	momentum: {
    score: momentum.score,
    direction: momentum.direction,
    status: momentum.status,

    emaMomentum: momentum.emaMomentum,
    vwapMomentum: momentum.vwapMomentum,
    candleMomentum: momentum.candleMomentum,
    volumeMomentum: momentum.volumeMomentum,
    atrMomentum: momentum.atrMomentum,

    increasing: momentum.increasing,
    fading: momentum.fading,
},
    };
  }

  private renderFxAnalysis(): void {
    const results = this.analysisStore.getAll();

    if (!results.length) {
      this.analysisRenderer.clear();
      return;
    }

    const firstBar = this.bars[0];
    const lastBar = this.bars[this.bars.length - 1];
    const fallback = results[results.length - 1]?.anchorTime ?? null;

    this.analysisRenderer.setVisibleRange(
      firstBar ? firstBar.time : fallback,
      lastBar ? lastBar.time : fallback,
    );
    this.analysisRenderer.renderAll(
      results,
      this.fxAnalysisSettings,
      this.analysisStore.getSelectedId(),
    );
  }

  private synchronizeFxAnalysisMarketObjects(): void {
    const symbol = String(this.symbol ?? "SPY").trim().toUpperCase();
    const timeframe = String(this.timeframe ?? "5m").trim();
    const demandResults = this.analysisStore
      .getSaved()
      .filter((result) => result.tool === "demandZone" && result.zone);
    const activeIds = new Set(
      demandResults.map((result) => `market_object_analysis_${result.id}`),
    );

    const existingObjects = marketObjectRegistry.find({
      symbol,
      timeframe,
      source: "engine",
      type: "demandZone",
    });

    for (const object of existingObjects) {
      if (
        object.metadata?.synchronizedFromFxAnalysis === true &&
        !activeIds.has(object.id)
      ) {
        marketObjectRegistry.remove(object.id);
      }
    }

    for (const result of demandResults) {
      const zone = result.zone;
      if (!zone) continue;

      const id = `market_object_analysis_${result.id}`;
      const existing = marketObjectRegistry.get(id);
      const timestamp = Date.now();
      const object: MarketObject = {
        id,
        type: "demandZone",
        source: "engine",
        bias: "bullish",
        symbol,
        timeframe,
        status: existing?.status ?? "registered",
        lifecycleStage: existing?.lifecycleStage ?? "fresh",
        active: true,
        geometry: {
          kind: "zone",
          zone: {
            low: Math.min(zone.low, zone.high),
            high: Math.max(zone.low, zone.high),
            startTime: result.anchorTime,
            extendRight: zone.extendRight ?? true,
          },
        },
        scoring: existing?.scoring ?? {
          quality: 50,
          health: 100,
          confidence: 50,
          confidenceBand: "moderate",
          priority: "normal",
        },
        awareness: existing?.awareness ?? {
          enabled: true,
          mode: "percent",
          threshold: 0.25,
        },
        memory: existing?.memory ?? {
          touchCount: 0,
          rejectionCount: 0,
          successfulRetestCount: 0,
          failedRetestCount: 0,
          interactions: [],
        },
        relationshipIds: existing?.relationshipIds ?? [],
        evidence: existing?.evidence ?? [],
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
        createdTime: existing?.createdTime ?? result.anchorTime,
        updatedTime: result.anchorTime,
        presentation: {
          label: zone.title || "Demand Zone",
          color: zone.borderColor,
          fillColor: zone.fillColor,
          lineWidth: 2,
          visible: true,
          showLabel: true,
        },
        metadata: {
          ...(existing?.metadata ?? {}),
          analysisResultId: result.id,
          analysisZoneId: zone.id,
          synchronizedFromFxAnalysis: true,
        },
      };

      marketObjectRegistry.upsert(object);
    }
  }



  selectFxAnalysisAtPoint(point: ChartPointerPoint): boolean {
    const hit = this.analysisStore.hitTestAt({
      time: point.time,
      price: point.rawPrice ?? point.price,
    });

    this.analysisStore.select(hit?.resultId ?? null);
    this.renderFxAnalysis();
    this.refreshFxAutoScaleIfNeeded(true);

    return hit != null;
  }

  clearFxAnalysisSelection(): void {
    if (!this.analysisStore.getSelectedId()) return;

    this.analysisStore.select(null);
    this.renderFxAnalysis();
  }

  removeSelectedFxAnalysis(): boolean {
    const removed = this.analysisStore.removeSelected();
    if (!removed) return false;

    this.renderFxAnalysis();
    return true;
  }

  runFxAnalysisTool(tool: FxAnalysisToolId, bar: CleanBar | null): void {
    if (!bar || tool === "none") return;

    const result = buildFxAnalysisResult(tool, bar, this.bars, this.fxAnalysisSettings);
    if (!result) return;

    // Demand zones are chart objects, not temporary previews. Always persist
    // them so the AnalysisStore can send them to the shared backend even when
    // an older browser has saveWithSymbol disabled in local preferences.
    const saved =
      tool === "demandZone" ||
      this.fxAnalysisSettings[tool]?.saveWithSymbol === true;

    // The new FX level may be outside the candle-only price range. Force one
    // lightweight price-scale calculation so the selected level is visible
    // immediately without changing the horizontal time range.
    this.forceNextFxAutoScale = true;
    this.analysisStore.addResult(result, saved);
    this.renderFxAnalysis();
  }

  setFxAnalysisSettings(settings: FxAnalysisSettings): void {
    this.fxAnalysisSettings = settings;
    this.renderFxAnalysis();
    this.refreshFxAutoScaleIfNeeded();
  }

  clearFxAnalysis(): void {
    this.analysisStore.clear();
    this.analysisRenderer.clear();
  }

  destroy(): void {
    this.newsToggle?.remove();
    this.newsToggle = null;
    this.container.removeEventListener("pointerup", this.handleMobilePointerUp);
    this.container.removeEventListener("pointerdown", this.handleMobilePricePanPointerDown);
    this.container.removeEventListener("pointermove", this.handleMobilePricePanPointerMove);
    this.container.removeEventListener("pointerup", this.handleMobilePricePanPointerUp);
    this.container.removeEventListener("pointercancel", this.handleMobilePricePanPointerUp);
    this.mobileResetButton?.remove();
    this.mobileResetButton = null;
    this.mobileGestureHint?.remove();
    this.mobileGestureHint = null;

    this.chart.timeScale().unsubscribeVisibleLogicalRangeChange(this.handleVisibleRangeChange);
    this.chart.unsubscribeCrosshairMove(this.handleCrosshairMove);
    this.interactionManager.destroy();
    this.crosshairListeners.clear();
    this.analysisRenderer.clear();
    this.unsubscribeAnalysisStore?.();
    this.unsubscribeAnalysisStore = null;
    this.analysisStore.destroy();
    this.unsubscribePositionOverlay?.();
    this.unsubscribePositionOverlay = null;
    this.positionOverlayRenderer.destroy();
    this.positionOverlayEngine.destroy();

    if (this.liveStudyRenderTimer != null) {
      window.clearTimeout(this.liveStudyRenderTimer);
      this.liveStudyRenderTimer = null;
    }

    this.studyRenderer.destroy();
    this.clearSessionBands();
    this.setVwap3SetupOverlay(null);
    this.vwap3ExpansionOverlay.replaceChildren();
    this.historicalTradeOverlay = null;
    this.historicalTradeOverlayLayer.replaceChildren();

    if (this.historicalTradeOverlayRenderFrame != null) {
      window.cancelAnimationFrame(this.historicalTradeOverlayRenderFrame);
      this.historicalTradeOverlayRenderFrame = null;
    }

    if (this.vwap3OverlayRenderFrame != null) {
      window.cancelAnimationFrame(this.vwap3OverlayRenderFrame);
      this.vwap3OverlayRenderFrame = null;
    }

    if (this.sessionRenderFrame != null) {
      window.cancelAnimationFrame(this.sessionRenderFrame);
      this.sessionRenderFrame = null;
    }

    this.sessionOverlay.remove();
    this.vwap3ExpansionOverlay.remove();
    this.historicalTradeOverlayLayer.remove();
    this.bars = [];
    this.chart.remove();
  }
}
