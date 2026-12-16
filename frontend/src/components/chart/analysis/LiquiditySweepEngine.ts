import { buildCanonicalStructureSnapshot } from "../studies/StructureStudy";
import type { CleanBar } from "../ChartTypes";

export type LiquiditySide = "buy-side" | "sell-side";
export type LiquidityEventType = "sweep" | "break";
export type LiquidityPoolSource =
  | "repeated-touch"
  | "structure"
  | "demand-zone"
  | "supply-zone";

export interface LiquidityPool {
  side: LiquiditySide;
  price: number;
  touches: number;
  firstTouchIndex: number;
  lastTouchIndex: number;
  establishedIndex: number;
  source: LiquidityPoolSource;
  zoneBottom?: number;
  zoneTop?: number;
  validUntilIndex?: number;
}

export interface LiquidityEvent {
  type: LiquidityEventType;
  side: LiquiditySide;
  direction: "bullish" | "bearish";
  price: number;
  touches: number;
  barIndex: number;
  confirmationBarIndex?: number;
  reclaimed: boolean;
  source: LiquidityPoolSource;
}

export interface LiquidityAnalysis {
  pools: LiquidityPool[];
  sweepEvents: LiquidityEvent[];
  latestEvent?: LiquidityEvent;
  nearestAbove?: LiquidityPool;
  nearestBelow?: LiquidityPool;
  equalHighs: boolean;
  equalLows: boolean;
  confidence: number;
}

export interface LiquidityStructurePoint {
  type: "HH" | "HL" | "LH" | "LL";
  index: number;
  price: number;
  confirmationIndex?: number;
}

export interface LiquidityZone {
  originIndex: number;
  bottom: number;
  top: number;
  active?: boolean;
  invalidationIndex?: number;
}

export interface LiquidityStructureLevels {
  swingHigh?: number;
  swingLow?: number;
  points?: readonly LiquidityStructurePoint[];
}

/**
 * Liquidity-sweep rules are intentionally strict.
 *
 * A sweep is NOT a local pivot poke. It must attack meaningful liquidity:
 *   1) the active confirmed HH / LL from market structure, or
 *   2) a major equal-high / equal-low pool built from 3+ well-separated touches.
 *
 * Then the sweep candle itself must WICK beyond that level and CLOSE back on
 * the protected side. Price must also hold the reclaim on the next candle.
 * If price accepts beyond the level, that is a breakout/breakdown, not LS.
 *
 * Demand/supply zones are deliberately NOT standalone LS anchors. They may be
 * important context, but they no longer create LS labels by themselves. This
 * prevents zone-heavy charts from flooding with false sweep labels.
 */

const PIVOT_STRENGTH = 3;
const MAJOR_POOL_MIN_TOUCHES = 3;
const MAJOR_POOL_MIN_TOUCH_SEPARATION = 8;
const MAJOR_POOL_MIN_SPAN_BARS = 24;
const ARM_AWAY_BARS = 2;
const HOLD_CONFIRM_BARS = 1;
const EVENT_PERSISTENCE_BARS = 8;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function trueRange(bar: CleanBar, previous?: CleanBar): number {
  if (!previous) return Math.max(0, bar.high - bar.low);
  return Math.max(
    bar.high - bar.low,
    Math.abs(bar.high - previous.close),
    Math.abs(bar.low - previous.close),
  );
}

function averageTrueRange(bars: readonly CleanBar[], endIndex = bars.length - 1, length = 14): number {
  if (!bars.length) return 0;
  const safeEnd = clamp(endIndex, 0, bars.length - 1);
  const start = Math.max(0, safeEnd - length + 1);
  let total = 0;
  let count = 0;
  for (let index = start; index <= safeEnd; index += 1) {
    total += trueRange(bars[index], index > 0 ? bars[index - 1] : undefined);
    count += 1;
  }
  return count ? total / count : 0;
}

function levelTolerance(bars: readonly CleanBar[]): number {
  const price = Math.abs(bars.at(-1)?.close ?? 0);
  const atr = averageTrueRange(bars);
  return Math.max(0.0001, price * 0.00035, atr * 0.07);
}

function isPivotHigh(bars: readonly CleanBar[], index: number): boolean {
  const high = bars[index].high;
  for (let offset = 1; offset <= PIVOT_STRENGTH; offset += 1) {
    if (bars[index - offset].high >= high || bars[index + offset].high > high) return false;
  }
  return true;
}

function isPivotLow(bars: readonly CleanBar[], index: number): boolean {
  const low = bars[index].low;
  for (let offset = 1; offset <= PIVOT_STRENGTH; offset += 1) {
    if (bars[index - offset].low <= low || bars[index + offset].low < low) return false;
  }
  return true;
}

type Candidate = {
  side: LiquiditySide;
  price: number;
  index: number;
};

type CandidateCluster = {
  side: LiquiditySide;
  anchorPrice: number;
  outsidePrice: number;
  touchIndices: number[];
  touchPrices: number[];
};

function buildMajorRepeatedPools(
  bars: readonly CleanBar[],
  tolerance: number,
): LiquidityPool[] {
  const candidates: Candidate[] = [];
  for (let index = PIVOT_STRENGTH; index < bars.length - PIVOT_STRENGTH; index += 1) {
    if (isPivotHigh(bars, index)) {
      candidates.push({ side: "buy-side", price: bars[index].high, index });
    }
    if (isPivotLow(bars, index)) {
      candidates.push({ side: "sell-side", price: bars[index].low, index });
    }
  }

  const clusters: CandidateCluster[] = [];

  for (const candidate of candidates) {
    const cluster = clusters.find(
      (item) =>
        item.side === candidate.side &&
        Math.abs(candidate.price - item.anchorPrice) <= tolerance,
    );

    if (!cluster) {
      clusters.push({
        side: candidate.side,
        anchorPrice: candidate.price,
        outsidePrice: candidate.price,
        touchIndices: [candidate.index],
        touchPrices: [candidate.price],
      });
      continue;
    }

    const lastTouchIndex = cluster.touchIndices.at(-1) ?? candidate.index;
    if (candidate.index - lastTouchIndex < MAJOR_POOL_MIN_TOUCH_SEPARATION) continue;

    cluster.touchIndices.push(candidate.index);
    cluster.touchPrices.push(candidate.price);
    cluster.anchorPrice =
      cluster.touchPrices.reduce((sum, price) => sum + price, 0) /
      cluster.touchPrices.length;
    cluster.outsidePrice =
      cluster.side === "buy-side"
        ? Math.max(cluster.outsidePrice, candidate.price)
        : Math.min(cluster.outsidePrice, candidate.price);
  }

  return clusters
    .filter((cluster) => {
      if (cluster.touchIndices.length < MAJOR_POOL_MIN_TOUCHES) return false;
      const first = cluster.touchIndices[0];
      const last = cluster.touchIndices.at(-1) ?? first;
      return last - first >= MAJOR_POOL_MIN_SPAN_BARS;
    })
    .map((cluster) => {
      const first = cluster.touchIndices[0];
      const last = cluster.touchIndices.at(-1) ?? first;
      return {
        side: cluster.side,
        price: cluster.outsidePrice,
        touches: cluster.touchIndices.length,
        firstTouchIndex: first,
        lastTouchIndex: last,
        establishedIndex: cluster.touchIndices[MAJOR_POOL_MIN_TOUCHES - 1],
        source: "repeated-touch" as const,
      };
    });
}

function addStructurePools(
  pools: LiquidityPool[],
  structure: LiquidityStructureLevels,
  lastBarIndex: number,
): void {
  const points = structure.points ?? [];

  const confirmationIndex = (point: LiquidityStructurePoint) =>
    Math.max(point.index, point.confirmationIndex ?? point.index);

  const addType = (type: "HH" | "LL", side: LiquiditySide) => {
    const typed = points
      .filter((point) => point.type === type && finite(point.price))
      .slice()
      .sort((left, right) => confirmationIndex(left) - confirmationIndex(right));

    for (let index = 0; index < typed.length; index += 1) {
      const point = typed[index];
      const next = typed[index + 1];
      const establishedIndex = confirmationIndex(point);
      pools.push({
        side,
        price: point.price,
        touches: 1,
        firstTouchIndex: point.index,
        lastTouchIndex: point.index,
        establishedIndex,
        validUntilIndex: next
          ? Math.max(establishedIndex, confirmationIndex(next) - 1)
          : lastBarIndex,
        source: "structure",
      });
    }
  };

  addType("HH", "buy-side");
  addType("LL", "sell-side");

  // Compatibility fallback when a caller only supplies swingHigh/swingLow.
  // These fallback levels are current-only and intentionally short lived.
  if (!points.length) {
    if (finite(structure.swingHigh)) {
      pools.push({
        side: "buy-side",
        price: structure.swingHigh,
        touches: 1,
        firstTouchIndex: Math.max(0, lastBarIndex - EVENT_PERSISTENCE_BARS),
        lastTouchIndex: Math.max(0, lastBarIndex - EVENT_PERSISTENCE_BARS),
        establishedIndex: Math.max(0, lastBarIndex - EVENT_PERSISTENCE_BARS),
        validUntilIndex: lastBarIndex,
        source: "structure",
      });
    }
    if (finite(structure.swingLow)) {
      pools.push({
        side: "sell-side",
        price: structure.swingLow,
        touches: 1,
        firstTouchIndex: Math.max(0, lastBarIndex - EVENT_PERSISTENCE_BARS),
        lastTouchIndex: Math.max(0, lastBarIndex - EVENT_PERSISTENCE_BARS),
        establishedIndex: Math.max(0, lastBarIndex - EVENT_PERSISTENCE_BARS),
        validUntilIndex: lastBarIndex,
        source: "structure",
      });
    }
  }
}

function deduplicatePools(pools: readonly LiquidityPool[], tolerance: number): LiquidityPool[] {
  const sorted = pools
    .slice()
    .sort((left, right) => left.establishedIndex - right.establishedIndex);
  const result: LiquidityPool[] = [];

  for (const pool of sorted) {
    const existing = result.find(
      (candidate) =>
        candidate.side === pool.side &&
        Math.abs(candidate.price - pool.price) <= tolerance &&
        Math.abs(candidate.establishedIndex - pool.establishedIndex) <= 3,
    );

    if (!existing) {
      result.push({ ...pool });
      continue;
    }

    // Confirmed HH/LL always wins over an equal-high/equal-low cluster.
    if (pool.source === "structure" && existing.source !== "structure") {
      Object.assign(existing, pool);
    } else {
      existing.touches = Math.max(existing.touches, pool.touches);
    }
  }

  return result;
}

function awayFromLevel(
  bar: CleanBar,
  pool: LiquidityPool,
  atr: number,
  tolerance: number,
): boolean {
  const distance = Math.max(tolerance * 2, atr * 0.30);
  return pool.side === "buy-side"
    ? bar.close <= pool.price - distance
    : bar.close >= pool.price + distance;
}

function acceptedBeyondLevel(
  bar: CleanBar,
  pool: LiquidityPool,
  atr: number,
  tolerance: number,
): boolean {
  const acceptance = Math.max(tolerance * 1.5, atr * 0.12);
  return pool.side === "buy-side"
    ? bar.close >= pool.price + acceptance
    : bar.close <= pool.price - acceptance;
}

