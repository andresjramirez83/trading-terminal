import type { CleanBar } from "../ChartTypes";
import type { buildCanonicalStructureSnapshot } from "../studies/StructureStudy";

type Snapshot = ReturnType<typeof buildCanonicalStructureSnapshot>;
type Side = "supply" | "demand";
type Band = {bottom:number;top:number;confirmationIndex:number};
export type BosZone = Band & {
  side:Side; internal:boolean; originIndex:number; reversal:boolean;
  origin:number; confirmed:number; broken:number;
  reaction:ReturnType<typeof zoneReaction>;
};

// A visit begins on entry, not on every candle spent inside a band.
// Wick/body fractions describe price action only. They don't identify orders.
export function zoneReaction(bars:CleanBar[],last:number,z:Band,side:Side){
  const supply=side==="supply";
  let visits=0,inside=false,active=true,failures=0,firstTap:number|undefined;
  let latest:{time:number;wick:number;body:number;close:number;signal:string}|undefined;
  let peak:number|undefined,priorPeak:number|undefined;
  for(let i=z.confirmationIndex+1;i<=last;i++){
    const b=bars[i];
    const overlaps=b.high>=z.bottom && b.low<=z.top;
    if(active && overlaps){
      if(!inside){
        visits++;
        priorPeak=peak;
        peak=undefined;
        firstTap??=Number(b.time)*1000;
      }
      const span=b.high-b.low;
      const wick=span>0?(supply?b.high-Math.max(b.open,b.close):Math.min(b.open,b.close)-b.low)/span:0;
      const body=span>0?Math.abs(b.close-b.open)/span:0;
      const rejected=supply?b.close<z.bottom:b.close>z.top;
      const pressing=supply?b.close>b.open:b.close<b.open;
      const signal=wick>=0.5 && rejected?(supply?"Upper wick rejection":"Lower wick rejection"):
        body>=0.65 && pressing?"Strong body into zone":rejected?"Closed back outside":"Test in progress";
      latest={time:Number(b.time)*1000,wick,body,close:b.close,signal};
    }
    if(active && (supply?b.close>z.top:b.close<z.bottom)){
      active=false;
      failures++;
    }else if(!active && (supply?b.close<z.bottom:b.close>z.top)){
      active=true;
    }
    if(active && visits)peak=supply?Math.min(peak??Infinity,b.low):Math.max(peak??-Infinity,b.high);
    inside=active && overlaps;
  }
  return {visits,firstTap,latest,active,failures,peak,priorPeak};
}

// The final opposing candle anchors the move. Only its immediate reversal
// candle may replace it, and only when that candle sets a strict new extreme.
export function bosZones(bars:CleanBar[],snap:Snapshot):BosZone[]{
  const last=Math.min(snap.asOfIndex,bars.length-1);
  const pending=new Set(snap.lines.filter(l=>l.pending).map(l=>l.id));
  const found=new Map<string,BosZone>();
  for(const br of [...snap.breaks].sort((a,b)=>a.index-b.index)){
    const {index:end,referenceIndex:ref}=br;
    if(ref<0 || ref>=end || end>last || pending.has(br.id) || !br.label.endsWith("BOS"))continue;
    const supply=br.side==="low",side=supply?"supply":"demand";
    const level=supply?Math.min(br.price,bars[ref].low):Math.max(br.price,bars[ref].high);
    if(supply?bars[end].close>=level:bars[end].close<=level)continue;
    let i=end-1;
    while(i>ref && (supply?bars[i].close<=bars[i].open:bars[i].close>=bars[i].open))i--;
    if(i<=ref)continue;
    const base=bars[i],next=bars[i+1];
    const reversal=supply?next.close<next.open && next.high>base.high:
      next.close>next.open && next.low<base.low;
    if(reversal)i++;
    const {low:bottom,high:top}=bars[i];
    if(top<=bottom)continue;
    // A later, more extreme wick before the break invalidates this origin.
    if(bars.slice(i+1,end+1).some(b=>supply?b.high>top:b.low<bottom))continue;
    const key=side+":"+i;
    const existing=found.get(key);
    if(existing){
      if(br.layer!=="internal")existing.internal=false;
      continue;
    }
    const band={bottom,top,confirmationIndex:end};
    found.set(key,{...band,side,internal:br.layer==="internal",originIndex:i,reversal,
      origin:Number(bars[i].time)*1000,confirmed:Number(bars[end].time)*1000,broken:level,
      reaction:zoneReaction(bars,last,band,side)});
  }
  return [...found.values()];
}

export function nearestBands(zones:BosZone[],price:number){
  const select=(side:Side)=>zones.filter(z=>z.side===side && z.reaction.active &&
    (side==="supply"?z.top>=price:z.bottom<=price))
    .sort((a,b)=>Math.max(0,a.bottom-price,price-a.top)-Math.max(0,b.bottom-price,price-b.top)||
      b.confirmationIndex-a.confirmationIndex);
  return {supply:select("supply"),demand:select("demand")};
}
