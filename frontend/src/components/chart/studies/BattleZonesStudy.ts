export interface BattleBar {time:number;open:number;high:number;low:number;close:number;volume:number;}
export interface BattleZone {startTime:number;endTime:number;price:number;candles:number;resistance:number;support:number;coverage:number;rangeRatio:number;score:number;}
interface Candidate {start:number;end:number;n:number;level:number;r:number;s:number;coverage:number;ratio:number;score:number;}
function median(a:number[]):number {const s=[...a].sort((x,y)=>x-y),m=Math.floor(s.length/2);return s.length%2?s[m]:(s[m-1]+s[m])/2;}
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
 return selected.sort((a,b)=>a.start-b.start).map(x=>({startTime:bars[x.start].time,endTime:bars[x.end].time,price:x.level,candles:x.n,resistance:x.r,support:x.s,coverage:x.coverage,rangeRatio:x.ratio,score:x.score}));
}