function strictWickSweep(
  bar: CleanBar,
  pool: LiquidityPool,
  atr: number,
  tolerance: number,
): boolean {
  const range = Math.max(0, bar.high - bar.low);
  if (range <= 0) return false;

  const bodyHigh = Math.max(bar.open, bar.close);
  const bodyLow = Math.min(bar.open, bar.close);
  const body = Math.max(0, bodyHigh - bodyLow);
  const minPenetration = Math.max(tolerance, atr * 0.08);
  const reclaimBuffer = Math.max(tolerance * 0.25, atr * 0.02);

  if (pool.side === "buy-side") {
    const upperWick = Math.max(0, bar.high - bodyHigh);
    const penetrated = bar.high >= pool.price + minPenetration;
    const bodyStayedInside = bodyHigh <= pool.price + tolerance;
    const closedBackInside = bar.close <= pool.price - reclaimBuffer;
    const wickIsReal =
      upperWick >= minPenetration &&
      upperWick / range >= 0.28 &&
      upperWick >= Math.max(body * 0.75, tolerance);
    return penetrated && bodyStayedInside && closedBackInside && wickIsReal;
  }

  const lowerWick = Math.max(0, bodyLow - bar.low);
  const penetrated = bar.low <= pool.price - minPenetration;
  const bodyStayedInside = bodyLow >= pool.price - tolerance;
  const closedBackInside = bar.close >= pool.price + reclaimBuffer;
  const wickIsReal =
    lowerWick >= minPenetration &&
    lowerWick / range >= 0.28 &&
    lowerWick >= Math.max(body * 0.75, tolerance);
  return penetrated && bodyStayedInside && closedBackInside && wickIsReal;
}

function reclaimHeld(
  bars: readonly CleanBar[],
  pool: LiquidityPool,
  sweepIndex: number,
  atr: number,
  tolerance: number,
): number | undefined {
  const confirmationIndex = sweepIndex + HOLD_CONFIRM_BARS;
  if (confirmationIndex >= bars.length) return undefined;

  const maxDrift = Math.max(tolerance, atr * 0.06);
  for (let index = sweepIndex + 1; index <= confirmationIndex; index += 1) {
    const close = bars[index].close;
    if (pool.side === "buy-side" && close > pool.price + maxDrift) return undefined;
    if (pool.side === "sell-side" && close < pool.price - maxDrift) return undefined;
  }
  return confirmationIndex;
}

function eventsForPool(
  pool: LiquidityPool,
  bars: readonly CleanBar[],
  tolerance: number,
): LiquidityEvent[] {
  const events: LiquidityEvent[] = [];
  const end = Math.min(bars.length - 1, pool.validUntilIndex ?? bars.length - 1);
  let armed = false;
  let awayCount = 0;
  let acceptanceCount = 0;

  for (let index = Math.max(0, pool.establishedIndex + 1); index <= end; index += 1) {
    const atr = averageTrueRange(bars, index);
    const bar = bars[index];

    if (acceptedBeyondLevel(bar, pool, atr, tolerance)) {
      acceptanceCount += 1;
      if (acceptanceCount >= 2) {
        // Two closes accepting beyond the level means the liquidity was broken,
        // not swept. Stop using this old level until structure gives us a new one.
        break;
      }
    } else {
      acceptanceCount = 0;
    }

    if (!armed) {
      if (awayFromLevel(bar, pool, atr, tolerance)) {
        awayCount += 1;
        if (awayCount >= ARM_AWAY_BARS) armed = true;
      } else {
        awayCount = 0;
      }
      continue;
    }

    if (!strictWickSweep(bar, pool, atr, tolerance)) continue;

    const confirmationBarIndex = reclaimHeld(
      bars,
      pool,
      index,
      atr,
      tolerance,
    );
    if (confirmationBarIndex == null) continue;

    events.push({
      type: "sweep",
      side: pool.side,
      direction: pool.side === "sell-side" ? "bullish" : "bearish",
      price: pool.price,
      touches: pool.touches,
      barIndex: index,
      confirmationBarIndex,
      reclaimed: true,
      source: pool.source,
    });

    // A level can be swept again later, but only after price first leaves the
    // level meaningfully and then comes back. This prevents repeated labels in
    // the same chop/consolidation.
    armed = false;
    awayCount = 0;
    acceptanceCount = 0;
  }

  return events;
}

export function analyzeLiquidity(
  bars: readonly CleanBar[],
  structure: LiquidityStructureLevels = {},
): LiquidityAnalysis {
  if (bars.length < PIVOT_STRENGTH * 2 + 3) {
    return {
      pools: [],
      sweepEvents: [],
      equalHighs: false,
      equalLows: false,
      confidence: 0,
    };
  }

  const tolerance = levelTolerance(bars);
  const repeatedPools = buildMajorRepeatedPools(bars, tolerance);
  const rawPools: LiquidityPool[] = [...repeatedPools];
  addStructurePools(rawPools, structure, bars.length - 1);

  // IMPORTANT: demand/supply zones are no longer added as standalone sweep
  // anchors. A valid LS must sweep confirmed HH/LL structure or a major
  // repeated liquidity pool. Zone context can still be consumed elsewhere.
  const pools = deduplicatePools(rawPools, tolerance);

  const sweepEvents = pools
    .flatMap((pool) => eventsForPool(pool, bars, tolerance))
    .sort((left, right) => left.barIndex - right.barIndex);

  // If the same candle swept overlapping structure + repeated pools, keep the
  // structure event and emit only one chart label.
  const deduplicated = new Map<string, LiquidityEvent>();
  for (const event of sweepEvents) {
    const key = `${event.side}:${event.barIndex}`;
    const existing = deduplicated.get(key);
    if (!existing || (event.source === "structure" && existing.source !== "structure")) {
      deduplicated.set(key, event);
    }
  }
  const finalSweepEvents = [...deduplicated.values()].sort(
    (left, right) => left.barIndex - right.barIndex,
  );

  const lastBarIndex = bars.length - 1;
  const recentCutoff = Math.max(0, lastBarIndex - EVENT_PERSISTENCE_BARS + 1);
  const latestEvent = finalSweepEvents
    .filter((event) => (event.confirmationBarIndex ?? event.barIndex) >= recentCutoff)
    .sort(
      (left, right) =>
        (right.confirmationBarIndex ?? right.barIndex) -
        (left.confirmationBarIndex ?? left.barIndex),
    )[0];

  const currentPrice = bars[lastBarIndex].close;
  const currentPools = pools.filter(
    (pool) => (pool.validUntilIndex ?? lastBarIndex) >= lastBarIndex,
  );
  const nearestAbove = currentPools
    .filter((pool) => pool.price > currentPrice)
    .sort((left, right) => left.price - right.price)[0];
  const nearestBelow = currentPools
    .filter((pool) => pool.price < currentPrice)
    .sort((left, right) => right.price - left.price)[0];

  const strongestTouches = repeatedPools.reduce(
    (max, pool) => Math.max(max, pool.touches),
    0,
  );

  return {
    pools,
    sweepEvents: finalSweepEvents,
    latestEvent,
    nearestAbove,
    nearestBelow,
    equalHighs: repeatedPools.some((pool) => pool.side === "buy-side"),
    equalLows: repeatedPools.some((pool) => pool.side === "sell-side"),
    confidence: repeatedPools.length
      ? Math.min(0.95, 0.70 + Math.max(0, strongestTouches - 3) * 0.05)
      : 0.70,
  };
}

export interface StopHuntPool {
  id:string;
  side:LiquiditySide;
  anchorPrice:number;
  price:number;
  tolerance:number;
  touches:number;
  firstTouchIndex:number;
  lastTouchIndex:number;
  establishedIndex:number;
}
export interface StopHuntEvent {
  pool:StopHuntPool;
  barIndex:number;
  penetration:number;
  reclaimed:boolean;
}
export interface StopHuntAnalysis {
  activePools:StopHuntPool[];
  stopHunts:StopHuntEvent[];
}
export function analyzeStopHunts(bars:readonly CleanBar[]):StopHuntAnalysis {
  const pools:StopHuntPool[]=[];
  const stopHunts:StopHuntEvent[]=[];
  const strength=3,minSeparation=6,maxAge=160;
  for(let t=0;t<bars.length-1;t++){
    const bar=bars[t];
    const atr=averageTrueRange(bars,Math.max(0,t-1));
    for(let k=pools.length-1;k>=0;k--){
      const pool=pools[k];
      const penetration=pool.side==="buy-side"?bar.high-pool.price:pool.price-bar.low;
      if(t-pool.lastTouchIndex>maxAge){pools.splice(k,1);continue;}
      if(penetration>pool.tolerance){
        if(pool.touches>=2 && t>pool.establishedIndex){
          stopHunts.push({pool:{...pool},barIndex:t,penetration,reclaimed:pool.side==="buy-side"?bar.close<pool.price:bar.close>pool.price});
        }
        pools.splice(k,1);
      }
    }
    if(t<strength*2) continue;
    const j=t-strength;
    const candidates:{side:LiquiditySide;price:number}[]=[];
    if(isPivotHigh(bars,j)) candidates.push({side:"buy-side",price:bars[j].high});
    if(isPivotLow(bars,j)) candidates.push({side:"sell-side",price:bars[j].low});
    for(const candidate of candidates){
      const {side,price}=candidate;
      const tolerance=Math.max(.0001,Math.abs(price)*.00035,atr*.07);
      const matches=pools.filter(p=>p.side===side && Math.abs(price-p.anchorPrice)<=p.tolerance).sort((a,b)=>Math.abs(price-a.anchorPrice)-Math.abs(price-b.anchorPrice));
      const pool=matches[0];
      if(pool){
        if(j-pool.lastTouchIndex<minSeparation) continue;
        const distance=Math.max(pool.tolerance*3,atr*.5);
        let separated=false;
        for(let i=pool.lastTouchIndex+1;i<j;i++){
          if(side==="buy-side"?bars[i].close<=pool.price-distance:bars[i].close>=pool.price+distance){separated=true;break;}
        }
        if(!separated) continue;
        pool.touches++;
        pool.lastTouchIndex=j;
        pool.price=side==="buy-side"?Math.max(pool.price,price):Math.min(pool.price,price);
        if(pool.touches===2) pool.establishedIndex=t;
      } else {
        pools.push({id:"sh:"+side+":"+String(bars[j].time),side,anchorPrice:price,price,tolerance,touches:1,firstTouchIndex:j,lastTouchIndex:j,establishedIndex:t});
      }
    }
  }
  return {activePools:pools.filter(p=>p.touches>=2),stopHunts:stopHunts.sort((a,b)=>a.barIndex-b.barIndex)};
}

