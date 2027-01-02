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
  originalTop?: number;
  expandedAtIndex?: number;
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

// One wick-to-wick origin. The breakout bar is never its own base.
export function findDemandOrigin(bars: CleanBar[], start: number, end: number) {
  let fallback=-1;
  for(let i=Math.min(end,bars.length)-1;i>=Math.max(0,start);i--){
    const b=bars[i];
    if(!isFiniteBar(b)||b.high<=b.low)continue;
    if(b.close<b.open)return {index:i,bottom:b.low,top:b.high};
    if(fallback<0 && b.close>b.open)fallback=i;
  }
  return fallback<0?null:{index:fallback,bottom:bars[fallback].low,top:bars[fallback].high};
}
function evaluateLifecycle(bars: CleanBar[], zone: AutomaticDemandZone): AutomaticDemandZone {
  const z:AutomaticDemandZone={...zone,originalTop:zone.top};
  let inside=false;
  for(let i=z.confirmationIndex+1;i<bars.length;i++){
    const b=bars[i]; if(!isFiniteBar(b))continue;
    if(!z.active){
      if(b.close>z.top){z.active=true;z.status="touched";z.invalidationIndex=undefined;z.invalidationTime=undefined;inside=false;}
      continue;
    }
    const overlap=b.low<=z.top&&b.high>=z.bottom;
    if(overlap&&!inside)z.touchCount++;
    if(overlap){z.mitigationPercent=Math.max(z.mitigationPercent,Math.round(100*Math.max(0,Math.min(1,(z.top-b.low)/(z.top-z.bottom)))));z.status=z.mitigationPercent>5?"partially-mitigated":"touched";}
    if(b.close<z.bottom){z.active=false;z.status="invalidated";z.invalidationIndex=i;z.invalidationTime=b.time;z.mitigationPercent=100;}
    inside=overlap;
  }
  return z;
}
// A strict higher wick confirms one base per move.
export function buildAutomaticDemandZones(bars: CleanBar[], options: AutomaticDemandZoneOptions={}): AutomaticDemandZone[]{
  const snap=options.structure??buildCanonicalStructureSnapshot(bars);
  const closed=bars.slice(0,Math.max(0,snap.asOfIndex+1));
  if(closed.length<2 || closed.some(b=>!isFiniteBar(b)))return [];
  const lows=new Map<number,number>();
  for(const p of snap.confirmedPoints??[]){
    if(p.side!=="low" || p.layer==="internal" || p.index<0 || p.confirmationIndex<p.index)continue;
    lows.set(p.confirmationIndex,Math.max(lows.get(p.confirmationIndex)??-1,p.index));
  }
  // A closed external downside break can establish a new nested leg.
  // Wait for the first higher low after the bottom of that selloff.
  const down=new Set((snap.breaks??[]).filter(e=>e.side==="low" && e.layer==="external" &&
    e.index<=snap.asOfIndex && e.referenceIndex>=0 && e.referenceIndex<e.index &&
    (e.label==="BOS" || e.label==="CHoCH") && !snap.lines?.some(l=>l.id===e.id && l.pending) &&
    closed[e.index].close<Math.min(e.price,closed[e.referenceIndex].low)).map(e=>e.index));
  let falling=false;
  for(let i=1;i<closed.length;i++){
    if(falling && closed[i].low>closed[i-1].low){
      lows.set(i,i-1);
      falling=false;
    }
    if(down.has(i))falling=true;
  }
  const zones:AutomaticDemandZone[]=[];
  let peak=closed[0].high, base=-1, inner=-Infinity, innerAt=-1;
  let promotedBase=-1;
  let greenFallback=closed[0].close>closed[0].open?0:-1;
  let red=closed[0].close<closed[0].open?0:-1;
  for(let i=1;i<closed.length;i++){
    const b=closed[i];
    if(base>=0 && b.low<closed[base].low)base=-1;
    const low=lows.get(i);
    if(low!==undefined && low>base && (base<0 || closed[low].low<closed[base].low)){
      base=low;
      inner=-Infinity;
      innerAt=-1;
      // Backfill the running high only. Never backdate a break.
      for(let j=base+1;j<i;j++){
        if(closed[j].low<closed[base].low){base=-1;break;}
        if(closed[j].high>inner){inner=closed[j].high;innerAt=j;}
      }
      if(b.low<closed[low].low)base=-1;
    }
    const major=b.high>peak;
    // Require a bullish advance off the low and a distinct higher pullback.
    // A green fallback needs a separate base, never the preceding breakout.
    const pullback=red>=innerAt?red:greenFallback;
    const nested=base>=0 && innerAt>base && pullback>=innerAt && b.high>inner && b.high<peak &&
      closed[pullback].low>closed[base].low &&
      closed.slice(base+1,pullback).some(x=>x.close>x.open && x.high>closed[base].close);
    const origin=major?(red>=0?red:greenFallback>=0?greenFallback:promotedBase):pullback;
    if((major || nested) && origin>=0){
      const o=closed[origin];
      const prior=zones.at(-1);
      if(prior && prior.originIndex===origin){
        // A single push can clear both levels. Keep its first confirmation.
        if(major)prior.layer="major";
      }else if(o.high>o.low){
        zones.push({id:"auto-demand-"+String(o.time),originIndex:origin,originTime:o.time,
          confirmationIndex:i,confirmationTime:b.time,breakoutIndex:i,higherHighIndex:i,
          higherHighTime:b.time,higherHighPrice:b.high,previousHigh:major?peak:inner,
          layer:major?"major":"internal",bottom:o.low,top:o.high,setup:"continuation",
          status:"fresh",active:true,touchCount:0,mitigationPercent:0});
      }
    }
    if(nested){
      // A confirmed internal base consumes earlier candidates. If the
      // same push clears the outer high, promote it without duplicating it.
      promotedBase=origin;
      red=-1;
    }
    if(major)promotedBase=-1;
    if(major || nested)greenFallback=-1;
    else if(b.close>b.open)greenFallback=i;
    if(major){peak=b.high;red=-1;base=-1;}
    if(base>=0 && i>base && b.high>inner){
      if(greenFallback===i && innerAt>=0)greenFallback=-1;
      inner=b.high;innerAt=i;
    }
    if(b.close<b.open)red=i;
  }
  return zones.map(z=>evaluateLifecycle(closed,z)).slice(-Math.max(1,options.maxZones??Number.MAX_SAFE_INTEGER));
}

