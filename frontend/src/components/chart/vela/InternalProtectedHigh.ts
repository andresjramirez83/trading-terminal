type Bar = { time: number; open: number; high: number; low: number; close: number };
type Setup = { t: number; high: number; nextHigh: number; bodyTop: number; wickLow: number; low?: number; lowerHigh?: number; sweepLow?: number; brokeBeforeRebound?: boolean };
type Zone = { t: number; p: number; p2: number; t2?: number; confirmedAt?: number };

// Native bars are in milliseconds. Ignore the forming candle, including
// when confirming a pivot with its right-hand neighbor.
export function internalHighBoxes(bars: readonly Bar[], tf: string, eligible: (time: number) => boolean = () => true, onBreak?: (origin:number, high:number, at:number) => void, demandSweeps?: ReadonlySet<number>, requireSweepCloseBefore = -Infinity, retainHistory=false) {
  const zones: Zone[] = [];
  let pending: Setup[] = [];
  for (let i = 2; i < bars.length - 1; i++) {
    const left = bars[i - 2], pivot = bars[i - 1], bar = bars[i];
    const peak = pivot.high > left.high && pivot.high > bar.high;
    // A failed retest can match the pullback candle's wick. Confirm on
    // the first lower bar, without treating equal highs as new sweeps.
    const failedHigh = pivot.high >= left.high && pivot.high > bar.high;
    const trough = pivot.low <= left.low && pivot.low < bar.low;
    for (const z of zones) {
      if (z.t2 === undefined && bar.high > z.p2) z.t2 = bar.time;
    }

    // A sweep wick or an ordinary swing high can anchor the ceiling.
    // Keep the first pullback low fixed through subsequent inside swings.
    if (peak && eligible(pivot.time) &&
        !zones.some(z => z.t2 === undefined && pivot.high === z.p2)) {
      pending.push({ t: pivot.time, high: pivot.high, nextHigh: bar.high,
        bodyTop: Math.max(pivot.open, pivot.close), wickLow: pivot.low,
        sweepLow: demandSweeps?.has(pivot.time) ? pivot.low : undefined });
    }
    let winner: Setup | undefined;
    pending = pending.filter(s => {
      if (bar.high > s.high) return false;
      // Track the highest confirmed rebound after the low until the close
      // breaks it. An early flat retest can be overtaken before that close.
      if (s.low === undefined) {
        // A marked internal sweep can break before its rebound. Keep that
        // completed close, then wait for a separate confirmed lower high.
        if (s.sweepLow !== undefined && bar.close < s.sweepLow) s.brokeBeforeRebound = true;
        if (trough && pivot.time > s.t) s.low = pivot.low;
        return true;
      }
      if (failedHigh && pivot.high < s.high && pivot.high > (s.lowerHigh ?? -Infinity)) {
        s.lowerHigh = pivot.high;
      }
      if (bar.close >= s.low && !(s.brokeBeforeRebound && s.lowerHigh !== undefined)) return true;
      if (s.t < requireSweepCloseBefore && !s.brokeBeforeRebound && bar.close >= s.wickLow) return true;
      if (s.lowerHigh === undefined) return false;
      if (!winner || s.high > winner.high) winner = s;
      return false;
    });
    if (winner && winner.lowerHigh !== undefined) {
      const { t, lowerHigh, nextHigh, bodyTop, high: p2 } = winner;
      // If only the adjacent wick reached the top of the sweep body,
      // keep it instead of widening the box to a much lower rebound.
      // On 4H a rebound confirms structure but never moves the adjacent wick.
      const p = tf.toLowerCase() === "4h" || (lowerHigh < bodyTop && nextHigh >= bodyTop)
        ? nextHigh : lowerHigh;
      onBreak?.(t, p2, bar.time);
      zones.push({ t, p, p2, confirmedAt:bar.time });
      // Consume the rebound peaks used by this zone, preserving independent setups.
      pending = pending.filter(s => s.high < lowerHigh || s.high > p2);
      if (!retainHistory && zones.length > 24) zones.shift();
    }
  }
  return zones.map(({ t, p, p2, t2, confirmedAt }) => ({
    kind: "box" as const, t, p, p2, t2, confirmedAt, extend: t2 === undefined,
    color: "#facc15", fill: "#facc152e",
    label: t2 === undefined ? tf + " IPH " + p.toFixed(4) + "–" + p2.toFixed(4) : ""
  }));
}

