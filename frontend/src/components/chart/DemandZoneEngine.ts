// src/components/chart/DemandZoneEngine.ts

import type { Time, UTCTimestamp } from "lightweight-charts";
import type { CleanBar, DemandZone } from "./ChartTypes";
import { buildCanonicalStructureSnapshot } from "./studies/StructureStudy";
type CanonicalDemandStructure = ReturnType<typeof buildCanonicalStructureSnapshot>;

export type AutomaticDemandZoneSetup = "continuation" | "reversal";
export type AutomaticDemandZoneStatus =
  | "fresh"
  | "touched"
  | "partially-mitigated"
  | "invalidated";

/**
 * A demand zone confirmed by structure, not a manually drawn
 * rectangle. The selling formation includes both wicks.
 */
export interface AutomaticDemandZone {
  id: string;
  originIndex: number;
  originTime: Time;
  confirmationIndex: number;
  breakoutIndex?: number;
  swingConfirmationIndex?: number;
  confirmationTime: Time;
  higherHighIndex: number;
  higherHighTime: Time;
  higherHighPrice: number;
  layer: "internal" | "major";
  bottom: number;
  top: number;
  previousHigh: number;
  previousHigherLow?: number;
  setup: AutomaticDemandZoneSetup;
  status: AutomaticDemandZoneStatus;
  active: boolean;
  touchCount: number;
  mitigationPercent: number;
  invalidationIndex?: number;
  invalidationTime?: Time;
}

export interface AutomaticDemandZoneOptions {
  /** @deprecated Origins are determined by the structural high and selling swing. */
  maxOriginLookback?: number;
  /** @deprecated Structural confirmation does not require a fair value gap. */
  maxFvgBarsAfterBreak?: number;
  /** @deprecated Only candles that close below their open count as selling. */
  indecisionBodyPercent?: number;
  /** Keep reversal demand zones whose origin formed below the prior HL. */
  includeReversalZones?: boolean;
  maxZones?: number;
  structure?: CanonicalDemandStructure;
}

export interface DemandZoneOptions {
  extendBars?: number;
  bodyOnly?: boolean;
  symbol?: string;
  timeframe?: string;
}

const STORAGE_PREFIX = "chart.demandZones.v1";

function isFiniteBar(bar: CleanBar | undefined): bar is CleanBar {
  return Boolean(
    bar &&
      Number.isFinite(bar.open) &&
      Number.isFinite(bar.high) &&
      Number.isFinite(bar.low) &&
      Number.isFinite(bar.close),
  );
}

// Compare only with completed bars preceding the candidate. A long wick
// on an otherwise ordinary candle must not change the existing origin.
function oversizedDemandWick(bars: CleanBar[], index: number) {
  const { open, high, low, close } = bars[index];
  if (close >= open || Math.max(high - open, close - low) <= open - close) return false;
  const ranges = bars.slice(Math.max(0, index - 20), index)
    .map(b => b.high - b.low).filter(r => r > 0);
  if (ranges.length < 5) return false;
  // A gap can shift volatility quickly. Respect the most recent five
  // ranges too, so ordinary candles on the new leg remain eligible.
  const recent = ranges.slice(-5).sort((a, b) => a - b)[2];
  ranges.sort((a, b) => a - b);
  const mid = Math.floor(ranges.length / 2);
  const median = (ranges[mid] + ranges[ranges.length - 1 - mid]) / 2;
  return high - low + 1e-9 >= 3 * Math.max(median, recent);
}

// Stay within the selling leg. A rejected spike separates consecutive
// red groups. Never use the breakout or future bars as an origin.
function alternateDemandOrigin(bars: CleanBar[], start: number, end: number, originalHeight: number) {
  let lowestClose = bars[end].close;
  let i = end - 1;
  while (i >= start) {
    const bar = bars[i];
    if (bar.close >= bar.open || oversizedDemandWick(bars, i)) {
      lowestClose = Math.min(lowestClose, bar.close);
      i--;
      continue;
    }
    let top = bar.high, bottom = bar.low, groupClose = bar.close;
    while (i > start && bars[i-1].close < bars[i-1].open && !oversizedDemandWick(bars, i-1)) {
      i--;
      top = Math.max(top, bars[i].high);
      bottom = Math.min(bottom, bars[i].low);
      groupClose = Math.min(groupClose, bars[i].close);
    }
    if (bottom < top && top - bottom < originalHeight && lowestClose >= bottom && bars[end].close > top)
      return { index: i, bottom, top };
    lowestClose = Math.min(lowestClose, groupClose);
    i--;
  }
  return null;
}