export function chartDemandZones(bars:CleanBar[],structure:CanonicalDemandStructure,_demandStartMs?:number|null){
  const zones=buildAutomaticDemandZones(bars,{structure});
  const latest=zones.filter(z=>z.active).at(-1);
  return zones.map(zone=>{
    const name=zone.layer==="internal"?"INTERNAL DEMAND":"DEMAND";
    const tested=zone.active&&zone.status!=="fresh";
    const detail=zone.status==="partially-mitigated"?zone.mitigationPercent+"% MITIGATED":"TAPPED";
    return {zone,startIndex:zone.originIndex,endIndex:zone.invalidationIndex??structure.asOfIndex,
      extend:zone.active,color:!zone.active?"#16a34a":tested&&zone!==latest?"#609b79":"#22c55e",
      label:!zone.active?"OLD DEMAND":tested?name+" "+String.fromCharCode(183)+" "+detail:name};
  });
}

// The last downside structure break followed by a new outer high starts
// a fresh leg. Preserve the origin across the overnight gap.
export function demandLegStart(bars:CleanBar[],snap:CanonicalDemandStructure){
  const last=Math.min(snap.asOfIndex,bars.length-1);
  if(last<1)return 0;
  const breaks=new Set(snap.breaks.filter(e=>e.layer!=="internal" && e.side==="low" &&
    e.index<=last && e.referenceIndex>=0 && e.referenceIndex<e.index &&
    (e.label==="BOS"||e.label==="CHoCH") && !snap.lines?.some(l=>l.id===e.id&&l.pending) &&
    bars[e.index].close<Math.min(e.price,bars[e.referenceIndex].low)).map(e=>e.index));
  let high=bars[0].high, low=-1, start=0, lastRed=-1;
  let floor=bars[0].low;
  // A close below the entire prior range also qualifies when a short
  // feed window has no labeled external break.

  for(let i=1;i<=last;i++){
    const b=bars[i];
    if((breaks.has(i) || b.close<floor) && low<0)low=i;
    floor=Math.min(floor,b.low);
    if(low>=0 && b.low<bars[low].low)low=i;
    if(b.high>high){
      if(low>=0){
        start=lastRed>=0 && lastRed<low?lastRed:low;
        low=-1;
      }
      high=b.high;
      lastRed=-1;
    }
    if(b.close<b.open)lastRed=i;
  }
  return start;
}

export function demandDrawings(bars:CleanBar[],snap:CanonicalDemandStructure,all:ReturnType<typeof chartDemandZones>){
  const start=demandLegStart(bars,snap);
  const leg=all.filter(d=>d.startIndex>=start && d.zone.confirmationIndex<=snap.asOfIndex);
  return leg.filter(({zone:z})=>{
    if(!z.active && z.layer==="internal")return false;
    return !leg.some(({zone:p})=>p.originIndex<z.originIndex &&
      p.bottom<=z.bottom && p.top>=z.top && p.active &&
      (z.layer==="internal" || p.layer==="major"));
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
