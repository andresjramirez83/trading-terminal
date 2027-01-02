import { battleEdges } from "./BattleEdges";
// A resistance-to-support flip is independent of the consolidation study.
// Freeze its evidence at demand confirmation. No later lows enter the fit.
type Bar={time:unknown;high:number;low:number;open:number;close:number};
type Base={originIndex:number;confirmationIndex:number;bottom:number;top:number;previousHigh:number};
export function demandBattle(bars:readonly Bar[],z:Base,last:number){
  const o=z.originIndex,c=z.confirmationIndex;
  if(o<3 || c<=o || last<c || last>=bars.length)return;
  const base=bars[o],ceiling=base.high;
  if(base.close>=base.open || bars[c].high<=z.previousHigh || bars[c].close<=ceiling)return;
  // The last green push into resistance must be rejected, recovered on
  // a later close and defended by the red demand candle.
  const width=ceiling-base.low;
  for(let r=o-3;r>=Math.max(0,o-24);r--){
    const b=bars[r],resistance=b.high;
    if(b.close<=b.open || resistance<=base.low || resistance>base.close ||
        resistance-base.low>width*.20 || bars[r+1].close>=b.close)continue;
    let reclaim=-1,rejection=false;
    for(let j=r+2;j<o;j++){
      if(bars[j].high>=resistance && bars[j].close<=resistance)rejection=true;
      if(bars[j].close>resistance){if(reclaim<0)reclaim=j;}
      else reclaim=-1;
    }
    if(reclaim<0 || !rejection)continue;
    const price=(resistance+base.low)/2;
    if(price<z.bottom || price>z.top)continue;
    let near=-1,hit=-1,lost=-1,peak=-Infinity;
    for(let i=c+1;i<=last;i++){
      const x=bars[i];
      if(x.low<=resistance && x.high>=base.low && near<0)near=i;
      if(x.low<=price && x.high>=price && hit<0)hit=i;
      if(x.close<price){lost=i;break;}
      if(near>=0 && i>near)peak=Math.max(peak,x.high);
    }
    const state=lost>=0?"Line lost":near<0?"Watching pullback":
      peak>bars[near].high?"Rebound above test high":hit>=0?"Line tested":"Near line";
    const ms=(i:number)=>Number(bars[i].time)*1000;
    // The resistance and test low already define the center. Use the
    // defending body above it and the closest earlier reclaim wick below it.
    const upperTarget=battleEdges([base],price).upperTarget;
    const lowerTarget=battleEdges(bars.slice(reclaim,o),price).lowerTarget;
    return {upperTarget,lowerTarget,price,resistance,support:base.low,origin:ms(r),reclaimed:ms(reclaim),
      confirmed:ms(c),availableAfterIndex:c,near:near<0?null:ms(near),hit:hit<0?null:ms(hit),
      lost:lost<0?null:ms(lost),peak:Number.isFinite(peak)?peak:null,state};
  }
}

export function battleTargetLines(bars:readonly Bar[],last:number,zones:readonly Base[]){
  const seen=new Set<number>();
  return zones.flatMap(z=>{
    const b=demandBattle(bars,z,last);
    if(!b || seen.has(b.price))return [];
    seen.add(b.price);
    return [{kind:"line" as const,upperTarget:b.upperTarget,lowerTarget:b.lowerTarget,battleOrigin:b.origin,t:b.confirmed,p:b.price,t2:b.lost??Number(bars[last].time)*1000,
      p2:b.price,color:"#38bdf8",extend:b.lost===null,dashed:true,
      label:(b.lost===null?"Battle target $":"Battle lost $")+b.price.toFixed(b.price>=1?2:4)}];
  });
}