export type ExternalLiquiditySource="previous-day"|"previous-week"|"session-high-low"|"session-open"|"htf-swing"|"external-equal"|"protected-origin"|"chart-pivot";
export interface ExternalLiquidityLevel {
  structureLayer?:"major"|"external";
  id:string;
  label:string;
  source:ExternalLiquiditySource;
  price:number;
  availableAt:number;
  originTime?:number;
  respectedLowsHighs?:number;
  expiresAt?:number;
  premarketPartial?:boolean;
  side?:LiquiditySide;
}
export interface ExternalLiquidityRecord {
  level:ExternalLiquidityLevel;
  side?:LiquiditySide;
  status:"untouched"|"taken"|"swept"|"broken";
  tolerance:number;
  penetration:number;
  acceptanceCount:number;
  breachIndex?:number;
  reclaimIndex?:number;
  confirmationIndex?:number;
}
export function analyzeExternalLiquidity(bars:readonly CleanBar[],levels:readonly ExternalLiquidityLevel[]):ExternalLiquidityRecord[]{
  const result:ExternalLiquidityRecord[]=[];
  if(bars.length<2) return result;
  const firstTime=Number(bars[0].time);
  const seen=new Set<string>();
  const sorted=levels.filter(l=>Number.isFinite(l.price) && l.price>0 && Number.isFinite(l.availableAt) && l.availableAt>=firstTime).slice().sort((a,b)=>a.availableAt-b.availableAt);
  const active:ExternalLiquidityRecord[]=[];
  let cursor=0;
  for(let t=0;t<bars.length-1;t++){
    const bar=bars[t],time=Number(bar.time);
    const atr=t>0?averageTrueRange(bars,t-1):0;
    while(cursor<sorted.length && sorted[cursor].availableAt<=time){
      const level=sorted[cursor++];
      if(seen.has(level.id)) continue;
      seen.add(level.id);
      const record:ExternalLiquidityRecord={level,side:level.side,status:"untouched",tolerance:level.source==="chart-pivot"?Math.max(1e-9,level.price*1e-9):Math.max(.0001,level.price*.00035,atr*.07),penetration:0,acceptanceCount:0};
      result.push(record);active.push(record);
    }
    for(let k=active.length-1;k>=0;k--){
      const r=active[k],price=r.level.price,tol=r.tolerance;
      if(r.status==="untouched" && r.level.expiresAt!==undefined && time>=r.level.expiresAt){
        active.splice(k,1);
        continue;
      }
      let side=r.side;
      if(!side){
        if(t===0 || Number(bars[t-1].time)<r.level.availableAt) continue;
        const previous=bars[t-1].close;
        if(previous>price+tol) side="sell-side";
        else if(previous<price-tol) side="buy-side";
        else continue;
      }
      const sign=side==="buy-side"?1:-1;
      const penetration=side==="buy-side"?bar.high-price:price-bar.low;
      const closeDistance=sign*(bar.close-price);
      if(r.status==="untouched"){
        if(penetration<=tol) continue;
        r.status="taken";r.side=side;r.breachIndex=t;
      }
      if(r.breachIndex===undefined) continue;
      r.penetration=Math.max(r.penetration,penetration);
      r.acceptanceCount=closeDistance>tol?r.acceptanceCount+1:0;
      if(r.acceptanceCount>=2){
        r.status="broken";r.confirmationIndex=t;active.splice(k,1);continue;
      }
      if(r.reclaimIndex!==undefined && t===r.reclaimIndex+1){
        if(closeDistance<=0){
          r.status="swept";r.confirmationIndex=t;active.splice(k,1);continue;
        }
        r.reclaimIndex=undefined;
      }
      if(closeDistance < -tol*.25 && r.reclaimIndex===undefined && t-r.breachIndex<=2) r.reclaimIndex=t;
      if(t-r.breachIndex>=3) active.splice(k,1);
    }
  }
  return result;
}


export function buildChartLiquidityFlipRecords(bars:readonly CleanBar[],records:readonly ExternalLiquidityRecord[],historicalLevels:readonly ExternalLiquidityLevel[]=[]):ExternalLiquidityRecord[]{
  const result:ExternalLiquidityRecord[]=[];
  const last=bars.length-2;
  if(last<1)return result;
  const firstTime=Number(bars[0].time);
  const older=new Map<string,ExternalLiquidityLevel>();
  for(const level of historicalLevels){
    if(!["previous-day","previous-week"].includes(level.source)||!level.side||!Number.isFinite(level.price)||level.price<=0||level.availableAt>=firstTime||(level.expiresAt!==undefined&&level.expiresAt<=firstTime))continue;
    const previous=older.get(level.label);
    if(!previous||previous.availableAt<level.availableAt)older.set(level.label,level);
  }
  const candidates=[...records.filter(r=>r.breachIndex!==undefined).map(r=>({level:r.level,side:r.side,startIndex:r.breachIndex!,tolerance:r.tolerance})),...[...older.values()].map(level=>({level,side:level.side,startIndex:0,tolerance:Math.max(.0001,level.price*.00035)}))];
  for(const original of candidates){
    const level=original.level;
    if(!["previous-day","previous-week","session-high-low","htf-swing"].includes(level.source))continue;
    if(!original.side)continue;
    const bullish=original.side==="buy-side";
    const sign=bullish?1:-1,price=level.price;
    const eps=Math.max(1e-9,price*1e-9);
    let accepted=0,armed=-1,emitted=0;
    for(let i=original.startIndex;i<=last;i++){
      const bar=bars[i];if(!bar||bar.volume<=0)continue;
      if(level.expiresAt!==undefined&&Number(bar.time)>=level.expiresAt)break;
      if(armed<0){
        accepted=sign*(bar.close-price)>original.tolerance?accepted+1:0;
        if(accepted>=2)armed=i;
        continue;
      }
      const penetration=bullish?price-bar.low:bar.high-price;
      if(penetration<=eps)continue;
      if(i+1>last)break;
      const next=bars[i+1];
      const reclaimed=sign*(bar.close-price)>eps;
      const defended=bullish?next.low>=bar.low-eps:next.high<=bar.high+eps;
      if(reclaimed&&defended&&sign*(next.close-price)>eps&&next.volume>0&&(level.expiresAt===undefined||Number(next.time)<level.expiresAt)){
        const side:LiquiditySide=bullish?"sell-side":"buy-side";
        result.push({level:{...level,id:"chart-flip:"+level.id+(emitted===0?"":":"+String(bar.time)),label:level.label+(bullish?" R/S":" S/R"),side,availableAt:Number(bars[armed+1].time)},side,status:"swept",tolerance:eps,penetration,acceptanceCount:0,breachIndex:i,reclaimIndex:i,confirmationIndex:i+1});
        emitted++;
        armed=-1;
        accepted=sign*(next.close-price)>original.tolerance?1:0;
        i++;
        continue;
      }
      if(!reclaimed){
        armed=-1;
        accepted=0;
      }
    }
  }
  return result;
}

export function buildDevelopingPremarketLiquidityLevels(
  bars:readonly CleanBar[],
  barSeconds:number,
  asOf:number
):ExternalLiquidityLevel[]{
  if(![60,300,900,1800].includes(barSeconds) || !Number.isFinite(asOf)) return [];

  const formatter=new Intl.DateTimeFormat("en-US",{
    timeZone:"America/New_York",
    hour:"2-digit",
    minute:"2-digit",
    second:"2-digit",
    hourCycle:"h23"
  });

  const levels:ExternalLiquidityLevel[]=[];
  let sessionStart=-1;
  let high:ExternalLiquidityLevel|undefined;
  let low:ExternalLiquidityLevel|undefined;

  const sorted=bars.slice().sort((a,b)=>Number(a.time)-Number(b.time));

  for(const bar of sorted){
    const time=Number(bar.time);
    const closedAt=time+barSeconds;

    if(!Number.isFinite(time) || closedAt>asOf ||
       !(bar.volume>0) || !Number.isFinite(bar.high) ||
       !Number.isFinite(bar.low) || bar.low<=0 ||
       bar.high<bar.low) continue;

    const parts=formatter.formatToParts(new Date(time*1000));
    const get=(name:string)=>Number(parts.find(p=>p.type===name)?.value);
    const minute=get("hour")*60+get("minute");

    if(get("second")!==0 || minute<240 ||
       minute+barSeconds/60>570) continue;

    const start=time-(minute-240)*60;
    const end=start+330*60;

    if(start!==sessionStart){
      sessionStart=start;
      high=undefined;
      low=undefined;
    }

    if(!high || bar.high>high.price){
      if(high) high.expiresAt=closedAt;

      high={
        id:"developing-pmh:"+String(time),
        label:"PMH",
        source:"session-high-low",
        price:bar.high,
        availableAt:closedAt,
        expiresAt:end,
        side:"buy-side"
      };

      levels.push(high);
    }

    if(!low || bar.low<low.price){
      if(low) low.expiresAt=closedAt;

      low={
        id:"developing-pml:"+String(time),
        label:"PML",
        source:"session-high-low",
        price:bar.low,
        availableAt:closedAt,
        expiresAt:end,
        side:"sell-side"
      };

      levels.push(low);
    }
  }

  return levels.filter(level=>
    level.expiresAt===undefined ||
    level.availableAt<level.expiresAt
  );
}

export function buildSessionLiquidityLevels(bars:readonly CleanBar[],barSeconds:number,asOf:number,displayPremarket=false):ExternalLiquidityLevel[]{
  if(!(displayPremarket?[60,300,900,1800]:[60,300,900]).includes(barSeconds) || !Number.isFinite(asOf)) return [];
  const formatter=new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
  const sessions=[{key:"PM",start:240,end:570,high:"PMH",low:"PML",open:"PMO"},{key:"RTH",start:570,end:960,high:"RTH H",low:"RTH L",open:"RTH O"},{key:"AH",start:960,end:1200,high:"AH H",low:"AH L",open:"AHO"}];
  type SessionGroup={key:string;config:typeof sessions[number];firstMinute:number;lastMinute:number;firstTime:number;lastTime:number;open:number;high:number;low:number};
  const groups=new Map<string,SessionGroup>();
  const levels:ExternalLiquidityLevel[]=[];
  const sorted=bars.slice().sort((a,b)=>Number(a.time)-Number(b.time));
  for(const bar of sorted){
    const time=Number(bar.time);
    if(!Number.isFinite(time) || time+barSeconds>asOf || ![bar.open,bar.high,bar.low].every(v=>Number.isFinite(v)&&v>0)) continue;
    const parts=formatter.formatToParts(new Date(time*1000));
    const part=(name:string)=>parts.find(p=>p.type===name)?.value??"";
    const date=part("year")+"-"+part("month")+"-"+part("day");
    const minute=Number(part("hour"))*60+Number(part("minute"));
    if(Number(part("second"))!==0) continue;
    const config=sessions.find(v=>minute>=v.start && minute+barSeconds/60<=v.end && (minute-v.start)%(barSeconds/60)===0);
    if(!config) continue;
    const key=date+":"+config.key;
    const existing=groups.get(key);
    if(existing){
      existing.high=Math.max(existing.high,bar.high);
      existing.low=Math.min(existing.low,bar.low);
      existing.lastMinute=minute;
      existing.lastTime=time;
    } else {
      groups.set(key,{key,config,firstMinute:minute,lastMinute:minute,firstTime:time,lastTime:time,open:bar.open,high:bar.high,low:bar.low});
    }
  }
  for(const g of groups.values()){
    if(g.firstMinute===g.config.start){
      levels.push({id:g.key+":open",label:g.config.open,source:"session-open",price:g.open,availableAt:g.firstTime+barSeconds});
    }
    if(displayPremarket&&g.config.key==="PM"){
      const sessionStart=g.firstTime-(g.firstMinute-g.config.start)*60;
      const sessionEnd=sessionStart+(g.config.end-g.config.start)*60;
      const developing=asOf<sessionEnd;
      const availableAt=developing?g.lastTime+barSeconds:sessionEnd;
      const premarketPartial=
        g.firstMinute!==g.config.start ||
        (!developing&&g.lastMinute+barSeconds/60!==g.config.end);

      levels.push({
        id:g.key+":high",
        label:"PMH",
        source:"session-high-low",
        price:g.high,
        availableAt,
        premarketPartial,
        side:"buy-side"
      });

      levels.push({
        id:g.key+":low",
        label:"PML",
        source:"session-high-low",
        price:g.low,
        availableAt,
        premarketPartial,
        side:"sell-side"
      });

      continue;
    }
    if(g.firstMinute!==g.config.start || g.lastMinute+barSeconds/60!==g.config.end) continue;
    const availableAt=g.lastTime+barSeconds;
    levels.push({id:g.key+":high",label:g.config.high,source:"session-high-low",price:g.high,availableAt,side:"buy-side"});
    levels.push({id:g.key+":low",label:g.config.low,source:"session-high-low",price:g.low,availableAt,side:"sell-side"});
  }
  return levels.sort((a,b)=>a.availableAt-b.availableAt);
}