// Select the selling swing before the confirmed bullish break.
export function findDemandOrigin(bars: CleanBar[], start: number, end: number) {
  if (start < 0 || end >= bars.length || start >= end) return null;
  // Find the latest completed pullback low, including equal-low retests.
  let low = end - 1;
  while (low > start && bars[low-1].low <= bars[low].low) low--;
  // A rising recovery can contain minor pauses. Use the latest local low
  // with a bearish candle at or immediately preceding the trough.
  for (let i=end-1; i>=start; i--) {
    if (bars[i].low <= bars[i+1].low && (i===start || bars[i].low <= bars[i-1].low)) {
      low=i; break;
    }
  }
  // The broken structural high bounds the pullback. A newer intervening
  // swing high can start a separate selling leg.
  let first=start;
  for (let i=low-1;i>start;i--) {
    if (bars[i].high > bars[i-1].high && bars[i].high > bars[i+1].high) { first=i; break; }
  }
  // Keep only the last uninterrupted group of red candles in this swing.
  let last = low;
  while (last >= first && bars[last].close >= bars[last].open) last--;
  if (last < first) return null;
  let redStart = last;
  while (redStart > first && bars[redStart-1].close < bars[redStart-1].open) redStart--;
  const reds = Array.from({ length: last - redStart + 1 }, (_, i) => redStart + i);
  const bottom=Math.min(...reds.map(i=>bars[i].low));
  const top=Math.max(...reds.map(i=>bars[i].high));
  if (reds.some(i => oversizedDemandWick(bars, i))) return alternateDemandOrigin(bars, first, end, top - bottom);
  if(top<=bottom || bars.slice(low+1,end+1).some(b=>b.close<bottom)) return null;
  return {index:reds[0],bottom,top};
}

// A red candle can set the high and also be the entire selling formation.
// Compare wick lows only through the confirmed break. Later candles belong
// to the zone's lifecycle and must never change its origin.
function originForHighBreak(bars: CleanBar[], reference: number, end: number) {
  const pivot = bars[reference];
  if (pivot && pivot.close < pivot.open && bars[end].close > pivot.high + 1e-9) {
    for (let i = reference + 1; i <= end; i++) {
      const bar = bars[i];
      if (bar.close < bar.open && bar.low < pivot.low) {
        return findDemandOrigin(bars, reference + 1, end);
      }
    }
    if (oversizedDemandWick(bars, reference)) return alternateDemandOrigin(bars, reference + 1, end, pivot.high - pivot.low);
    return { index: reference, bottom: pivot.low, top: pivot.high };
  }
  return findDemandOrigin(bars, reference + 1, end);
}

function evaluateLifecycle(
  bars: CleanBar[],
  zone: AutomaticDemandZone,
  reclaimedAt?: number,
): AutomaticDemandZone {
  let status: AutomaticDemandZoneStatus = reclaimedAt === undefined ? "fresh" : "touched";
  let touchCount = 0;
  let mitigationPercent = 0;
  let wasInside = false;
  const height = Math.max(zone.top - zone.bottom, 0.0000001);
  const startIndex =
    (reclaimedAt ?? Math.max(
      zone.breakoutIndex ?? zone.confirmationIndex,
      zone.higherHighIndex,
      zone.confirmationIndex,
    )) + 1;

  for (let index = startIndex; index < bars.length; index += 1) {
    const bar = bars[index];
    if (!isFiniteBar(bar)) continue;

    if (bar.close < zone.bottom) {
      return {
        ...zone,
        status: "invalidated",
        active: false,
        touchCount,
        mitigationPercent: 100,
        invalidationIndex: index,
        invalidationTime: bar.time,
      };
    }

    const inside = bar.low <= zone.top && bar.high >= zone.bottom;
    if (inside && !wasInside) touchCount += 1;

    if (inside) {
      const depth = Math.max(
        0,
        Math.min(1, (zone.top - bar.low) / height),
      );
      mitigationPercent = Math.max(mitigationPercent, depth * 100);
      status =
        mitigationPercent > 5 ? "partially-mitigated" : "touched";
    }

    wasInside = inside;
  }

  return {
    ...zone,
    status,
    active: true,
    touchCount,
    mitigationPercent: Math.round(mitigationPercent),
  };
}