type StructurePoint = {label?:string; side:string; layer:string; index:number; confirmationIndex:number};
export type SwingHigh = {time:number; confirmedAt:number; external:boolean; higherHigh?:boolean; bosAt?:number};
type StructureBreak = {side:string;layer:string;index:number;referenceIndex:number;label:string;price:number};

// Worker bars are seconds. Join to the longer native chart window by time.
export function swingHighs(
  bars: readonly {time:unknown;high:number;close:number}[], points:readonly StructurePoint[],
  last:number, breaks:readonly StructureBreak[] = [],
):SwingHigh[] {
  const ms = (i:number) => Number(bars[i].time)*1000;
  const bos = new Map<number,number>();
  for (const br of breaks) {
    if (br.index > last || br.referenceIndex < 0 || br.referenceIndex >= br.index ||
        br.side !== "low" || br.layer === "internal" || !br.label.endsWith("BOS") ||
        bars[br.index].close >= br.price) continue;
    // Only the highest wick on the leg from the broken low owns this BOS.
    let peak = br.referenceIndex + 1;
    for (let j = peak + 1; j <= br.index; j++) {
      if (bars[j].high > bars[peak].high) peak = j;
    }
    if (peak < br.index) bos.set(peak, Math.min(bos.get(peak) ?? Infinity, ms(br.index)));
  }
  return points.filter(p => p.side === "high" && p.index <= last && p.confirmationIndex <= last)
    .map(p => ({time:ms(p.index), confirmedAt:ms(p.confirmationIndex),
      external:p.layer !== "internal", higherHigh:p.label?.endsWith("HH"), bosAt:bos.get(p.index)}));
}

type HighReference = {index:number; confirmationIndex:number; higherHigh?:boolean};

// Compare against structure known before the candidate candle. A lower
// rebound may define a box edge without qualifying as a fresh sweep.
function failedSweeps(bars:readonly {high:number}[], last:number, refs:HighReference[]) {
  const blocked = new Set<number>();
  refs.sort((a,b)=>a.confirmationIndex-b.confirmationIndex);
  const untouched:number[]=[];
  let next=0, prior:HighReference|undefined;
  for(let i=1;i<=last;i++){
    while(next<refs.length && refs[next].confirmationIndex<i){
      const ref=refs[next++];
      if(!prior || ref.index>prior.index)prior=ref;
    }
    const h=bars[i].high;
    // A smaller intervening pivot does not consume an equal-high level.
    if(i>=2 && bars[i-1].high>=bars[i-2].high && bars[i-1].high>h)
      untouched.push(bars[i-1].high);
    while(untouched.length && h>untouched[untouched.length-1]) untouched.pop();
    if(h===untouched.at(-1) || (prior && (h===bars[prior.index].high ||
        (prior.higherHigh && h<bars[prior.index].high)))) blocked.add(i);
  }
  return blocked;
}

// A bearish continuation does not require a buy-side sweep. Track the
// trough between two peaks, then require a closed break below that wick.
function bearishContinuationHighs(bars: readonly Bar[], start:number, excluded:Set<number>, retainHistory=false) {
  const zones: Zone[] = [];
  let prior: number | undefined;
  let trough: number | undefined;
  let pending: {peak:number; floor:number}[] = [];
  for(let i=2;i<bars.length-1;i++){
    const left=bars[i-2], pivot=bars[i-1], bar=bars[i];
    if(pivot.time<=start)continue;
    for(const z of zones)if(z.t2===undefined && bar.high>z.p2)z.t2=bar.time;
    pending=pending.filter(q=>bar.high<=bars[q.peak].high);
    if(pivot.high>left.high && pivot.high>bar.high){
      // An outside rebound can set the trough and lower high on the
      // same bar. Require a bullish reclaim and a later close below
      // its entire wick. This is a continuation, never a sweep signal.
      const outside = pivot.low < left.low && pivot.low < bar.low &&
        pivot.close > pivot.open && pivot.close > left.low;
      const floor = outside ? Math.min(trough ?? Infinity,pivot.low) : trough;
      if(prior!==undefined && floor!==undefined && pivot.high<prior &&
          !excluded.has(pivot.time) &&
          !zones.some(z=>z.t2===undefined && z.p2===pivot.high)){
        pending.push({peak:i-1,floor});
      }
      prior=pivot.high;
      trough=undefined;
    }
    if(prior!==undefined && pivot.low<=left.low && pivot.low<bar.low){
      trough=Math.min(trough??Infinity,pivot.low);
    }
    if(trough!==undefined && bar.close<trough)trough=undefined;
    pending=pending.filter(q=>{
      if(bar.close>=q.floor)return true;
      const k=q.peak;
      if(zones.some(z=>z.confirmedAt===bar.time && z.p<bars[k].high && z.p2>bars[k+1].high))return false;
      zones.push({t:bars[k].time,p:bars[k+1].high,p2:bars[k].high,confirmedAt:bar.time});
      if(!retainHistory && zones.length>24)zones.shift();
      return false;
    });
  }
  return zones;
}