export type LiquidityHigherTimeframe="15m"|"1h"|"4h"|"1d"|"1w";
export interface CompletedLiquidityBar {
  bar:CleanBar;
  closedAt:number;
}
export function buildHigherTimeframeLiquidityLevels(input:readonly CompletedLiquidityBar[],timeframe:LiquidityHigherTimeframe,asOf:number):ExternalLiquidityLevel[]{
  const levels:ExternalLiquidityLevel[]=[];
  const sorted=input.filter(v=>Number.isFinite(v.closedAt)&&v.closedAt<=asOf&&v.closedAt>Number(v.bar.time)&&Number.isFinite(v.bar.high)&&Number.isFinite(v.bar.low)&&v.bar.high>=v.bar.low&&v.bar.low>0&&v.bar.volume>0).slice().sort((a,b)=>Number(a.bar.time)-Number(b.bar.time));
  const unique=sorted.filter((v,i)=>i===0||Number(v.bar.time)!==Number(sorted[i-1].bar.time));
  if(!unique.length) return levels;
  for(const current of unique){
    if(timeframe!=="1d"&&timeframe!=="1w") continue;
    const daily=timeframe==="1d";
    const source:ExternalLiquiditySource=daily?"previous-day":"previous-week";
    const key=timeframe+":"+String(current.bar.time);
    levels.push({id:key+":period-high",label:daily?"PDH":"PWH",source,price:current.bar.high,availableAt:current.closedAt,side:"buy-side"});
    levels.push({id:key+":period-low",label:daily?"PDL":"PWL",source,price:current.bar.low,availableAt:current.closedAt,side:"sell-side"});
  }
  const bars=unique.map(v=>v.bar);
  const last=unique[unique.length-1];
  bars.push({...last.bar,time:last.closedAt as CleanBar["time"],open:last.bar.close,high:last.bar.close,low:last.bar.close,volume:0});
  const snapshot=buildCanonicalStructureSnapshot(bars);
  const name=timeframe.toUpperCase();
  for(const point of snapshot.confirmedPoints){
    if(point.layer!=="external"&&point.layer!=="major") continue;
    const confirmation=unique[point.confirmationIndex];
    const origin=unique[point.index];
    if(!confirmation||!origin||point.confirmationIndex>snapshot.asOfIndex) continue;
    const high=point.side==="high";
    levels.push({id:timeframe+":"+point.id,label:name+(high?" H":" L"),source:"htf-swing",price:point.wickPrice,availableAt:confirmation.closedAt,side:high?"buy-side":"sell-side"});
  }
  return levels.sort((a,b)=>a.availableAt-b.availableAt);
}

export function buildProtectedOriginLiquidityLevels(bars:readonly CleanBar[]):ExternalLiquidityLevel[]{
  const levels:ExternalLiquidityLevel[]=[];
  for(const side of ["sell-side","buy-side"] as const){
    const sign=side==="sell-side"?1:-1;
    const edge=(i:number)=>sign===1?bars[i].low:bars[i].high;
    let reference:number|undefined;
    let candidate:{start:number;swept:number;extreme:number;origin?:number;last?:number;count:number}|undefined;
    for(let t=0;t<bars.length-1;t++){
      const bar=bars[t];
      const tol=Math.max(.0001,Math.abs(bar.close)*.00035,averageTrueRange(bars,Math.max(0,t-1))*.07);
      if(candidate){
        const protectedPrice=candidate.last??candidate.extreme;
        if(sign*(bar.close-protectedPrice)<0 || (t===candidate.start+1 && sign*(bar.close-candidate.swept)<0)) candidate=undefined;
      }
      if(reference!==undefined && sign*(edge(t)-reference)<-tol){
        if(!candidate && sign*(bar.close-reference)>tol*.25){
          candidate={start:t,swept:reference,extreme:edge(t),count:0};
        }
        reference=undefined;
      }
      if(candidate && t>=2){
        const j=t-1;
        const price=edge(j);
        const pivot=sign*(price-edge(j-1))<0 && sign*(price-edge(t))<=0;
        if(j>candidate.start && pivot && sign*(price-(candidate.last??candidate.extreme))>1e-9){
          if(candidate.origin===undefined) candidate.origin=j;
          candidate.last=price;
          candidate.count++;
          if(candidate.count>=3){
            const origin=candidate.origin;
            levels.push({id:"protected-origin:"+side+":"+String(bars[origin].time),label:sign===1?"SSL":"BSL",source:"protected-origin",price:edge(origin),originTime:Number(bars[origin].time),availableAt:Number(bars[t+1].time),side,respectedLowsHighs:candidate.count});
            candidate=undefined;
          }
        }
      }
      if(t>=PIVOT_STRENGTH*2){
        const j=t-PIVOT_STRENGTH;
        if(sign===1?isPivotLow(bars,j):isPivotHigh(bars,j)) reference=edge(j);
      }
    }
  }
  return levels.sort((a,b)=>a.availableAt-b.availableAt);
}

export function buildChartLiquidityStudyLevels(bars:readonly CleanBar[]):ExternalLiquidityLevel[]{
  const levels:ExternalLiquidityLevel[]=[];
  const last=bars.length-2;
  for(let j=2;j+2<=last;j++){
    for(const side of ["sell-side","buy-side"] as const){
      const sign=side==="sell-side"?1:-1;
      const edge=(i:number)=>sign===1?bars[i].low:bars[i].high;
      const price=edge(j);
      const eps=Math.max(1e-9,Math.abs(price)*1e-9);
      if(!(price>0)||bars[j].volume<=0)continue;
      if(![1,2].every(k=>sign*(edge(j-k)-price)>eps&&sign*(edge(j+k)-price)>=-eps))continue;
      const distance=Math.max(price*.001,averageTrueRange(bars,j)*.75);
      for(let t=j+1;t<=Math.min(last,j+8);t++){
        if(sign*(edge(t)-price)<-eps)break;
        if(t<j+2)continue;
        const departed=sign*(bars[t].close-price)>=distance;
        const cleared=sign===1?bars[t].close>bars[j].high:bars[t].close<bars[j].low;
        if(!departed||!cleared)continue;
        levels.push({id:"chart-pivot:"+side+":"+String(bars[j].time),label:sign===1?"SSL":"BSL",source:"chart-pivot",price,side,originTime:Number(bars[j].time),availableAt:Number(bars[t+1].time)});
        break;
      }
    }
  }
  return levels.sort((a,b)=>a.availableAt-b.availableAt);
}

export interface ChartLiquidityTrapSetup {
  highIndex:number; lowIndex:number; internalIndex:number; secondaryIndex?:number; inducementIndex:number; buyerTrapIndex:number; sellerTrapIndex:number; confirmationIndex:number; entryIndex?:number; entryPrice?:number; triggerPrice:number; stopPrice:number; targetPrice:number; rewardRisk?:number; endIndex?:number; status:"waiting"|"active"|"target"|"stopped"|"invalidated"|"ambiguous";
}

export function buildChartLiquidityTrapSetups(bars:readonly CleanBar[],structure:ReturnType<typeof buildCanonicalStructureSnapshot>,records:readonly ExternalLiquidityRecord[]):ChartLiquidityTrapSetup[]{
  const result:ChartLiquidityTrapSetup[]=[];
  const last=Math.min(bars.length-2,structure.asOfIndex);
  const indices=new Map(bars.map((bar,i)=>[Number(bar.time),i]));
  const sweeps=records.filter(r=>r.side==="sell-side"&&r.status==="swept"&&r.breachIndex!==undefined&&r.confirmationIndex!==undefined&&r.confirmationIndex<=last).sort((a,b)=>(a.breachIndex??0)-(b.breachIndex??0)||a.level.price-b.level.price);
  const used=new Set<number>();
  for(const final of sweeps){
    if(!final.level.id.startsWith("chart-structure:")||!["HL","mHL"].includes(final.level.label))continue;
    const f=final.breachIndex!,c=final.confirmationIndex!,l=indices.get(Number(final.level.originTime));
    if(l===undefined||used.has(f)||!bars[f]||!bars[c])continue;
    const floor=final.level.price;
    const highs=structure.confirmedPoints.filter(p=>p.layer==="major"&&p.side==="high"&&["mHH","mH"].includes(p.label)&&p.index>l&&p.index<f&&p.confirmationIndex<=c).sort((a,b)=>b.index-a.index);
    search:for(const h of highs){
      const target=h.wickPrice;
      if(target<=floor||bars.slice(h.index+1,c+1).some(b=>b.volume>0&&b.high>=target))continue;
      if(bars.slice(l+1,f).some(b=>b.volume>0&&b.low<floor))continue;
      const external=structure.confirmedPoints.find(p=>p.layer==="external"&&p.side==="high"&&p.index===h.index);
      if(!external)continue;
      for(const inner of sweeps){
        const i=inner.breachIndex!,ic=inner.confirmationIndex!,o=indices.get(Number(inner.level.originTime));
        if(o===undefined||o<=h.index||i<=external.confirmationIndex||ic>=f||inner.level.price<=floor||inner.level.price>=target||bars[i].low<=floor)continue;
        let ind=-1,bt=-1,prev=ic;
        for(let j=ic+1;j<f;j++){
          const b=bars[j];if(b.volume<=0)continue;
          if(ind>=0&&b.close<inner.level.price){bt=j;break;}
          if(ind<0&&b.high>bars[i].high&&b.close>bars[prev].high&&b.close>b.open)ind=j;
          else if(ind>=0&&b.high>bars[ind].high)ind=j;
          prev=j;
        }
        if(ind<0||bt<0)continue;
        let secondaryIndex:number|undefined;
        for(let j=ic+1;j<ind;j++){
          if(bars[j].volume<=0||bars[j].low>=bars[i].low||bars[j].low<=floor||bars[j].close<=bars[i].low)continue;
          let n=j+1;while(n<ind&&bars[n].volume<=0)n++;
          if(n<ind&&bars[n].low>=bars[j].low){secondaryIndex=j;break;}
        }
        const stop=bars[f].low;
        const previous=bars.slice(0,f).filter(b=>b.volume>0).slice(-2);
        const trigger=Math.max(bars[f].high,...previous.map(b=>b.high));
        const setup:ChartLiquidityTrapSetup={highIndex:h.index,lowIndex:l,internalIndex:i,secondaryIndex,inducementIndex:ind,buyerTrapIndex:bt,sellerTrapIndex:f,confirmationIndex:c,triggerPrice:trigger,stopPrice:stop,targetPrice:target,status:"waiting"};
        for(let j=c;j<=last;j++){
          const b=bars[j];if(b.volume<=0)continue;
          if(setup.entryIndex===undefined){
            if(b.low<stop||b.high>=target){setup.status="invalidated";setup.endIndex=j;break;}
            if(b.close>trigger&&b.close>floor&&b.close<target){setup.entryIndex=j;setup.entryPrice=b.close;setup.rewardRisk=(target-b.close)/(b.close-stop);setup.status="active";}
          }else{
            const hitStop=b.low<=stop,hitTarget=b.high>=target;
            if(hitStop||hitTarget){setup.status=hitStop&&hitTarget?"ambiguous":hitStop?"stopped":"target";setup.endIndex=j;break;}
          }
        }
        result.push(setup);used.add(f);break search;
      }
    }
  }
  return result;
}


export function buildChartSecondarySweepRecords(
  bars:readonly CleanBar[],
  records:readonly ExternalLiquidityRecord[]
):ExternalLiquidityRecord[]{
  const result:ExternalLiquidityRecord[]=[];
  const seeds=new Map<number,Set<LiquiditySide>>();
  const active=new Map<string,ExternalLiquidityLevel>();
  const last=bars.length-2;

  const seed=(index:number,side:LiquiditySide)=>{
    if(index<0||index>last||!bars[index]||bars[index].volume<=0)return;
    const sides=seeds.get(index)??new Set<LiquiditySide>();
    sides.add(side);
    seeds.set(index,sides);
  };

  for(const record of records){
    if(record.breachIndex===undefined||!record.side)continue;
    seed(record.breachIndex,record.side);
  }

  for(let i=0;i<=last;i++){
    const bar=bars[i];
    if(bar.volume<=0)continue;

    for(const [id,level] of active){
      const side=level.side!;
      const price=level.price;
      const eps=Math.max(1e-9,price*1e-9);
      const penetration=side==="sell-side"?price-bar.low:bar.high-price;

      if(penetration<=eps)continue;
      active.delete(id);

      const bullish=side==="sell-side";
      const reclaimed=bullish?bar.close>price+eps:bar.close<price-eps;
      let j=i+1;
      while(j<=last&&bars[j].volume<=0)j++;
      const next=bars[j];
      const confirmed=reclaimed&&j<=last&&!!next&&next.volume>0&&(bullish?next.low>=bar.low-eps&&next.close>price+eps:next.high<=bar.high+eps&&next.close<price-eps);
      result.push({
        level,side,status:confirmed?"swept":"taken",
        tolerance:eps,penetration,acceptanceCount:0,
        breachIndex:i,reclaimIndex:reclaimed?i:undefined,
        confirmationIndex:confirmed?j:undefined
      });

      seed(i,side);
    }

    for(const side of seeds.get(i)??[]){
      const price=side==="sell-side"?bar.low:bar.high;
      const id="chart-secondary:"+String(bar.time)+":"+side;

      active.set(id,{
        id,label:"LB2",source:"chart-pivot",
        side,price,
        originTime:Number(bar.time),
        availableAt:Number(bars[i+1].time)
      });
    }
  }
  return result;
}

