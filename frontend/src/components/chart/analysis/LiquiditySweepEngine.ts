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

function buildChartLiquidityBlocksForSnapshot(bars:readonly CleanBar[],snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>):ChartLiquidityBlock[]{
  const last=Math.min(bars.length-2,snapshot.asOfIndex);
  const selected=new Map<string,ChartLiquidityBlock>();
  const rank={major:3,external:2,internal:1};
  const directionBreaks=snapshot.breaks.filter(x=>x.layer!=="internal"&&x.label.endsWith("BOS")&&x.index<=last).sort((a,b)=>a.index-b.index);
  const directionAt=(i:number)=>directionBreaks.filter(x=>x.index<=i).at(-1)?.side;
  const allowInternal=(block:ChartLiquidityBlock)=>{
    const bull=block.side==="sell-side",side=bull?"high":"low";
    const i=block.sweepIndex;
    if(directionAt(block.originIndex)!==side||directionAt(i)!==side)return false;
    if(directionBreaks.some(x=>x.index>block.originIndex&&x.index<=i&&x.side!==side))return false;
    const opposite=(j:number)=>j>0&&(bull?bars[j].high<bars[j-1].high&&bars[j].low<bars[j-1].low:bars[j].high>bars[j-1].high&&bars[j].low>bars[j-1].low);
    if(opposite(i)&&opposite(i-1))return false;
    return bull?bars[i].low<block.price-1e-9:bars[i].high>block.price+1e-9;
  };
  const add=(block:ChartLiquidityBlock)=>{
    if(block.layer==="internal"&&!allowInternal(block))return;
    const key=block.side+":"+block.sweepIndex;
    const old=selected.get(key);
    if(!old||rank[block.layer]>rank[old.layer])selected.set(key,block);
  };
  const points=snapshot.confirmedPoints.filter(p=>p.confirmationIndex<=last);
  const confirmReversal=(bull:boolean,sweep:number,directional:number):number|null=>{
    const edge=bull?bars[sweep].low:bars[sweep].high;
    const breaks=snapshot.breaks.filter(x=>x.layer!=="internal"&&x.side===(bull?"high":"low")&&x.index>=directional&&x.index<=last&&/BOS$|CHoCH$/.test(x.label)).sort((a,b)=>a.index-b.index);
    for(let i=sweep+1;i<=last;i++){
      if(bars[i].volume<=0)continue;
      if(bull?bars[i].close<edge-1e-9:bars[i].close>edge+1e-9)return null;
      if(breaks.some(x=>x.index===i))return i;
    }
    return null;
  };
  const zone=(bull:boolean,layer:ChartLiquidityBlock["layer"],price:number,origin:number,trigger:number,breach:number,breakSide:"high"|"low"=bull?"high":"low",emit:(block:ChartLiquidityBlock)=>void=add)=>{
    const postReversal=breakSide===(bull?"low":"high");
    const tolerance=Math.max(1e-9,price*1e-9);
    if(bull?bars[breach].close<=price+tolerance:bars[breach].close>=price-tolerance)return;
    if((bull?price-bars[breach].low:bars[breach].high-price)<=0.000100001)return;
    let sweep=breach;
    for(let j=breach+1;j<=last;j++){
      const b=bars[j];if(b.volume<=0)continue;
      const directional=bull?b.close>b.open:b.close<b.open;
      if(directional){
        if(bull?b.close<=price+tolerance:b.close>=price-tolerance)return;
        if(!postReversal&&snapshot.breaks.some(x=>x.layer!=="internal"&&x.side!==breakSide&&x.index>trigger&&x.index<=j&&/BOS$|CHoCH$/.test(x.label)))return;
        if(bull?b.low>bars[sweep].low:b.high<bars[sweep].high){
          const structural=postReversal?confirmReversal(bull,sweep,j):j;
          if(structural===null)return;
          emit({side:bull?"sell-side":"buy-side",layer,price,originIndex:origin,breakIndex:trigger,sweepIndex:sweep,confirmationIndex:j,...(postReversal?{structureConfirmationIndex:structural}:{})});
        }
        return;
      }
      if(bull?b.close<=price+tolerance:b.close>=price-tolerance)return;
      if(bull?b.low<bars[sweep].low:b.high>bars[sweep].high)sweep=j;
    }
  };
  // Trend reversal liquidity blocks.
  for(const br of snapshot.breaks){
    if(br.layer==="internal"||!(/BOS$|CHoCH$/.test(br.label))||br.index>last||br.referenceIndex>=br.index)continue;
    const bull=br.side==="high",sign=bull?1:-1;
    const edge=(i:number)=>bull?bars[i].low:bars[i].high;
    const eps=Math.max(1e-9,br.price*1e-9);
    if(!bars[br.index]||bars[br.index].volume<=0||sign*(bars[br.index].close-br.price)<=eps)continue;
    const known=points.filter(p=>p.layer===br.layer&&p.confirmationIndex<=br.index);
    const ref=known.find(p=>p.index===br.referenceIndex&&p.side===br.side);
    const prev=known.filter(p=>p.side===br.side&&p.index<br.referenceIndex).sort((a,b)=>b.index-a.index)[0];
    const reversal=!!ref&&ref.label.endsWith(bull?"LH":"HL");
    const refPrice=bull?bars[br.referenceIndex].high:bars[br.referenceIndex].low;
    if(!reversal&&(!prev||sign*(refPrice-prev.wickPrice)>=-eps))continue;
    const prior=known.filter(p=>p.side!==br.side&&p.index<br.referenceIndex).sort((a,b)=>b.index-a.index)[0];
    if(!prior)continue;
    let origin=-1;
    for(let i=br.referenceIndex+1;i<=br.index;i++){if(bars[i].volume>0&&(origin<0||sign*(edge(i)-edge(origin))<0))origin=i;}
    if(origin<0)continue;
    const price=edge(origin);
    if(sign*(price-prior.wickPrice)>=-eps)continue;
    for(let i=br.index+1;i<=last;i++){
      if(bars[i].volume>0&&sign*(edge(i)-price)<-eps){zone(bull,br.layer,price,origin,br.index,i);break;}
    }
  }
  // Trend continuation liquidity blocks.
  for(const ref of points){
    if(ref.layer==="internal")continue;
    const bull=ref.side==="low",sign=bull?1:-1;
    if(!ref.label.endsWith(bull?"HL":"LH"))continue;
    const price=ref.wickPrice,eps=Math.max(1e-9,price*1e-9);
    const prev=points.filter(p=>p.layer===ref.layer&&p.side!==ref.side&&p.index<ref.index&&p.confirmationIndex<=ref.confirmationIndex).sort((a,b)=>b.index-a.index)[0];
    if(!prev)continue;
    let trigger=-1;
    for(let i=ref.index+1;i<=last;i++){
      const b=bars[i];if(b.volume<=0)continue;
      const breached=sign*((bull?b.low:b.high)-price)<-eps;
      if(trigger<0){
        if(breached)break;
        if(i>=ref.confirmationIndex&&sign*(b.close-prev.wickPrice)>eps)trigger=i;
      }else if(breached){zone(bull,ref.layer,price,ref.index,trigger,i);break;}
    }
  }
  // Post-BOS structural liquidity: sweep the next established trend extreme.
  for(const br of snapshot.breaks){
    if(br.layer==="internal"||!br.label.endsWith("BOS")||br.index>last||br.referenceIndex>=br.index)continue;
    const bull=br.side==="low",sign=bull?1:-1;
    const eps=Math.max(1e-9,br.price*1e-9);
    if(!bars[br.index]||bars[br.index].volume<=0||sign*(bars[br.index].close-br.price)>=-eps)continue;
    const nextBreak=snapshot.breaks.filter(x=>x.layer===br.layer&&x.index>br.index&&/BOS$|CHoCH$/.test(x.label)).sort((a,b)=>a.index-b.index)[0];
    const end=Math.min(last,nextBreak?nextBreak.index-1:last);
    const candidates=points.filter(p=>p.layer===br.layer&&p.side===br.side&&p.index>=br.index&&p.confirmationIndex<=end&&p.label.endsWith(bull?"LL":"HH"));
    for(const ref of candidates){
      const price=ref.wickPrice,tol=Math.max(1e-9,price*1e-9);
      for(let i=ref.index+1;i<=end;i++){
        const b=bars[i];if(b.volume<=0)continue;
        if(sign*((bull?b.low:b.high)-price)>=-tol)continue;
        if(i>ref.confirmationIndex)zone(bull,ref.layer,price,ref.index,br.index,i,br.side);
        break;
      }
    }
    // Developing post-BOS extreme: recognize a sweep before swing confirmation.
    if([...selected.values()].some(x=>x.breakIndex===br.index&&x.layer===br.layer&&x.side===(bull?"sell-side":"buy-side")))continue;
    const edge=(b:CleanBar)=>bull?b.low:b.high;
    const immediate=br.index+1;
    if(immediate<=end&&bars[immediate].volume>0&&sign*(edge(bars[immediate])-edge(bars[br.index]))<-1e-9&&sign*(bars[immediate].close-edge(bars[br.index]))>1e-9){
      zone(bull,br.layer,edge(bars[br.index]),br.index,br.index,immediate,br.side);
      if([...selected.values()].some(x=>x.breakIndex===br.index&&x.layer===br.layer&&x.side===(bull?"sell-side":"buy-side")))continue;
    }
    let extreme=sign*edge(bars[br.index]);
    for(let i=br.index+2;i<=end;i++){
      const origin=i-1,p=bars[origin],b=bars[i],before=bars[origin-1];
      const previousExtreme=extreme;
      if(p.volume>0)extreme=Math.min(extreme,sign*edge(p));
      if(p.volume<=0||b.volume<=0||before.volume<=0)continue;
      const price=edge(p),tol=Math.max(1e-9,price*1e-9);
      if(sign*price>=previousExtreme-tol)continue;
      if(sign*(p.close-edge(before))>=-tol)continue;
      if(sign*(edge(b)-price)>=-tol||sign*(b.close-price)<=tol)continue;
      zone(bull,br.layer,price,origin,br.index,i,br.side);
      break;
    }
  }
  // Local structural break followed by an immediate reversal sweep.
  for(const ref of points){
    if(ref.layer!=="external")continue;
    const bull=ref.side==="low",sign=bull?1:-1;
    if(!ref.label.endsWith(bull?"HL":"LH"))continue;
    const edge=(b:CleanBar)=>bull?b.low:b.high;
    for(let i=Math.max(ref.index+1,ref.confirmationIndex);i+2<=last;i++){
      const b=bars[i];if(b.volume<=0)continue;
      if(sign*(b.close-ref.wickPrice)>=-1e-9)continue;
      const prior=snapshot.breaks.filter(x=>x.layer===ref.layer&&x.index<=i&&/BOS$|CHoCH$/.test(x.label)).sort((a,b)=>b.index-a.index)[0];
      if(!prior||prior.side===ref.side)break;
      const sweep=bars[i+1],directional=bars[i+2],price=edge(b);
      if(sweep.volume<=0||directional.volume<=0)break;
      if(sign*(edge(sweep)-price)>=-0.000100001)break;
      if(sign*(sweep.close-price)<=1e-9)break;
      if(bull?directional.close<=directional.open:directional.close>=directional.open)break;
      if(sign*(directional.close-price)<=1e-9||sign*(edge(directional)-edge(sweep))<=1e-9)break;
      const confirmed=confirmReversal(bull,i+1,i+2);
      if(confirmed!==null)add({side:bull?"sell-side":"buy-side",layer:ref.layer,price,originIndex:i,breakIndex:i,sweepIndex:i+1,confirmationIndex:i+2,structureConfirmationIndex:confirmed});
      break;
    }
  }
  // Nested structural reversal liquidity confirmed by a local CHoCH.
  for(const bull of [true,false]){
    const dir=bull?-1:1,localSide=bull?"low":"high",reversalSide=bull?"high":"low";
    const edge=(b:CleanBar)=>bull?b.low:b.high;
    const external=snapshot.breaks.filter(x=>x.layer==="external"&&/BOS$|CHoCH$/.test(x.label)).sort((a,b)=>a.index-b.index);
    for(let i=3;i+2<=last;i++){
      const origin=bars[i],sweep=bars[i+1];
      if(origin.volume<=0||sweep.volume<=0)continue;
      const prior=external.filter(x=>x.index<i).at(-1);
      if(!prior||prior.side!==reversalSide)continue;
      const price=edge(origin),eps=Math.max(1e-9,price*1e-9);
      if(dir*(edge(sweep)-price)<=0.000100001||dir*(sweep.close-price)>=-eps)continue;
      let pivot=-1;
      for(let p=i-2;p>prior.index;p--){
        if(bars[p].volume>0&&bars[p-1].volume>0&&bars[p+1].volume>0&&dir*(edge(bars[p])-edge(bars[p-1]))>eps&&dir*(edge(bars[p])-edge(bars[p+1]))>eps){pivot=p;break;}
      }
      if(pivot<0)continue;
      const level=edge(bars[pivot]);
      if(dir*(origin.close-level)<=eps||dir*(bars[i-1].close-level)>eps||dir*(sweep.close-level)>=-eps)continue;
      let directional=-1;
      for(let j=i+2;j<=last;j++){
        const b=bars[j];if(b.volume<=0)continue;
        if(dir*(edge(b)-edge(sweep))>eps||dir*(b.close-price)>=-eps)break;
        if(bull?b.close>b.open:b.close<b.open){directional=j;break;}
      }
      if(directional<0||dir*(edge(sweep)-edge(bars[directional]))<=eps)continue;
      let confirmed=-1;
      for(let j=directional;j<=last;j++){
        const b=bars[j];if(b.volume<=0)continue;
        if(dir*(b.close-edge(sweep))>eps)break;
        if(external.some(x=>x.index===j&&x.side===localSide))break;
        if(snapshot.breaks.some(x=>x.index===j&&x.side===reversalSide&&x.label.endsWith("CHoCH")&&dir*(b.close-x.price)<-eps)){confirmed=j;break;}
      }
      if(confirmed<0)continue;
      add({side:bull?"sell-side":"buy-side",layer:"external",price,originIndex:i,breakIndex:i,sweepIndex:i+1,confirmationIndex:directional,structureConfirmationIndex:confirmed});
    }
  }
  // Expire pending trend setups when an opposite LB establishes a new range.
  const trendCandidates=[...selected.values()].sort((a,b)=>a.confirmationIndex-b.confirmationIndex);
  selected.clear();
  for(const block of trendCandidates){
    if([...selected.values()].some(x=>x.side!==block.side&&x.confirmationIndex>block.breakIndex&&x.confirmationIndex<=block.sweepIndex))continue;
    add(block);
  }
  // Trend continuation using fresh directional expansion.
  const trendBreaks=snapshot.breaks.filter(x=>x.layer!=="internal"&&/BOS$|CHoCH$/.test(x.label)&&x.index<=last).sort((a,b)=>a.index-b.index);
  const usedExtreme=new Map<number,number>();
  for(let i=2;i<last;i++){
    const br=trendBreaks.filter(x=>x.index<i).at(-1);
    if(!br||!br.label.endsWith("BOS")||i-1<br.index)continue;
    const bull=br.side==="high",sign=bull?1:-1;
    if(sign*(bars[br.index].close-br.price)<=1e-9)continue;
    const edge=(b:CleanBar)=>bull?b.low:b.high;
    const progress=(b:CleanBar)=>sign*(bull?b.high:b.low);
    if(bars[i].volume<=0)continue;
    for(const origin of [...new Set([i-1,br.index])]){
      if(bars[origin].volume<=0)continue;
      const price=edge(bars[origin]);
      if(sign*(edge(bars[i])-price)>=-0.000100001||sign*(bars[i].close-price)<=1e-9)continue;
      if(bars.slice(origin+1,i).some(b=>b.volume>0&&sign*(edge(b)-price)<-1e-9))continue;
      if(sign*(bars[i].close-(bull?bars[origin].high:bars[origin].low))>1e-9&&sign*(price-edge(bars[i]))<0.05*(bars[origin].high-bars[origin].low))continue;
      let accepted=false;
      zone(bull,br.layer,price,origin,br.index,i,br.side,block=>{
        if(block.sweepIndex!==i||selected.has(block.side+":"+block.sweepIndex))return;
        let extreme=progress(bars[br.index]);
        for(let j=br.index+1;j<=block.confirmationIndex;j++){if(bars[j].volume>0)extreme=Math.max(extreme,progress(bars[j]));}
        if(extreme<=(usedExtreme.get(br.index)??progress(bars[br.index]))+1e-9)return;
        add(block);usedExtreme.set(br.index,extreme);accepted=true;
      });
      if(accepted)break;
    }
    // Nested continuation inside an unbroken outer structural range.
    const cbull=!bull,csign=cbull?1:-1;
    const ce=(b:CleanBar)=>cbull?b.low:b.high;
    const side=cbull?"sell-side":"buy-side";
    const known=points.filter(p=>p.layer==="external"&&p.confirmationIndex<=br.index).sort((a,b)=>a.index-b.index);
    const leg=known.filter(p=>p.label.endsWith(cbull?"HH":"LL")).at(-1);
    const pull=known.filter(p=>p.label.endsWith(cbull?"HL":"LH")).at(-1);
    const outer=known.filter(p=>p.label.endsWith(cbull?"LL":"HH")).at(-1);
    if(!leg||!pull||!outer||outer.index>=leg.index||leg.index>=pull.index)continue;
    if(csign*(ce(bars[br.index])-outer.wickPrice)<=1e-9)continue;
    if(bars.slice(br.index+1,i+1).some(b=>b.volume>0&&csign*(ce(b)-outer.wickPrice)<=1e-9))continue;
    const price=ce(bars[i-1]);
    if(bars[i-1].volume<=0||csign*(ce(bars[i])-price)>=-0.000100001||csign*(bars[i].close-price)<=1e-9)continue;
    zone(cbull,"external",price,i-1,br.index,i,cbull?"high":"low",block=>{
      if(block.sweepIndex!==i||selected.has(side+":"+i))return;
      for(let j=block.confirmationIndex;j<=last;j++){
        const b=bars[j];if(b.volume<=0)continue;
        if(csign*(ce(b)-ce(bars[i]))<-1e-9)break;
        if(trendBreaks.some(x=>x.index===j&&x.side===br.side))break;
        if(csign*(b.close-leg.wickPrice)<=1e-9)continue;
        if(snapshot.breaks.some(x=>x.index===j&&x.side===(cbull?"high":"low")&&/BOS$|CHoCH$/.test(x.label)&&csign*(b.close-x.price)>1e-9)){add({...block,structureConfirmationIndex:j});break;}
      }
    });
  }
  // Immediate reclaim of structural liquidity followed by confirmed reversal.
  for(const br of snapshot.breaks){
    if(br.layer!=="internal"||!br.label.endsWith("CHoCH")||br.index+1>last)continue;
    const bull=br.side==="low",sign=bull?1:-1,i=br.index,j=i+1;
    const prior=trendBreaks.filter(x=>x.index<i).at(-1);
    if(!prior||prior.side!==br.side||!prior.label.endsWith("BOS"))continue;
    const b=bars[i],reaction=bars[j],price=br.price;
    const edge=(x:CleanBar)=>bull?x.low:x.high;
    if(b.volume<=0||reaction.volume<=0||sign*(edge(b)-price)>=-0.000100001||sign*(b.close-price)>=-1e-9)continue;
    if(sign*(reaction.close-price)<=1e-9||sign*(reaction.close-reaction.open)<=0||sign*(edge(reaction)-edge(b))<=1e-9)continue;
    const confirmed=confirmReversal(bull,i,j);
    if(confirmed===null||!trendBreaks.some(x=>x.index===confirmed&&x.side!==br.side&&x.label.endsWith("CHoCH")))continue;
    const side=bull?"sell-side":"buy-side";
    add({side,layer:"external",price,originIndex:br.referenceIndex,breakIndex:i,sweepIndex:i,confirmationIndex:j,structureConfirmationIndex:confirmed});
    for(const [key,old] of selected){
      if(old.side===side&&old.layer!=="internal"&&old.sweepIndex<i&&old.breakIndex===prior.index&&old.structureConfirmationIndex===confirmed&&sign*(edge(b)-edge(bars[old.sweepIndex]))>1e-9)selected.delete(key);
    }
  }
  // Candle-level internal liquidity inside the structural range.
  for(const bull of [true,false]){
    const sign=bull?1:-1;
    const edge=(i:number)=>bull?bars[i].low:bars[i].high;
    const opposite=(i:number)=>bull?bars[i].high:bars[i].low;
    const pending=new Map<number,{trigger:number;price:number}>();
    const resets=new Set(snapshot.breaks.filter(x=>x.layer!=="internal"&&x.side===(bull?"low":"high")&&/BOS$|CHoCH$/.test(x.label)).map(x=>x.index));
    let run:number[]=[];
    for(let i=0;i<=last;i++){
      const b=bars[i];if(b.volume<=0)continue;
      if(resets.has(i)){pending.clear();run=[];}
      const swept=[...pending.entries()].filter(([origin,p])=>i>p.trigger&&sign*(edge(i)-p.price)<-1e-9).sort((a,b)=>b[0]-a[0]);
      if(swept.length){
        const [origin,p]=swept[0];
        add({side:bull?"sell-side":"buy-side",layer:"internal",price:p.price,originIndex:origin,breakIndex:p.trigger,sweepIndex:i,confirmationIndex:i});
        for(const [origin] of swept)pending.delete(origin);
      }
      const prev=run[run.length-1];
      const respects=prev!==undefined&&sign*(edge(i)-edge(prev))>1e-9;
      if(respects&&run.length>=3){
        const advances=run.slice(1).filter((k,j)=>sign*(opposite(k)-opposite(run[j]))>1e-9).length;
        if(advances>=2){
          for(const origin of run)if(!pending.has(origin))pending.set(origin,{trigger:i,price:edge(origin)});
        }
      }
      if(respects)run.push(i);else run=[i];
    }
  }
  // Internal liquidity requires a respected series before BOS.
  const internal=points.filter(p=>p.layer==="internal").sort((a,b)=>a.index-b.index);
  for(const ref of internal){
    const bull=ref.side==="low",sign=bull?1:-1;
    const series:typeof internal=[];
    for(const p of internal){
      if(p.index>ref.index||p.confirmationIndex>ref.confirmationIndex)continue;
      const old=series[series.length-1];
      if(old&&old.side===p.side){
        if(p.side==="high"?p.wickPrice>=old.wickPrice:p.wickPrice<=old.wickPrice)series[series.length-1]=p;
      }else series.push(p);
    }
    const seq=series.slice(-6);
    if(seq.length!==6||seq[5]!==ref)continue;
    const levels=[seq[1],seq[3],seq[5]],opposite=[seq[0],seq[2],seq[4]];
    if(!levels.every(p=>p.side===ref.side)||!opposite.every(p=>p.side!==ref.side))continue;
    if(!levels.slice(1).every((p,i)=>sign*(p.wickPrice-levels[i].wickPrice)>1e-9))continue;
    if(!opposite.slice(1).every((p,i)=>sign*(p.wickPrice-opposite[i].wickPrice)>1e-9))continue;
    const edge=(i:number)=>bull?bars[i].low:bars[i].high;
    const respected=levels.every((p,k)=>{const end=k<2?levels[k+1].index:ref.index;for(let i=p.index+1;i<=end;i++){if(bars[i].volume>0&&sign*(edge(i)-p.wickPrice)<-1e-9)return false;}return true;});
    if(!respected)continue;
    let trigger=ref.confirmationIndex;
    for(let i=ref.index+1;i<=trigger;i++){
      if(bars[i].volume>0&&sign*(edge(i)-ref.wickPrice)<-1e-9){trigger=-1;break;}
    }
    if(trigger<0)continue;
    for(const level of levels.slice().reverse()){
      for(let i=trigger+1;i<=last;i++){
        if(bars[i].volume<=0||sign*(edge(i)-level.wickPrice)>=-1e-9)continue;
        add({side:bull?"sell-side":"buy-side",layer:"internal",price:level.wickPrice,originIndex:level.index,breakIndex:trigger,sweepIndex:i,confirmationIndex:i});
        break;
      }
    }
  }
  return [...selected.values()].sort((a,b)=>a.sweepIndex-b.sweepIndex);
}