type BullishBase = { t: number; baseTf: string; baseLayer: "PL" | "IPL" };

// Use the displayed bullish structure as a visibility filter. A new IPL
// starts another leg but does not erase prior legs within the same PL.
export function protectedLegHighBoxes(
  bars: readonly Bar[], tf: string, bases: readonly BullishBase[], includeCandidates = false, swings?: readonly SwingHigh[],
  demandSweeps?: ReadonlySet<number>,
  majorLows: readonly {time:number;confirmedAt?:number}[] = [],
  includeSweepSetups = false,
) {
  const native = bases.filter(b => b.baseTf === tf)
    .sort((a, b) => a.t - b.t);
  const major = includeSweepSetups ? undefined : native.filter(b => b.baseLayer === "PL").at(-1);
  const nativeStart=major?.t ?? native[0]?.t ?? Infinity;
  // A confirmed white low can start a leg before the first IPL. Preserve
  // the latest native PL reset and never let a later low qualify older highs.
  const white=majorLows.filter(z=>z.confirmedAt!==undefined && z.time>=(major?.t??-Infinity));
  const start=Math.min(nativeStart,...white.map(z=>Math.max(z.time,z.confirmedAt!)));
  if(!Number.isFinite(start))return [];
  // A local swing can qualify below an earlier peak in the same leg.
  // The base candle itself cannot also be a protected high.
  const baseTimes = new Set(native.map(b => b.t));

  // Range-setting external highs must wait for external confirmation.
  const last = bars.length - 2;
  if (last < 2) return [];
  const closed = swings?.filter(s => s.confirmedAt <= bars[last].time) ?? [];
  const indices = new Map(bars.map((b,i)=>[b.time,i] as const));
  const blocked = failedSweeps(bars,last,closed.flatMap(s=>{
    const index=indices.get(s.time), confirmationIndex=indices.get(s.confirmedAt);
    return !s.external && index!==undefined && confirmationIndex!==undefined
      ? [{index,confirmationIndex,higherHigh:s.higherHigh}] : [];
  }));
  // White-low-only legs need a strict take of the preceding local high.
  // Compare completed peaks rather than consecutive bars on the same rise.
  const swept=new Set<number>();
  let priorPeak:number|undefined;
  for(let i=2;i<=last;i++){
    const left=bars[i-2],prev=bars[i-1],b=bars[i];
    if(prev.high>=left.high && prev.high>b.high)priorPeak=prev.high;
    if(priorPeak!==undefined && b.high>priorPeak)swept.add(b.time);
  }
  const eligible = (t:number) => t>start && !baseTimes.has(t) &&
    (t>nativeStart || swept.has(t)) && !blocked.has(indices.get(t) ?? -1);
  const external = new Map(closed.filter(s => s.external).map(s => [s.time, s]));
  const internal = new Set(closed.filter(s => !s.external).map(s => s.time));
  const classified = new Set(closed.map(s => s.time));
  // A range-setting external high cannot claim a nested internal break.
  // Lower swings can still be protected internally inside that range.
  const outerOrigins = new Set<number>();
  let ceiling = -Infinity;
  for (let i = 0; i <= last; i++) {
    const b = bars[i];
    if (b.time < start || b.high <= ceiling) continue;
    ceiling = b.high;
    if (external.has(b.time)) outerOrigins.add(b.time);
  }
  const breaks: {origin:number;high:number;at:number}[] = [];
  const confirmed = internalHighBoxes(bars, tf, t => eligible(t) && !outerOrigins.has(t), (origin, high, at) => {
    breaks.push({origin, high, at});
  }, demandSweeps, nativeStart, includeSweepSetups);
  const continuation = bearishContinuationHighs(bars,start,new Set([...baseTimes,...outerOrigins]),includeSweepSetups);
  for(const {t,p,p2,t2,confirmedAt} of continuation){
    const existing=confirmed.findIndex(z=>z.t===t);
    const box={kind:"box" as const,t,p,p2,t2,confirmedAt,extend:t2===undefined,
      color:"#facc15",fill:"#facc152e",
      label:t2===undefined ? tf+" IPH "+p.toFixed(4)+"–"+p2.toFixed(4) : ""};
    if(existing<0)confirmed.push(box);
    else confirmed[existing]=box;
  }
  confirmed.sort((a,b)=>a.t-b.t);
  if (!includeCandidates) return confirmed;

  let rangeHigh = -Infinity;
  const known = new Set(confirmed.map(z => z.t));
  const candidates: Zone[] = [];
  const outer: Zone[] = [];
  for (let i = 2; i < bars.length - 1; i++) {
    const left = bars[i - 2], peak = bars[i - 1], right = bars[i];
    for (const z of candidates) {
      if (z.t2 === undefined && right.high > z.p2) z.t2 = right.time;
    }
    if (left.time >= start) rangeHigh = Math.max(rangeHigh, left.high);
    if (!eligible(peak.time) || known.has(peak.time) ||
        peak.high <= left.high || peak.high <= right.high) continue;
    // An equal retest belongs to the original level.
    if (candidates.some(z => z.t2 === undefined && z.p2 === peak.high) ||
        confirmed.some(z => z.t < peak.time && (z.t2 === undefined || z.t2 > peak.time) &&
          z.p2 === peak.high)) continue;
    // For seller tracking only, a 4H sweep is formed at the next close.
    // Keep structural BOS confirmation independent of this earlier setup.
    if(includeSweepSetups && tf.toLowerCase()==="4h" && swept.has(peak.time)){
      candidates.push({t:peak.time,p:right.high,p2:peak.high,confirmedAt:right.time});
      continue;
    }
    const swing = external.get(peak.time);
    // A nested internal peak can also carry an external tag. Until an
    // external break, keep its internal candidate visible exactly once.
    const nested = internal.has(peak.time) && peak.high < rangeHigh;
    if (swing && (!nested || (swing.bosAt !== undefined && swing.bosAt <= bars[last].time))) {
      const bosAt = swing.bosAt;
      if (bosAt === undefined || bosAt > bars[last].time) continue;
      // Freeze the first internal high that confirmed its own break.
      const anchor = breaks.find(b => b.origin > peak.time && b.at <= bosAt && b.high < peak.high);
      if (!anchor) continue;
      // The external BOS can break a shallower level. Wait for a completed
      // close strictly below the sweep candle's entire wick range.
      let closeAt: number | undefined;
      let sweptAt: number | undefined;
      for (let j = i; j <= last; j++) {
        const bar = bars[j];
        if (bar.high > peak.high) {
          sweptAt = bar.time;
          break;
        }
        if (bar.time >= bosAt && bar.close < peak.low) closeAt ??= bar.time;
      }
      if (closeAt === undefined || (sweptAt !== undefined && sweptAt <= swing.confirmedAt)) continue;
      outer.push({t:peak.time, p:tf.toLowerCase()==="4h" ? right.high : anchor.high, p2:peak.high, t2:sweptAt,confirmedAt:Math.max(closeAt,swing.confirmedAt)});
      continue;
    } else if (swings && peak.high > rangeHigh && !classified.has(peak.time)) {
      // Don't flash a box on a new range extreme awaiting classification.
      continue;
    }
    // Do not turn a white low alone into provisional yellow boxes.
    if(peak.time<=nativeStart)continue;
    candidates.push({t: peak.time, p: right.high, p2: peak.high});
    if (!includeSweepSetups && candidates.length > 24) candidates.shift();
  }
  return [...candidates.map(({t, p, p2, t2, confirmedAt}) => ({
    kind: "box" as const, t, p, p2, t2, extend: t2 === undefined,
    color: "#facc15", fill: "#facc1514", confirmedAt, dashed: true, label: ""
  })), ...outer.slice(includeSweepSetups?0:-24).map(({t,p,p2,t2,confirmedAt}) => ({
    kind:"box" as const, t,p,p2,t2, confirmedAt, extend:t2 === undefined,
    color:"#facc15", fill:"#facc152e", dashed:false,
    label:t2 === undefined ? tf+" PH "+p.toFixed(4)+"–"+p2.toFixed(4) : ""
  })), ...confirmed];
}