export interface ChartLiquidityBlock {
  legRole?: "origin"|"continuation";
  zoneLow?:number;
  zoneHigh?:number;
  zoneEndIndex?:number|null;
  zoneInvalidationIndex?:number|null;
  zoneRetestIndex?:number|null;
  structureConfirmationIndex?:number;

  side:LiquiditySide;
  layer:"major"|"external"|"internal";
  price:number;
  originIndex:number;
  breakIndex:number;
  sweepIndex:number;
  confirmationIndex:number;
}

export function applyChartLiquidityZoneLifetimes(bars:readonly CleanBar[],snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>,blocks:readonly ChartLiquidityBlock[]):ChartLiquidityBlock[]{
  const last=Math.min(bars.length-2,snapshot.asOfIndex);
  const boundaries=snapshot.confirmedPoints.filter(p=>p.layer==="major"&&p.confirmationIndex<=last&&(p.label.endsWith("HH")||p.label.endsWith("LL")));
  return blocks.map(block=>{
    const bull=block.side==="sell-side",internal=block.layer==="internal";
    const sweep=bars[block.sweepIndex],confirmation=bars[block.confirmationIndex];
    if(!sweep||!confirmation)return block;
    const lower=block.zoneLow??(bull?sweep.low:internal?block.price:confirmation.high);
    const upper=block.zoneHigh??(bull?internal?block.price:confirmation.low:sweep.high);
    if(!Number.isFinite(lower)||!Number.isFinite(upper)||upper<=lower)return block;
    const eps=1e-9;
    let end:number|null=null,invalidated:number|null=null,retested:number|null=null;
    const beyond=(price:number)=>bull?price<lower-eps:price>upper+eps;
    const expire=(i:number)=>{if(i>block.confirmationIndex&&i<=last&&(end===null||i<end))end=i;};
    for(let i=block.confirmationIndex+1;i<=last;i++){
      const b=bars[i];if(b.volume<=0)continue;
      const fullyThrough=bull?b.high<lower-eps:b.low>upper+eps;
      if(fullyThrough){invalidated=i;if(internal)expire(i);break;}
      if(internal){
        const opposite=bull?b.close<b.open:b.close>b.open;
        const touches=b.low<=upper+eps&&b.high>=lower-eps;
        if(opposite&&touches&&retested===null){retested=i;expire(i);}
      }
    }
    if(!internal){
      for(const p of boundaries){if(p.index>block.confirmationIndex&&p.side===(bull?"low":"high")&&beyond(p.wickPrice))expire(p.confirmationIndex);}
      for(const br of snapshot.breaks??[]){if(br.layer!=="internal"&&br.side===(bull?"low":"high")&&/BOS$|CHoCH$/.test(br.label)&&bars[br.index]&&beyond(bars[br.index].close))expire(br.index);}
      for(const other of blocks){if(other.layer!=="internal"&&other.side===block.side&&other.sweepIndex>block.sweepIndex){const b=bars[other.sweepIndex];if(b&&beyond(bull?b.low:b.high))expire(other.confirmationIndex);}}
    }
    return {...block,zoneLow:lower,zoneHigh:upper,zoneEndIndex:end,zoneInvalidationIndex:invalidated,zoneRetestIndex:retested};
  });
}








function filterChartLiquidityBlocks(bars:readonly CleanBar[],snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>,blocks:ChartLiquidityBlock[]):ChartLiquidityBlock[]{
 const eps=1e-9,last=Math.min(bars.length-2,snapshot.asOfIndex);
 const points=snapshot.confirmedPoints.filter(p=>p.confirmationIndex<=last).sort((a,b)=>a.index-b.index);
 const kept:ChartLiquidityBlock[]=[];
 for(const bull of [true,false]){
  const side=bull?"sell-side":"buy-side",target=bull?"high":"low";
  const extreme=(b:CleanBar)=>bull?b.high:b.low;
  const directional=(b:CleanBar)=>bull?b.close>b.open:b.close<b.open;
  const opposite=(b:CleanBar)=>bull?b.close<b.open:b.close>b.open;
  const exceeds=(a:number,b:number)=>bull?a>b+eps:a<b-eps;
  const usedExternal=new Set<number>(),usedInternal=new Set<number>();
  for(const block of blocks.filter(b=>b.side===side&&b.confirmationIndex<=last).sort((a,b)=>a.sweepIndex-b.sweepIndex)){
   const sweep=bars[block.sweepIndex],reaction=bars[block.confirmationIndex];
   if(!sweep||!reaction)continue;
   const edge=bull?sweep.low:sweep.high;
   const uninterrupted=bars.slice(block.originIndex,block.confirmationIndex+1).filter(b=>b.volume>0).every(directional);
   if(uninterrupted){kept.push({...block,legRole:"continuation"});continue;}
   const available=points.filter(p=>p.side===target&&p.index<block.sweepIndex&&p.confirmationIndex<=block.confirmationIndex);
   const external=available.filter(p=>p.layer==="external"||p.layer==="major").at(-1);
   const internal=available.filter(p=>p.layer==="internal").at(-1);
   let localIndex=internal?.index??-1,localPrice=internal?.wickPrice;
   for(let i=block.sweepIndex-1;i>Math.max(0,localIndex);i--){
    const b=bars[i],prev=bars[i-1],next=bars[i+1];
    if(b.volume<=0||prev.volume<=0||next.volume<=0)continue;
    const v=extreme(b),p=extreme(prev),n=extreme(next);
    if((exceeds(v,p)&&!exceeds(n,v))||(exceeds(v,n)&&!exceeds(p,v))){localIndex=i;localPrice=v;break;}
   }
   let externalPrice=external?.wickPrice;
   if(external&&externalPrice!==undefined){for(let i=external.index+1;i<block.sweepIndex;i++){if(bars[i].volume>0&&exceeds(extreme(bars[i]),externalPrice))externalPrice=extreme(bars[i]);}}
   let externalBreak=-1,internalBreak=-1,counter=0;
   for(let i=block.confirmationIndex;i<=last;i++){
    const b=bars[i];if(b.volume<=0)continue;
    if(bull?b.low<edge-eps:b.high>edge+eps)break;
    if(externalPrice!==undefined&&externalBreak<0&&exceeds(extreme(b),externalPrice))externalBreak=i;
    if(localPrice!==undefined&&internalBreak<0&&exceeds(extreme(b),localPrice))internalBreak=i;
    counter=opposite(b)?counter+1:directional(b)?0:counter;
    if(counter>=2)break;
   }
   if(external&&externalBreak>=0&&!usedExternal.has(external.index)){
    kept.push({...block,legRole:"origin",structureConfirmationIndex:externalBreak});usedExternal.add(external.index);
   }else if(internalBreak>=0&&!usedInternal.has(localIndex)){
    kept.push({...block,legRole:"continuation",structureConfirmationIndex:internalBreak});usedInternal.add(localIndex);
   }
  }
 }
 return kept.sort((a,b)=>a.confirmationIndex-b.confirmationIndex);
}

function filterLiquidityMarketDirection(snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>,blocks:ChartLiquidityBlock[]):ChartLiquidityBlock[]{
 const events=snapshot.breaks.filter(b=>b.layer==="external"&&(b.label==="CHoCH"||b.label==="BOS")&&b.index<=snapshot.asOfIndex).sort((a,b)=>a.index-b.index);
 const direction=(i:number)=>events.filter(e=>e.index<=i).at(-1)?.side;
 const reversals=new Map<number,ChartLiquidityBlock>();
 const kept:ChartLiquidityBlock[]=[];
 for(const block of blocks){
  const wanted=block.side==="sell-side"?"high":"low";
  const confirmed=Math.max(block.confirmationIndex,block.structureConfirmationIndex??block.confirmationIndex);
  if(direction(block.sweepIndex)===wanted&&direction(confirmed)===wanted){kept.push(block);continue;}
  if(block.legRole!=="origin")continue;
  const change=events.find(e=>e.label==="CHoCH"&&e.side===wanted&&e.index===confirmed&&e.index>=block.sweepIndex);
  if(!change||direction(confirmed)!==wanted)continue;
  const previous=reversals.get(change.index);
  if(!previous||block.sweepIndex>previous.sweepIndex)reversals.set(change.index,block);
 }
 return [...kept,...reversals.values()].sort((a,b)=>a.confirmationIndex-b.confirmationIndex);
}

function restoreStructuralLegOrigins(bars:readonly CleanBar[],snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>,raw:ChartLiquidityBlock[],classified:ChartLiquidityBlock[]):ChartLiquidityBlock[]{
 const eps=1e-9,last=Math.min(bars.length-2,snapshot.asOfIndex);
 const events=snapshot.breaks.filter(e=>e.layer==="external"&&(e.label==="CHoCH"||e.label==="BOS")&&e.index<=last).sort((a,b)=>a.index-b.index);
 const key=(b:ChartLiquidityBlock)=>b.side+":"+b.sweepIndex;
 const kept=new Map<string,ChartLiquidityBlock>(filterLiquidityMarketDirection(snapshot,classified).map(b=>[key(b),b]));
 const uninterrupted=(b:ChartLiquidityBlock)=>bars.slice(b.originIndex,b.confirmationIndex+1).filter(x=>x.volume>0).every(x=>b.side==="sell-side"?x.close>x.open:x.close<x.open);
 const survives=(b:ChartLiquidityBlock,end:number)=>{const bull=b.side==="sell-side",edge=bull?bars[b.sweepIndex].low:bars[b.sweepIndex].high;return !bars.slice(b.confirmationIndex,end+1).some(x=>x.volume>0&&(bull?x.low<edge-eps:x.high>edge+eps));};
 for(let j=0;j<events.length;j++){
  const e=events[j],start=events[j-1]?.index??-1,side=e.side==="high"?"sell-side":"buy-side";
  const eligible=(b:ChartLiquidityBlock)=>b.side===side&&b.sweepIndex>start&&b.confirmationIndex<=e.index&&survives(b,e.index);
  if([...kept.values()].some(b=>eligible(b)&&b.legRole==="origin"&&(b.structureConfirmationIndex??b.confirmationIndex)<=e.index))continue;
  const known=classified.filter(b=>eligible(b)&&b.legRole==="origin"&&(b.structureConfirmationIndex??b.confirmationIndex)<=e.index).sort((a,b)=>b.sweepIndex-a.sweepIndex);
  const fallback=e.label==="BOS"?raw.filter(b=>eligible(b)&&!uninterrupted(b)).sort((a,b)=>b.sweepIndex-a.sweepIndex):[];
  const chosen=known[0]??fallback[0];
  if(chosen)kept.set(key(chosen),{...chosen,legRole:"origin",structureConfirmationIndex:e.index});
 }
 for(let j=0;j<events.length;j++){
  const e=events[j];if(e.label!=="CHoCH")continue;
  const end=events[j+1]?.index??last+1,side=e.side==="high"?"sell-side":"buy-side";
  const after=[...kept.values()].filter(b=>b.side===side&&b.sweepIndex>e.index&&b.sweepIndex<end&&(b.structureConfirmationIndex??b.confirmationIndex)<end).sort((a,b)=>a.sweepIndex-b.sweepIndex);
  if(after.some(b=>b.legRole==="origin"))continue;
  const first=after.find(b=>!uninterrupted(b));if(first)kept.set(key(first),{...first,legRole:"origin"});
 }
 for(let j=0;j<events.length;j++){
  const e=events[j];if(e.label!=="CHoCH")continue;
  const side=e.side==="high"?"sell-side":"buy-side",start=events[j-1]?.index??-1;
  const origin=[...kept.values()].filter(b=>b.side===side&&b.legRole==="origin"&&b.sweepIndex>start&&b.sweepIndex<e.index&&b.structureConfirmationIndex===e.index).sort((a,b)=>b.sweepIndex-a.sweepIndex)[0];
  if(!origin)continue;
  for(const b of classified){
   if(b.side!==side||b.legRole!=="continuation"||kept.has(key(b)))continue;
   if(b.sweepIndex<=origin.confirmationIndex||b.confirmationIndex>e.index)continue;
   const confirmed=Math.max(e.index,b.structureConfirmationIndex??b.confirmationIndex);
   if(confirmed>last||events.slice(j+1).some(x=>x.index<=confirmed&&x.side!==e.side)||!survives(b,confirmed))continue;
   kept.set(key(b),{...b,structureConfirmationIndex:confirmed});
  }
 }
 return [...kept.values()].sort((a,b)=>a.confirmationIndex-b.confirmationIndex);
}