type DemandTrigger = Pick<CanonicalDemandStructure["breaks"][number],
  "index" | "referenceIndex" | "price" | "layer">;

// Native breaks establish direction. Within a bullish leg a red high can
// be passed by the very next wick, so it may never become a native pivot.
// Keep this extra confirmation local to demand, without emitting a BOS.
function demandTriggers(completed: CleanBar[], structure: CanonicalDemandStructure) {
  const triggers: DemandTrigger[] = [];
  const breaks = structure.breaks
    .filter(b => b.index < completed.length && b.referenceIndex >= 0 && b.referenceIndex < b.index)
    .sort((a, b) => a.index - b.index || Number(a.layer === "internal") - Number(b.layer === "internal"));
  let next = 0;
  let trend: "neutral" | "bullish" | "bearish" = "neutral";
  let peak: number | undefined;
  let pending: { index: number; layer: DemandTrigger["layer"] } | undefined;

  for (let i = 0; i < completed.length; i++) {
    const candle = completed[i];
    // Resolve external/major changes before internal breaks on this bar.
    while (next < breaks.length && breaks[next].index === i) {
      const br = breaks[next++];
      const bullish = br.side === "high";
      if (bullish ? candle.close <= br.price + 1e-9 : candle.close >= br.price - 1e-9) continue;
      if (br.layer !== "internal") {
        if (!bullish) {
          trend = "bearish";
          peak = undefined;
          pending = undefined;
        } else if (trend !== "bearish" || br.label.endsWith("CHoCH")) {
          trend = "bullish";
        }
      }
      if (!bullish || trend !== "bullish") continue;
      if (pending && pending.index === br.referenceIndex) {
        // A higher intervening wick still has to be cleared, even if a
        // native break references the original, lower high.
        if (br.layer !== "internal") pending.layer = br.layer;
        if (peak !== undefined && candle.close <= peak + 1e-9) continue;
        triggers.push({ ...br, layer: pending.layer, price: peak ?? br.price });
        pending = undefined;
        continue;
      }
      triggers.push(br);
    }
    if (trend !== "bullish") continue;
    if (peak === undefined) {
      peak = candle.high;
      continue;
    }

    const red = candle.close < candle.open;
    if (pending && red && candle.low < completed[pending.index].low) {
      pending = undefined;
    }
    // Compare with prior wicks before incorporating the current high.
    if (pending && candle.close > peak + 1e-9) {
      triggers.push({ index: i, referenceIndex: pending.index, price: peak, layer: pending.layer });
      pending = undefined;
    }
    if (candle.high > peak) {
      if (red && !pending) pending = { index: i, layer: "internal" };
      peak = candle.high;
    }
  }
  return triggers;
}

