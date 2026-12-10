import type { CleanBar } from "../ChartTypes";
export interface HistoricalRange { low:number; high:number; poc:number; midpoint:number; lower25:number; sourceTime:number; breakTime:number; brokenTime?:number; rvol:number; profileTF:string; reactivated?:boolean; }
type Bar = CleanBar & { t:number; day:string };
const clock=new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",hourCycle:"h23"});
function session(t:number):string { const p=clock.formatToParts(new Date(t*1000)); const get=(k:string)=>p.find(x=>x.type===k)?.value??""; const h=Number(get("hour")); return h>=4&&h<20?get("year")+"-"+get("month")+"-"+get("day"):""; }
function clean(input:readonly CleanBar[],duration:number,asOf:number):Bar[]{return [...new Map(input.filter(b=>[Number(b.time),b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite)&&b.low>0&&b.high>=b.low&&b.volume>0&&Number(b.time)+duration<=asOf).map(b=>[Number(b.time),b] as const)).values()].map(b=>({...b,t:Number(b.time),day:session(Number(b.time))})).filter(b=>b.day!=="").sort((a,b)=>a.t-b.t);}
function median(a:number[]):number {const s=a.slice().sort((x,y)=>x-y),n=s.length;return n?s.length%2?s[Math.floor(n/2)]:(s[n/2-1]+s[n/2])/2:0;}
export function detectHistoricalRanges(hourly:readonly CleanBar[],fifteen:readonly CleanBar[],asOf:number):HistoricalRange[]{
 const h=clean(hourly,3600,asOf),q=clean(fifteen,900,asOf),out:HistoricalRange[]=[];
 const days=[...new Set(q.map(b=>b.day))];
 for(const day of days){
  const a=q.filter(b=>b.day===day);if(a.length<3)continue;
  const start=a[0].t;const history=h.filter(b=>b.day!==day&&b.t+3600<=start&&b.t>=start-864000);
  const candidates:{low:number;high:number;poc:number;sourceTime:number;dv:number;profileTF:string}[]=[];
  for(const n of [4,8,12,16])for(let i=n;i<=history.length;i++){
   const w=history.slice(i-n,i),low=Math.min(...w.map(b=>b.low)),high=Math.max(...w.map(b=>b.high)),width=high-low;
   if(width/low<.05||width/low>.40)continue;
   if(w.filter(b=>b.high>=high-width*.2).length<2||w.filter(b=>b.low<=low+width*.2).length<2)continue;
   if(Math.abs(w[n-1].close-w[0].open)>width*.65)continue;
   const dv=w.reduce((s,b)=>s+b.close*b.volume,0),vol=w.reduce((s,b)=>s+b.volume,0);if(dv<20000||vol<=0)continue;
   const fine=q.filter(b=>w.some(x=>b.t>=x.t&&b.t<x.t+3600));const fv=fine.reduce((s,b)=>s+b.volume,0);
   const useFine=fine.length>=n&&fv>=vol*.8&&fv<=vol*1.2;const raw=useFine?fine:w;
   const total=raw.reduce((s,b)=>s+b.volume,0);if(Math.max(...raw.map(b=>b.volume))>total*.5)continue;
   const bins=Array<number>(20).fill(0);for(const b of raw){const p=(b.high+b.low+b.close)/3;const k=Math.max(0,Math.min(19,Math.floor((p-low)/width*20)));bins[k]+=b.volume;}
   const k=bins.indexOf(Math.max(...bins));candidates.push({low,high,poc:low+(k+.5)*width/20,sourceTime:w[0].t,dv,profileTF:useFine?"15m":"1h"});
  }
  const remembered=new Map<string,HistoricalRange>();const key=(z:HistoricalRange)=>`${z.sourceTime}:${z.low}:${z.high}`;for(const z of out)remembered.set(key(z),z);const reused=new Set<string>();let daylow=Infinity,highest=0;
  for(let i=0;i<a.length;i++){const b=a[i];daylow=Math.min(daylow,b.low);
   for(const z of out)if(z.brokenTime===undefined&&b.close<z.low)z.brokenTime=b.t+900;
   if(i<2||b.close/daylow<1.30)continue;
   let rv=0;for(let k=Math.max(i<4?2:4,i-2);k<=i;k++){if(a[k].close*a[k].volume<50000)continue;rv=Math.max(rv,a[k].volume/Math.max(100,median(a.slice(Math.max(0,k-10),k).map(x=>x.volume))));}
   if(rv<3)continue;
   const crossed=candidates.filter(r=>a[i-1].close<=r.high&&b.close>r.high&&r.high>highest*1.01).sort((x,y)=>y.high-x.high||y.dv-x.dv);
   const r=crossed[0];if(r){highest=r.high;
   out.push({...r,midpoint:(r.low+r.high)/2,lower25:r.low+(r.high-r.low)*.25,breakTime:b.t+900,rvol:rv});}for(const [id,z] of remembered){if(reused.has(id)||z.brokenTime===undefined||z.brokenTime>b.t||a[i-1].close>z.high||b.close<=z.high)continue;reused.add(id);if(r&&r.low===z.low&&r.high===z.high)continue;out.push({...z,breakTime:b.t+900,brokenTime:undefined,rvol:rv,reactivated:true});}
  }
 }
 return out.sort((a,b)=>a.breakTime-b.breakTime);
}