export function buildChartLiquidityBlocks(bars:readonly CleanBar[],snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>,includeDirectionNeutral=false):ChartLiquidityBlock[]{
  const last=Math.min(bars.length-2,snapshot.asOfIndex);
  const eps=1e-9;
  const blocks:ChartLiquidityBlock[]=[];
  type Sweep={origin:number;index:number;price:number;extreme:number};
  const tracks:{bull:boolean;pending:Sweep|null}[]=[{bull:true,pending:null},{bull:false,pending:null}];
  let previous=-1;
  for(let i=0;i<=last;i++){
    const bar=bars[i];
    if(bar.volume<=0)continue;
    if(previous<0){previous=i;continue;}
    const prev=bars[previous];
    for(const t of tracks){
      const edge=t.bull?bar.low:bar.high;
      const reference=t.bull?prev.low:prev.high;
      const swept=t.bull?edge<reference-eps:edge>reference+eps;
      const directional=t.bull?bar.close>bar.open:bar.close<bar.open;
      if(t.pending){
        const p=t.pending;
        const deeper=t.bull?edge<p.extreme-eps:edge>p.extreme+eps;
        if(deeper||(swept&&!directional)){t.pending={origin:previous,index:i,price:reference,extreme:edge};continue;}
        if(!directional)continue;
        const lower=t.bull?p.extreme:edge;
        const upper=t.bull?edge:p.extreme;
        if(upper>lower+eps){
          blocks.push({side:t.bull?"sell-side":"buy-side",layer:"external",price:p.price,originIndex:p.origin,breakIndex:p.origin,sweepIndex:p.index,confirmationIndex:i,zoneLow:lower,zoneHigh:upper});
        }
        t.pending=null;
        continue;
      }
      if(swept)t.pending={origin:previous,index:i,price:reference,extreme:edge};
    }
    previous=i;
  }
  const classified=filterChartLiquidityBlocks(bars,snapshot,blocks);
  const restored=restoreStructuralLegOrigins(bars,snapshot,blocks,classified);
  if(!includeDirectionNeutral)return applyChartLiquidityZoneLifetimes(bars,snapshot,restored);
  // Vela campaign caller applies its own chronological CHoCH direction gate.
  const candidates=new Map<string,ChartLiquidityBlock>();
  for(const b of [...classified,...restored])candidates.set(b.side+":"+b.sweepIndex,b);
  return [...candidates.values()];
}


// Vela-only campaign logic. Existing scanner/replay/legacy consumers keep their engine.
// All indices remain in the original bar array; only completed bars confirm blocks.
export function findChartLiquidityCampaignStart(bars:readonly CleanBar[],last:number):number {
  const limit=Math.min(last,bars.length-2);
  if(limit<1)return -1;
  const clock=new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
  const stamps=bars.slice(0,limit+1).map(b=>{
    const parts=clock.formatToParts(new Date(Number(b.time)*1000));
    const get=(kind:string)=>parts.find(p=>p.type===kind)?.value??"";
    return {day:`${get("year")}-${get("month")}-${get("day")}`,minute:Number(get("hour"))*60+Number(get("minute"))};
  });
  let day="",previousClose=0,regularClose=0,sessionClose=0,dayStart=0,origin=-1,originLow=0,active=false;
  for(let i=0;i<=limit;i++){
    const b=bars[i]; if(!(b.volume>0))continue;
    const stamp=stamps[i];
    if(stamp.day!==day){
      if(day)previousClose=regularClose||sessionClose;
      day=stamp.day;dayStart=i;regularClose=0;sessionClose=0;
    }
    if(active&&b.close<originLow){active=false;}
    // A short intraday history window may not contain yesterday's close.
    // Only in that case, require a real 15% rally from recent traded closes.
    const prior=previousClose<=0?bars.slice(dayStart,i).filter(x=>x.volume>0&&x.close>0).slice(-20).map(x=>x.close).sort((a,b)=>a-b):[];
    const mid=Math.floor(prior.length/2);
    const localBase=prior.length>=5?(prior.length%2?prior[mid]:(prior[mid-1]+prior[mid])/2):0;
    const base=previousClose>0?previousClose:localBase;
    if(!active&&base>0&&b.close>=base*1.15){
      // Start at the nearby launch low, not at unrelated earlier consolidation.
      origin=i;
      for(let j=Math.max(dayStart,i-8);j<i;j++)if(bars[j].volume>0&&bars[j].low<bars[origin].low)origin=j;
      originLow=bars[origin].low;active=true;
    }
    sessionClose=b.close;
    if(stamp.minute>=570&&stamp.minute<960)regularClose=b.close;
  }
  return origin;
}

// Box geometry is independent of reaction candle color and later structural confirmation.
function withNextCandleLiquidityBounds(bars:readonly CleanBar[],block:ChartLiquidityBlock,last:number):ChartLiquidityBlock|undefined{
  const sweep=bars[block.sweepIndex];
  if(!sweep||block.sweepIndex>=last)return undefined;
  let i=block.sweepIndex+1;
  // Synthetic zero-volume placeholders are not traded candles.
  while(i<=last&&!(bars[i].volume>0))i++;
  if(i>last)return undefined;
  const next=bars[i],bull=block.side==="sell-side";
  // Approaching from the sweep extreme, the nearest wick or body edge wins.
  const edge=bull?sweep.low:sweep.high;
  const boundary=bull?Math.min(next.low,next.open,next.close):Math.max(next.high,next.open,next.close);
  const low=bull?edge:boundary,high=bull?boundary:edge;
  // A deeper/equal next extreme does not define a positive-width price zone.
  // It must qualify as its own sweep; never invert the original box.
  if(!Number.isFinite(low)||!Number.isFinite(high)||high<=low+1e-9)return undefined;
  return {...block,zoneLow:low,zoneHigh:high};
}

// A reversal can originate before its CHoCH is confirmed. Keep only the nearest
// already-classified sweep, and publish it no earlier than structural confirmation.
function recoverCampaignReversalOrigins(bars:readonly CleanBar[],candidates:readonly ChartLiquidityBlock[],directions:readonly boolean[],epochs:readonly number[],start:number,last:number):ChartLiquidityBlock[]{
  const out:ChartLiquidityBlock[]=[];
  const eps=1e-9;
  for(let i=start+1;i<=last;i++){
    if(epochs[i]===epochs[i-1])continue;
    const bull=directions[i],side=bull?"sell-side":"buy-side";
    const eligible=candidates.flatMap(b=>{
      const s=b.sweepIndex;
      if(b.side!==side||s<start||s>=i||s<i-8||epochs[s]!==epochs[i-1]||b.confirmationIndex<s)return [];
      const confirmed=Math.max(i,b.confirmationIndex,b.structureConfirmationIndex??b.confirmationIndex);
      if(confirmed>last||epochs[confirmed]!==epochs[i]||directions[confirmed]!==bull)return [];
      const sweep=bars[s];
      if(!sweep||sweep.volume<=0||!Number.isFinite(b.price))return [];
      const edge=bull?sweep.low:sweep.high;
      if(!(bull?edge<b.price-eps:edge>b.price+eps))return [];
      if(bars.slice(s+1,confirmed+1).some(x=>x.volume>0&&(bull?x.low<edge-eps:x.high>edge+eps)))return [];
      const bounded=withNextCandleLiquidityBounds(bars,b,last);
      if(!bounded)return [];
      return [{...bounded,legRole:"origin" as const,confirmationIndex:confirmed,structureConfirmationIndex:confirmed}];
    }).sort((a,b)=>b.sweepIndex-a.sweepIndex||Number(b.layer!=="internal")-Number(a.layer!=="internal"));
    if(eligible[0])out.push(eligible[0]);
  }
  return out;
}

