import type { ClassifiedLiquidityAnalysis } from "../analysis/LiquiditySweepEngine";
// src/chart/StudyTypes.ts

import type { LineData, Time } from "lightweight-charts";
import type { CleanBar } from "../ChartTypes";
import type { buildCanonicalStructureSnapshot } from "./StructureStudy";
import type { ChartSettings } from "../ChartSettingsTypes";
import type { AutomaticDemandZone } from "../DemandZoneEngine";

export type StudyMarkerDirection = "up" | "down";

export type StudyMarkerPoint = {
  time: Time;
  price: number;
  label: string;
  color: string;
  direction: StudyMarkerDirection;
  dotSize?: number;
};

export type StudyRenderContext = { experimentalLiquidityProvider?:typeof import("../analysis/LiquiditySweepEngine").buildChartLiquidityBlocks;
  historicalBattleZones?:readonly import("./BattleZonesStudy").HistoricalBattleZone[];
  historicalRanges?:readonly import("./HistoricalRangeStudy").HistoricalRange[];
  classifiedLiquidity?:ClassifiedLiquidityAnalysis|null;
  premarketTimeframe?:string;
  premarketLevels?:import("../analysis/LiquiditySweepEngine").ExternalLiquidityLevel[];
  canonicalStructure?: ReturnType<typeof buildCanonicalStructureSnapshot>;
  bars: CleanBar[];
  settings: ChartSettings;
};

export type StudyRendererSeries = {
  priceToCoordinate(price: number): number | null;
};

export type StudyLineSeries = {
  setData(data: LineData<Time>[]): void;
};

export type StudyRenderResult = {
  atrExpansionMarkers: StudyMarkerPoint[];
  demandZones: AutomaticDemandZone[];
};