type DemandImpulse = {
  layer: string; confirmationIndex: number; previousHigh: number; invalidationIndex?: number;
};

// A demand impulse can take its structural high without ever confirming
// a bearish IPH. Keep the first completed peak even if later swept.
export function internalDemandSweeps(
  bars: readonly { high: number }[], asOf: number, demands: readonly DemandImpulse[], points: readonly StructurePoint[] = [],
) {
  const last = Math.min(asOf, bars.length - 2);
  const blocked = failedSweeps(bars,last,points.filter(p=>p.side==="high" && p.layer==="internal")
    .map(p=>({index:p.index,confirmationIndex:p.confirmationIndex,higherHigh:p.label?.endsWith("HH")})));
  const peaks = new Set<number>();
  for (const d of demands) {
    if (d.layer !== "internal") continue;
    let i = d.confirmationIndex;
    if (i < 0 || i >= last || !(bars[i].high > d.previousHigh)) continue;
    while (i < last && bars[i + 1].high >= bars[i].high) i++;
    if (i >= last || (d.invalidationIndex !== undefined && i >= d.invalidationIndex)) continue;
    if (!blocked.has(i)) peaks.add(i);
  }
  return [...peaks].sort((a, b) => a - b);
}

export function demandSweepMarkers(
  bars: readonly { high: number }[], asOf: number, demands: readonly DemandImpulse[], points: readonly StructurePoint[] = [],
) {
  return internalDemandSweeps(bars, asOf, demands, points).slice(-24).map(index => ({
    index, price: bars[index].high, label: "SWEEP",
  }));
}