export function buildGapCampaignLiquidityBlocks(bars:readonly CleanBar[],snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>):ChartLiquidityBlock[]{
  const last=Math.min(bars.length-2,snapshot.asOfIndex),eps=1e-9;
  const start=findChartLiquidityCampaignStart(bars,last);
  if(start<0)return [];
  const points=snapshot.confirmedPoints.filter(p=>p.confirmationIndex<=last).sort((a,b)=>a.index-b.index);
  // Follow confirmed CHoCH at either layer; swing takes precedence on the same candle.
  const turns=snapshot.breaks.filter(e=>e.index>=start&&e.index<=last&&/CHoCH$/i.test(e.label));
  const epochs:number[]=[], directions:boolean[]=[];
  let campaignBull=true,epoch=0;
  for(let i=start;i<=last;i++){
    const at=turns.filter(e=>e.index===i);
    const turn=at.find(e=>e.layer==="external")??at.find(e=>e.layer==="major")??at.at(-1);
    if(turn&&campaignBull!==(turn.side==="high")){campaignBull=turn.side==="high";epoch++;}
    directions[i]=campaignBull;epochs[i]=epoch;
  }
  const active:ChartLiquidityBlock[]=[];
  type Ref=typeof points[number];
  type Pending={ref:Ref;index:number;edge:number};
  let bull=true,pending:Pending|undefined,reset=start-1;
  const consumed=new Set<string>();
  const sideKey=(p:Ref)=>String(p.layer)+":"+p.side+":"+p.index;
  const crossed=(p:Ref,b:CleanBar,up:boolean)=>up?b.low<p.wickPrice-eps:b.high>p.wickPrice+eps;
  for(let i=start;i<=last;i++){
    const b=bars[i];if(!(b.volume>0))continue;
    const at=turns.filter(e=>e.index===i);
    const turn=at.find(e=>e.layer==="external")??at.find(e=>e.layer==="major")??at.at(-1);
    if(turn&&bull!==(turn.side==="high")){
      bull=turn.side==="high";pending=undefined;reset=start-1;
    }
    const edge=bull?b.low:b.high;
    const directional=bull?b.close>b.open:b.close<b.open;
    // A fresh sweep requires a confirmed, previously unswept structural level.
    const available=points.filter(p=>p.side===(bull?"low":"high")&&p.index>=start&&(p.layer!=="internal"||p.index>reset)&&p.confirmationIndex<=i&&!consumed.has(sideKey(p))&&crossed(p,b,bull)&&!bars.slice(p.index+1,i).some(x=>x.volume>0&&crossed(p,x,bull)));
    const external=available.filter(p=>p.layer!=="internal").at(-1);
    const internal=available.filter(p=>{
      if(p.layer!=="internal"||p.label!==(bull?"iHL":"iLH"))return false;
      const impulse=points.filter(q=>q.layer==="internal"&&q.side===(bull?"high":"low")&&q.index>reset&&q.index<p.index&&q.confirmationIndex<i).at(-1);
      return impulse?.label===(bull?"iHH":"iLL");
    }).at(-1);
    const ref=external??internal;
    for(const p of available)consumed.add(sideKey(p));
    if(pending){
      if(bull?edge<pending.edge-eps:edge>pending.edge+eps){pending={ref:ref??pending.ref,index:i,edge};continue;}
      if(directional&&i>pending.index){
        const p=pending;
        // Match the existing main sweep/reaction boundaries and internal wick/reference boundaries.
        const isInternal=p.ref.layer==="internal";
        const other=isInternal?p.ref.wickPrice:edge;
        const low=Math.min(p.edge,other),high=Math.max(p.edge,other);
        if(high>low+eps){
          active.push({side:bull?"sell-side":"buy-side",layer:isInternal?"internal":"external",price:p.ref.wickPrice,originIndex:p.ref.index,breakIndex:p.ref.index,sweepIndex:p.index,confirmationIndex:i,structureConfirmationIndex:i,legRole:isInternal?"continuation":"origin",zoneLow:low,zoneHigh:high});
          reset=p.index;pending=undefined;continue;
        }
      }
    }
    if(!pending&&ref)pending={ref,index:i,edge};
  }
  const current=bars.at(-1)?.close??bars[last].close;
  const legacy=buildChartLiquidityBlocks(bars,snapshot);
  const valid=(b:ChartLiquidityBlock)=>{
    const confirmed=Math.max(b.confirmationIndex,b.structureConfirmationIndex??b.confirmationIndex);
    return b.sweepIndex>=start&&confirmed<=last&&confirmed>=b.sweepIndex&&
      epochs[b.sweepIndex]===epochs[confirmed]&&directions[b.sweepIndex]===(b.side==="sell-side");
  };
  // Recover previously validated legacy sweeps that the strict pivot matcher missed.
  // Keep the original block bounds and prefer legacy geometry if both agree.
  const merged=new Map<string,ChartLiquidityBlock>();
  for(const b of active.filter(valid))merged.set(b.side+":"+b.sweepIndex,b);
  const neutral=buildChartLiquidityBlocks(bars,snapshot,true);
  for(const b of neutral.filter(valid))merged.set(b.side+":"+b.sweepIndex,b);
  const reversalOrigins=recoverCampaignReversalOrigins(bars,neutral,directions,epochs,start,last);
  for(const b of reversalOrigins)if(!merged.has(b.side+":"+b.sweepIndex))merged.set(b.side+":"+b.sweepIndex,b);
  for(const b of legacy.filter(valid))merged.set(b.side+":"+b.sweepIndex,b);
  const nextCandleBounds=(blocks:readonly ChartLiquidityBlock[])=>blocks.flatMap(b=>{
    const bounded=withNextCandleLiquidityBounds(bars,b,last);
    return bounded?[bounded]:[];
  });
  const historical=applyChartLiquidityZoneLifetimes(bars,snapshot,nextCandleBounds(legacy)).filter(b=>{
    if(b.side!=="buy-side"||b.confirmationIndex>=start||b.sweepIndex>=start||(b.structureConfirmationIndex??b.confirmationIndex)>=start)return false;
    const lower=b.zoneLow,upper=b.zoneHigh;
    if(lower==null||upper==null||upper<=lower||lower<=current||b.zoneEndIndex!=null||b.zoneInvalidationIndex!=null)return false;
    // High volume is required on the actual historical sweep candle, not on ordinary bars.
    const sweep=bars[b.sweepIndex];if(!sweep||sweep.volume<1000000)return false;
    const prior=bars.slice(Math.max(0,b.sweepIndex-20),b.sweepIndex).map(x=>x.volume).filter(v=>v>0).sort((a,b)=>a-b);
    if(prior.length<5)return false;
    const mid=Math.floor(prior.length/2),baseline=prior.length%2?prior[mid]:(prior[mid-1]+prior[mid])/2;
    if(sweep.volume<3*baseline)return false;
    // An intrabar touch or a gap through the lower boundary consumes old resistance.
    return !bars.slice(b.confirmationIndex+1).some(x=>x.volume>0&&x.high>=lower-eps);
  });
  /* ADALINE_BZAI_REVERSAL_AUDIT */
  // Compact targeted output avoids browser console's 5,000-character cutoff.
  const target=bars.findIndex(b=>Number(b.time)===Date.parse("2026-12-15T14:46:00Z")/1000);
  if(target>=start&&target>=0&&Math.abs(bars[target].low-0.193)<1e-7&&Math.abs(bars[target].volume-7736789)<100){
    const describe=(b:ChartLiquidityBlock)=>({side:b.side,layer:b.layer,role:b.legRole,sweep:Number(bars[b.sweepIndex]?.time),confirmation:Number(bars[b.confirmationIndex]?.time),structural:Number(bars[b.structureConfirmationIndex??b.confirmationIndex]?.time),price:b.price,direction:directions[b.sweepIndex],passesDirection:valid(b),bounds:withNextCandleLiquidityBounds(bars,b,last)?true:false});
    const atTarget=(xs:readonly ChartLiquidityBlock[])=>xs.filter(b=>b.sweepIndex===target).map(describe);
    const rendered=applyChartLiquidityZoneLifetimes(bars,snapshot,nextCandleBounds([...merged.values()])).filter(b=>b.sweepIndex===target).map(b=>({...describe(b),low:b.zoneLow,high:b.zoneHigh,end:b.zoneEndIndex,invalidation:b.zoneInvalidationIndex}));
    console.info("[Adaline BZAI reversal audit] "+JSON.stringify({direction:directions[target],directionAfterTwo:directions[target+2],strict:atTarget(active),neutral:atTarget(neutral),recovered:atTarget(reversalOrigins),rendered}));
  }
  return [...historical,...applyChartLiquidityZoneLifetimes(bars,snapshot,nextCandleBounds([...merged.values()]))].sort((a,b)=>a.confirmationIndex-b.confirmationIndex);
}

export function buildLuxAlgoReplayLiquidityBlocks(bars:readonly CleanBar[],full:ReturnType<typeof buildCanonicalStructureSnapshot>){const last=Math.min(bars.length-2,full.asOfIndex),eps=1e-9,locked:ChartLiquidityBlock[]=[],seen=new Set<string>();let direction:"high"|"low"|undefined,reset=-1;for(let i=1;i<=last;i++){const bar=bars[i];if(bar.volume<=0)continue;const prefix=bars.slice(0,i+1);prefix.push({...bar,time:(Number(bar.time)+60) as CleanBar["time"],open:bar.close,high:bar.close,low:bar.close,close:bar.close,volume:0});const ps=buildCanonicalStructureSnapshot(prefix,undefined,full.lines.filter(l=>!l.pending&&Number(l.confirmationTime)<=Number(bar.time)));const turns=ps.breaks.filter(e=>e.index===i&&["CHoCH","iCHoCH"].includes(e.label));const turn=turns.find(e=>e.layer==="external")??turns.at(-1);if(turn&&turn.side!==direction){direction=turn.side;reset=i;}for(const b of buildChartLiquidityBlocks(prefix,ps)){const key=b.side+":"+b.sweepIndex;if(seen.has(key)||!Number.isInteger(b.structureConfirmationIndex)||Math.max(b.confirmationIndex,b.structureConfirmationIndex!)>i||(b.zoneEndIndex!=null&&b.zoneEndIndex<=i)||(b.zoneInvalidationIndex!=null&&b.zoneInvalidationIndex<=i))continue;seen.add(key);locked.push({...b,confirmationIndex:i});if(direction===(b.side==="sell-side"?"high":"low"))reset=i;}if(!direction)continue;const bull=direction==="high",side=bull?"sell-side":"buy-side";const pts=ps.confirmedPoints.filter(p=>p.layer==="internal"&&p.index>reset&&p.confirmationIndex<i).sort((a,b)=>a.index-b.index);const ref=pts.filter(p=>p.side===(bull?"low":"high")).at(-1);if(!ref||ref.label!==(bull?"iHL":"iLH"))continue;const impulse=pts.filter(p=>p.index<ref.index&&p.side===(bull?"high":"low")).at(-1);if(!impulse||impulse.label!==(bull?"iHH":"iLL"))continue;const edge=bull?bar.low:bar.high,price=ref.wickPrice;if(!(bull?edge<price-eps:edge>price+eps))continue;if(bars.slice(ref.index+1,i).some(b=>b.volume>0&&(bull?b.low<price-eps:b.high>price+eps)))continue;const key=side+":"+i;if(seen.has(key))continue;seen.add(key);locked.push({side,layer:"internal",price,originIndex:ref.index,breakIndex:ref.index,sweepIndex:i,confirmationIndex:i,structureConfirmationIndex:i,legRole:"continuation",zoneLow:Math.min(edge,price),zoneHigh:Math.max(edge,price)});reset=i;}return applyChartLiquidityZoneLifetimes(bars,full,locked);}

export interface ClassifiedLiquidityAnalysis {
  chartLiquidityBlocks?:ChartLiquidityBlock[];
  chartTrapSetups?:ChartLiquidityTrapSetup[];
  chartStudyLevels?:ExternalLiquidityRecord[];
  potentialStopHunts:StopHuntPool[];
  stopHunts:StopHuntEvent[];
  externalLevels:ExternalLiquidityRecord[];
  liquiditySweeps:ExternalLiquidityRecord[];
  externalBreaks:ExternalLiquidityRecord[];
}
function externalLiquidityPriority(level:ExternalLiquidityLevel):number {
  if(level.source==="previous-week") return 100;
  if(level.source==="previous-day") return 90;
  if(level.source==="session-high-low") return 80;
  if(level.source==="session-open") return 75;
  if(level.label.startsWith("1W")) return 74;
  if(level.label.startsWith("1D")) return 72;
  if(level.label.startsWith("4H")) return 70;
  if(level.label.startsWith("1H")) return 60;
  if(level.label.startsWith("15M")) return 50;
  return 40;
}
export function buildChartStructureLiquidityLevels(bars:readonly CleanBar[],snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>):ExternalLiquidityLevel[]{
  const levels:ExternalLiquidityLevel[]=[];
  for(const point of snapshot.confirmedPoints){
    if(point.layer!=="external"&&point.layer!=="major")continue;
    if(point.confirmationIndex>snapshot.asOfIndex||point.confirmationIndex<point.index)continue;
    if(!["H","L","HH","HL","LH","LL","mH","mL","mHH","mHL","mLH","mLL"].includes(point.label))continue;
    const origin=bars[point.index],next=bars[point.confirmationIndex+1];
    if(!origin||!next||origin.volume<=0)continue;
    const high=point.side==="high";
    const price=high?origin.high:origin.low;
    if(!Number.isFinite(price)||price<=0)continue;
    const eps=Math.max(1e-9,price*1e-9);
    if(bars.slice(point.index+1,point.confirmationIndex+1).some(bar=>bar.volume>0&&(high?bar.high>price+eps:bar.low<price-eps)))continue;
    levels.push({id:"chart-structure:"+point.id,label:point.label,source:"chart-pivot",structureLayer:point.layer,price,side:high?"buy-side":"sell-side",originTime:Number(origin.time),availableAt:Number(next.time)});
  }
  return levels;
}

export function buildScannerMajorStructureLiquidityLevels(bars:readonly CleanBar[]):ExternalLiquidityLevel[]{
  const snapshot=buildCanonicalStructureSnapshot([...bars]);
  const majorIds=new Set(snapshot.confirmedPoints.filter(p=>p.layer==="major").map(p=>"chart-structure:"+p.id));
  return buildChartStructureLiquidityLevels(bars,snapshot).filter(level=>majorIds.has(level.id)).map(level=>({...level,label:level.side==="buy-side"?"TH":"TL"}));
}

