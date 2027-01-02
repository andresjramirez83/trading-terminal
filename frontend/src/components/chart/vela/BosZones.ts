import type { CleanBar } from "../ChartTypes";
import type { buildCanonicalStructureSnapshot } from "../studies/StructureStudy";

type Snapshot = ReturnType<typeof buildCanonicalStructureSnapshot>;
type Side = "supply" | "demand";
type Band = {bottom:number;top:number;confirmationIndex:number};
export type BosZone = Band & {
  side:Side; internal:boolean; originIndex:number; reversal:boolean;
  structuralReversal:boolean;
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
    if(ref<0 || ref>=end || end>last || pending.has(br.id) || !(br.label.endsWith("BOS") || (br.side==="low" && br.layer!=="internal" && br.label==="CHoCH")))continue;
    const supply=br.side==="low",side=supply?"supply":"demand";
    const level=supply?Math.min(br.price,bars[ref].low):Math.max(br.price,bars[ref].high);
    if(supply?bars[end].close>=level:bars[end].close<=level)continue;
    let i=end-1;
    while(i>ref && (supply?bars[i].close<=bars[i].open:bars[i].close>=bars[i].open))i--;
    if(supply && br.label==="CHoCH"){
      for(let j=ref+2;j<end;j++){
        if(bars[j].close<=bars[j].open || bars[j-1].close>=bars[j-1].open)continue;
        let k=j-1;
        while(k>ref && bars[k].close<bars[k].open)k--;
        const pullback=Math.min(...bars.slice(k+1,j).map(b=>b.low));
        if(bars[j+1].close<bars[j+1].open && bars[j+1].close<Math.min(pullback,bars[j].low)){i=j;break;}
      }
    }
    if(i<=ref)continue;
    const base=bars[i],next=bars[i+1];
    const reversal=!supply &&
      next.close>next.open && next.low<base.low;
    if(reversal)i++;
    const {low:bottom,high:top}=bars[i];
    if(top<=bottom)continue;
    // A later, more extreme wick before the break invalidates this origin.
    if(!supply && bars.slice(i+1,end+1).some(b=>b.low<bottom))continue;
    const key=side+":"+i;
    const existing=found.get(key);
    if(existing){
      if(br.layer!=="internal")existing.internal=false;
      continue;
    }
    const band={bottom,top,confirmationIndex:end};
    found.set(key,{...band,side,internal:br.layer==="internal",originIndex:i,reversal,structuralReversal:br.label==="CHoCH",
      origin:Number(bars[i].time)*1000,confirmed:Number(bars[end].time)*1000,broken:level,
      reaction:zoneReaction(bars,last,band,side)});
  }
  const all=[...found.values()];
  return [...all.filter(z=>z.side==="demand"),...supplyFromLows(bars,snap,all.filter(z=>z.side==="supply"),last)]
    .sort((a,b)=>a.confirmationIndex-b.confirmationIndex);
}

export function nearestBands(zones:BosZone[],price:number){
  const select=(side:Side)=>zones.filter(z=>z.side===side && z.reaction.active &&
    (side==="supply"?z.top>=price:z.bottom<=price))
    .sort((a,b)=>(side==="supply"?(Number(b.structuralReversal)-Number(a.structuralReversal) || (a.structuralReversal && b.structuralReversal?a.confirmationIndex-b.confirmationIndex:0)):0)||Math.max(0,a.bottom-price,price-a.top)-Math.max(0,b.bottom-price,price-b.top)||
      b.confirmationIndex-a.confirmationIndex);
  return {supply:select("supply"),demand:select("demand")};
}

// Read each confirmed swing low only after it is known. A wick can
// break the level even when there is no closing BOS in the snapshot.
function supplyFromLows(bars:CleanBar[],snap:Snapshot,existing:BosZone[],last:number){
  const byOrigin=new Map(existing.map(z=>[z.originIndex,z]));
  const points=(snap.confirmedPoints??[]).filter(p=>p.side==="low" && p.index>=0 &&
    p.confirmationIndex>=p.index && p.confirmationIndex<last);
  for(const point of points){
    const ref=point.index, level=bars[ref].low;
    let i=ref+1, green=-1;
    for(;i<=last && bars[i].low>=level;i++){
      if(bars[i].close>bars[i].open)green=i;
    }
    if(i>last || i<=point.confirmationIndex || green<0)continue;
    const internal=point.layer==="internal";
    const matched=existing.find(z=>z.broken===level && z.confirmationIndex>=i &&
      z.originIndex>ref && z.internal===internal);
    // Preserve the green candle that launched the first bearish displacement.
    if(matched?.structuralReversal && matched.originIndex<i)green=matched.originIndex;
    const old=byOrigin.get(green);
    // Prefer the external break of the deeper low on the same push.
    if(old && !old.internal && internal)continue;
    if(old && old.internal===internal && (old.broken<level ||
        (old.broken===level && old.confirmationIndex<=i)))continue;
    const {low:bottom,high:top}=bars[green];
    if(!(top>bottom))continue;
    const band={bottom,top,confirmationIndex:i};
    byOrigin.set(green,{...band,side:"supply",internal:internal && (old?.internal??true),
      originIndex:green,reversal:false,structuralReversal:old?.structuralReversal??false,
      origin:Number(bars[green].time)*1000,confirmed:Number(bars[i].time)*1000,broken:level,
      reaction:zoneReaction(bars,last,band,"supply")});
  }
  return [...byOrigin.values()];
}

// Use the downswing from the highest wick in the current demand leg.
// A failed main band ends at the first close above it, until reclaimed.
export function supplyDrawings(bars:CleanBar[],last:number,zones:BosZone[],start=0){
  if(last<start || last>=bars.length)return [];
  let peak=start;
  for(let i=start+1;i<=last;i++)if(bars[i].high>bars[peak].high)peak=i;
  const candidates=zones.filter(z=>z.side==="supply" && z.originIndex>=peak &&
    z.confirmationIndex<=last && (z.reaction.active || !z.internal));
  return candidates.filter(z=>!candidates.some(p=>p!==z && p.reaction.active &&
    (!p.internal || z.internal) && p.bottom<=z.bottom && p.top>=z.top &&
    (p.originIndex<z.originIndex || (!p.internal && z.internal)))).map(z=>{
      let end=last;
      if(!z.reaction.active){
        let active=true;
        for(let i=z.confirmationIndex+1;i<=last;i++){
          if(active && bars[i].close>z.top){end=i;active=false;}
          else if(!active && bars[i].close<z.bottom)active=true;
        }
      }
      return {zone:z,end,extend:z.reaction.active};
    }).sort((a,b)=>a.zone.originIndex-b.zone.originIndex);
}