type SellerBox = Zone & {kind:"box"; extend:boolean; color:string; fill:string; label:string; dashed?:boolean};
type TrackedHigh = SellerBox & {origin?:number; formedAt:number; tapAt?:number};

// Input ends with the forming bar. Cache closed history, then evaluate
// the live wick separately so an intrabar sweep immediately removes a target.
export function trackSellerZones(bars:readonly Bar[], tf:string, boxes:readonly SellerBox[]):TrackedHigh[]{
  const result:TrackedHigh[]=[];
  const indices=new Map(bars.map((b,i)=>[b.time,i]));
  for(const box of boxes){
    if(box.confirmedAt===undefined)continue;
    const origin=indices.get(box.t);
    if(origin===undefined || origin+2>=bars.length)continue;
    const formedAt=tf.toLowerCase()==="4h"?bars[origin+1].time:box.confirmedAt;
    let tapAt:number|undefined, takenAt:number|undefined;
    for(let i=origin+2;i<bars.length-1;i++){
      const b=bars[i];
      if(b.time<=formedAt){if(tf==="1d" && b.high<=box.p2 && b.high>=box.p && b.low<=box.p2)tapAt??=b.time;continue;}
      if(b.high>box.p2){takenAt??=b.time;continue;}
      if(b.high>=box.p && b.low<=box.p2){tapAt??=b.time;takenAt=undefined;}
    }
    // Keep completed targets for replay, but never offer them again.
    // Retain swept protected highs even without a separate retest.
    result.push({...box,formedAt,tapAt,t2:takenAt,extend:takenAt===undefined,dashed:false,fill:"#facc152e",
      label:tf+" Liquidity · Target "+box.p2.toFixed(4)});
  }
  return result;
}

export function activeSellerZones(tracked:readonly TrackedHigh[], live?:Bar){
  return tracked.flatMap(z=>{
    if(live && live.high>z.p2)return [];
    if(z.t2!==undefined && !(live && live.time>z.t2 && live.high>=z.p && live.low<=z.p2))return [];
    const tapAt=z.tapAt??(live && live.time>z.formedAt && live.high>=z.p && live.low<=z.p2 ? live.time : undefined);
    return tapAt===undefined?[]:[{...z,tapAt,t:tapAt,origin:z.t,t2:undefined,extend:true}];
  });
}

// Only the most recent origin can be shown before a first tap.
// Do not promote an older untouched zone when the newest one is tapped.
export function visibleSellerZones(tracked:readonly TrackedHigh[],tf:string,live?:Bar):TrackedHigh[]{
  return activeSellerZones(tracked,live).map(z=>({...z,color:"#d1d5db",fill:"#d1d5db20"}));
}

