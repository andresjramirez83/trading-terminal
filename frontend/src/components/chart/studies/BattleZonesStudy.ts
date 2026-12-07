import {buildCanonicalStructureSnapshot} from "./StructureStudy";
import type {CleanBar} from "../ChartTypes";
export interface BattleBar {time:number;open:number;high:number;low:number;close:number;volume:number;}
export interface BattleZone {startTime:number;endTime:number;price:number;candles:number;resistance:number;support:number;coverage:number;rangeRatio:number;score:number;}
interface Candidate {start:number;end:number;n:number;level:number;r:number;s:number;coverage:number;ratio:number;score:number;}
function median(a:number[]):number {const s=[...a].sort((x,y)=>x-y),m=Math.floor(s.length/2);return s.length%2?s[m]:(s[m-1]+s[m])/2;}
function detectStructuralBattleCandidates(bars:BattleBar[],interval:number):Candidate[]{
 const found:Candidate[]=[];
 for(const bull of [true,false]){
  const edge=(b:BattleBar)=>bull?b.high:-b.low;
  const close=(b:BattleBar)=>bull?b.close:-b.close;
  const opposite=(b:BattleBar)=>bull?b.low:-b.high;
  for(let i=16;i<bars.length-9;i++){
   const level=edge(bars[i]);
   if(level<edge(bars[i-1])||level<=edge(bars[i+1]))continue;
   const prior=bars.slice(i-16,i),move=level-Math.min(...prior.map(opposite));
   const typical=median(prior.map(b=>b.high-b.low).filter(x=>x>0));
   if(!Number.isFinite(typical)||typical<=0||move<typical*4)continue;
   const tol=typical*0.20;
   let depth=0;
   for(let j=i+1;j<=Math.min(i+48,bars.length-2);j++){
    const b=bars[j];
    if(b.time-bars[i].time>90*interval||b.time-bars[j-1].time>12*interval)break;
    if(close(b)>level+tol){
     if(j-i<8||depth<typical*1.5||depth>move*0.8||close(b)-level<typical*0.5)break;
     const retest=bars.slice(Math.max(i+2,j-3),j).some(x=>Math.abs(edge(x)-level)<=tol);
     if(!retest)break;
     const w=bars.slice(i,j+1),n=w.length;
     const touches=w.slice(0,-1).filter(x=>Math.abs(edge(x)-level)<=tol).length;
     found.push({start:i,end:j,n,level:bull?level:-level,r:bull?touches:0,s:bull?0:touches,coverage:touches/n,ratio:depth/typical,score:0.7});
     break;
    }
    if(edge(b)>level+tol)break;
    depth=Math.max(depth,level-opposite(b));
    if(depth>move*0.8)break;
   }
  }
 }
 return found;
}

function detectShortBattleCandidates(bars:BattleBar[],interval:number):Array<Candidate & {typical:number}>{
 const found:Array<Candidate & {typical:number}>=[];
 for(let i=0;i<bars.length-4;i++){
  for(let n=4;n<=12&&i+n<bars.length-1;n++){
   const w=bars.slice(i,i+n),typical=median(w.map(b=>b.high-b.low));
   if(typical<=0||w[n-1].time-w[0].time>30*interval||w.some((b,j)=>j>0&&b.time-w[j-1].time>12*interval))continue;
   const tol=typical*0.12;
   const levels=[...new Set(w.flatMap(b=>[b.open,b.high,b.low,b.close]))];
   for(const level of levels){
    let r=0,s=0,error=0,miss=0,maxMiss=0,switches=0,lastSide=0,first=-1,last=-1;
    for(let j=0;j<n;j++){
     const b=w[j],mid=(b.open+b.close)/2,side=mid<level?-1:1;
     const d=side<0?Math.min(Math.abs(b.high-level),Math.abs(Math.max(b.open,b.close)-level)):Math.min(Math.abs(b.low-level),Math.abs(Math.min(b.open,b.close)-level));
     if(d<=tol){if(side<0)r++;else s++;if(lastSide&&lastSide!==side)switches++;lastSide=side;error+=d;if(first<0)first=j;last=j;miss=0;}else{miss++;maxMiss=Math.max(maxMiss,miss);}
    }
    const coverage=(r+s)/n;
    if(r<2||s<2||coverage<0.60||maxMiss>2||first!==0||last!==n-1)continue;
    const departure=bars.slice(i+n,Math.min(i+n+3,bars.length-1)).find(b=>b.time-w[n-1].time<=12*interval&&(b.close-level)*lastSide>=typical*0.5);
    if(!departure)continue;
    const score=(coverage+Math.min(r,s)/(r+s)-error/((r+s)*tol)*0.4+(r+s)*0.04+switches*0.3)/6;
    const ratio=(Math.max(...w.map(b=>b.high))-Math.min(...w.map(b=>b.low)))/typical;
    found.push({start:i,end:i+n-1,n,level,r,s,coverage,ratio,score,typical});
   }
  }
 }
 found.sort((a,b)=>b.score-a.score||b.n-a.n);
 const selected:typeof found=[];
 for(const x of found)if(!selected.some(y=>x.start<=y.end+1&&x.end>=y.start-1&&Math.abs(x.level-y.level)<=0.4*Math.max(x.typical,y.typical)))selected.push(x);
 return selected;
}

