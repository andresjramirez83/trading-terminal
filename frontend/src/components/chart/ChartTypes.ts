// src/chart/ChartTypes.ts

import type {
  IChartApi,
  ISeriesApi,
  Time,
  UTCTimestamp,
} from "lightweight-charts";

import type { Candle } from "../../types/market";

export type LiveStatus = "connecting" | "live" | "connected" | "disconnected" | "error";

export type CleanBar = {
  time: Time;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export interface CrosshairInfo {
  time: Time | null;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
  range: number | null;
}

export interface StudyVisibility {
  reversalProjection?: boolean;
  adaptiveMirror?: boolean;
  vwap: boolean;
  ema9: boolean;
  ema20: boolean;
  ema50: boolean;
  volume: boolean;
  pocStdDev: boolean;
  vwap3Expansion: boolean;
  bullishFvg: boolean;
  bearishFvg: boolean;

  /**
   * Controls only the automatic HH/HL/LH/LL study.
   * Manual market-structure drawings remain independent.
   */
  marketStructure: boolean;
  patterns?: boolean;

  /** Automatic structure + FVG confirmed bullish demand zones. */
  demandZones: boolean;

  /** High-confidence confirmed HH/LL swing failure patterns. */
  swingFailurePatterns: boolean;
  liquiditySweeps: boolean;
  liquidityTargets: boolean;
  liquidityBlocks: boolean;
  historicalRange?: boolean;
  battleZones?: boolean;
  flankDefense?: boolean;
  battleFlags?: boolean;
  liquidityTrapSetup: boolean;
}

export type ChartSeriesBundle = {
  candles: ISeriesApi<"Candlestick">;
  volume: ISeriesApi<"Histogram">;
  vwap: ISeriesApi<"Line">;
  ema9: ISeriesApi<"Line">;
  ema20: ISeriesApi<"Line">;
  ema50: ISeriesApi<"Line">;
  poc: ISeriesApi<"Line">;
  pocUpper1: ISeriesApi<"Line">;
  pocLower1: ISeriesApi<"Line">;
  pocUpper2: ISeriesApi<"Line">;
  pocLower2: ISeriesApi<"Line">;
  pocUpper3: ISeriesApi<"Line">;
  pocLower3: ISeriesApi<"Line">;
};

export type PriceLineKind =
  | "entry"
  | "stop"
  | "target"
  | "projection"
  | "manual";

export interface PriceLineModel {
  id: string;
  kind: PriceLineKind;
  price: number;
  color: string;
  title?: string;
  visible: boolean;
}

export interface TrendlinePoint {
  time: UTCTimestamp;
  price: number;
}

export interface TrendlineModel {
  id: string;
  start: TrendlinePoint;
  end: TrendlinePoint;
  selected: boolean;
  color: string;
  width: number;
  extendLeft: boolean;
  extendRight: boolean;
}

export interface RectangleModel {
  id: string;
  startTime: UTCTimestamp;
  endTime: UTCTimestamp;
  top: number;
  bottom: number;
  color: string;
  fill: string;
  visible: boolean;
}

export interface DemandZone extends RectangleModel {
  candleTime: UTCTimestamp;
}

export interface ProjectionModel {
  id: string;
  fromTime: UTCTimestamp;
  toTime: UTCTimestamp;
  price: number;
  label: string;
}

export interface OverlayState {
  demandZones: DemandZone[];
  supplyZones: RectangleModel[];
  projections: ProjectionModel[];
  trendlines: TrendlineModel[];
  priceLines: PriceLineModel[];
}

export interface HoverState {
  candle: Candle | null;
  time: Time | null;
  x: number;
  y: number;
}

export interface LiveBarState {
  current: Candle | null;
  previous: Candle | null;
}

export interface ChartContext {
  chart: IChartApi;
  candleSeries: ISeriesApi<"Candlestick">;
}

export interface Engine {
  attach(ctx: ChartContext): void;
  detach(): void;
  render(): void;
}