// Daily watch only. A rejection is observable, the size of any short position is not.
// Use canonical seconds and return indices into the same closed history.
export function dailySqueezeWatches(
  bars: readonly {time:unknown;high:number;low:number;close:number}[],
  points: readonly StructurePoint[], last:number, breaks:readonly StructureBreak[]
){
  const watches:{origin:number;bottom:number;top:number;reference:number;retest:number;ready:number;taken?:number}[]=[];
  const highs=swingHighs(bars,points,last,breaks);
  const index=new Map(bars.map((b,i)=>[Number(b.time)*1000,i]));
  const seen=new Set<number>();
  for(const h of highs){
    if(!h.external||h.bosAt===undefined)continue;
    const i=index.get(h.time), bos=index.get(h.bosAt), confirmed=index.get(h.confirmedAt);
    if(i===undefined||bos===undefined||confirmed===undefined||i+2>last||seen.has(i))continue;
    const peak=bars[i],top=peak.high,bottom=bars[i+1].high;
    if(bottom>=top||bars[bos].close>=peak.low)continue;
    // Select the highest intact, previously confirmed high swept and closed back under.
    let reference=-Infinity;
    for(const p of points){
      if(p.side!=="high"||p.index<0||p.index>=i||p.confirmationIndex>=i)continue;
      const level=bars[p.index].high;
      if(level<=reference||top<=level||peak.close>=level||peak.low>level)continue;
      if(!bars.slice(p.index+1,i).some(b=>b.high>level))reference=level;
    }
    if(!Number.isFinite(reference))continue;
    let retest:number|undefined,taken:number|undefined;
    for(let j=i+2;j<=last;j++){
      const b=bars[j];
      if(b.high>top){taken=j;break;}
      if(b.high>=bottom&&b.close<bottom)retest??=j;
    }
    if(retest===undefined)continue;
    const ready=Math.max(bos,confirmed,retest);
    if(ready>last||(taken!==undefined&&taken<=ready))continue;
    seen.add(i);
    watches.push({origin:i,bottom,top,reference,retest,ready,taken});
  }
  return watches.sort((a,b)=>a.top-b.top);
}

// Daily structure is independent of seller participation. A tap is required
// for the liquidity target, never for displaying the underlying protection.
export function dailyProtectedHistory(bars:readonly Bar[], tracked:readonly Zone[]){
  const last=bars.length-2;
  const zones=new Map<number,Zone>();
  for(const z of tracked)if(z.confirmedAt!==undefined)zones.set(z.t,{...z});
  // A swept resting high can reverse without the nested rebound required by
  // internalHighBoxes. Require a later close below the whole sweep candle.
  const peaks:number[]=[];
  for(let i=1;i<last;i++){
    const b=bars[i];
    let rejected=false;
    while(peaks.length && bars[peaks[peaks.length-1]].high<b.high){
      const level=bars[peaks.pop()!].high;
      if(b.close<level)rejected=true;
    }
    if(b.high<=bars[i-1].high || b.high<=bars[i+1].high)continue;
    peaks.push(i);
    if(!rejected||zones.has(b.time))continue;
    let edge=bars[i+1].high;
    for(let j=i+1;j<=last;j++){
      const r=bars[j];
      if(r.high>b.high)break;
      if(r.close<b.low){
        zones.set(b.time,{t:b.time,p:edge,p2:b.high,confirmedAt:r.time});
        break;
      }
      if(r.high<b.high)edge=Math.max(edge,r.high);
    }
  }
  // Freeze the first strict breach, even if a later retest reactivated a
  // seller target. The still-forming bar participates in retirement only.
  const index=new Map(bars.map((b,i)=>[b.time,i]));
  return [...zones.values()].flatMap(z=>{
    const i=index.get(z.t);
    if(i===undefined)return [];
    let end:number|undefined;
    for(let j=i+1;j<=last;j++){
      if(bars[j].high>z.p2){end=bars[j].time;break;}
    }
    if(end!==undefined&&end<=z.confirmedAt!)return [];
    return [{t:z.t,p:z.p,p2:z.p2,t2:end,confirmedAt:z.confirmedAt}];
  });
}

export function dailyProtectedDrawings(history:readonly Zone[],live:Bar){
  return history.map(z=>{
    const t2=z.t2??(live.time>z.t && live.high>z.p2?live.time:undefined);
    return {kind:"box" as const,t:z.t,t2,p:z.p,p2:z.p2,extend:t2===undefined,
      color:"#d1d5db",fill:"#d1d5db20",label:t2===undefined?"1d IPH "+z.p2.toFixed(4):""};
  });
}
