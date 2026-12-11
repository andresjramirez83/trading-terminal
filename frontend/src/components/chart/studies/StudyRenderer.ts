import {detectFlankDefenses,type FlankBattle} from "./FlankDefenseStudy";
import { detectBattleZones, type BattleZone } from "./BattleZonesStudy";
import { detectBattleOwnershipFlags, type BattleFlag } from "./BattleFlagsStudy";
const BATTLE_FLAG_USA = new URL("./battle-flag-usa.png", import.meta.url).href;
const BATTLE_FLAG_JAPAN = new URL("./battle-flag-japan.png", import.meta.url).href;
import { detectRoundedPatterns, type RoundedPattern, selectChronologicalPatternLocks, type PatternLockCandidate } from "./ConsolidationStudy";
import { detectStructuralPatterns, patternBoundaryAt, type StructuralPattern, detectReversalPatterns, reversalNecklineAt, type ReversalPattern } from "./ConsolidationStudy";
// src/components/chart/studies/StudyRenderer.ts

import type { IChartApi, Time } from "lightweight-charts";

import type { CleanBar } from "../ChartTypes";

function campaignDisplayTime(value:unknown):number {
  const t=Number(value);
  return t>1e12?Math.floor(t/1000):t;
}
function findOriginalMoveDisplayStart(bars:readonly CleanBar[]):number|null {
  let origin:{time:number;low:number}|null=null;
  const queue:{time:number;low:number}[]=[];
  let head=0;
  for(const b of bars){
    const time=campaignDisplayTime(b.time);
    if(!Number.isFinite(time)||!(b.volume>0)||!(b.low>0))continue;
    if(origin){
      if(b.close>=origin.low)continue;
      origin=null;queue.length=0;head=0;
    }
    while(head<queue.length&&time-queue[head].time>86400)head++;
    while(queue.length>head&&queue[queue.length-1].low>=b.low)queue.pop();
    queue.push({time,low:b.low});
    const base=queue[head];
    if(b.close>=base.low*1.5){origin=base;queue.length=0;head=0;}
  }
  return origin?.time??null;
}
import type {
  StudyMarkerPoint,
  StudyRendererSeries,
  StudyRenderContext,
  StudyRenderResult,
} from "./StudyTypes";
import {
  buildStructureStudyLines,
  buildCanonicalStructureSnapshot,
  type StructureStudyLine,
} from "./StructureStudy";
import { analyzeLiquidity, canonicalLiquidityStructure, summarizeClassifiedLiquidity, buildDynamicLiquidityTargets, buildSessionLiquidityLevels, type ClassifiedLiquidityAnalysis, type LiquidityEvent } from "../analysis/LiquiditySweepEngine";

import {
  buildSmartSwingFailures,
  type SwingFailurePattern,
} from "../analysis/SwingFailureEngine";
import {
  buildAutomaticDemandZones,
  type AutomaticDemandZone,
} from "../DemandZoneEngine";


type FairValueGapDirection = "bullish" | "bearish";

type FairValueGap = {
  direction: FairValueGapDirection;
  startTime: Time;
  top: number;
  bottom: number;
};

function buildFairValueGaps(
  bars: CleanBar[],
  direction: FairValueGapDirection,
  maxGaps = 32,
): FairValueGap[] {
  if (bars.length < 3) return [];

  const gaps: FairValueGap[] = [];

  for (let index = 2; index < bars.length; index += 1) {
    const first = bars[index - 2];
    const displacement = bars[index - 1];
    const third = bars[index];

    const bullish = third.low > first.high;
    const bearish = third.high < first.low;
    if (direction === "bullish" ? !bullish : !bearish) continue;

    const bottom = direction === "bullish" ? first.high : third.high;
    const top = direction === "bullish" ? third.low : first.low;
    if (!Number.isFinite(bottom) || !Number.isFinite(top) || top <= bottom) {
      continue;
    }

    // An FVG is valid only while price has never returned to its price range.
    // Any wick/body overlap with the zone after the confirming third candle is
    // a retest, so the gap is removed completely from the chart. Boundary
    // touches count as retests as well.
    let retested = false;
    for (let futureIndex = index + 1; futureIndex < bars.length; futureIndex += 1) {
      const future = bars[futureIndex];
      const touchesGap =
        direction === "bullish"
          ? future.low <= top
          : future.high >= bottom;
      if (touchesGap) {
        retested = true;
        break;
      }
    }
    if (retested) continue;

    gaps.push({
      direction,
      // Start at the imbalance/displacement candle so the box visually begins
      // where the FVG was created, while the third candle confirms it.
      startTime: displacement.time,
      top,
      bottom,
    });
  }

  return gaps.slice(-maxGaps);
}

function createFvgElement(
  gap: FairValueGap,
  left: number,
  right: number,
  topY: number,
  bottomY: number,
): HTMLDivElement {
  const bullish = gap.direction === "bullish";
  const element = document.createElement("div");
  const width = Math.max(4, right - left);
  const height = Math.max(2, bottomY - topY);
  const border = bullish ? "#22c55e" : "#ef4444";
  const fill = bullish
    ? "rgba(34, 197, 94, 0.11)"
    : "rgba(239, 68, 68, 0.10)";

  element.title = `${bullish ? "Bullish" : "Bearish"} FVG ${gap.bottom.toFixed(4)} - ${gap.top.toFixed(4)} | untested`;
  element.style.position = "absolute";
  element.style.left = `${left}px`;
  element.style.top = `${topY}px`;
  element.style.width = `${width}px`;
  element.style.height = `${height}px`;
  element.style.boxSizing = "border-box";
  element.style.background = fill;
  element.style.borderTop = `1px solid ${border}`;
  element.style.borderBottom = `1px solid ${border}`;
  element.style.pointerEvents = "none";

  const badge = document.createElement("span");
  badge.textContent = bullish ? "B FVG" : "S FVG";
  badge.style.position = "absolute";
  badge.style.left = "3px";
  badge.style.top = "1px";
  badge.style.padding = "0 3px";
  badge.style.borderRadius = "3px";
  badge.style.background = "rgba(2, 6, 23, 0.82)";
  badge.style.color = border;
  badge.style.fontSize = "8px";
  badge.style.fontWeight = "900";
  badge.style.lineHeight = "12px";
  badge.style.whiteSpace = "nowrap";
  element.appendChild(badge);

  return element;
}