/** Use completed candles for both structural and continuation demand. */
export function buildAutomaticDemandZones(bars: CleanBar[], options: AutomaticDemandZoneOptions = {}): AutomaticDemandZone[] {
  if (bars.length<4 || bars.some(b=>!isFiniteBar(b))) return [];
  const structure=options.structure ?? buildCanonicalStructureSnapshot(bars);
  const completed=bars.slice(0,structure.asOfIndex+1);
  const zones: AutomaticDemandZone[]=[];
  for (const br of demandTriggers(completed, structure)) {
    const origin = originForHighBreak(bars, br.referenceIndex, br.index);
    if (!origin) continue;
    const layer=br.layer==="internal" ? "internal" : "major";
    const prior=structure.confirmedPoints.filter(p=>p.side==="low" && p.layer===br.layer && p.index<origin.index && p.confirmationIndex<br.index).sort((a,b)=>b.index-a.index)[0];
    const setup=prior && origin.bottom>prior.wickPrice ? "continuation" : "reversal";
    if(setup==="reversal" && options.includeReversalZones===false) continue;
    const existing=zones.find(z=>z.originIndex===origin.index && z.bottom===origin.bottom && z.top===origin.top);
    if(existing) { if(layer==="major" && existing.layer==="internal" && (existing.invalidationIndex===undefined || existing.invalidationIndex>br.index)) existing.layer="major"; continue; }
    const zone: AutomaticDemandZone={id:"auto-demand-"+String(bars[origin.index].time),originIndex:origin.index,originTime:bars[origin.index].time,confirmationIndex:br.index,confirmationTime:bars[br.index].time,breakoutIndex:br.index,higherHighIndex:br.index,higherHighTime:bars[br.index].time,higherHighPrice:bars[br.index].high,layer,bottom:origin.bottom,top:origin.top,previousHigh:br.price,previousHigherLow:prior?.wickPrice,setup,status:"fresh",active:true,touchCount:0,mitigationPercent:0};
    zones.push(evaluateLifecycle(completed,zone));
  }
  return zones.slice(-Math.max(1,options.maxZones??24));
}