export function detectBattleZones(input:readonly (Omit<BattleBar,"time"> & {time:unknown})[]):BattleZone[]{
 const bars=input.filter((b):b is BattleBar=>typeof b.time==="number"&&Number.isFinite(b.time)&&b.volume>0).sort((a,b)=>a.time-b.time);
 if(bars.length<10)return [];
 const interval=median(bars.slice(1).map((b,i)=>b.time-bars[i].time).filter(x=>x>0));
 if(!Number.isFinite(interval)||interval<=0)return [];
 const found:Candidate[]=[];
 for(let start=5;start<bars.length-4;start++){
  const prior=bars.slice(start-5,start);
  const move=Math.abs(prior[4].close-prior[0].open);
  const travel=prior.reduce((sum,b,i)=>sum+Math.abs(b.close-(i?prior[i-1].close:b.open)),0);
  if(travel<=0||move/travel<0.65)continue;
  for(let n=4;n<=24&&start+n<=bars.length-1;n++){
   const w=bars.slice(start,start+n);
   if(w[n-1].time-prior[0].time>(n+4)*interval)break;
   const typical=median(w.map(b=>b.high-b.low));
   if(typical<=0||move<typical*2.5)continue;
   const width=Math.max(...w.map(b=>b.high))-Math.min(...w.map(b=>b.low));
   const ratio=width/typical;
   if(ratio>2.75||width>move*0.8)continue;
   const tol=typical*0.20;
   const levels=[...new Set(w.flatMap(b=>[b.high,b.open,b.close,b.low]))];
   let best:Candidate|null=null;
   for(const level of levels){
    let r=0,s=0,error=0,miss=0,maxMiss=0;
    for(const b of w){
     const mid=(b.open+b.close)/2;
     const rd=Math.min(Math.abs(b.high-level),Math.abs(b.open-level));
     const sd=Math.min(Math.abs(b.low-level),Math.abs(b.close-level));
     if(mid<level&&rd<=tol){r++;error+=rd;miss=0;}
     else if(mid>level&&sd<=tol){s++;error+=sd;miss=0;}
     else{miss++;maxMiss=Math.max(maxMiss,miss);}
    }
    const coverage=(r+s)/n,balance=Math.min(r,s)/Math.max(r,s);
    if(r<2||s<2||coverage<0.75||balance<0.5||maxMiss>1)continue;
    const score=coverage*0.5+balance*0.25+(1-error/((r+s)*tol))*0.15+(1-ratio/2.75)*0.1;
    if(!best||score>best.score)best={start,end:start+n-1,n,level,r,s,coverage,ratio,score};
   }
   if(best)found.push(best);
  }
 }
 found.sort((a,b)=>b.n-a.n||b.score-a.score);
 const selected:Candidate[]=[];
 for(const x of found)if(selected.every(y=>x.end<y.start||x.start>y.end))selected.push(x);
 for(const x of detectStructuralBattleCandidates(bars,interval).sort((a,b)=>b.n-a.n||b.score-a.score))if(selected.every(y=>x.end<y.start||x.start>y.end))selected.push(x);
 for(const x of detectShortBattleCandidates(bars,interval))if(!selected.some(y=>x.start<=y.end+1&&x.end>=y.start-1&&Math.abs(x.level-y.level)<=0.4*x.typical))selected.push(x);
 return selected.sort((a,b)=>a.start-b.start).map(x=>({startTime:bars[x.start].time,endTime:bars[x.end].time,price:x.level,candles:x.n,resistance:x.r,support:x.s,coverage:x.coverage,rangeRatio:x.ratio,score:x.score}));
}