function average(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function computeRollingAtrValues(bars: CleanBar[], period = 14): number[] {
  const atrValues = new Array<number>(bars.length).fill(0);
  if (bars.length < 2) return atrValues;

  const trueRanges = new Array<number>(bars.length).fill(0);

  for (let index = 1; index < bars.length; index += 1) {
    const bar = bars[index];
    const previousClose = bars[index - 1]?.close ?? bar.close;

    trueRanges[index] = Math.max(
      bar.high - bar.low,
      Math.abs(bar.high - previousClose),
      Math.abs(bar.low - previousClose),
    );
  }

  for (let index = 1; index < bars.length; index += 1) {
    const start = Math.max(1, index - period + 1);
    const slice = trueRanges
      .slice(start, index + 1)
      .filter((value) => value > 0);

    atrValues[index] = average(slice);
  }

  return atrValues;
}

function isSignificantExpansionCandle(
  bar: CleanBar,
  atr: number,
  multiplier = 1.5,
): boolean {
  if (!Number.isFinite(atr) || atr <= 0) return false;

  const fullWickRange = bar.high - bar.low;
  return fullWickRange >= atr * multiplier;
}

function getExpansionDotSize(bar: CleanBar, atr: number): number {
  if (!Number.isFinite(atr) || atr <= 0) return 9;

  const range = Math.max(bar.high - bar.low, 0);
  const rangeToAtr = range / atr;

  return Math.round(clampNumber(7 + rangeToAtr * 2.4, 9, 16));
}

function buildAtrExpansionMarkers(
  bars: CleanBar[],
  length: number,
  multiplier: number,
  color: string,
): StudyMarkerPoint[] {
  const atrValues = computeRollingAtrValues(bars, length);
  const markers: StudyMarkerPoint[] = [];

  for (let index = 1; index < bars.length; index += 1) {
    const bar = bars[index];
    const atr = atrValues[index];

    if (!isSignificantExpansionCandle(bar, atr, multiplier)) continue;

    const midBodyPrice = (bar.open + bar.close) / 2;

    markers.push({
      time: bar.time,
      price: Number.isFinite(midBodyPrice) ? midBodyPrice : bar.close,
      label: `ATR Expansion ${(
        (bar.high - bar.low) /
        Math.max(atr, 0.000001)
      ).toFixed(2)}x`,
      color,
      direction: bar.close >= bar.open ? "up" : "down",
      dotSize: getExpansionDotSize(bar, atr),
    });
  }

  return markers.slice(-120);
}

function createMarkerElement(marker: StudyMarkerPoint): HTMLDivElement {
  const dotSize = marker.dotSize ?? 9;
  const element = document.createElement("div");

  element.title = marker.label;
  element.style.position = "absolute";
  element.style.left = "0";
  element.style.top = "0";
  element.style.width = `${dotSize}px`;
  element.style.height = `${dotSize}px`;
  element.style.borderRadius = "9999px";
  element.style.background = marker.color;
  element.style.border = "1px solid rgba(15, 23, 42, 0.85)";
  element.style.boxShadow =
    "0 0 0 1px rgba(255,255,255,0.18), 0 0 8px rgba(250,204,21,0.45)";
  element.style.pointerEvents = "none";
  element.style.transform = "translate(-50%, -50%)";

  return element;
}

function createStructureLineElement(
  line: StructureStudyLine,
  left: number,
  right: number,
  y: number,
): HTMLDivElement {
  const element = document.createElement("div");
  const emphasized = line.layer !== "internal" && !line.pending && !line.label.endsWith(" Break");
  const choch = line.label.endsWith("CHoCH");
  const paired = line.label === "HL" || line.label === "LH";
  const weight = emphasized ? Math.max(choch ? 4 : 3,line.lineWidth) : line.lineWidth;
  const width = Math.max(paired || choch || line.label.endsWith("BOS") ? 1 : 12,right-left);

  element.title = `${line.label} ${line.price}`;
  element.style.position = "absolute";
  element.style.left = `${left}px`;
  element.style.top = `${y}px`;
  element.style.width = `${width}px`;
  element.style.height = "0";
  element.style.borderTop = `${weight}px ${
    line.lineStyle === "dashed" ? "dashed" : "solid"
  } ${line.color}`;
  element.style.pointerEvents = "none";
  element.style.transform = "translateY(-50%)";

  if (line.label.endsWith("CHoCH")) {
    const shortChoch = right-left < 20;
    element.style.opacity = "1";
    element.style.zIndex = "4";
    if (shortChoch) {
      const extendedWidth = Math.max(32,right-left+16);
      const extendedLeft = left-(extendedWidth-(right-left))/2;
      element.style.left = extendedLeft+"px";
      element.style.width = extendedWidth+"px";
      element.style.height = "0px";
      element.style.borderTop = "4px solid " + line.color;
      element.style.filter = "drop-shadow(0 0 3px " + line.color + ")";
      const marker = document.createElement("div");
      Object.assign(marker.style,{
        position:"absolute",
        right:"-3px",
        top:"-5px",
        width:"6px",
        height:"6px",
        borderRadius:"50%",
        background:line.color,
        pointerEvents:"none"
      });
      element.appendChild(marker);
    }
  }

  if (line.label.endsWith("CHoCH")) {
    element.style.boxShadow = "0 0 0 1px rgba(255,255,255,0.95)";
    element.style.filter = "none";
  }

  if (emphasized) {
    element.style.filter = "drop-shadow(0 0 1px rgba(255,255,255,0.85)) drop-shadow(0 0 3px " + line.color + ")";
    element.style.opacity = "1";
  }
  return element;
}

function createStructureLabelElement(
  line: StructureStudyLine,
  x: number,
  y: number,
): HTMLDivElement {
  const element = document.createElement("div");
  const isHigh = line.side === "high";

  element.title = `${line.label} ${line.price}`;
  element.textContent = line.label;
  element.style.position = "absolute";
  element.style.left = `${x}px`;
  element.style.top = `${y}px`;
  element.style.padding = "1px 4px";
  element.style.borderRadius = "4px";
  element.style.background = line.pending
    ? "rgba(113, 63, 18, 0.92)"
    : "rgba(2, 6, 23, 0.92)";
  element.style.border = `1px solid ${line.color}`;
  element.style.color = line.color;
  element.style.fontSize = line.layer === "internal" ? "8px" : "9px";
  element.style.fontWeight = line.layer === "internal" ? "600" : "900";
  element.style.opacity = line.layer === "internal" ? "0.75" : line.pending ? "0.9" : "1";
  element.style.lineHeight = "14px";
  element.style.whiteSpace = "nowrap";
  element.style.pointerEvents = "none";
  element.style.transform = isHigh
    ? "translate(-50%, calc(-100% - 5px))"
    : "translate(-50%, 5px)";

  return element;
}

function createLiquiditySweepLabelElement(
  event: LiquidityEvent,
  x: number,
  y: number,
): HTMLDivElement {
  const element = document.createElement("div");
  const isBuySide = event.side === "buy-side";
  const color = isBuySide ? "#f97316" : "#22c55e";

  element.title = `${isBuySide ? "Buy-side" : "Sell-side"} liquidity sweep at ${event.price.toFixed(2)}`;
  element.textContent = "LS";
  element.style.position = "absolute";
  element.style.left = `${x}px`;
  element.style.top = `${y}px`;
  element.style.padding = "1px 4px";
  element.style.borderRadius = "4px";
  element.style.background = "rgba(2, 6, 23, 0.94)";
  element.style.border = `1px solid ${color}`;
  element.style.color = color;
  element.style.fontSize = "9px";
  element.style.fontWeight = "900";
  element.style.lineHeight = "14px";
  element.style.whiteSpace = "nowrap";
  element.style.pointerEvents = "none";
  element.style.transform = isBuySide
    ? "translate(-50%, calc(-100% - 7px))"
    : "translate(-50%, 7px)";

  return element;
}

function formatSfpPrice(price: number): string {
  if (Math.abs(price) < 1) return price.toFixed(4);
  if (Math.abs(price) < 10) return price.toFixed(3);
  return price.toFixed(2);
}

function createSwingFailureLabelElement(
  pattern: SwingFailurePattern,
  x: number,
  y: number,
): HTMLDivElement {
  const element = document.createElement("div");
  const bullish = pattern.direction === "bullish";
  const color = bullish ? "#22c55e" : "#fb7185";

  element.title = [
    `${bullish ? "Bullish" : "Bearish"} Swing Failure Pattern`,
    `${pattern.levelType} ${formatSfpPrice(pattern.levelPrice)} | ${pattern.anchorSource === "structure" ? "confirmed structure" : "internal liquidity"}`,
    `${pattern.grade} / ${pattern.confidence}% confidence`,
    `structure ${pattern.structureConfidence}%`,
    `wick ${(pattern.wickFraction * 100).toFixed(0)}%`,
    `penetration ${pattern.penetrationAtr.toFixed(2)} ATR`,
    `reclaim ${pattern.reclaimAtr.toFixed(2)} ATR`,
    `volume ${pattern.volumeRatio.toFixed(2)}x`,
    "three-candle swing raided + same-candle close back inside",
  ].join(" | ");
  element.textContent = `SFP ${pattern.grade}`;
  element.style.position = "absolute";
  element.style.left = `${x}px`;
  element.style.top = `${y}px`;
  element.style.padding = "1px 4px";
  element.style.borderRadius = "4px";
  element.style.background = "rgba(2, 6, 23, 0.96)";
  element.style.border = `1px solid ${color}`;
  element.style.boxShadow = `0 0 0 1px rgba(2, 6, 23, 0.55)`;
  element.style.color = color;
  element.style.fontSize = "9px";
  element.style.fontWeight = "900";
  element.style.lineHeight = "14px";
  element.style.whiteSpace = "nowrap";
  element.style.pointerEvents = "none";
  element.style.transform = bullish
    ? "translate(-50%, 7px)"
    : "translate(-50%, calc(-100% - 7px))";

  return element;
}

function createDemandZoneElement(
  zone: AutomaticDemandZone,
  left: number,
  right: number,
  topY: number,
  bottomY: number,
): HTMLDivElement {
  const element = document.createElement("div");
  const continuation = zone.setup === "continuation";
  const invalidated =
    !zone.active || zone.status === "invalidated";
  /**
   * Keep historical zones visibly shaded after invalidation. The dashed
   * border and DZÃ— label show that the zone failed, while the original demand
   * color preserves where the setup existed.
   */
  // Keep automatic demand zones visually distinct from bullish FVGs.
  // Bullish FVGs use green; demand zones use light-blue/cyan shades.
  const border = continuation ? "#38bdf8" : "#7dd3fc";
  const fill = continuation
    ? invalidated
      ? "rgba(56, 189, 248, 0.10)"
      : "rgba(56, 189, 248, 0.17)"
    : invalidated
      ? "rgba(125, 211, 252, 0.09)"
      : "rgba(125, 211, 252, 0.14)";
  const width = Math.max(8, right - left);
  const height = Math.max(2, bottomY - topY);
  const label = invalidated
    ? continuation
      ? "DZÃ—"
      : "R-DZÃ—"
    : continuation
      ? "DZ"
      : "R-DZ";

  element.title = [
    continuation ? "Continuation demand zone" : "Reversal demand zone",
    `${zone.bottom.toFixed(2)} - ${zone.top.toFixed(2)}`,
    `FVG + close above ${zone.previousHigh.toFixed(2)}`,
    zone.status.replace(/-/g, " "),
  ].join(" | ");
  element.style.position = "absolute";
  element.style.left = `${left}px`;
  element.style.top = `${topY}px`;
  element.style.width = `${width}px`;
  element.style.height = `${height}px`;
  element.style.boxSizing = "border-box";
  element.style.background = fill;
  const borderStyle = invalidated ? "dashed" : "solid";
  element.style.borderTop = `1px ${borderStyle} ${border}`;
  element.style.borderBottom = `1px ${borderStyle} ${border}`;
  element.style.opacity = "1";
  element.style.pointerEvents = "none";

  const badge = document.createElement("span");
  badge.textContent = label;
  badge.style.position = "absolute";
  badge.style.left = "3px";
  badge.style.top = "2px";
  badge.style.padding = "0 3px";
  badge.style.borderRadius = "3px";
  badge.style.background = "rgba(2, 6, 23, 0.88)";
  badge.style.color = border;
  badge.style.fontSize = "9px";
  badge.style.fontWeight = "900";
  badge.style.lineHeight = "13px";
  badge.style.whiteSpace = "nowrap";
  element.appendChild(badge);

  return element;
}

export class StudyRenderer {
  private readonly chart: IChartApi;
  private readonly series: StudyRendererSeries;
  private readonly overlay: HTMLDivElement;

  private renderFrame: number | null = null;
  private latestContext: StudyRenderContext | null = null;
  private structureLines: StructureStudyLine[] = [];
  private canonicalStructure: ReturnType<typeof buildCanonicalStructureSnapshot> | null = null;
  private reversalPatterns: ReversalPattern[] = [];
  private roundedPatterns: RoundedPattern[] = [];
  private patternDisplayMode: "auto"|"labels"|"all" = "auto";
  private patternOverrides = new Map<string,boolean>();
  private patternMenuKey: string|null = null;
  private showHistoricalPatterns = false;
  private liquiditySweepEvents: LiquidityEvent[] = [];
  private classifiedLiquidity: ClassifiedLiquidityAnalysis | null = null;
  private swingFailurePatterns: SwingFailurePattern[] = [];
  private demandZones: AutomaticDemandZone[] = [];
  private bullishFvgs: FairValueGap[] = [];
  private bearishFvgs: FairValueGap[] = [];
  private structureVisible = true;
  private patternsVisible = true;
  setPatternsVisible(visible:boolean):void {
    if(this.patternsVisible===visible)return;
    this.patternsVisible=visible;
    this.scheduleOverlayRender();
  }
  private swingFailureVisible = true;
  private liquiditySweepsVisible = true;
  private liquidityTargetsVisible = true;
  private liquidityBlocksVisible = true;
  private originalMoveDisplayStartTime:number|null=null;
  private battlefieldStudiesActive=false;
  private battlefieldContextActive=false;
  resetBattlefieldContext():void {
    this.battlefieldContextActive=false;
    this.battlefieldStudiesActive=false;
    this.originalMoveDisplayStartTime=null;
    this.battleFlags=[];
    this.flankBattles=[];
    this.battleZones=[];
    this.scheduleOverlayRender();
  }
  private battleFlagsVisible = false;
  private battleFlags: BattleFlag[] = [];
  setBattleFlagsVisible(visible:boolean):void {
    if(this.battleFlagsVisible===visible)return;
    this.battleFlagsVisible=visible;
    this.battleFlags=visible&&this.battlefieldStudiesActive&&this.latestContext&&this.canonicalStructure
      ?detectBattleOwnershipFlags(this.latestContext.bars,this.canonicalStructure,Boolean(this.latestContext.experimentalLiquidityProvider)):[];
    this.scheduleOverlayRender();
  }
  private flankDefenseVisible=false;
  private flankBattles:FlankBattle[]=[];
  setFlankDefenseVisible(visible:boolean):void {
    if(this.flankDefenseVisible===visible)return;
    this.flankDefenseVisible=visible;
    this.flankBattles=visible&&this.battlefieldContextActive&&this.latestContext&&this.canonicalStructure?detectFlankDefenses(this.latestContext.bars,this.canonicalStructure,Boolean(this.latestContext.experimentalLiquidityProvider),this.latestContext.experimentalLiquidityProvider):[];
    this.scheduleOverlayRender();
  }
  private historicalRangeVisible=false;
  setHistoricalRangeVisible(visible:boolean):void {if(this.historicalRangeVisible===visible)return;this.historicalRangeVisible=visible;this.scheduleOverlayRender();}
  resetHistoricalRangeContext():void {if(this.latestContext)this.latestContext={...this.latestContext,historicalRanges:[]};this.scheduleOverlayRender();}
  private battleZonesVisible = false;
  private battleZones: BattleZone[] = [];
  setBattleZonesVisible(visible:boolean):void {
    if(this.battleZonesVisible===visible)return;
    this.battleZonesVisible=visible;
    this.battleZones=visible&&this.battlefieldStudiesActive?detectBattleZones(this.latestContext?.bars??[]):[];
    this.scheduleOverlayRender();
  }
  private liquidityTrapSetupVisible = true;

  setLiquidityVisibility(sweeps:boolean,targets:boolean,trapSetup=true,blocks=true):void {
    this.liquiditySweepsVisible=sweeps;
    this.liquidityTargetsVisible=targets;
    this.liquidityTrapSetupVisible=trapSetup;
    this.liquidityBlocksVisible=blocks;
    this.scheduleOverlayRender();
  }
  private demandZonesVisible = true;
  private bullishFvgVisible = false;
  private bearishFvgVisible = false;

  private lastResult: StudyRenderResult = {
    atrExpansionMarkers: [],
    demandZones: [],
  };

  constructor(
    chart: IChartApi,
    container: HTMLDivElement,
    series: StudyRendererSeries,
  ) {
    this.chart = chart;
    this.series = series;

    this.overlay = document.createElement("div");
    this.overlay.style.position = "absolute";
    this.overlay.style.inset = "0";
    this.overlay.style.pointerEvents = "none";
    this.overlay.style.overflow = "hidden";
    this.overlay.style.zIndex = "6";

    container.appendChild(this.overlay);
  }

  render(context: StudyRenderContext): StudyRenderResult {
    this.latestContext = context;
    this.battlefieldStudiesActive=true;
    this.originalMoveDisplayStartTime=findOriginalMoveDisplayStart(context.bars.slice(0,-1));
    this.battlefieldContextActive=["1m","1min"].includes(String(context.premarketTimeframe??"").trim().toLowerCase());
    this.battleZones=this.battleZonesVisible&&this.battlefieldStudiesActive?detectBattleZones(context.bars):[];
    this.canonicalStructure = context.canonicalStructure ?? buildCanonicalStructureSnapshot(context.bars);
    this.flankBattles=this.flankDefenseVisible&&this.battlefieldContextActive?detectFlankDefenses(context.bars,this.canonicalStructure,Boolean(context.experimentalLiquidityProvider),context.experimentalLiquidityProvider):[];
    this.battleFlags=this.battleFlagsVisible&&this.battlefieldStudiesActive?detectBattleOwnershipFlags(context.bars,this.canonicalStructure,Boolean(context.experimentalLiquidityProvider)):[];
    this.roundedPatterns = new URLSearchParams(window.location.search).get("roundedPatterns")==="off" ? [] : detectRoundedPatterns(context.bars,true);
    this.reversalPatterns = new URLSearchParams(window.location.search).get("reversalPatterns") === "off" ? [] : detectReversalPatterns(context.bars);

    const atrSettings = context.settings.atrExpansion;


    const detectedDemandZones = this.demandZonesVisible
      ? buildAutomaticDemandZones(context.bars, {
          structure: this.canonicalStructure,
          includeReversalZones: true,
          maxZones: 24,
        })
      : [];
    /**
     * Keep invalidated zones for historical chart rendering. Downstream study
     * consumers still receive active zones only.
     */
    this.demandZones = detectedDemandZones;
    this.bullishFvgs = this.bullishFvgVisible
      ? buildFairValueGaps(context.bars, "bullish")
      : [];
    this.bearishFvgs = this.bearishFvgVisible
      ? buildFairValueGaps(context.bars, "bearish")
      : [];

    this.lastResult = {
      atrExpansionMarkers: atrSettings.enabled
        ? buildAtrExpansionMarkers(
            context.bars,
            atrSettings.length,
            atrSettings.multiplier,
            atrSettings.color || "#facc15",
          )
        : [],
      demandZones: detectedDemandZones.filter((zone) => zone.active),
    };

    this.structureLines = this.structureVisible
      ? buildStructureStudyLines(context.bars,undefined,this.canonicalStructure.lines)
      : [];

    this.classifiedLiquidity=context.classifiedLiquidity??null;
    const liquidityEvents = analyzeLiquidity(context.bars,canonicalLiquidityStructure(this.canonicalStructure)).sweepEvents;

    // SFP labels come ONLY from a raided three-candle SFP swing. Confirmed
    // Market Structure HH/HL/LH/LL remains separate and does not create SFPs.
    this.swingFailurePatterns = this.swingFailureVisible
      ? buildSmartSwingFailures(context.bars, this.canonicalStructure, liquidityEvents)
      : [];
    this.liquiditySweepEvents = liquidityEvents
      .filter((event) => event.source !== "structure")
      .slice(-80);

    this.scheduleOverlayRender();

    return this.lastResult;
  }

  setStructureVisible(visible: boolean): void {
    if (this.structureVisible === visible) return;

    this.structureVisible = visible;

    this.structureLines =
      visible && this.latestContext?.bars.length
        ? buildStructureStudyLines(this.latestContext.bars,undefined,this.canonicalStructure?.lines)
        : [];

    this.scheduleOverlayRender();
  }

  setSwingFailureVisible(visible: boolean): void {
    if (this.swingFailureVisible === visible) return;

    this.swingFailureVisible = visible;
    const bars = this.latestContext?.bars ?? [];

    if (!visible || !bars.length) {
      this.swingFailurePatterns = [];
      this.scheduleOverlayRender();
      return;
    }

    const structure = this.canonicalStructure;
    if (!structure) return;
    this.swingFailurePatterns = buildSmartSwingFailures(bars,structure,[]);
    this.scheduleOverlayRender();
  }

  setFvgVisibility(bullishVisible: boolean, bearishVisible: boolean): void {
    const bullishChanged = this.bullishFvgVisible !== bullishVisible;
    const bearishChanged = this.bearishFvgVisible !== bearishVisible;
    if (!bullishChanged && !bearishChanged) return;

    this.bullishFvgVisible = bullishVisible;
    this.bearishFvgVisible = bearishVisible;

    const bars = this.latestContext?.bars ?? [];
    this.bullishFvgs = bullishVisible
      ? buildFairValueGaps(bars, "bullish")
      : [];
    this.bearishFvgs = bearishVisible
      ? buildFairValueGaps(bars, "bearish")
      : [];
    this.scheduleOverlayRender();
  }

  setDemandZonesVisible(visible: boolean): void {
    if (this.demandZonesVisible === visible) return;

    this.demandZonesVisible = visible;
    this.demandZones =
      visible && this.latestContext?.bars.length
        ? buildAutomaticDemandZones(this.latestContext.bars, {
            maxZones: 24,
            includeReversalZones: true,
          })
        : [];
    this.lastResult = {
      ...this.lastResult,
      demandZones: this.demandZones.filter((zone) => zone.active),
    };
    this.scheduleOverlayRender();
  }

  private suspended = false;
  setSuspended(value: boolean): void {
    this.suspended = value;
    if (value && this.renderFrame != null) {
      window.cancelAnimationFrame(this.renderFrame);
      this.renderFrame = null;
    }
    if (value) this.clear();
  }

  scheduleOverlayRender(): void {
    if (this.suspended) return;
    if (this.renderFrame != null) return;

    this.renderFrame = window.requestAnimationFrame(() => {
      this.renderFrame = null;
      this.renderOverlay();
    });
  }

  clear(): void {
    this.overlay.replaceChildren();
  }

  destroy(): void {
    if (this.renderFrame != null) {
      window.cancelAnimationFrame(this.renderFrame);
      this.renderFrame = null;
    }

    this.clear();
    this.overlay.remove();
    this.latestContext = null;
    this.canonicalStructure = null;
    this.flankBattles=[];
    this.battleFlags = [];
    this.structureLines = [];
    this.liquiditySweepEvents = [];
    this.classifiedLiquidity=null;
    this.swingFailurePatterns = [];
    this.demandZones = [];
    this.bullishFvgs = [];
    this.bearishFvgs = [];
  }

  private renderOverlay(): void {
    if (!this.latestContext?.bars.length) {
      this.clear();
      return;
    }

    const fragment = document.createDocumentFragment();
    const timeScale = this.chart.timeScale();
    const measuredWidth = (
      timeScale as unknown as { width?: () => number }
    ).width?.();
    const viewportWidth =
      measuredWidth != null && Number.isFinite(measuredWidth)
        ? measuredWidth
        : this.overlay.clientWidth;
    const minVisibleX = -48;
    const maxVisibleX = Math.max(0, viewportWidth) + 48;
    const isVisibleX = (x: number): boolean =>
      x >= minVisibleX && x <= maxVisibleX;
    const intersectsVisibleX = (left: number, right: number): boolean =>
      Math.max(left, right) >= minVisibleX &&
      Math.min(left, right) <= maxVisibleX;

    const lastBar = this.latestContext.bars[this.latestContext.bars.length - 1];
    const lastBarX = lastBar
      ? timeScale.timeToCoordinate(lastBar.time as Time)
      : null;
    const zoneEndX =
      viewportWidth > 0
        ? viewportWidth
        : lastBarX;

    if (zoneEndX != null && Number.isFinite(zoneEndX)) {
      for (const gap of [...this.bullishFvgs, ...this.bearishFvgs]) {
        const startX = timeScale.timeToCoordinate(gap.startTime as Time);
        // Retested gaps are filtered out during detection, so every rendered
        // gap is still valid and extends through the current chart edge.
        const endX = zoneEndX;
        const topY = this.series.priceToCoordinate(gap.top);
        const bottomY = this.series.priceToCoordinate(gap.bottom);

        if (
          startX == null ||
          endX == null ||
          topY == null ||
          bottomY == null ||
          !Number.isFinite(startX) ||
          !Number.isFinite(endX) ||
          !Number.isFinite(topY) ||
          !Number.isFinite(bottomY)
        ) {
          continue;
        }

        const gapLeft = Math.min(startX, endX);
        const gapRight = Math.max(startX, endX);
        if (!intersectsVisibleX(gapLeft, gapRight)) continue;

        fragment.appendChild(
          createFvgElement(
            gap,
            gapLeft,
            gapRight,
            Math.min(topY, bottomY),
            Math.max(topY, bottomY),
          ),
        );
      }

      for (const zone of this.demandZones) {
        const startX = timeScale.timeToCoordinate(zone.originTime as Time);
        const invalidationX =
          !zone.active && zone.invalidationTime != null
            ? timeScale.timeToCoordinate(zone.invalidationTime as Time)
            : null;
        const endX =
          invalidationX != null && Number.isFinite(invalidationX)
            ? invalidationX
            : zoneEndX;
        const topY = this.series.priceToCoordinate(zone.top);
        const bottomY = this.series.priceToCoordinate(zone.bottom);

        if (
          startX == null ||
          topY == null ||
          bottomY == null ||
          !Number.isFinite(startX) ||
          !Number.isFinite(endX) ||
          !Number.isFinite(topY) ||
          !Number.isFinite(bottomY)
        ) {
          continue;
        }

        const zoneLeft = Math.min(startX, endX);
        const zoneRight = Math.max(startX, endX);

        if (!intersectsVisibleX(zoneLeft, zoneRight)) {
          continue;
        }

        fragment.appendChild(
          createDemandZoneElement(
            zone,
            zoneLeft,
            zoneRight,
            Math.min(topY, bottomY),
            Math.max(topY, bottomY),
          ),
        );
      }
    }

    const consolidationBars = this.latestContext?.bars ?? [];
    const consolidationRanges: StructuralPattern[] = this.patternsVisible
      ? detectStructuralPatterns(consolidationBars, "hybrid")
      : [];
    const consolidationIndices = new Map(consolidationBars.map((bar,index) => [bar.time,index] as const));
    const isMinorConsolidationEvent=(index:number,origin:number,price:number,confirmation:number=index):boolean=>{
      if(new URLSearchParams(window.location.search).get("liquidityPreview")==="0") return false;
      const bar=consolidationBars[index];
      if(!bar||!Number.isFinite(price)) return false;
      return consolidationRanges.some(pattern=>{
        const last=pattern.breakout?pattern.endIndex-1:pattern.endIndex;
        if(index<pattern.confirmationIndex||index>last||confirmation>last||origin<pattern.startIndex||origin>index) return false;
        const edge=patternBoundaryAt(pattern,index);
        const width=edge.high-edge.low;
        if(width<=0) return false;
        const margin=Math.max(pattern.tolerance,width*.15);
        if(price<=edge.low+margin||price>=edge.high-margin) return false;
        for(const j of [index,confirmation]){
          const candle=consolidationBars[j];
          const boundary=patternBoundaryAt(pattern,j);
          if(!candle||candle.high>boundary.high+pattern.tolerance||candle.low<boundary.low-pattern.tolerance) return false;
        }
        return true;
      });
    };
    const hidePatternStructure = (line: StructureStudyLine): boolean => {
      // Always preserve major trend structure.
      if (line.layer === "major") return false;

      const point = consolidationIndices.get(
        line.pointTime as typeof consolidationBars[number]["time"]
      );

      const confirmation = consolidationIndices.get(
        line.confirmationTime as typeof consolidationBars[number]["time"]
      );

      if (point === undefined || confirmation === undefined) return false;

      const isBreak =
        line.label.endsWith("BOS") ||
        line.label.endsWith("CHoCH") ||
        line.label.endsWith(" Break");

      return consolidationRanges.some(pattern => {
        const last = pattern.breakout
          ? pattern.endIndex - 1
          : pattern.endIndex;

        // Preserve structure originating outside the formation.
        if (point < pattern.startIndex || point > last) return false;
        if (confirmation < pattern.startIndex || confirmation > last) return false;

        const boundary = patternBoundaryAt(pattern, point);
        const tolerance = pattern.tolerance;

        // Preserve levels significantly outside the formation.
        if (line.price > boundary.high + tolerance) return false;
        if (line.price < boundary.low - tolerance) return false;

        if (isBreak) {
          // Preserve potential meaningful boundary breaks.
          for (const index of [point, confirmation]) {
            const edge = patternBoundaryAt(pattern, index);
            const close = consolidationBars[index].close;

            if (close > edge.high + tolerance / 2) return false;
            if (close < edge.low - tolerance / 2) return false;
          }
        }

        // Minor structure contained within a confirmed formation.
        return true;
      });
    };

    const structurePriority = (line: StructureStudyLine) => line.label.endsWith(" Break") ? 0 : (line.label.endsWith("CHoCH") ? 100 : 0) + (line.layer === "major" ? 30 : line.layer === "external" ? 20 : 10) + (line.pending ? 0 : 5);
    const structureBarSpacing = timeScale.options().barSpacing;
    const visibleStructureLabels: {line: StructureStudyLine; x: number; y: number}[] = [];
    const placedStructureLabels: {left:number; right:number; top:number; bottom:number; line:StructureStudyLine; y:number}[] = [];
    for (const line of this.structureLines) {
      const isStructuralBreak=line.label.endsWith("BOS")||line.label.endsWith("CHoCH")||line.label.endsWith(" Break");
      if(isStructuralBreak){
        const point=consolidationIndices.get(line.pointTime);
        const origin=consolidationIndices.get(line.startTime);
        const confirmation=consolidationIndices.get(line.confirmationTime);
        if(point!==undefined&&origin!==undefined&&confirmation!==undefined&&isMinorConsolidationEvent(point,origin,line.price,confirmation)) continue;
      }
      const hiddenByPattern = (line.layer === "internal" || line.pending) && hidePatternStructure(line);

      const confirmedSwing =
        line.layer === "external" &&
        !line.pending &&
        ["HH","HL","LH","LL"].includes(line.label);

      if (hiddenByPattern && !confirmedSwing) continue;

      const startX = timeScale.timeToCoordinate(line.startTime as Time);
      const endX = timeScale.timeToCoordinate(line.endTime as Time);
      const y = this.series.priceToCoordinate(line.price);

      if (
        startX == null ||
        endX == null ||
        y == null ||
        !Number.isFinite(startX) ||
        !Number.isFinite(endX) ||
        !Number.isFinite(y)
      ) {
        continue;
      }

      const left = Math.min(startX, endX);
      const right = Math.max(startX, endX);

      if (!intersectsVisibleX(left, right)) {
        continue;
      }

      if (!hiddenByPattern) {
        const element=createStructureLineElement(line,left,right,y);
        Object.assign(element.style,{borderTop:"1px "+(isStructuralBreak?"dashed":line.lineStyle)+" "+line.color,filter:"none",boxShadow:"none",opacity:isStructuralBreak?"0.45":"0.65",height:"0px",left:left+"px",width:Math.max(1,right-left)+"px"});
        if(isStructuralBreak)element.replaceChildren();
        fragment.appendChild(element);
      }

      let labelY = y;

      if (confirmedSwing) {
        const index = consolidationIndices.get(
          line.pointTime as typeof consolidationBars[number]["time"]
        );

        const bar = index === undefined
          ? undefined
          : consolidationBars[index];

        if (bar) {
          const wickY = this.series.priceToCoordinate(
            line.side === "high" ? bar.high : bar.low
          );

          if (wickY !== null && Number.isFinite(wickY)) {
            labelY = wickY;
          }
        }
      }

      const pointX = timeScale.timeToCoordinate((line.label.endsWith("CHoCH") ? line.confirmationTime : line.pointTime) as Time);

      if (
        pointX != null &&
        Number.isFinite(pointX) &&
        isVisibleX(pointX)
      ) {
        if ((line.layer !== "internal" || structureBarSpacing >= (line.label.endsWith("CHoCH") ? 5 : 8))) if (line.layer !== "internal" || /(?:CHoCH|BOS|EQH|EQL| Break)$/.test(line.label)) { const breakLabel=line.label.endsWith("CHoCH") || line.label.endsWith("BOS") || line.label.endsWith(" Break"); const middle=(left+right)/2; visibleStructureLabels.push({line,x:breakLabel && !line.label.endsWith("CHoCH") && isVisibleX(middle) ? middle : pointX,y:breakLabel || ["HH","HL","LH","LL"].includes(line.label) ? y : labelY}); }
      }
    }
    if(this.structureVisible&&this.canonicalStructure){
      const snapshot=this.canonicalStructure;
      const confirmed=snapshot.confirmedPoints.filter(point=>point.layer==="major"&&point.confirmationIndex<=snapshot.asOfIndex&&["mH","mL","mHH","mHL","mLH","mLL"].includes(point.label));
      for(const side of ["high","low"] as const){
        const point=confirmed.filter(p=>p.side===side).sort((a,b)=>b.index-a.index)[0];
        if(!point)continue;
        const x=timeScale.timeToCoordinate(point.pointTime as Time);
        const y=this.series.priceToCoordinate(point.wickPrice);
        if(x===null||y===null||!Number.isFinite(y)||x>=viewportWidth)continue;
        const left=Math.max(0,x);
        const level=document.createElement("div");
        Object.assign(level.style,{position:"absolute",left:left+"px",top:y+"px",width:(viewportWidth-left)+"px",borderTop:"1px dashed #94a3b8",opacity:"0.85",pointerEvents:"none"});
        fragment.appendChild(level);
        const label=document.createElement("span");
        label.textContent=(side==="high"?"Current TH ":"Current TL ")+Number(point.wickPrice.toFixed(4));
        Object.assign(label.style,{position:"absolute",right:"8px",top:(y+(side==="high"?-3:3))+"px",transform:side==="high"?"translateY(-100%)":"none",color:"#94a3b8",fontSize:"11px",fontWeight:"600",pointerEvents:"none",zIndex:"3"});
        fragment.appendChild(label);
      }
    }
    visibleStructureLabels.sort((a,b) => structurePriority(b.line)-structurePriority(a.line) || a.x-b.x);
    const compactLabels=structureBarSpacing<6; for (const {line,x,y} of visibleStructureLabels) { if(compactLabels && line.layer!=="major" && !(line.layer==="external" && line.label.endsWith("CHoCH"))) continue;
      const choch = line.label.endsWith("CHoCH");
      const name = line.label.replace(/^[mi]/,"");
      if (placedStructureLabels.some(p => p.line.layer === line.layer && p.line.pointTime === line.pointTime && p.line.side === line.side && p.line.label.replace(/^[mi]/,"") === name && Math.abs(p.y-y) <= 3)) continue;
      const element = createStructureLabelElement(line,x,y);
      if (choch) {
        const bullish = line.side === "high";
        element.textContent = (bullish ? String.fromCharCode(8593) : String.fromCharCode(8595)) + " " + line.label;
        Object.assign(element.style,{fontSize:"12px",fontWeight:"900",opacity:"1",color:"#ffffff",background:bullish ? "#166534" : "#991b1b",border:bullish ? "2px solid #4ade80" : "2px solid #f87171",padding:"2px 6px",lineHeight:"16px",zIndex:"5"});
      }
      const displayStructureLabel = (value: StructureStudyLine): string => {
        if (value.label==="TH Break" || value.label==="TL Break") return value.label; if (value.layer === "external") return value.label;
        if (value.layer === "major" && value.label.endsWith("CHoCH")) return "TCHoCH";
        if (value.layer === "major" && value.label.endsWith("BOS")) return "TBOS";
        if (value.label.endsWith("CHoCH") || value.label.endsWith("BOS") || value.label.endsWith("EQH") || value.label.endsWith("EQL")) return value.label;
        const prefix = value.label.replace(/^[mi]/,"");
        const state = prefix.startsWith("p") ? "p" : prefix.startsWith("d") ? "d" : "";
        const high = value.side === "high";
        return state + (value.layer === "major" ? (high ? "TH" : "TL") : value.layer === "internal" ? (high ? "IH" : "IL") : (high ? "HH" : "LL"));
      };
      element.textContent = displayStructureLabel(line);
      Object.assign(element.style,{fontSize:choch || line.layer !== "internal" ? "11px" : "10px",fontWeight:choch ? "700" : "600",opacity:"1",textShadow:"0 1px 2px #000000",color:line.color,background:"transparent",border:"none",padding:"0px 2px",lineHeight:"14px",zIndex:"1"});
      if(line.label.endsWith("BOS")||line.label.endsWith("CHoCH")||line.label.endsWith(" Break"))Object.assign(element.style,{fontSize:"9px",fontWeight:"500",opacity:"0.65",textShadow:"none"});
      const width = (element.textContent?.length ?? 0)*7+10;
      const height = 16;
      const above = line.side === "high";
      const clearance = choch || line.label.endsWith("BOS") || line.label.endsWith(" Break") ? 3 : (["HH","HL","LH","LL"].includes(line.label) ? 3 : 12);
      const appendFloatingStructureLabel = (top: number) => {
        element.style.top = top+"px";
        element.style.transform = "translate(-50%,0)";
        fragment.appendChild(element);
      };
      let placed = false;
      const swingLabel=["HH","HL","LH","LL"].includes(line.label); const preferredX=swingLabel ? x+width/2+4 : x; if(swingLabel){element.style.background="rgba(15,19,24,0.90)"; element.style.zIndex="3";} for(let lane=0;lane<(choch ? 4 : compactLabels ? 3 : 14);lane++){const row=choch ? lane : Math.floor(lane/7); const offset=choch ? 0 : [0,1,-1,2,-2,3,-3][lane%7]; const labelX=preferredX+offset*Math.max(14,width/2+4); if(!isVisibleX(labelX)) continue;
        const top = above ? y-clearance-height-row*20 : y+clearance+row*20;
        if (top < 0) continue;
        const rect = {left:labelX-width/2,right:labelX+width/2,top,bottom:top+height,line,y};
        if (placedStructureLabels.some(p => rect.left < p.right+3 && rect.right > p.left-3 && rect.top < p.bottom+3 && rect.bottom > p.top-3)) continue;
        element.style.left=labelX+"px"; appendFloatingStructureLabel(top);
        placedStructureLabels.push(rect);
        placed = true;
        break;
      }
      void placed;
    }

    if (this.patternsVisible && this.latestContext) {
      const bars = this.latestContext.bars;
      const ns = "http://www.w3.org/2000/svg";

      const svg = document.createElementNS(ns, "svg");

      Object.assign(svg.style, {
        position: "absolute",
        left: "0",
        top: "0",
        width: "100%",
        height: "100%",
        pointerEvents: "none",
        overflow: "hidden"
      });

      const directionalColor=(direction?:string)=>direction==="up"?"#22c55e":direction==="down"?"#ef4444":"#eab308"; const structuralPatternColor=(kind:string,breakout?:string)=>{const name=kind.toUpperCase().replace(/[-_]/g," "); if(/ASCENDING TRIANGLE|FALLING WEDGE|BULL(ISH)? (FLAG|PENNANT)/.test(name))return directionalColor("up"); if(/DESCENDING TRIANGLE|RISING WEDGE|BEAR(ISH)? (FLAG|PENNANT)/.test(name))return directionalColor("down"); return directionalColor(breakout);}; type PatternItem={key:string;title:string;left:number;right:number;y:number;geometry:SVGGElement;detail:string;family:string;start:number;finish:number;level:number;tolerance:number;rank:number;color:string;quality:number;low:number;high:number;stage:number;lockIndex:number};
      const patternItems:PatternItem[]=[]; const clampQuality=(n:number)=>Math.max(0,Math.min(1,n)); const roundedQuality=(p:RoundedPattern)=>{const sign=p.direction==="up"?1:-1;const values=p.curve.map(c=>sign*c.price);const bottom=Math.min(...values),bi=values.indexOf(bottom),scale=Math.max(...values)-bottom;if(bi<=0||bi>=values.length-1||scale<=0)return 0;let error=0,violations=0;for(let j=0;j<values.length;j++){const left=j<=bi;const u=left?(bi-j)/bi:(j-bi)/(values.length-1-bi);const expected=bottom+((left?values[0]:values[values.length-1])-bottom)*u*u;error+=Math.abs(values[j]-expected)/scale;if(j>0)violations+=Math.max(0,j<=bi?values[j]-values[j-1]:values[j-1]-values[j])/scale;}const rim=sign*p.rimPrice;const rimFit=clampQuality(1-(Math.abs(rim-values[0])+Math.max(0,rim-sign*bars[p.rimIndex].close))/(2*Math.max(p.depth,1e-9)));return clampQuality(1-error/values.length)*.55+clampQuality(1-violations)*.25+rimFit*.20;}; const reversalQuality=(p:ReversalPattern)=>{const first=p.points[0],last=p.points[p.points.length-1],middle=p.points[Math.floor(p.points.length/2)];const depth=Math.max(1e-9,...p.points.map(v=>Math.abs(v.price-reversalNecklineAt(p,v.index))));const symmetry=clampQuality(1-Math.abs(first.price-last.price)/depth);const a=middle.index-first.index,b=last.index-middle.index;const balance=Math.min(a,b)/Math.max(1,a,b);const left=Math.abs(first.price-reversalNecklineAt(p,first.index)),right=Math.abs(last.price-reversalNecklineAt(p,last.index));const depthFit=Math.min(left,right)/Math.max(1e-9,left,right);return symmetry*.45+balance*.25+depthFit*.30;};
      const patternKey=(family:string,start:number,confirmation:number,kind:string)=>[family,bars[start]?.time,bars[start]?.open,bars[confirmation]?.time,kind].join(":");
      const candidates:PatternLockCandidate<StructuralPattern|RoundedPattern|ReversalPattern>[]=[]; for(const p of consolidationRanges){const first=patternBoundaryAt(p,p.startIndex),last=patternBoundaryAt(p,p.confirmationIndex);candidates.push({pattern:p,family:"geometry:"+p.kind,start:p.startIndex,finish:p.confirmationIndex,level:(first.high+first.low)/2,tolerance:p.tolerance,low:Math.min(first.low,last.low),high:Math.max(first.high,last.high),quality:clampQuality(p.score/100),releaseAt:p.breakout?Infinity:p.endIndex+1,breakoutAt:p.breakout?p.endIndex:undefined});} for(const p of this.roundedPatterns){const extreme=p.rimPrice-(p.direction==="up"?1:-1)*p.depth;candidates.push({pattern:p,family:"rounded:"+p.direction,start:p.startIndex,finish:p.confirmationIndex,level:p.rimPrice,tolerance:p.tolerance,low:Math.min(p.rimPrice,extreme),high:Math.max(p.rimPrice,extreme),quality:roundedQuality(p),releaseAt:p.status==="invalidated"||p.status==="expired"?p.endIndex:Infinity,breakoutAt:p.breakoutIndex});} for(const p of this.reversalPatterns){candidates.push({pattern:p,family:"reversal:"+p.kind,start:p.startIndex,finish:p.confirmationIndex,level:p.necklinePrice,tolerance:p.tolerance,low:Math.min(...p.points.map(v=>v.price)),high:Math.max(...p.points.map(v=>v.price)),quality:reversalQuality(p),releaseAt:p.status==="invalidated"||p.status==="expired"?p.endIndex:Infinity,breakoutAt:p.breakoutIndex});} const lockedPatterns=new Set(selectChronologicalPatternLocks(candidates).map(c=>c.pattern)); const registerPattern=(key:string,title:string,left:number,right:number,y:number,geometry:SVGGElement,start:number,historical=false,family="",finish=start,level=0,tolerance=0,rank=0,color="#eab308",quality=.5,low=level,high=level,stage=1,lockIndex=Infinity)=>{
        geometry.style.display="none";
        if(historical && !this.showHistoricalPatterns) return;
        patternItems.push({key,title,left:Math.max(0,Math.min(left,right)),right:Math.min(viewportWidth,Math.max(left,right)),y,geometry,family,start,finish,level,tolerance,rank,color,quality,low,high,stage,lockIndex,detail:new Date(Number(bars[start].time)*1000).toLocaleString()});
      };
      for (const pattern of consolidationRanges) { if(!lockedPatterns.has(pattern))continue;
        const first = bars[pattern.startIndex];
        const last = bars[pattern.endIndex];

        if (!first || !last) continue;

        const x1 = timeScale.timeToCoordinate(first.time as Time);
        const x2 = timeScale.timeToCoordinate(last.time as Time);

        if (x1 == null || x2 == null) continue;
        if (!Number.isFinite(x1) || !Number.isFinite(x2)) continue;
        if (!intersectsVisibleX(x1,x2)) continue;

        const start = patternBoundaryAt(pattern,pattern.startIndex);
        const end = patternBoundaryAt(pattern,pattern.endIndex);

        const u1 = this.series.priceToCoordinate(start.high);
        const u2 = this.series.priceToCoordinate(end.high);
        const l1 = this.series.priceToCoordinate(start.low);
        const l2 = this.series.priceToCoordinate(end.low);

        if (u1 == null || u2 == null || l1 == null || l2 == null) continue;
        if (![u1,u2,l1,l2].every(Number.isFinite)) continue;

        const patternColor=structuralPatternColor(pattern.kind,pattern.breakout); const geometry=document.createElementNS(ns,"g");
        const area = document.createElementNS(ns,"polygon");

        area.setAttribute("points",
          x1+","+u1+" "+x2+","+u2+" "+x2+","+l2+" "+x1+","+l1
        );

        area.setAttribute("fill",patternColor);
        area.setAttribute("fill-opacity","0.065");
        area.setAttribute("stroke","none");

        geometry.appendChild(area);

        const drawBoundary = (y1:number,y2:number) => {
          const line = document.createElementNS(ns,"line");
          line.setAttribute("x1",String(x1));
          line.setAttribute("y1",String(y1));
          line.setAttribute("x2",String(x2));
          line.setAttribute("y2",String(y2));
          line.setAttribute("stroke",patternColor);
          line.setAttribute("stroke-width","1.5");
          line.setAttribute("stroke-opacity","0.9");
          geometry.appendChild(line);
        };

        drawBoundary(u1,u2);
        drawBoundary(l1,l2);

        svg.appendChild(geometry);
        registerPattern(patternKey("geometry",pattern.startIndex,pattern.confirmationIndex,pattern.kind),pattern.kind,x1,x2,Math.min(u1,u2)-15,geometry,pattern.startIndex,false,"geometry:"+pattern.kind,pattern.confirmationIndex,(start.high+start.low)/2,pattern.tolerance,pattern.breakout?4:2,patternColor,clampQuality(pattern.score/100),Math.min(start.low,patternBoundaryAt(pattern,pattern.confirmationIndex).low),Math.max(start.high,patternBoundaryAt(pattern,pattern.confirmationIndex).high),pattern.breakout?2:1,pattern.breakout?pattern.endIndex:Infinity);
      }

      fragment.insertBefore(svg,fragment.firstChild);
      const reversalSvg=document.createElementNS(ns,"svg");
      Object.assign(reversalSvg.style,{position:"absolute",left:"0",top:"0",width:"100%",height:"100%",pointerEvents:"none",overflow:"hidden"});
      const reversalPoint=(index:number,price:number)=>{
        const bar=bars[index]; if(!bar) return null;
        const x=timeScale.timeToCoordinate(bar.time as Time), y=this.series.priceToCoordinate(price);
        return x==null || y==null || !Number.isFinite(x) || !Number.isFinite(y) ? null : {x,y};
      };
      for(const pattern of this.roundedPatterns){if(!lockedPatterns.has(pattern))continue;const patternColor=directionalColor(pattern.direction);
        const raw=pattern.curve.map(p=>reversalPoint(p.index,p.price));
        if(raw.some(p=>p===null)) continue;
        const xy=raw.filter((p):p is NonNullable<typeof p>=>p!==null);
        if(xy.length<3) continue;
        const start=reversalPoint(pattern.startIndex,pattern.rimPrice);
        const rim=reversalPoint(pattern.rimIndex,pattern.rimPrice);
        const end=reversalPoint(pattern.endIndex,pattern.rimPrice);
        if(!start || !rim || !end || !intersectsVisibleX(start.x,end.x)) continue;
        if(rim.x-start.x<45) continue;
        const group=document.createElementNS(ns,"g");
        const faded=pattern.status==="invalidated" || pattern.status==="expired";
        group.setAttribute("opacity",faded?".45":".95");
        let d="M "+start.x+" "+start.y;
        for(let i=0;i<xy.length-1;i++){
          const a=xy[i],b=xy[i+1];
          d+=" Q "+a.x+" "+a.y+" "+((a.x+b.x)/2)+" "+((a.y+b.y)/2);
        }
        const last=xy[xy.length-1];
        const sign=pattern.direction==="up"?1:-1;
        const roundedCupEnd=reversalPoint(pattern.rimIndex,sign*Math.min(sign*pattern.rimPrice,sign*bars[pattern.rimIndex].close));
        if(!roundedCupEnd) continue;
        d+=" Q "+last.x+" "+last.y+" "+roundedCupEnd.x+" "+roundedCupEnd.y;
        const area=document.createElementNS(ns,"path");
        area.setAttribute("d",d+" L "+rim.x+" "+rim.y+" Z");
        area.setAttribute("fill",patternColor);
        area.setAttribute("fill-opacity",".055");
        group.appendChild(area);
        const curve=document.createElementNS(ns,"path");
        curve.setAttribute("d",d);
        curve.setAttribute("fill","none");
        curve.setAttribute("stroke",patternColor);
        curve.setAttribute("stroke-width","2");
        curve.setAttribute("stroke-linecap","round");
        group.appendChild(curve);
        const level=document.createElementNS(ns,"line");
        level.setAttribute("x1",String(start.x));
        level.setAttribute("x2",String(end.x));
        level.setAttribute("y1",String(start.y));
        level.setAttribute("y2",String(end.y));
        level.setAttribute("stroke",patternColor);
        level.setAttribute("stroke-width","1.5");
        level.setAttribute("stroke-dasharray","6 4");
        group.appendChild(level);
        if(pattern.handle){
          const h=reversalPoint(pattern.handle.index,pattern.handle.price);
          const hc=reversalPoint(pattern.handle.confirmationIndex,bars[pattern.handle.confirmationIndex].close);
          let reachedIndex=pattern.rimIndex;
          while(reachedIndex<pattern.handle.index && sign*bars[reachedIndex].close<sign*pattern.rimPrice-pattern.depth*.1) reachedIndex++;
          const handleStart=reversalPoint(reachedIndex,bars[reachedIndex].close);
          if(h && hc && handleStart){
            const handle=document.createElementNS(ns,"path");
            handle.setAttribute("d","M "+handleStart.x+" "+handleStart.y+" Q "+h.x+" "+(2*h.y-(handleStart.y+hc.y)/2)+" "+hc.x+" "+hc.y);
            handle.setAttribute("fill","none");
            handle.setAttribute("stroke",patternColor);
            handle.setAttribute("stroke-width","2");
            group.appendChild(handle);
          }
        }
        if(pattern.breakoutIndex!==undefined){
          const hit=reversalPoint(pattern.breakoutIndex,pattern.rimPrice);
          if(hit){
            const marker=document.createElementNS(ns,"circle");
            marker.setAttribute("cx",String(hit.x));
            marker.setAttribute("cy",String(hit.y));
            marker.setAttribute("r","4");
            marker.setAttribute("fill",pattern.direction==="up"?"#22c55e":"#ef4444");
            group.appendChild(marker);
          }
        }
        const title=pattern.kind+(pattern.status==="breakout"?" BREAKOUT":pattern.status==="invalidated"?" FAILED":pattern.status==="expired"?" EXPIRED":"");
        registerPattern(patternKey("rounded",pattern.startIndex,pattern.confirmationIndex,pattern.direction),title,start.x,end.x,pattern.direction==="up"?Math.max(...xy.map(p=>p.y))+15:Math.min(...xy.map(p=>p.y))-15,group,pattern.startIndex,faded,"rounded:"+pattern.direction,pattern.confirmationIndex,pattern.rimPrice,pattern.tolerance,(pattern.status==="breakout"?6:faded?0:2)+(pattern.handle?2:0),patternColor,roundedQuality(pattern),Math.min(pattern.rimPrice,pattern.rimPrice-sign*pattern.depth),Math.max(pattern.rimPrice,pattern.rimPrice-sign*pattern.depth),pattern.status==="breakout"?2:faded?0:1,pattern.breakoutIndex??Infinity);
        reversalSvg.appendChild(group);
      }
      for(const pattern of this.reversalPatterns){if(!lockedPatterns.has(pattern))continue;const patternColor=directionalColor(pattern.expectedBreakout);
        const points=pattern.points.map(p=>reversalPoint(p.index,p.price));
        if(points.some(p=>p===null)) continue;
        const xy=points.filter((p):p is NonNullable<typeof p>=>p!==null);
        if(xy.length<3) continue;
        const first=xy[0];
        const neckStart=reversalPoint(pattern.startIndex,reversalNecklineAt(pattern,pattern.startIndex));
        const neckEnd=reversalPoint(pattern.endIndex,reversalNecklineAt(pattern,pattern.endIndex));
        const neckLast=reversalPoint(pattern.points[pattern.points.length-1].index,reversalNecklineAt(pattern,pattern.points[pattern.points.length-1].index));
        if(!neckStart || !neckEnd || !neckLast || !intersectsVisibleX(first.x,neckEnd.x)) continue;
        const faded=pattern.status==="invalidated" || pattern.status==="expired";
        const group=document.createElementNS(ns,"g"); group.setAttribute("opacity",faded?".65":".95");
        const area=document.createElementNS(ns,"polygon");
        area.setAttribute("points",[...xy,neckLast,neckStart].map(p=>p.x+","+p.y).join(" "));
        area.setAttribute("fill",patternColor); area.setAttribute("fill-opacity",".065"); group.appendChild(area);
        const outline=document.createElementNS(ns,"polyline");
        outline.setAttribute("points",xy.map(p=>p.x+","+p.y).join(" "));
        outline.setAttribute("fill","none"); outline.setAttribute("stroke",patternColor); outline.setAttribute("stroke-width","1.5"); outline.setAttribute("stroke-linejoin","round"); group.appendChild(outline);
        const neck=document.createElementNS(ns,"line");
        neck.setAttribute("x1",String(neckStart.x)); neck.setAttribute("y1",String(neckStart.y)); neck.setAttribute("x2",String(neckEnd.x)); neck.setAttribute("y2",String(neckEnd.y)); neck.setAttribute("stroke",patternColor); neck.setAttribute("stroke-width","1.5"); neck.setAttribute("stroke-dasharray",pattern.status==="breakout"?"none":"5 3"); group.appendChild(neck);
        if(pattern.breakoutIndex!==undefined){
          const hit=reversalPoint(pattern.breakoutIndex,reversalNecklineAt(pattern,pattern.breakoutIndex));
          if(hit){const marker=document.createElementNS(ns,"circle"); marker.setAttribute("cx",String(hit.x)); marker.setAttribute("cy",String(hit.y)); marker.setAttribute("r","3.5"); marker.setAttribute("fill",pattern.expectedBreakout==="up"?"#22c55e":"#ef4444"); group.appendChild(marker);}
        }
        const title=pattern.kind+(pattern.status==="breakout"?" BREAKOUT":pattern.status==="invalidated"?" FAILED":pattern.status==="expired"?" EXPIRED":"");
        registerPattern(patternKey("reversal",pattern.startIndex,pattern.confirmationIndex,pattern.kind),title,first.x,neckEnd.x,pattern.expectedBreakout==="down"?Math.min(...xy.map(p=>p.y))-15:Math.max(...xy.map(p=>p.y))+15,group,pattern.startIndex,faded,"reversal:"+pattern.kind,pattern.confirmationIndex,pattern.necklinePrice,pattern.tolerance,pattern.status==="breakout"?6:faded?0:2,patternColor,reversalQuality(pattern),Math.min(...pattern.points.map(p=>p.price)),Math.max(...pattern.points.map(p=>p.price)),pattern.status==="breakout"?2:faded?0:1,pattern.breakoutIndex??Infinity);
        reversalSvg.appendChild(group);
      }
      type PatternCluster={left:number;right:number;items:PatternItem[]};
      const clusters:PatternCluster[]=[];
      const uniquePatternItems=[...patternItems]; for(const item of uniquePatternItems.sort((a,b)=>a.left-b.left || b.right-a.right)){
        if(item.right<item.left) continue;
        const cluster=clusters[clusters.length-1];
        if(cluster && item.left<cluster.right){cluster.items.push(item);cluster.right=Math.max(cluster.right,item.right);}
        else clusters.push({left:item.left,right:item.right,items:[item]});
      }
      const interactive=(element:HTMLElement)=>{
        element.style.pointerEvents="auto";
        for(const type of ["pointerdown","pointerup","mousedown","mouseup","dblclick","touchstart","touchend","wheel","click"]) element.addEventListener(type,event=>event.stopPropagation());
      };
      const button=(name:string,action:()=>void,color?:string)=>{
        const el=document.createElement("button");el.type="button";el.textContent=name;
        Object.assign(el.style,{background:"#242217",border:"1px solid #a16207",color:"#facc15",borderRadius:"4px",fontSize:"10px",fontWeight:"700",padding:"4px 7px",cursor:"pointer",whiteSpace:"nowrap"});
        if(color)Object.assign(el.style,{color,border:"1px solid "+color,background:color+"18"}); interactive(el);el.addEventListener("click",action);return el;
      };
      const controls=document.createElement("div");
      Object.assign(controls.style,{position:"absolute",top:"8px",left:"8px",zIndex:"20",display:"flex",gap:"5px",alignItems:"center",background:"rgba(15,19,24,.95)",padding:"4px",borderRadius:"5px",fontSize:"10px",color:"#facc15"});
      interactive(controls);
      const mode=document.createElement("select");
      for(const [value,name] of [["auto","Patterns: Auto"],["labels","Labels only"],["all","Show all"]]){const option=document.createElement("option");option.value=value;option.textContent=name;mode.appendChild(option);}
      mode.value=this.patternDisplayMode;Object.assign(mode.style,{background:"#161b22",color:"#facc15",border:"1px solid #a16207",borderRadius:"4px",fontSize:"10px",padding:"4px"});
      mode.addEventListener("change",()=>{this.patternDisplayMode=mode.value as "auto"|"labels"|"all";this.patternOverrides.clear();this.patternMenuKey=null;this.scheduleOverlayRender();});controls.appendChild(mode);
      const history=document.createElement("label");const check=document.createElement("input");check.type="checkbox";check.checked=this.showHistoricalPatterns;check.addEventListener("change",()=>{this.showHistoricalPatterns=check.checked;this.patternMenuKey=null;this.scheduleOverlayRender();});history.append(check,document.createTextNode(" Failed/expired"));controls.appendChild(history);
      controls.appendChild(button("Reset",()=>{this.patternOverrides.clear();this.patternMenuKey=null;this.scheduleOverlayRender();}));fragment.appendChild(controls);
      const boxes=placedStructureLabels.map(({left,right,top,bottom})=>({left,right,top,bottom}));boxes.push({left:0,right:290,top:0,bottom:40});
      const height=this.overlay.clientHeight;
      for(const cluster of clusters){
        const items=cluster.items;const expanded=(item:PatternItem)=>this.patternOverrides.get(item.key)??(this.patternDisplayMode==="all" || (this.patternDisplayMode==="auto" && items.length===1));
        for(const item of items) item.geometry.style.display=expanded(item)?"":"none";
        const toggle=(item:PatternItem)=>{this.patternOverrides.set(item.key,!expanded(item));this.scheduleOverlayRender();};
        const open=items.some(item=>item.key===this.patternMenuKey);
        const name=items.length===1?(expanded(items[0])?"- ":"+ ")+items[0].title:"Patterns ("+items.length+") "+(open?"-":"+");
        const badge=button(name,()=>{if(items.length===1) toggle(items[0]);else{this.patternMenuKey=open?null:items[0].key;this.scheduleOverlayRender();}});
        const clusterColor=items.every(item=>item.color===items[0].color)?items[0].color:directionalColor(); Object.assign(badge.style,{color:clusterColor,border:"1px solid "+clusterColor,background:clusterColor+"18"}); badge.title=items.map(item=>item.title+" | "+item.detail).join(String.fromCharCode(10));
        const width=Math.min(viewportWidth-8,Math.max(65,name.length*6.5+18));if(width<20) continue;
        const center=(cluster.left+cluster.right)/2;const preferredY=items[0].y;
        const x=Math.max(4,Math.min(viewportWidth-width-4,center-width/2));
        let top=Math.max(42,Math.min(height-23,preferredY));
        for(const dy of [0,-22,22,-44,44,-66,66,-88,88,-110,110]){const y=Math.max(42,Math.min(height-23,preferredY+dy));if(!boxes.some(b=>x<b.right+4 && x+width>b.left-4 && y<b.bottom+3 && y+20>b.top-3)){top=y;break;}}
        boxes.push({left:x,right:x+width,top,bottom:top+20});
        Object.assign(badge.style,{position:"absolute",left:x+"px",top:top+"px",width:width+"px",overflow:"hidden",textOverflow:"ellipsis",zIndex:"12"});fragment.appendChild(badge);
        if(items.length>1 && open){
          const menu=document.createElement("div");
          Object.assign(menu.style,{position:"absolute",left:"8px",top:"42px",width:Math.min(310,viewportWidth-16)+"px",maxHeight:Math.max(80,Math.min(320,height-55))+"px",overflowY:"auto",background:"#111827",border:"1px solid #a16207",borderRadius:"5px",padding:"6px",display:"flex",flexDirection:"column",gap:"4px",zIndex:"25"});interactive(menu);
          menu.appendChild(button("Close pattern list",()=>{this.patternMenuKey=null;this.scheduleOverlayRender();}));
          for(const item of items){const row=button((expanded(item)?"Hide: ":"Show: ")+item.title,()=>toggle(item),item.color);row.title=item.detail;Object.assign(row.style,{textAlign:"left",whiteSpace:"normal",background:expanded(item)?item.color+"26":"#1b2028"});menu.appendChild(row);}
          fragment.appendChild(menu);
        }
      }
      fragment.insertBefore(reversalSvg,svg);
    }

    for (const pattern of this.swingFailurePatterns) {
      const bar = this.latestContext.bars[pattern.barIndex];
      if (!bar) continue;

      const x = timeScale.timeToCoordinate(bar.time as Time);
      const markerPrice = pattern.direction === "bearish" ? bar.high : bar.low;
      const y = this.series.priceToCoordinate(markerPrice);

      if (
        x == null ||
        y == null ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !isVisibleX(x)
      ) {
        continue;
      }

      fragment.appendChild(createSwingFailureLabelElement(pattern, x, y));
    }

    if(this.classifiedLiquidity){
      const bars=this.latestContext.bars;
      const drawLabel=(x:number,y:number,label:string,color:string)=>{
        const el=document.createElement("span");
        el.textContent=label;
        Object.assign(el.style,{position:"absolute",left:x+"px",top:y+"px",transform:"translate(-50%,-50%)",color,background:"rgba(2,6,23,.88)",fontSize:"10px",fontWeight:"800",padding:"2px 4px",borderRadius:"3px",whiteSpace:"nowrap",pointerEvents:"none"});
        fragment.appendChild(el);
      };
      const last=bars.at(-1);
      const right=last?timeScale.timeToCoordinate(last.time as Time):null;
      const liquiditySourceColor=(level:{source:string;label:string}):string=>{const label=level.label.toUpperCase(); if(label.startsWith("PM"))return "#ffffff"; if(label.startsWith("AH"))return "#fb923c"; if(label.startsWith("RTH"))return "#cbd5e1"; if(level.source==="previous-week"||label.startsWith("1W"))return "#c084fc"; if(level.source==="previous-day")return "#7dd3fc"; if(label.startsWith("1D"))return "#2563eb"; if(label.startsWith("4H"))return "#22d3ee"; if(label.startsWith("1H"))return "#60a5fa"; if(label.startsWith("15M"))return "#eab308"; return "#94a3b8";};
      const liquidityPriceText=(price:number)=>price.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:4,useGrouping:false}); const drawLiquidityLevelLabel=(end:number,y:number,label:string,color:string)=>{const half=Math.min(viewportWidth/2,Math.max(30,label.length*3.5+8)); drawLabel(Math.max(half,Math.min(viewportWidth-half,end-half)),y-10,label,color);}; const displayedPremarketIds=new Set<string>(); const liquidityRows:{left:number;end:number;y:number;price:number}[]=[]; if(last&&right!==null&&this.latestContext){
        const tf=this.latestContext.premarketTimeframe?.toLowerCase()??"";
        const seconds:Record<string,number>={"1m":60,"5m":300,"15m":900,"30m":1800,"1h":3600};
        const duration=seconds[tf];
        const asOf=Number(last.time);
        if(duration&&Number.isFinite(asOf)){
          const clock=new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
          const minuteAt=(time:number)=>{const p=clock.formatToParts(new Date(time*1000));return Number(p.find(v=>v.type==="hour")?.value)*60+Number(p.find(v=>v.type==="minute")?.value);};
          const recent=bars.filter(b=>Number(b.time)>=asOf-86400&&b.volume>0);
          const local=duration<=1800?buildSessionLiquidityLevels(recent,duration,asOf,true):[];
          const levels=new Map([...local,...(this.latestContext.premarketLevels??[])].filter(v=>v.availableAt<=asOf&&(v.label==="PMH"||v.label==="PML")).map(v=>[v.id,v]));
          const color=liquiditySourceColor({source:"session-high-low",label:"PMH"});
          for(const level of levels.values()){
            const minute=minuteAt(level.availableAt);
            const developing=minute<570;
            const sessionEnd=level.availableAt+(1200-minute)*60;
            if(developing&&asOf>=level.availableAt+(570-minute)*60) continue;
            const start=developing?level.availableAt-(minute-240)*60:level.availableAt;
            const first=bars.find(b=>Number(b.time)>=start&&Number(b.time)<sessionEnd);
            const final=bars.slice().reverse().find(b=>Number(b.time)>=start&&Number(b.time)<sessionEnd);
            if(!first||!final) continue;
            const x=timeScale.timeToCoordinate(first.time as Time);
            const endX=timeScale.timeToCoordinate(final.time as Time);
            const y=this.series.priceToCoordinate(level.price);
            if(x===null||endX===null||y===null) continue;
            const left=Math.max(0,x),end=Math.min(viewportWidth,asOf>=start&&asOf<sessionEnd?viewportWidth:endX);
            if(end<=left) continue;
            const line=document.createElement("div");
            Object.assign(line.style,{position:"absolute",left:left+"px",top:y+"px",width:(end-left)+"px",borderTop:"2px dotted "+color,pointerEvents:"none",opacity:"0.9"});
            fragment.appendChild(line);
            displayedPremarketIds.add(level.id); liquidityRows.push({left,end,y,price:level.price}); drawLiquidityLevelLabel(end,y,level.label+(developing?"*":"")+(level.premarketPartial?"?":"")+" "+liquidityPriceText(level.price),color);
          }
        }
      }
      for(const pool of (this.liquidityTargetsVisible?this.classifiedLiquidity.potentialStopHunts.slice(-20):[])){
        const first=bars[pool.firstTouchIndex];
        if(!first||right===null) continue;
        const x=timeScale.timeToCoordinate(first.time as Time);
        const y=this.series.priceToCoordinate(pool.price);
        if(x===null||y===null||right<0||x>viewportWidth) continue;
        const left=Math.max(0,x),end=Math.min(viewportWidth,right);
        if(end<=left) continue;
        const color=pool.touches>=4?"#ef4444":pool.touches===3?"#f97316":"#eab308";
        const line=document.createElement("div");
        Object.assign(line.style,{position:"absolute",left:left+"px",top:y+"px",width:(end-left)+"px",borderTop:"1px dashed "+color,pointerEvents:"none"});
        fragment.appendChild(line);
        drawLabel(Math.max(35,Math.min(viewportWidth-35,(left+end)/2)),y+(pool.side==="buy-side"?-10:10),"pSH x"+pool.touches,color);
      }

      const dollarMarks=new Map<number,{bar:CleanBar;target:boolean;bull:boolean;bear:boolean}>();
      const markDollar=(bar:CleanBar,kind:"target"|"bull"|"bear")=>{
        const key=Number(bar.time);
        const mark=dollarMarks.get(key)??{bar,target:false,bull:false,bear:false};
        mark[kind]=true;
        dollarMarks.set(key,mark);
      };
      const studyRecords=this.classifiedLiquidity.chartStudyLevels??[];
      const originBars=new Map(bars.map(bar=>[Number(bar.time),bar] as const));
      const live=bars[bars.length-1];
      if(this.liquidityTargetsVisible){
        for(const record of studyRecords){
          if(record.status!=="untouched"||record.level.originTime===undefined)continue;
          if(live&&(record.side==="sell-side"?live.low<record.level.price:live.high>record.level.price))continue;
          const bar=originBars.get(record.level.originTime);
          if(bar)markDollar(bar,"target");
        }
      }
      if(this.liquiditySweepsVisible){
        for(const record of studyRecords){
          if(record.status!=="swept"||record.breachIndex===undefined)continue;
          const bar=bars[record.breachIndex];
          if(bar)markDollar(bar,record.side==="sell-side"?"bull":"bear");
        }
      }
      const liquidityView=summarizeClassifiedLiquidity(bars,this.classifiedLiquidity);
      const completed=bars[bars.length-2];
      if(this.liquidityTargetsVisible&&completed&&right!==null){
        const current=completed.close;
        const snapshot=this.classifiedLiquidity;
        type Target=ReturnType<typeof buildDynamicLiquidityTargets>[number];
        type Segment={target:Target;start:number;end:number};
        const active=new Map<string,Segment>();
        const segments:Segment[]=[]; const persistent=new Map<string,Target>(); const records=new Map(snapshot.externalLevels.map(r=>[r.level.id,r]));
        const lastClosed=bars.length-2;
        for(let i=Math.max(0,lastClosed-239);i<=lastClosed;i++){
          const targets=buildDynamicLiquidityTargets(bars,snapshot,i); const asOf=Number(bars[i].time); for(const target of targets){const r=target.record; if((r.level.source==="previous-day"||r.level.source==="previous-week")&&r.status==="untouched")persistent.set(r.level.id,{...target,reason:"LQ"});} for(const [id,target] of persistent){const r=records.get(id); if(!r||(r.level.expiresAt!==undefined&&asOf>=r.level.expiresAt)||(r.breachIndex!==undefined&&r.breachIndex<=i)||snapshot.externalLevels.some(v=>v.level.label===r.level.label&&v.level.availableAt>r.level.availableAt&&v.level.availableAt<=asOf)){persistent.delete(id);continue;} if(!targets.some(v=>v.record.level.id===id))targets.push(target);}
          const keys=new Set<string>();
          for(const target of targets){
            const key=target.record.level.id+":"+target.reason;
            keys.add(key);
            const old=active.get(key);
            if(old){old.end=i+1;}else{const segment={target,start:i+1,end:i+1};active.set(key,segment);segments.push(segment);}
          }
          for(const key of active.keys()){if(!keys.has(key))active.delete(key);}
        }
        const priority=(t:Target)=>{const l=t.record.level;const n=l.label.toUpperCase();return t.reason==="NEXT"?1000:l.source==="previous-week"?100:l.source==="previous-day"?90:n.startsWith("PM")?80:n.startsWith("RTH")?75:n.startsWith("AH")?70:n.startsWith("1D")?65:n.startsWith("4H")?60:n.startsWith("1H")?50:40;};
        const activeSegments=segments.filter(v=>v.end===bars.length-1).sort((a,b)=>priority(b.target)-priority(a.target)||Math.abs(a.target.record.level.price-current)-Math.abs(b.target.record.level.price-current));
        const activeIds=new Set(activeSegments.map(v=>v.target.record.level.id));
        const historical=segments.filter(v=>v.end<bars.length-1&&!activeIds.has(v.target.record.level.id)&&(v.target.reason==="LQ"||v.target.reason==="NEXT")&&(v.target.record.level.source==="previous-day"||v.target.record.level.source==="previous-week")).sort((a,b)=>priority(b.target)-priority(a.target)||b.end-a.end);
        const renderedIds=new Set<string>();
        let aboveCount=0,belowCount=0,historyCount=0;
        for(const segment of [...activeSegments,...historical]){
          const {record:target,reason}=segment.target;
          const id=target.level.id;
          if(displayedPremarketIds.has(id)||renderedIds.has(id))continue;
          const ongoing=segment.end===bars.length-1;
          const above=target.level.price>=current;
          if(ongoing?(above?aboveCount>=2:belowCount>=2):historyCount>=3)continue;
          const first=bars[segment.start],final=bars[Math.min(segment.end+1,bars.length-1)];
          if(!first||!final)continue;
          const x=timeScale.timeToCoordinate(first.time as Time);
          const endX=timeScale.timeToCoordinate(final.time as Time);
          const y=this.series.priceToCoordinate(target.level.price);
          if(x===null||endX===null||y===null||!Number.isFinite(y))continue;
          const left=Math.max(0,x),end=Math.min(viewportWidth,ongoing?viewportWidth:endX);
          if(end<=left)continue;
          if(reason!=="NEXT"&&liquidityRows.some(v=>v.left<end&&v.end>left&&(Math.abs(v.y-y)<20||Math.abs(v.price-target.level.price)<target.level.price*.005)))continue;
          const color=liquiditySourceColor(target.level);
          const line=document.createElement("div");
          Object.assign(line.style,{position:"absolute",left:left+"px",top:y+"px",width:(end-left)+"px",borderTop:(ongoing?"2px":"1px")+" dotted "+color,pointerEvents:"none",opacity:ongoing?"0.95":"0.65"});
          fragment.appendChild(line);
          drawLiquidityLevelLabel(end,y,(reason==="NEXT"?"NEXT ":reason==="RETEST"?"RETEST ":"")+target.level.label+" "+liquidityPriceText(target.level.price),color);
          renderedIds.add(id);liquidityRows.push({left,end,y,price:target.level.price});
          if(ongoing){if(above)aboveCount++;else belowCount++;}else historyCount++;
        }
      }
      if(this.liquidityTargetsVisible&&completed&&right!==null){
        const resting=studyRecords.filter(r=>r.level.id.startsWith("protected-origin:")&&r.status==="untouched"&&r.level.originTime!==undefined&&(!live||(r.side==="sell-side"?live.low>=r.level.price:live.high<=r.level.price)));
        for(const side of ["sell-side","buy-side"] as const){
          const levels=resting.filter(r=>r.side===side).sort((a,b)=>Math.abs(a.level.price-completed.close)-Math.abs(b.level.price-completed.close)).slice(0,2);
          for(const record of levels){
            const level=record.level;
            const x=timeScale.timeToCoordinate(level.originTime as Time);
            const y=this.series.priceToCoordinate(level.price);
            if(x===null||y===null||!Number.isFinite(y))continue;
            const left=Math.max(0,x),end=viewportWidth;
            if(end<=left)continue;
            const color="#eab308";
            const line=document.createElement("div");
            Object.assign(line.style,{position:"absolute",left:left+"px",top:y+"px",width:(end-left)+"px",borderTop:"2px dashed "+color,pointerEvents:"none"});
            fragment.appendChild(line);
            drawLiquidityLevelLabel(end,y,level.label+" "+liquidityPriceText(level.price),color);
          }
        }
      }
      const sweepMap=new Map(
        liquidityView.meaningfulSweeps.map(event=>[event.level.id,event])
      );

      for(const event of this.classifiedLiquidity.liquiditySweeps){
        if(event.level.label==="PMH"||event.level.label==="PML"){
          sweepMap.set(event.level.id,event);
        }
      }

      const meaningfulSweeps=[...sweepMap.values()]
        .sort((a,b)=>(a.breachIndex??0)-(b.breachIndex??0));

      for(const event of (this.liquiditySweepsVisible?meaningfulSweeps.slice(-80):[])){
        if(event.level.source==="protected-origin")continue;
        if(event.breachIndex===undefined) continue;
        const bar=bars[event.breachIndex];
        if(!bar) continue;
        const high=event.side==="buy-side";
        const x=timeScale.timeToCoordinate(bar.time as Time);
        const y=this.series.priceToCoordinate(high?bar.high:bar.low);
        if(x===null||y===null||!isVisibleX(x)) continue;
        markDollar(bar,high?"bear":"bull");
      }
      for(const event of (this.liquiditySweepsVisible?this.classifiedLiquidity.stopHunts.slice(-80):[])){
        if(!event.reclaimed)continue;
        if(event.pool.touches<3&&isMinorConsolidationEvent(event.barIndex,event.pool.firstTouchIndex,event.pool.price)) continue;
        const bar=bars[event.barIndex];
        if(!bar) continue;
        const high=event.pool.side==="buy-side";
        const x=timeScale.timeToCoordinate(bar.time as Time);
        const y=this.series.priceToCoordinate(high?bar.high:bar.low);
        if(x===null||y===null||!isVisibleX(x)) continue;
        markDollar(bar,high?"bear":"bull");
      }
      const trapX=(i:number)=>bars[i]?timeScale.timeToCoordinate(bars[i].time as Time):null;
      const trapSetup=this.liquidityTrapSetupVisible?[...(this.classifiedLiquidity.chartTrapSetups??[])].reverse().find(t=>{const x=trapX(t.highIndex),end=t.endIndex===undefined?viewportWidth:trapX(t.endIndex);return x!==null&&end!==null&&x<viewportWidth&&end>=0;}):undefined;
      if(trapSetup){
        const t=trapSetup;
        const height=this.overlay.clientHeight;
        const stage=(i:number,price:number,caption:string,color:string,below=false)=>{
          const x=trapX(i),y=this.series.priceToCoordinate(price);
          if(x===null||y===null||!isVisibleX(x)||y<0||y>height)return;
          const e=document.createElement("span");e.textContent=caption;
          Object.assign(e.style,{position:"absolute",left:x+"px",top:(y+(below?6:-6))+"px",transform:below?"translate(-50%,0)":"translate(-50%,-100%)",color,fontSize:"10px",fontWeight:"700",whiteSpace:"nowrap",textShadow:"0 1px 3px #000",pointerEvents:"none",zIndex:"5"});fragment.appendChild(e);
        };
        const x=trapX(t.entryIndex??t.sellerTrapIndex),end=t.endIndex===undefined?viewportWidth-6:trapX(t.endIndex);
        if(x!==null&&end!==null){
          const left=Math.max(0,x),right=Math.min(viewportWidth-6,end),width=right-left;
          const ey=this.series.priceToCoordinate(t.entryPrice??t.triggerPrice),sy=this.series.priceToCoordinate(t.stopPrice),ty=this.series.priceToCoordinate(t.targetPrice);
          if(width>0&&ey!==null&&sy!==null&&ty!==null){
            const zone=(a:number,b:number,color:string)=>{const top=Math.max(0,Math.min(a,b)),bottom=Math.min(height,Math.max(a,b));if(bottom<=top)return;const e=document.createElement("div");Object.assign(e.style,{position:"absolute",left:left+"px",top:top+"px",width:width+"px",height:(bottom-top)+"px",background:color,pointerEvents:"none"});fragment.appendChild(e);};
            if(t.entryPrice!==undefined){zone(ey,ty,"rgba(34,197,94,0.09)");zone(ey,sy,"rgba(239,68,68,0.09)");}
            const line=(y:number,color:string,caption:string,below=false)=>{if(y<0||y>height)return;const e=document.createElement("div");Object.assign(e.style,{position:"absolute",left:left+"px",top:y+"px",width:width+"px",borderTop:"1px dashed "+color,pointerEvents:"none",opacity:"0.9"});fragment.appendChild(e);const label=document.createElement("span");label.textContent=caption;Object.assign(label.style,{position:"absolute",left:right+"px",top:(y+(below?4:-4))+"px",transform:below?"translate(-100%,0)":"translate(-100%,-100%)",color,fontSize:"10px",fontWeight:"600",whiteSpace:"nowrap",textShadow:"0 1px 3px #000",pointerEvents:"none",zIndex:"4"});fragment.appendChild(label);};
            line(ty,"#22c55e","TARGET "+t.targetPrice.toFixed(2));
            line(sy,"#ef4444","STOP "+t.stopPrice.toFixed(2),true);
            line(ey,"#60a5fa",(t.entryPrice===undefined?"TRIGGER ":"LONG ")+(t.entryPrice??t.triggerPrice).toFixed(2)+(t.rewardRisk===undefined?"":" | "+t.rewardRisk.toFixed(2)+"R")+" | "+t.status.toUpperCase());
          }
        }
        if(!this.liquiditySweepsVisible)stage(t.internalIndex,bars[t.internalIndex].low,"LB1","#9ca3af",true);
        if(t.secondaryIndex!==undefined)stage(t.secondaryIndex,bars[t.secondaryIndex].low,"LB2","#9ca3af",true);
        stage(t.inducementIndex,bars[t.inducementIndex].high,"IND","#f59e0b");
        stage(t.buyerTrapIndex,bars[t.buyerTrapIndex].low,"BT","#ef4444",true);
        stage(t.sellerTrapIndex,bars[t.sellerTrapIndex].low,"ST","#22c55e",true);
        if(t.entryIndex!==undefined)stage(t.entryIndex,bars[t.entryIndex].high,"LONG","#60a5fa");
      }
      const blocks=this.classifiedLiquidity.chartLiquidityBlocks??[];
      const blockKeys=new Set<string>();
      if(this.liquidityBlocksVisible)for(const block of blocks){
        const bull=block.side==="sell-side",internal=block.layer==="internal",continuation=block.legRole==="continuation",color=bull?(continuation?"#3b82f6":"#22c55e"):(continuation?"#eab308":"#ef4444");
        const sweep=bars[block.sweepIndex],origin=sweep;
        const lower=block.zoneLow,upper=block.zoneHigh;
        if(!sweep||!origin||typeof lower!=="number"||typeof upper!=="number"||upper<=lower)continue;
        blockKeys.add(String(sweep.time)+":"+String(bull));
        if(this.originalMoveDisplayStartTime!==null&&campaignDisplayTime(sweep.time)<this.originalMoveDisplayStartTime)continue;
        const endBar=block.zoneEndIndex==null?undefined:bars[block.zoneEndIndex];
        const x=timeScale.timeToCoordinate(origin.time as Time),endX=endBar?timeScale.timeToCoordinate(endBar.time as Time):viewportWidth-6;
        const y1=this.series.priceToCoordinate(upper),y2=this.series.priceToCoordinate(lower);
        if(x===null||endX===null||y1===null||y2===null||![x,endX,y1,y2].every(Number.isFinite))continue;
        const left=Math.max(0,x),end=Math.min(viewportWidth-6,endX);
        const top=Math.max(0,Math.min(y1,y2)),bottom=Math.min(this.overlay.clientHeight,Math.max(y1,y2));
        if(end<=left||bottom<=top)continue;
        const zone=document.createElement("div");
        Object.assign(zone.style,{position:"absolute",left:left+"px",top:top+"px",width:(end-left)+"px",height:(bottom-top)+"px",background:bull?(continuation?"rgba(59,130,246,0.12)":"rgba(34,197,94,0.12)"):(continuation?"rgba(234,179,8,0.14)":"rgba(239,68,68,0.12)"),border:"1px solid "+color,boxSizing:"border-box",pointerEvents:"none"});
        fragment.appendChild(zone);
        if(internal){
          const label=document.createElement("span");label.textContent="ILB";
          Object.assign(label.style,{position:"absolute",left:((left+end)/2)+"px",top:(bull?bottom+2:top-2)+"px",transform:bull?"translate(-50%,0)":"translate(-50%,-100%)",color,fontSize:"9px",fontWeight:"600",pointerEvents:"none"});
          fragment.appendChild(label);
        }else drawLiquidityLevelLabel(end,(top+bottom)/2,"LB",color);
      }
      const sweepMarks=new Map<string,{index:number;below:boolean;labels:Set<string>}>();
      for(const record of [...studyRecords,...this.classifiedLiquidity.externalLevels.filter(r=>r.level.source!=="protected-origin")]){
        if(record.breachIndex===undefined||record.breachIndex>=bars.length-1)continue;
        if(record.side!=="sell-side"&&record.side!=="buy-side")continue;
        const index=record.breachIndex,bar=bars[index];if(!bar)continue;
        const below=record.side==="sell-side",key=String(bar.time)+":"+String(below);
        if(blockKeys.has(key))continue;
        const mark=sweepMarks.get(key)??{index,below,labels:new Set<string>()};
        const majorStructure=record.level.structureLayer==="major";
      const majorReference=["PDH","PDL","PMH","PML","PWH","PWL","TH","TL"].includes(record.level.label);
      if(!majorStructure&&!majorReference)continue;
      const sweepLabel=majorStructure?(record.side==="buy-side"?"TH":"TL"):record.level.label;
      mark.labels.add(["H","L","HH","HL","LH","LL","TH","TL","IH","IL","mH","mL","mHH","mHL","mLH","mLL"].includes(sweepLabel)?sweepLabel+"S":sweepLabel);sweepMarks.set(key,mark);
      }
      if(this.liquiditySweepsVisible)for(const mark of sweepMarks.values()){
        const bar=bars[mark.index],below=mark.below;
        const x=timeScale.timeToCoordinate(bar.time as Time),y=this.series.priceToCoordinate(below?bar.low:bar.high);
        if(x===null||y===null||!isVisibleX(x)||!Number.isFinite(y))continue;
        const offset=trapSetup&&below&&(mark.index===trapSetup.sellerTrapIndex||mark.index===trapSetup.secondaryIndex)?18:4;
        const label=document.createElement("span");
        label.textContent="LS / "+[...mark.labels].join("/");
        Object.assign(label.style,{position:"absolute",left:x+"px",top:(y+(below?offset:-offset))+"px",transform:below?"translate(-50%,0)":"translate(-50%,-100%)",color:"#9ca3af",fontSize:"10px",fontWeight:"600",whiteSpace:"nowrap",textShadow:"0 1px 3px #000",pointerEvents:"none"});
        fragment.appendChild(label);
      }
    }
    for (const event of (!this.liquiditySweepsVisible || this.classifiedLiquidity ? [] : this.liquiditySweepEvents)) {
      const bar = this.latestContext.bars[event.barIndex];
      if (!bar) continue;

      const x = timeScale.timeToCoordinate(bar.time as Time);
      const markerPrice = event.side === "buy-side" ? bar.high : bar.low;
      const y = this.series.priceToCoordinate(markerPrice);

      if (
        x == null ||
        y == null ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !isVisibleX(x)
      ) {
        continue;
      }

      fragment.appendChild(createLiquiditySweepLabelElement(event, x, y));
    }

    for (const marker of this.lastResult.atrExpansionMarkers) {
      const x = timeScale.timeToCoordinate(marker.time as Time);
      const y = this.series.priceToCoordinate(marker.price);

      if (
        x == null ||
        y == null ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !isVisibleX(x)
      ) {
        continue;
      }

      const element = createMarkerElement(marker);
      element.style.left = `${x}px`;
      element.style.top = `${y}px`;

      fragment.appendChild(element);
    }

    // Swap the overlay in one DOM mutation. Combined with viewport culling,
    // this avoids rebuilding hundreds of off-screen labels while panning.
    if(this.battleFlagsVisible){
      for(const flag of this.battleFlags){
        const bar=this.latestContext?.bars[flag.index];
        if(!bar)continue;
        const x=timeScale.timeToCoordinate(bar.time as Time);
        const y=this.series.priceToCoordinate(flag.wickPrice);
        if(x===null||y===null||!Number.isFinite(x)||!Number.isFinite(y)||x<0||x>viewportWidth||y<0||y>this.overlay.clientHeight)continue;
        const marker=document.createElement("img");
        marker.src=flag.side==="bull"?BATTLE_FLAG_USA:BATTLE_FLAG_JAPAN;
        marker.alt=flag.side==="bull"?"Bullish structural capture":"Bearish high sweep";
        marker.draggable=false;
        Object.assign(marker.style,{position:"absolute",left:(x-14)+"px",top:(y-42)+"px",width:"28px",height:"28px",objectFit:"contain",filter:"drop-shadow(0 0 0.7px #ffffff) drop-shadow(0 0 0.7px #ffffff)",pointerEvents:"none"});
        fragment.appendChild(marker);
      }
    }
    if(this.flankDefenseVisible && this.latestContext){
      const bars=this.latestContext.bars;
      for(const battle of this.flankBattles){
        for(const flank of battle.flanks){
          if(flank.firstTouchIndex===undefined)continue;
          const touch=bars[flank.firstTouchIndex];if(!touch)continue;
          const entryX=timeScale.timeToCoordinate(touch.time as Time);
          if(entryX===null||!Number.isFinite(entryX))continue;
          const prior=bars[flank.firstTouchIndex-1],priorX=prior?timeScale.timeToCoordinate(prior.time as Time):null;
          const spacing=priorX===null?12:Math.abs(entryX-priorX);
          const anchorX=entryX-Math.max(8,spacing/2)-16;
          const cutoff=Math.min(flank.status==="lost"?(flank.resolvedIndex??Infinity):Infinity,flank.previousBattleZone?.breachIndex??Infinity,battle.endIndex??Infinity);
          const events=battle.events.filter(e=>e.flankNumber===flank.number&&e.side!=="neutral"&&e.index<=cutoff).sort((a,b)=>a.index-b.index);
          const y1=this.series.priceToCoordinate(flank.high),y2=this.series.priceToCoordinate(flank.low);
          if(y1===null||y2===null||Math.max(y1,y2)<0||Math.min(y1,y2)>this.overlay.clientHeight)continue;
          const slot=28;
          for(let k=0;k<events.length;k++){
            const event=events[k];
            const bar=bars[event.index];if(!bar)continue;
            const x=anchorX-(events.length-1-k)*slot;
            if(x===null||!Number.isFinite(x)||x<8||x>viewportWidth-8)continue;
            const strike=event.kind==="strike",nuclear=strike&&event.rvol5>=4,engulfing=!!event.engulfing;
            const alternate=false;
            const color=event.side==="bull"?"#4ade80":"#ef4444";
            const el=document.createElement("div");
            const width=engulfing?25:strike?22:17,height=strike?38:27;
            const top=Math.min(y1,y2)+Math.max(0,(Math.abs(y2-y1)-height)/2)+(alternate?38:0);
            Object.assign(el.style,{position:"absolute",left:Math.max(0,Math.min(x-width/2,viewportWidth-width))+"px",top:Math.max(0,Math.min(top,this.overlay.clientHeight-height))+"px",width:width+"px",height:height+"px",textAlign:"center",pointerEvents:"none",zIndex:strike?"24":"23",color,fontFamily:"Arial,sans-serif",fontWeight:"600",fontSize:"8px",lineHeight:"9px",textShadow:"0 1px 2px #000,0 0 3px #000",background:"rgba(5,15,10,0.65)",borderRadius:"2px"});
            const radiation=nuclear?"<circle cx=\"12\" cy=\"5\" r=\"4\" fill=\"#facc15\"/><g fill=\"#111\"><path d=\"M11.3 3.8 L10 1.8 Q12 0.8 14 1.8 L12.7 3.8Z\"/><path d=\"M11.3 3.8 L10 1.8 Q12 0.8 14 1.8 L12.7 3.8Z\" transform=\"rotate(120 12 5)\"/><path d=\"M11.3 3.8 L10 1.8 Q12 0.8 14 1.8 L12.7 3.8Z\" transform=\"rotate(240 12 5)\"/><circle cx=\"12\" cy=\"5\" r=\"0.9\"/></g>":"";
            const bomb="<svg width=\"20\" height=\"22\" viewBox=\"0 0 24 30\"><g fill=\""+color+"\"><rect x=\"4\" y=\"0\" width=\"16\" height=\"10\" rx=\"0.5\"/><path d=\"M5 10 L9 14 H15 L19 10Z M9 13 C-1 18 2 29 12 30 C22 29 25 18 15 13Z\"/></g>"+radiation+"</svg>";
            const soldier="<svg width=\"13\" height=\"17\" viewBox=\"0 0 12 18\"><g fill=\""+color+"\" stroke=\""+color+"\" stroke-linecap=\"round\"><circle cx=\"6\" cy=\"3\" r=\"2\"/><path d=\"M3 2 Q6 -1 9 2Z M4 6 H8 L9 12 H3Z\"/><path d=\"M4 11 L3 17 M8 11 L9 17 M4 7 L1 11 M8 7 L11 10\" stroke-width=\"1.7\"/></g></svg>";
            const tank="<svg width=\"25\" height=\"17\" viewBox=\"0 0 50 34\"><g fill=\""+color+"\"><rect x=\"2\" y=\"21\" width=\"44\" height=\"12\" rx=\"6\"/><rect x=\"7\" y=\"14\" width=\"35\" height=\"10\" rx=\"2\"/><path d=\"M14 15 L17 5 H32 L38 15Z\"/><rect x=\"30\" y=\"8\" width=\"19\" height=\""+(strike?"6":"3")+"\"/><g fill=\"#101810\"><circle cx=\"10\" cy=\"27\" r=\"3\"/><circle cx=\"21\" cy=\"27\" r=\"3\"/><circle cx=\"32\" cy=\"27\" r=\"3\"/><circle cx=\"40\" cy=\"27\" r=\"3\"/></g>"+(strike?"<path d=\"M8 17 H42\" stroke=\"#eab308\" stroke-width=\"3\"/>":"")+"</g></svg>";
            el.innerHTML=(nuclear?bomb:engulfing?tank:strike?bomb:soldier)+"<div>"+event.troops.toFixed(2)+"</div>"+(strike?"<div style=\"font-size:7px\">"+event.rvol5.toFixed(1)+"x</div>":"");
            fragment.appendChild(el);
          }
        }
      }
    }
    if(this.flankDefenseVisible&&this.latestContext&&this.flankBattles.length){
      const bars=this.latestContext.bars,battle=this.flankBattles[this.flankBattles.length-1];
      const nextAlamo=battle.endIndex===undefined?battle.alamos.find(a=>a.breachIndex===undefined):undefined;
      for(const boundary of battle.alamos){
        const y=this.series.priceToCoordinate(boundary.price),x=timeScale.timeToCoordinate(boundary.sourceTime as Time),known=bars[boundary.knownIndex];
        const knownX=known?timeScale.timeToCoordinate(known.time as Time):null;
        if(y!==null&&Number.isFinite(y)&&y>=0&&y<=this.overlay.clientHeight&&knownX!==null&&knownX<=viewportWidth){
          const breached=boundary.breachIndex!==undefined;
          const left=Math.max(0,x??0),right=viewportWidth-8;
          const color=breached?"#ef4444":"#22c55e";
          if(right>left){
            const line=document.createElement("div");
            Object.assign(line.style,{position:"absolute",left:left+"px",top:y+"px",width:(right-left)+"px",borderTop:"2px dashed "+color,pointerEvents:"none",zIndex:"25"});fragment.appendChild(line);
            const icon=document.createElement("div");
            Object.assign(icon.style,{position:"absolute",right:"12px",top:Math.max(0,y-23)+"px",background:"rgba(8,11,16,0.85)",padding:"2px 5px",borderRadius:"3px",display:"flex",alignItems:"center",gap:"4px",color,fontSize:"10px",fontWeight:"bold",whiteSpace:"nowrap",pointerEvents:"none",zIndex:"26",textShadow:"0 1px 3px #000"});
            icon.innerHTML="<svg width=\"24\" height=\"20\" viewBox=\"0 0 60 50\"><path d=\"M1 49 V18 H9 V10 H17 C17 1 24 0 30 0 C36 0 43 1 43 10 H51 V18 H59 V49Z\" fill=\""+color+"\"/><path d=\"M24 49 V31 Q30 20 36 31 V49 M7 25 H15 V37 H7Z M45 25 H53 V37 H45Z\" fill=\"#080b10\"/></svg><span>ALAMO "+boundary.price.toFixed(2)+(breached?" LOST":boundary===nextAlamo?" NEXT":"")+"</span>";fragment.appendChild(icon);
          }
        }
      }
      for(const f of battle.flanks){const z=f.previousBattleZone;if(!z||z.breachIndex===undefined)continue;const b=bars[z.breachIndex];if(!b)continue;const x=timeScale.timeToCoordinate(b.time as Time),y=this.series.priceToCoordinate(z.price);if(x===null||y===null||x<0||x>viewportWidth||y<0||y>this.overlay.clientHeight)continue;const mark=document.createElement("div");Object.assign(mark.style,{position:"absolute",left:Math.max(0,Math.min(x-35,viewportWidth-90))+"px",top:Math.max(0,y-19)+"px",color:"#ef4444",background:"rgba(20,5,5,0.85)",fontSize:"10px",fontWeight:"bold",padding:"2px 4px",border:"1px solid #ef4444",borderRadius:"2px",pointerEvents:"none",zIndex:"27"});mark.textContent="FLEE "+z.price.toFixed(2);fragment.appendChild(mark);}
    }
    if(this.flankDefenseVisible&&this.latestContext&&this.flankBattles.length){
      const bars=this.latestContext.bars,battle=this.flankBattles[this.flankBattles.length-1];
      const flank=battle.flanks.filter(f=>f.firstTouchIndex!==undefined).sort((a,b)=>b.firstTouchIndex!-a.firstTouchIndex!)[0];
      if(flank&&flank.firstTouchIndex!==undefined){
        const entry=bars[flank.firstTouchIndex],entryX=entry?timeScale.timeToCoordinate(entry.time as Time):null;
        if(entryX!==null&&Number.isFinite(entryX)&&entryX>150&&entryX<=viewportWidth){
          const occupied:number[]=[];
          const label=(price:number,value:string,color:string,offset=0)=>{
            const y=this.series.priceToCoordinate(price);if(y===null||!Number.isFinite(y))return;
            const top=y+offset;if(top<0||top>this.overlay.clientHeight-15||occupied.some(p=>Math.abs(p-top)<16))return;
            occupied.push(top);const el=document.createElement("div");
            Object.assign(el.style,{position:"absolute",left:(entryX-154)+"px",top:top+"px",width:"140px",textAlign:"right",color,fontSize:"9px",lineHeight:"13px",fontWeight:"bold",whiteSpace:"nowrap",textShadow:"0 1px 3px #000",pointerEvents:"none",zIndex:"28"});
            el.textContent=value;fragment.appendChild(el);
          };
          const territory=battle.territory.find(t=>t.flankNumber===flank.number);
          const responses=battle.responses.filter(r=>r.flankNumber===flank.number),response=responses[responses.length-1];
          const failed=flank.status==="lost"||flank.previousBattleZone?.breachIndex!==undefined;
          const objectives=territory?.objectives??[],objective=objectives[objectives.length-1];
          if(objective){const reached=objective.reachedIndex!==undefined;label(objective.target.low,(reached?"CAPTURED ":failed?"ABANDONED ":"OBJECTIVE ")+objective.target.low.toFixed(2),reached?"#4ade80":failed?"#ef4444":"#eab308",-15);}
          if(response&&!failed){const name=response.confirmationIndex!==undefined?"COUNTERATTACK":response.cancelIndex!==undefined?"CANCELLED":response.status==="pending"?"AWAITING RESPONSE":response.status==="weak"?"WEAK RESPONSE":response.status==="invalidated"?"INVALIDATED":"COUNTERED";const color=response.confirmationIndex!==undefined||response.status==="weak"&&response.cancelIndex===undefined?"#4ade80":response.status==="pending"?"#eab308":"#ef4444";label(flank.high,name,color,-16);}
          for(const level of territory?.levels??[]){if(level.kind!=="blue"||!level.events.length)continue;const event=level.events[level.events.length-1];label(level.high,(event.kind==="recaptured"?"RECAPTURED ":"LOST ")+level.high.toFixed(2),event.kind==="recaptured"?"#4ade80":"#ef4444",-15);}
        }
      }
    }
    if(this.flankDefenseVisible&&this.latestContext&&this.flankBattles.length){
      const bars=this.latestContext.bars,battle=this.flankBattles[this.flankBattles.length-1];
      const flank=battle.flanks.filter(f=>f.firstTouchIndex!==undefined).sort((a,b)=>b.firstTouchIndex!-a.firstTouchIndex!)[0];
      if(flank&&flank.firstTouchIndex!==undefined){
        const entry=bars[flank.firstTouchIndex],entryX=entry?timeScale.timeToCoordinate(entry.time as Time):null;
        if(entryX!==null&&Number.isFinite(entryX)&&entryX>150&&entryX<=viewportWidth){
          const occupied:number[]=[];
          const label=(price:number,value:string,color:string,offset=0)=>{
            const y=this.series.priceToCoordinate(price);if(y===null||!Number.isFinite(y))return;
            const top=y+offset;if(top<0||top>this.overlay.clientHeight-15||occupied.some(p=>Math.abs(p-top)<16))return;
            occupied.push(top);const el=document.createElement("div");
            Object.assign(el.style,{position:"absolute",left:(entryX-154)+"px",top:top+"px",width:"140px",textAlign:"right",color,fontSize:"9px",lineHeight:"13px",fontWeight:"bold",whiteSpace:"nowrap",textShadow:"0 1px 3px #000",pointerEvents:"none",zIndex:"28"});
            el.textContent=value;fragment.appendChild(el);
          };
          const territory=battle.territory.find(t=>t.flankNumber===flank.number);
          const responses=battle.responses.filter(r=>r.flankNumber===flank.number),response=responses[responses.length-1];
          const failed=flank.status==="lost"||flank.previousBattleZone?.breachIndex!==undefined;
          const objectives=territory?.objectives??[],objective=objectives[objectives.length-1];
          if(objective){const reached=objective.reachedIndex!==undefined;label(objective.target.low,(reached?"CAPTURED ":failed?"ABANDONED ":"OBJECTIVE ")+objective.target.low.toFixed(2),reached?"#4ade80":failed?"#ef4444":"#eab308",-15);}
          if(response&&!failed){const name=response.confirmationIndex!==undefined?"COUNTERATTACK":response.cancelIndex!==undefined?"CANCELLED":response.status==="pending"?"AWAITING RESPONSE":response.status==="weak"?"WEAK RESPONSE":response.status==="invalidated"?"INVALIDATED":"COUNTERED";const color=response.confirmationIndex!==undefined||response.status==="weak"&&response.cancelIndex===undefined?"#4ade80":response.status==="pending"?"#eab308":"#ef4444";label(flank.high,name,color,-16);}
          for(const level of territory?.levels??[]){if(level.kind!=="blue"||!level.events.length)continue;const event=level.events[level.events.length-1];label(level.high,(event.kind==="recaptured"?"RECAPTURED ":"LOST ")+level.high.toFixed(2),event.kind==="recaptured"?"#4ade80":"#ef4444",-15);}
        }
      }
    }
    if(this.flankDefenseVisible&&this.latestContext&&this.flankBattles.length){
      const bars=this.latestContext.bars,battle=this.flankBattles[this.flankBattles.length-1];
      const setups=battle.sweepReclaims.filter(s=>s.confirmationIndex!==undefined&&s.target!==undefined);
      const setup=setups[setups.length-1];
      if(setup&&setup.confirmationIndex!==undefined&&setup.target!==undefined){
        const f=battle.flanks.find(x=>x.number===setup.flankNumber),bar=bars[setup.confirmationIndex];
        const x=bar?timeScale.timeToCoordinate(bar.time as Time):null;
        const entry=f?.firstTouchIndex!==undefined?bars[f.firstTouchIndex]:undefined;
        const entryX=entry?timeScale.timeToCoordinate(entry.time as Time):null;
        if(x!==null&&entryX!==null&&Number.isFinite(x)&&Number.isFinite(entryX)&&x<=viewportWidth){
          const end=setup.endIndex!==undefined?bars[setup.endIndex]:undefined;
          const endX=end?timeScale.timeToCoordinate(end.time as Time):null;
          const left=Math.max(0,entryX-190),right=Math.min(viewportWidth,endX??viewportWidth);
          const occupied:number[]=[];
          const mark=(price:number,name:string,color:string,drawLine:boolean)=>{
            const y=this.series.priceToCoordinate(price);if(y===null||!Number.isFinite(y)||y<0||y>this.overlay.clientHeight)return;
            if(drawLine&&right>Math.max(0,x)){const line=document.createElement("div");Object.assign(line.style,{position:"absolute",left:Math.max(0,x)+"px",top:y+"px",width:(right-Math.max(0,x))+"px",borderTop:"1px dashed "+color,opacity:"0.8",pointerEvents:"none",zIndex:"25"});fragment.appendChild(line);}
            let top=Math.max(0,y-17);while(occupied.some(p=>Math.abs(p-top)<15))top+=15;if(top>this.overlay.clientHeight-15)return;occupied.push(top);
            if(entryX<150)return;const el=document.createElement("div");Object.assign(el.style,{position:"absolute",left:left+"px",top:top+"px",width:Math.min(180,entryX-left-8)+"px",textAlign:"right",color,fontSize:"10px",fontWeight:"bold",whiteSpace:"nowrap",textShadow:"0 1px 3px #000",pointerEvents:"none",zIndex:"29"});el.textContent=name;fragment.appendChild(el);
          };
          const reached=setup.status==="target-reached",dead=setup.status==="dead";
          mark(setup.target,(reached?"TARGET REACHED ":dead?"TARGET CANCELLED ":"RED TARGET ")+setup.target.toFixed(2),reached?"#4ade80":dead?"#ef4444":"#eab308",true);
          mark(setup.sweepLow,"SWEEP STOP "+setup.sweepLow.toFixed(2),"#ef4444",true);
          if(setup.battlePrice!==undefined){mark(setup.battlePrice,"RECLAIM "+setup.battlePrice.toFixed(4),"#4ade80",false);}
          if(!f?.alamo||f.alamo.breachIndex!==undefined&&f.alamo.breachIndex<=setup.confirmationIndex){mark(f?.high??bar.close,"RESEARCH ONLY - ALAMO","#eab308",false);}
        }
      }
    }
    if(this.battleZonesVisible){
      const chartBars=this.latestContext?.bars??[];
      const currentPrice=chartBars.at(-1)?.close??0;
      const occupiedHistorical:number[]=[];
      const historical=(this.latestContext?.historicalBattleZones??[]).slice().sort((a,b)=>Number(b.state==="defended")-Number(a.state==="defended")||Math.abs(a.price-currentPrice)-Math.abs(b.price-currentPrice));
      for(const below of [true,false]){let shown=0;for(const battle of historical){
        if(shown>=3)break;
        if((battle.price<=currentPrice)!==below)continue;
        const anchor=chartBars.find(b=>Number(b.time)>=battle.breakTime);
        if(!anchor)continue;
        const x=timeScale.timeToCoordinate(anchor.time),y=this.series.priceToCoordinate(battle.price);
        if(x===null||y===null||!Number.isFinite(x)||!Number.isFinite(y)||x>=viewportWidth||y<0||y>this.overlay.clientHeight||occupiedHistorical.some(v=>Math.abs(v-y)<12))continue;
        const left=Math.max(0,x),width=viewportWidth-left;
        if(width<=0)continue;
        const color=battle.state==="waiting"?"#eab308":battle.side==="support"?"#22c55e":"#ef4444";
        const line=document.createElement("div");
        Object.assign(line.style,{position:"absolute",left:left+"px",top:(y-6)+"px",width:width+"px",height:"12px",overflow:"hidden",whiteSpace:"nowrap",fontSize:"10px",fontWeight:"bold",letterSpacing:"2px",color,pointerEvents:"none",zIndex:"24"});
        line.textContent="XXXXXXXXX ".repeat(Math.ceil(width/60)+1);
        fragment.appendChild(line);occupiedHistorical.push(y);shown++;
      }}
      for(const battle of this.battleZones){
        if(this.originalMoveDisplayStartTime!==null&&campaignDisplayTime(battle.startTime)<this.originalMoveDisplayStartTime)continue;
        const x1=timeScale.timeToCoordinate(battle.startTime as Time);
        const x2=timeScale.timeToCoordinate(battle.endTime as Time);
        const y=this.series.priceToCoordinate(battle.price);
        if(x1===null||x2===null||y===null||![x1,x2,y].every(Number.isFinite))continue;
        const left=Math.max(0,x1),right=Math.min(viewportWidth,x2);
        if(right<=left||y<0||y>this.overlay.clientHeight)continue;
        const line=document.createElement("div");
        const crossTile=encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="8" height="6" viewBox="0 0 8 6"><path d="M2 1 L6 5 M2 5 L6 1" fill="none" stroke="#3b82f6" stroke-width="1.2"/></svg>`);
        Object.assign(line.style,{position:"absolute",left:left+"px",top:(y-3)+"px",width:(right-left)+"px",height:"6px",backgroundImage:"url(data:image/svg+xml,"+crossTile+")",backgroundRepeat:"repeat-x",backgroundPosition:(x1-left)+"px center",pointerEvents:"none"});
        fragment.appendChild(line);
      }
    }
    if(this.historicalRangeVisible&&this.latestContext){
      const chartBars=this.latestContext.bars,last=Number(chartBars.at(-1)?.time??0);
      const all=(this.latestContext.historicalRanges??[]).filter(r=>r.breakTime<=last);
      const primary=all.filter(r=>!r.reactivated).at(-1);
      const selected=primary?[primary]:[];
      const day=(t:number)=>new Date(t*1000).toLocaleDateString("en-US",{timeZone:"America/New_York"});
      if(primary){for(const z of all.filter(r=>r!==primary&&day(r.breakTime)===day(primary.breakTime)).sort((a,b)=>Number(!!b.reactivated)-Number(!!a.reactivated)||b.breakTime-a.breakTime)){if(selected.length>=3)break;if(selected.some(r=>Math.min(r.high,z.high)>Math.max(r.low,z.low)))continue;selected.push(z);}}
      const occupied:number[]=[];
      for(const z of selected){
        const anchor=chartBars.find(b=>Number(b.time)>=z.breakTime);
        const broken=z.brokenTime!==undefined&&z.brokenTime<=last;
        const finish=broken?chartBars.find(b=>Number(b.time)>=z.brokenTime!):undefined;
        const x=anchor?timeScale.timeToCoordinate(anchor.time):null;
        const bx=finish?timeScale.timeToCoordinate(finish.time):null;
        const y1=this.series.priceToCoordinate(z.high),y2=this.series.priceToCoordinate(z.low);
        if(x===null||y1===null||y2===null||![x,y1,y2].every(Number.isFinite))continue;
        const left=Math.max(0,x),right=viewportWidth-6,height=this.overlay.clientHeight;
        const top=Math.max(0,Math.min(y1,y2)),bottom=Math.min(height,Math.max(y1,y2));
        if(right<=left||bottom<=top)continue;
        const split=broken&&bx!==null?Math.max(left,Math.min(right,bx)):right;
        const draw=(l:number,r:number,failed:boolean,labels:boolean)=>{
          if(r<=l)return;const color=failed?"#ef4444":"#eab308",area=document.createElement("div");
          Object.assign(area.style,{position:"absolute",left:l+"px",top:top+"px",width:(r-l)+"px",height:(bottom-top)+"px",background:failed?"rgba(239,68,68,.06)":"rgba(234,179,8,.09)",border:"1px solid "+color,boxSizing:"border-box",pointerEvents:"none"});fragment.appendChild(area);
          const line=(price:number,name:string,c:string,style:string)=>{const y=this.series.priceToCoordinate(price);if(y===null||!Number.isFinite(y)||y<0||y>height)return;const e=document.createElement("div");Object.assign(e.style,{position:"absolute",left:l+"px",top:y+"px",width:(r-l)+"px",borderTop:(name.startsWith("POC")?"2px ":"1px ")+style+" "+c,pointerEvents:"none"});fragment.appendChild(e);if(!labels||occupied.some(v=>Math.abs(v-y)<12))return;occupied.push(y);const label=document.createElement("span");label.textContent=name+" "+Number(price.toFixed(4));Object.assign(label.style,{position:"absolute",left:r+"px",top:Math.max(0,y-14)+"px",transform:"translateX(-100%)",color:c,fontSize:"10px",fontWeight:"600",whiteSpace:"nowrap",textShadow:"0 1px 3px #000",pointerEvents:"none"});fragment.appendChild(label);};
          line(z.poc,"POC ~"+z.profileTF,"#22c55e","dotted");line(z.high,failed?"HR BROKEN":z.reactivated?"HR RECLAIM":"HR HIGH",color,"solid");line(z.midpoint,"HR MID","#e5e7eb","dashed");line(z.lower25,"HR 25%","#eab308","dotted");line(z.low,"HR LOW",color,"solid");
        };
        draw(left,split,false,split>=right);if(split<right)draw(split,right,true,true);
      }
    }
    this.overlay.replaceChildren(fragment);
  }
}