export function applyChartLiquidityZoneLifetimes(bars:readonly CleanBar[],snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>,blocks:readonly ChartLiquidityBlock[]):ChartLiquidityBlock[]{
  const last=Math.min(bars.length-2,snapshot.asOfIndex);
  const boundaries=snapshot.confirmedPoints.filter(p=>p.layer==="major"&&p.confirmationIndex<=last&&(p.label.endsWith("HH")||p.label.endsWith("LL")));
  return blocks.map(block=>{
    const bull=block.side==="sell-side",internal=block.layer==="internal";
    const sweep=bars[block.sweepIndex],confirmation=bars[block.confirmationIndex];
    if(!sweep||!confirmation)return block;
    const lower=bull?sweep.low:internal?block.price:confirmation.high;
    const upper=bull?internal?block.price:confirmation.low:sweep.high;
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

export function buildChartLiquidityBlocks(bars:readonly CleanBar[],snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>):ChartLiquidityBlock[]{
  const full=buildChartLiquidityBlocksForSnapshot(bars,snapshot);
  const last=Math.min(bars.length-2,snapshot.asOfIndex);
  if(last<0)return full;
  const day=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
  const ranges:{start:number;end:number}[]=[];
  let start=0;
  for(let i=1;i<=last;i++){
    if(day.format(Number(bars[i].time)*1000)!==day.format(Number(bars[start].time)*1000)){ranges.push({start,end:i});start=i;}
  }
  ranges.push({start,end:last+1});
  if(ranges.length===1)return applyChartLiquidityZoneLifetimes(bars,snapshot,full);
  const rank={major:3,external:2,internal:1};
  const selected=new Map<string,ChartLiquidityBlock>();
  const add=(b:ChartLiquidityBlock)=>{
    const key=b.side+':'+b.sweepIndex;
    const old=selected.get(key);
    if(!old||rank[b.layer]>rank[old.layer])selected.set(key,b);
  };
  full.forEach(add);
  for(const range of ranges){
    if(range.end-range.start<4)continue;
    const local=bars.slice(range.start,range.end+1);
    const localSnapshot=buildCanonicalStructureSnapshot(local);
    for(const b of buildChartLiquidityBlocksForSnapshot(local,localSnapshot)){
      add({...b,originIndex:b.originIndex+range.start,breakIndex:b.breakIndex+range.start,sweepIndex:b.sweepIndex+range.start,confirmationIndex:b.confirmationIndex+range.start,...(b.structureConfirmationIndex===undefined?{}:{structureConfirmationIndex:b.structureConfirmationIndex+range.start})});
    }
  }
  return applyChartLiquidityZoneLifetimes(bars,snapshot,[...selected.values()].sort((a,b)=>a.sweepIndex-b.sweepIndex));
}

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