export function analyzeClassifiedLiquidity(bars:readonly CleanBar[],levels:readonly ExternalLiquidityLevel[],barSeconds=0,structure?:ReturnType<typeof buildCanonicalStructureSnapshot>):ClassifiedLiquidityAnalysis {
  const clean:CleanBar[]=[];
  const indices:number[]=[];
  for(let i=0;i<bars.length;i++){
    if(i!==bars.length-1 && !(bars[i].volume>0)) continue;
    clean.push(bars[i]);indices.push(i);
  }
  const internal=analyzeStopHunts(clean);
  const asOf=Number(clean.at(-1)?.time);
  const developing=buildDevelopingPremarketLiquidityLevels(clean,barSeconds,asOf);
  const developingSweeps=analyzeExternalLiquidity(clean,developing)
    .filter(record=>record.status==="swept");
  const external=[
    ...analyzeExternalLiquidity(clean,[...levels,...buildProtectedOriginLiquidityLevels(clean)]),
    ...developingSweeps
  ];
  const remap=(i:number|undefined)=>i===undefined?undefined:indices[i];
  const mapPool=(p:StopHuntPool):StopHuntPool=>({...p,firstTouchIndex:indices[p.firstTouchIndex],lastTouchIndex:indices[p.lastTouchIndex],establishedIndex:indices[p.establishedIndex]});
  const externalRaids=new Set(external.filter(r=>r.breachIndex!==undefined).map(r=>r.side+":"+r.breachIndex));
  const internalEvents=new Map<string,StopHuntEvent>();
  for(const event of internal.stopHunts){
    const key=event.pool.side+":"+event.barIndex;
    if(externalRaids.has(key)) continue;
    const previous=internalEvents.get(key);
    if(!previous || event.pool.touches>previous.pool.touches) internalEvents.set(key,event);
  }
  const records=external.map(r=>({...r,breachIndex:remap(r.breachIndex),reclaimIndex:remap(r.reclaimIndex),confirmationIndex:remap(r.confirmationIndex)}));
  const selectEvents=(status:"swept"|"broken")=>{
    const selected=new Map<string,ExternalLiquidityRecord>();
    for(const r of records){
      if(r.status!==status || r.breachIndex===undefined) continue;
      const key=r.side+":"+r.breachIndex;
      const previous=selected.get(key);
      if(!previous || externalLiquidityPriority(r.level)>externalLiquidityPriority(previous.level)) selected.set(key,r);
    }
    return [...selected.values()].sort((a,b)=>(a.breachIndex??0)-(b.breachIndex??0));
  };
  const strictProtected=buildProtectedOriginLiquidityLevels(clean).filter(level=>{const origin=level.originTime;return origin!==undefined&&!clean.some(bar=>Number(bar.time)>origin&&Number(bar.time)<level.availableAt&&(level.side==="sell-side"?bar.low<level.price:bar.high>level.price));}).map(level=>({...level,source:"chart-pivot" as const}));
  const chartStudyLevels=analyzeExternalLiquidity(clean,[...buildChartLiquidityStudyLevels(clean),...strictProtected,...(structure?buildChartStructureLiquidityLevels(bars,structure):[])]).map(r=>{
    const i=r.breachIndex;
    if(i===undefined||!r.side)return r;
    const first=clean[i],next=clean[i+1];
    const bullish=r.side==="sell-side";
    const reclaimed=bullish?first.close>r.level.price:first.close<r.level.price;
    const confirmed=!!next&&i+1<clean.length-1;
    const defended=confirmed&&(bullish?next.low>=first.low-r.tolerance:next.high<=first.high+r.tolerance);
    if(reclaimed&&defended)return {...r,status:"swept" as const,reclaimIndex:i,confirmationIndex:i+1};
    if(r.status==="broken")return r;
    return {...r,status:"taken" as const,reclaimIndex:reclaimed?i:undefined,confirmationIndex:undefined};
  }).map(r=>({...r,breachIndex:remap(r.breachIndex),reclaimIndex:remap(r.reclaimIndex),confirmationIndex:remap(r.confirmationIndex)}));
  const flipSweeps=buildChartLiquidityFlipRecords(clean,external,levels).map(r=>({...r,breachIndex:remap(r.breachIndex),reclaimIndex:remap(r.reclaimIndex),confirmationIndex:remap(r.confirmationIndex)}));
  return {chartLiquidityBlocks:structure?buildChartLiquidityBlocks(bars,structure):undefined,chartTrapSetups:structure?buildChartLiquidityTrapSetups(bars,structure,chartStudyLevels):undefined,chartStudyLevels:[...chartStudyLevels,...flipSweeps,...buildChartSecondarySweepRecords(bars,[...chartStudyLevels,...flipSweeps,...records.filter(r=>r.level.source!=="protected-origin")])],potentialStopHunts:internal.activePools.map(mapPool),stopHunts:[...internalEvents.values()].map(e=>({...e,pool:mapPool(e.pool),barIndex:indices[e.barIndex]})),externalLevels:records,liquiditySweeps:selectEvents("swept"),externalBreaks:selectEvents("broken")};
}

export function canonicalLiquidityStructure(snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>):LiquidityStructureLevels {
  const points:LiquidityStructurePoint[]=snapshot.confirmedPoints.flatMap((point):LiquidityStructurePoint[]=>{
    const type=point.label;
    if(point.layer!=="external" || point.confirmationIndex>snapshot.asOfIndex || (type!=="HH" && type!=="HL" && type!=="LH" && type!=="LL")) return [];
    return [{type,index:point.index,confirmationIndex:point.confirmationIndex,price:point.wickPrice}];
  });
  return {points};
}

export function buildDynamicLiquidityTargets(bars:readonly CleanBar[],snapshot:ClassifiedLiquidityAnalysis,completedIndex=bars.length-2){
  const completed=bars.slice(0,completedIndex+1).filter(b=>b.volume>0);
  const last=completed.at(-1);
  if(!last)return [];
  const current=last.close;
  const index=bars.lastIndexOf(last);
  const asOf=Number(last.time);
  const atr=averageTrueRange(completed,completed.length-1,14);
  const proximity=Math.max(current*.02,Math.min(current*.08,atr*2));
  const known=snapshot.externalLevels.filter(r=>r.level.source!=="protected-origin"&&r.level.availableAt<=asOf&&(r.level.expiresAt===undefined||asOf<r.level.expiresAt)&&!r.level.id.startsWith("developing-")).map((r):ExternalLiquidityRecord=>{if(r.breachIndex===undefined||r.breachIndex>index)return {...r,status:"untouched",side:r.level.side}; if(r.confirmationIndex===undefined||r.confirmationIndex>index)return {...r,status:"taken"}; return r;});
  const latest=new Map<string,ExternalLiquidityRecord>();
  for(const r of known){
    if(r.level.source!=="previous-day"&&r.level.source!=="previous-week"&&r.level.source!=="session-high-low"&&r.level.source!=="session-open")continue;
    const old=latest.get(r.level.label);
    if(!old||old.level.availableAt<r.level.availableAt)latest.set(r.level.label,r);
  }
  const candidates=known.filter(r=>latest.has(r.level.label)?latest.get(r.level.label)===r:true);
  const selected:{record:ExternalLiquidityRecord;reason:string}[]=[];
  const add=(record:ExternalLiquidityRecord|undefined,reason:string)=>{if(!record||selected.some(v=>v.record.level.id===record.level.id))return;selected.push({record,reason});};
  const pdh=latest.get("PDH"),pdl=latest.get("PDL"),pwh=latest.get("PWH"),pwl=latest.get("PWL");
  if(pdh&&pwh&&current>pdh.level.price&&current<pwh.level.price&&pwh.status==="untouched")add(pwh,"NEXT");
  if(pdl&&pwl&&current<pdl.level.price&&current>pwl.level.price&&pwl.status==="untouched")add(pwl,"NEXT");
  for(const high of [true,false]){
    const side=candidates.filter(r=>high?r.level.price>=current:r.level.price<current);
    const nearby=side.filter(r=>Math.abs(r.level.price-current)<=proximity).sort((a,b)=>externalLiquidityPriority(b.level)-externalLiquidityPriority(a.level)||Math.abs(a.level.price-current)-Math.abs(b.level.price-current));
    for(const r of nearby){
      if(selected.filter(v=>high?v.record.level.price>=current:v.record.level.price<current).length>=2)break;
      add(r,r.status==="broken"&&(r.confirmationIndex??Infinity)<=index?"RETEST":r.status==="untouched"?"LQ":"KEY");
    }
    const nearest=side.filter(r=>r.status==="untouched"&&(high?r.side!=="sell-side":r.side!=="buy-side")).sort((a,b)=>Math.abs(a.level.price-current)-Math.abs(b.level.price-current))[0];
    if(selected.filter(v=>high?v.record.level.price>=current:v.record.level.price<current).length<2)add(nearest,"LQ");
  }
  return selected;
}

export function summarizeClassifiedLiquidity(bars:readonly CleanBar[],snapshot:ClassifiedLiquidityAnalysis){
  const completed=bars[bars.length-2];
  const current=completed?.close??0;
  const untouched=snapshot.externalLevels.filter(record=>record.status==="untouched"&&completed&&record.level.availableAt<=Number(completed.time));
  const above=untouched.filter(record=>record.level.price>current&&record.side!=="sell-side").sort((a,b)=>a.level.price-b.level.price||externalLiquidityPriority(b.level)-externalLiquidityPriority(a.level))[0];
  const below=untouched.filter(record=>record.level.price<current&&record.side!=="buy-side").sort((a,b)=>b.level.price-a.level.price||externalLiquidityPriority(b.level)-externalLiquidityPriority(a.level))[0];
  const meaningfulSweeps:ExternalLiquidityRecord[]=[];
  for(const event of snapshot.liquiditySweeps){
    if(event.breachIndex===undefined) continue;
    const duplicate=meaningfulSweeps.some(previous=>previous.breachIndex!==undefined&&previous.side===event.side&&event.breachIndex!-previous.breachIndex<=8&&Math.abs(previous.level.price-event.level.price)<=Math.max(event.level.price*.005,event.tolerance*3)&&externalLiquidityPriority(previous.level)>=externalLiquidityPriority(event.level));
    if(!duplicate) meaningfulSweeps.push(event);
  }
  const cutoff=Math.max(0,bars.length-1-EVENT_PERSISTENCE_BARS);
  const record=[...meaningfulSweeps,...snapshot.externalBreaks].filter(event=>event.confirmationIndex!==undefined&&event.confirmationIndex>=cutoff&&event.confirmationIndex<=bars.length-2&&event.side!==undefined).sort((a,b)=>(b.confirmationIndex??0)-(a.confirmationIndex??0)||externalLiquidityPriority(b.level)-externalLiquidityPriority(a.level))[0];
  const latestEvent=record&&record.side&&record.breachIndex!==undefined?{type:record.status==="swept"?"sweep" as const:"break" as const,side:record.side,direction:(record.status==="swept"?record.side==="sell-side":record.side==="buy-side")?"bullish" as const:"bearish" as const,price:record.level.price,touches:undefined,barIndex:record.breachIndex,confirmationBarIndex:record.confirmationIndex,reclaimed:record.status==="swept",source:record.level.source}:undefined;
  return {above,below,meaningfulSweeps,latestEvent,confidence:latestEvent?.reclaimed?.valueOf()===true?0.70:latestEvent?0.70:0,nearestAbove:above?{price:above.level.price}:undefined,nearestBelow:below?{price:below.level.price}:undefined,equalHighs:snapshot.potentialStopHunts.some(pool=>pool.side==="buy-side"),equalLows:snapshot.potentialStopHunts.some(pool=>pool.side==="sell-side"),pools:[...untouched,...snapshot.potentialStopHunts]};
}