// Draw a single continuous band per origin. Its current status still
// changes only on a completed close below the floor or above the ceiling.
// Undefined keeps the native display on other timeframes. Null waits for protection.
export function chartDemandZones(bars: CleanBar[], structure: CanonicalDemandStructure, demandStartMs?:number|null) {
  if (demandStartMs === null) return [];
  const zones = buildAutomaticDemandZones(bars, {
    structure, includeReversalZones: true, maxZones: Number.MAX_SAFE_INTEGER,
  });
  const completed = bars.slice(0, structure.asOfIndex + 1);
  const kept: AutomaticDemandZone[] = [];
  // Chart classification only. A new intraday high on the confirming
  // impulse promotes the existing band without changing alert triggers.
  const dayKey = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York" });
  let day = "", peak = -Infinity;
  const newHigh = completed.map(bar => {
    // A protected leg spans midnight. Its highest wick stays the reference
    // even if a local structural break starts a new trading day.
    const time = Number(bar.time) * 1000;
    if (demandStartMs !== undefined && time < demandStartMs) return false;
    const key = demandStartMs === undefined ? dayKey.format(time) : "protected";
    if (key !== day) { day = key; peak = -Infinity; }
    const higher = peak !== -Infinity && bar.high > peak + 1e-9;
    peak = Math.max(peak, bar.high);
    return higher;
  });
  for (const original of zones) {
    // Exclude earlier origins before grouping so they cannot absorb current demand.
    if (demandStartMs !== undefined && Number(bars[original.originIndex].time)*1000 < demandStartMs) continue;
    let higher = newHigh[original.confirmationIndex];
    for (let i = original.confirmationIndex + 1; !higher && i < completed.length; i++) {
      const bar = completed[i];
      if (bar.low <= original.top || bar.close <= bar.open || bar.high <= completed[i-1].high) break;
      higher = newHigh[i];
    }
    if (higher) original.layer = "major";
    else if (demandStartMs !== undefined) original.layer = "internal";
    const nested = kept.some(parent => {
      // A broken internal band no longer owns this price range.
      if (parent.layer === "internal" && parent.invalidationIndex !== undefined &&
          original.originIndex >= parent.invalidationIndex) return false;
      if (original.bottom >= parent.bottom && original.bottom <= parent.top) {
        // A later pullback can dip into the first base and still launch
        // a distinct leg. Keep it only when most of the new band is above
        // the parent and a closed bar clears the entire first push.
        if (original.originIndex > parent.confirmationIndex &&
            original.top - parent.top > (original.top - original.bottom) / 2 + 1e-9) {
          let peak = parent.higherHighPrice;
          for (let i = parent.confirmationIndex + 1; i < original.originIndex; i++) {
            peak = Math.max(peak, completed[i].high);
          }
          if (peak > parent.top && completed[original.confirmationIndex].close > peak + 1e-9) return false;
        }
        if (original.layer === "major") parent.layer = "major";
        return true;
      }
      if (original.top > parent.top || original.top <= parent.bottom) return false;
      const width = original.top - original.bottom;
      // A smaller retest can wick below the floor. Require more than
      // half inside and keep independent lower ranges.
      return width <= parent.top - parent.bottom &&
        (original.bottom >= parent.bottom || original.top - parent.bottom > width / 2);
    });
    if (nested) continue;
    let zone = original;
    while (zone.layer !== "internal" && zone.invalidationIndex !== undefined) {
      let next = zone.invalidationIndex + 1;
      while (next < completed.length && completed[next].close <= original.top) next++;
      if (next >= completed.length) break;
      zone = evaluateLifecycle(completed, {
        ...original, active: true, invalidationIndex: undefined, invalidationTime: undefined,
      }, next);
    }
    kept.push(zone);
  }
  // Emphasize fresh demand and the newest active base. A tested base
  // keeps its original coordinates, active state and alert eligibility.
  const latest = kept.reduce<AutomaticDemandZone | undefined>((best, zone) =>
    zone.active && (!best || zone.confirmationIndex >= best.confirmationIndex) ? zone : best, undefined);
  return kept.filter((zone,i) => zone.active || zone.layer === "internal" || (demandStartMs === undefined && i >= kept.length - 24)).map(zone => {
    const tested = zone.active && zone.status !== "fresh";
    const name = zone.layer === "internal" ? "INTERNAL DEMAND" : "DEMAND";
    const detail = zone.status === "partially-mitigated"
      ? zone.mitigationPercent + "% MITIGATED" : "TAPPED";
    return {
      zone, startIndex: zone.originIndex, endIndex: zone.layer === "internal" ? (zone.invalidationIndex ?? structure.asOfIndex) : structure.asOfIndex,
      extend: zone.layer !== "internal" || zone.invalidationIndex === undefined,
      color: !zone.active ? "#16a34a" : tested && zone !== latest ? "#609b79" : "#22c55e",
      label: !zone.active ? (zone.layer === "internal" ? "" : "OLD DEMAND")
        : tested ? name + " · " + detail : name,
    };
  });
}

function normalizeSymbol(symbol?: string): string {
  return String(symbol || "SPY")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.-]/g, "_");
}

function normalizeTimeframe(timeframe?: string): string {
  return String(timeframe || "5m")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, "_");
}

function makeStorageKey(
  symbol?: string,
  timeframe?: string,
): string {
  return `${STORAGE_PREFIX}.${normalizeSymbol(
    symbol,
  )}.${normalizeTimeframe(timeframe)}`;
}

function canUseLocalStorage(): boolean {
  try {
    return typeof window !== "undefined" && !!window.localStorage;
  } catch {
    return false;
  }
}

function cloneZone(zone: DemandZone): DemandZone {
  return JSON.parse(JSON.stringify(zone)) as DemandZone;
}

/**
 * Existing manual-zone storage API. Automatic detection is exposed through
 * detect() and buildAutomaticDemandZones() so manual drawings remain separate.
 */
export class DemandZoneEngine {
  private zones = new Map<string, DemandZone>();
  private extendBars: number;
  private bodyOnly: boolean;
  private symbol: string;
  private timeframe: string;
  private storageKey: string;

  constructor(options?: DemandZoneOptions) {
    this.extendBars = options?.extendBars ?? 500;
    this.bodyOnly = options?.bodyOnly ?? false;
    this.symbol = normalizeSymbol(options?.symbol);
    this.timeframe = normalizeTimeframe(options?.timeframe);
    this.storageKey = makeStorageKey(
      this.symbol,
      this.timeframe,
    );
    this.load();
  }

