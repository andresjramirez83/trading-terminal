import { battleEdges, type Edges } from "./BattleEdges";
// A shared open/close is common. Require a separate pullback and a
// breakout through the pair's high before offering a future retest.
type Bar={time:unknown;high:number;low:number;open:number;close:number};
export function bodyBattles(bars:readonly Bar[],last:number){
  const ms=(i:number)=>Number(bars[i].time)*1000;
  const result:(Edges & {low:number;high:number;origin:number;confirmed:number;hit:number|null;lost:number|null;reboundHigh:number|null})[]=[];
  last=Math.min(last,bars.length-1);
  for(let i=2;i<=last;i++){
    const a=bars[i-1],b=bars[i];
    if(a.close<=a.open || b.close<=b.open || a.high<=bars[i-2].high ||
       b.close<=a.high || b.low>=a.close)continue;
    const low=Math.min(a.close,b.open),high=Math.max(a.close,b.open);
    if(high-low>0.05*Math.min(a.close-a.open,b.close-b.open))continue;
    let pulled=false;
    for(let j=i+1;j<=Math.min(i+24,last);j++){
      const x=bars[j];
      if(x.high>b.high){
        if(!pulled || x.close<=b.high)break;
        if(result.some(z=>z.confirmed===ms(j) && z.low<=high && z.high>=low))break;
        let hit:number|null=null,lost:number|null=null,reboundHigh:number|null=null;
        for(let k=j+1;k<=last;k++){
          const r=bars[k];
          if(hit!==null)reboundHigh=Math.max(reboundHigh??-Infinity,r.high);
          if(hit===null && r.low<=high && r.high>=low)hit=ms(k);
          if(r.close<low){lost=ms(k);break;}
        }
        result.push({...battleEdges(bars.slice(i+1,j),low,high),low,high,origin:ms(i-1),confirmed:ms(j),hit,lost,reboundHigh});
        break;
      }
      if(x.close<low)pulled=true;
    }
  }
  return result.sort((a,b)=>a.confirmed-b.confirmed);
}
export function bodyLines(bars:readonly Bar[],last:number){
  return bodyBattles(bars,last).map(b=>({
    kind:"line" as const,upperTarget:b.upperTarget,lowerTarget:b.lowerTarget,battleOrigin:b.origin,t:b.confirmed,t2:b.lost??Number(bars[last].time)*1000,
    p:b.low,p2:b.low,extend:b.lost===null,dashed:true,color:"#38bdf8",
    label:"Body battle $"+Number(b.low.toFixed(4))+(b.high>b.low?"-"+Number(b.high.toFixed(4)):"")
  }));
}