export interface HistoricalBattleZone {price:number;sourceTime:number;breakTime:number;side:"support"|"resistance";state:"waiting"|"defended";defenses:number;}
export function detectHistoricalBattleZones(input:readonly (Omit<BattleBar,"time">&{time:unknown})[]):HistoricalBattleZone[]{
 const eps=1e-9;
 const bars=input.map(b=>({...b,time:Number(b.time)>1e12?Math.floor(Number(b.time)/1000):Number(b.time)})).filter(b=>Number.isFinite(b.time)&&b.volume>0&&b.low>0&&b.high>=b.low).sort((a,b)=>a.time-b.time).filter((b,i,a)=>i===0||b.time!==a[i-1].time);
 let origin=-1,start=0;
 for(let i=0;i<bars.length;i++){const b=bars[i];if(origin>=0){if(b.close>=bars[origin].low)continue;origin=-1;start=i;}let floor=i;for(let j=i-1;j>=start&&b.time-bars[j].time<=86400;j--)if(bars[j].low<bars[floor].low)floor=j;if(b.close>=bars[floor].low*1.5)origin=floor;}
 if(origin<10)return [];
 const history=bars.slice(0,origin),last=history[history.length-1];
 const structural=[...history,{...last,time:last.time+3600,volume:0}].map(b=>({...b,time:b.time as CleanBar["time"]}));
 const snapshot=buildCanonicalStructureSnapshot(structural);
 const candidates=new Map<string,{price:number;time:number;bull:boolean;bear:boolean}>();
 function add(price:number,time:number,bull:boolean,bear:boolean){if(!Number.isFinite(price)||price<=0)return;const key=price.toFixed(6),old=candidates.get(key);candidates.set(key,{price,time:Math.max(time,old?.time??0),bull:bull||!!old?.bull,bear:bear||!!old?.bear});}
 for(const p of snapshot.confirmedPoints)if(p.layer!=="internal"&&p.confirmationIndex<history.length)add(p.wickPrice,Number(p.pointTime),p.side==="high",p.side==="low");
 for(const z of detectBattleZones(history))if(z.resistance>=2||z.support>=2)add(z.price,z.startTime,z.resistance>=2,z.support>=2);
 const result:HistoricalBattleZone[]=[];
 for(const level of candidates.values()){let zone:HistoricalBattleZone|undefined;for(let i=origin;i<bars.length;i++){const b=bars[i],prev=bars[i-1],p=level.price;const up=prev.close<=p+eps&&b.close>p+eps,down=prev.close>=p-eps&&b.close<p-eps;if(!zone){if((up&&level.bull)||(down&&level.bear))zone={price:p,sourceTime:level.time,breakTime:b.time+3600,side:up?"support":"resistance",state:"waiting",defenses:0};continue;}if(up||down){const side=up?"support":"resistance";if(side!==zone.side)zone={...zone,side,state:"waiting",defenses:0};continue;}const defended=zone.side==="support"?prev.low>p+eps&&b.low<=p+eps&&b.close>=p-eps:prev.high<p-eps&&b.high>=p-eps&&b.close<=p+eps;if(defended){zone.state="defended";zone.defenses++;}}if(zone)result.push(zone);}
 return result.sort((a,b)=>a.price-b.price);
}