  detect(
    bars: CleanBar[],
    options: AutomaticDemandZoneOptions = {},
  ): AutomaticDemandZone[] {
    return buildAutomaticDemandZones(bars, options);
  }

  setWorkspace(symbol: string, timeframe: string): void {
    this.symbol = normalizeSymbol(symbol);
    this.timeframe = normalizeTimeframe(timeframe);
    this.storageKey = makeStorageKey(
      this.symbol,
      this.timeframe,
    );
    this.load();
  }

  getAll(): DemandZone[] {
    return [...this.zones.values()].map(cloneZone);
  }

  clear(): void {
    this.zones.clear();
    this.save();
  }

  remove(id: string): void {
    this.zones.delete(id);
    this.save();
  }

  createFromCandle(candle: CleanBar): DemandZone {
    const top = this.bodyOnly
      ? Math.max(candle.open, candle.close)
      : candle.high;
    const bottom = this.bodyOnly
      ? Math.min(candle.open, candle.close)
      : candle.low;

    const zone: DemandZone = {
      id: crypto.randomUUID(),
      candleTime: candle.time as UTCTimestamp,
      startTime: candle.time as UTCTimestamp,
      endTime: (Number(candle.time) +
        this.extendBars) as UTCTimestamp,
      top,
      bottom,
      color: "#00ff00",
      fill: "rgba(0,255,0,.18)",
      visible: true,
    };

    this.zones.set(zone.id, zone);
    this.save();
    return cloneZone(zone);
  }

  update(id: string, top: number, bottom: number): void {
    const zone = this.zones.get(id);
    if (!zone) return;

    zone.top = top;
    zone.bottom = bottom;
    this.save();
  }

  setVisible(id: string, visible: boolean): void {
    const zone = this.zones.get(id);
    if (!zone) return;

    zone.visible = visible;
    this.save();
  }

  setColor(id: string, border: string, fill: string): void {
    const zone = this.zones.get(id);
    if (!zone) return;

    zone.color = border;
    zone.fill = fill;
    this.save();
  }

  extend(id: string, bars: number): void {
    const zone = this.zones.get(id);
    if (!zone) return;

    zone.endTime = (Number(zone.startTime) + bars) as UTCTimestamp;
    this.save();
  }

  findAtPrice(price: number): DemandZone | null {
    for (const zone of this.zones.values()) {
      if (price >= zone.bottom && price <= zone.top) {
        return cloneZone(zone);
      }
    }

    return null;
  }

  invalidateBrokenZones(currentPrice: number): void {
    let changed = false;

    for (const zone of this.zones.values()) {
      if (currentPrice < zone.bottom && zone.visible) {
        zone.visible = false;
        changed = true;
      }
    }

    if (changed) this.save();
  }

  serialize(): string {
    return JSON.stringify([...this.zones.values()]);
  }

  deserialize(json: string): void {
    this.zones.clear();

    try {
      const zones = JSON.parse(json) as DemandZone[];

      for (const zone of zones) {
        if (zone?.id) {
          this.zones.set(zone.id, cloneZone(zone));
        }
      }

      this.save();
    } catch {
      this.zones.clear();
      this.save();
    }
  }

  private load(): void {
    this.zones.clear();
    if (!canUseLocalStorage()) return;

    const saved = window.localStorage.getItem(this.storageKey);
    if (!saved) return;

    try {
      const zones = JSON.parse(saved) as DemandZone[];
      if (!Array.isArray(zones)) return;

      for (const zone of zones) {
        if (zone?.id) {
          this.zones.set(zone.id, cloneZone(zone));
        }
      }
    } catch (error) {
      console.warn(
        "[DemandZoneEngine] failed to load zones",
        error,
      );
    }
  }

  private save(): void {
    if (!canUseLocalStorage()) return;

    try {
      window.localStorage.setItem(
        this.storageKey,
        this.serialize(),
      );
    } catch (error) {
      console.warn(
        "[DemandZoneEngine] failed to save zones",
        error,
      );
    }
  }
}
