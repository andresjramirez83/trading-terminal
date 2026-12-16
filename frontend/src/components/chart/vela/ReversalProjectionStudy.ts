// Experimental chart-only study. All forecast inputs precede their issue time.
export type ReversalBar={time:number;open:number;high:number;low:number;close:number;volume:number};
export type FlowMinute=[number,number,number,number]; // seconds, tick-rule buy, sell, unknown shares
export type ReversalFlow={start:number;end:number;minutes:FlowMinute[];state:"loading"|"ready"|"unavailable"};
type Episode={cut:number;peak:number;floor:number;peakTime:number;peakSpan:number;peakEnd:number;end:number;active:boolean};
const sessionCache=new Map<number,string>();
const et=new Intl.DateTimeFormat("en-CA",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",hourCycle:"h23"});
function session(t:number){const hour=Math.floor(t/3600);const cached=sessionCache.get(hour);if(cached!==undefined)return cached;const d=et.formatToParts(hour*3600000);const part=(k:string)=>d.find(p=>p.type===k)?.value??"";const h=Number(part("hour"));const key=h>=4&&h<20?`${part("year")}-${part("month")}-${part("day")}`:"";if(sessionCache.size>500)sessionCache.clear();sessionCache.set(hour,key);return key;}
export function reversalSession(input:readonly ReversalBar[]):ReversalBar[]{
 const b=input.filter(x=>Number.isFinite(x.time)&&x.volume>0&&x.low>0&&x.high>=x.low).sort((a,b)=>a.time-b.time);
 let key="";for(let i=b.length-1;i>=0&&!key;i--)key=session(b[i].time);
 return key?b.filter(x=>session(x.time)===key):[];
}
function aggregate(b:ReversalBar[],span:number,min:number,cut:number){
 const m=new Map<number,ReversalBar[]>();for(const x of b){const t=Math.floor(x.time/span)*span;if(t+span>cut)continue;const a=m.get(t)??[];a.push(x);m.set(t,a);}
 return [...m].filter(([,a])=>a.length>=min).map(([time,a])=>({time,open:a[0].open,close:a[a.length-1].close,low:Math.min(...a.map(x=>x.low)),high:Math.max(...a.map(x=>x.high)),volume:a.reduce((s,x)=>s+x.volume,0)}));
}
const median=(a:number[])=>{a.sort((x,y)=>x-y);const i=Math.floor(a.length/2);return a.length%2?a[i]:(a[i-1]+a[i])/2;};
export function reversalEpisodes(b:ReversalBar[]):Episode[]{
 if(b.length<20)return [];const end=b[b.length-1].time+60;
 const raw:Omit<Episode,"peakEnd"|"end"|"active">[]=[];
 for(const span of [300,900]){
  const a=aggregate(b,span,span===300?3:10,end);let floor=Infinity,peak=0,peakTime=0;
  const fired=new Map<string,{peak:number;time:number}>();
  for(let i=0;i<a.length;i++){
   const x=a[i],draw=1-x.close/peak;
   const emit=(key:string,ok:boolean)=>{const prev=fired.get(key);if(ok&&(!prev||(peak>prev.peak&&(span===900||x.time>=prev.time+1800)))){raw.push({cut:x.time+span,peak,floor,peakTime,peakSpan:span});fired.set(key,{peak,time:x.time});}};
   if(peak>0&&Number.isFinite(floor)&&peak/floor>=1.5){
    if(span===300&&i>=3){const contiguous=[i-2,i-1,i].every(j=>a[j].time-a[j-1].time===300);const sustained=contiguous&&x.close<a[i-1].close&&x.close<a[i-2].close&&x.close<=a[i-3].close*.95;emit("pullback",draw>=.10);emit("sustained",draw>=.08&&sustained);}
    if(span===900&&i>=5){const base=median(a.slice(Math.max(0,i-8),i).map(q=>q.high-q.low));emit("strict",(x.open-x.close)/x.open>=.03&&draw>=.08&&x.high-x.low>=1.5*base&&x.close<a[i-1].low);}
   }
   if(x.low<floor&&peak/floor<1.5)floor=x.low;
   if(x.high>peak){peak=x.high;peakTime=x.time;}
  }
 }
 const seen=new Set<string>(),out:Episode[]=[];
 for(const e of raw.sort((a,b)=>a.cut-b.cut||a.peakSpan-b.peakSpan)){
  // The same actual peak may be detected on either aggregation. Keep earliest confirmation.
  const top=b.filter(x=>x.time>=e.peakTime&&x.time<Math.min(e.cut,e.peakTime+e.peakSpan)).reduce<ReversalBar|undefined>((best,x)=>!best||x.high>best.high?x:best,undefined);
  if(!top)continue;const key=`${top.time}:${e.peak}`;if(seen.has(key))continue;seen.add(key);
  const limit=e.cut+21600;const reset=b.find(x=>x.time>=e.cut&&x.time<Math.min(limit,end)&&x.high>e.peak)?.time;
  const stop=Math.min(limit,end,reset??Infinity);if(stop<e.cut)continue;
  out.push({...e,peakEnd:top.time+60,end:stop,active:reset===undefined&&end<limit});
 }
 return out;
}
export function reversalRange(b:ReversalBar[]){const episodes=reversalEpisodes(b);if(!episodes.length)return null;return {start:Math.min(...episodes.map(e=>e.peakEnd)),end:Math.max(...episodes.map(e=>e.end))};}
export type ReversalPoint={time:number;fib:number;low?:number;impact?:number;zone?:[number,number]};
export function reversalPoints(b:ReversalBar[],flow?:ReversalFlow){
 const by=new Map(b.map(x=>[x.time,x]));const f=new Map((flow?.minutes??[]).map(x=>[x[0],x]));
 const sums=(a:number,z:number)=>{let buy=0,sell=0,unknown=0;for(let t=a;t<z;t+=60){const x=f.get(t);if(x){buy+=x[1];sell+=x[2];unknown+=x[3];}}return {buy,sell,unknown};};
 const imbalance=(x:ReturnType<typeof sums>)=>x.buy+x.sell>0&&(x.buy+x.sell)/(x.buy+x.sell+x.unknown)>=.8?(x.sell-x.buy)/(x.buy+x.sell):null;
 return reversalEpisodes(b).map(e=>{
  const points:ReversalPoint[]=[];const fib=(e.peak+e.floor)/2;
  for(let cut=e.cut;cut<=e.end;cut+=60){
   // Never issue a forecast on/after the first higher-high candle or after six hours.
   if(cut===e.end&&!e.active)break;const last=by.get(cut-60);if(!last)continue;
   const p:ReversalPoint={time:cut,fib};const trail=b.filter(x=>x.time>=cut-900&&x.time<cut);if(trail.length)p.low=Math.min(...trail.map(x=>x.low));
   const a=Math.max(e.peakEnd,cut-900),n=(cut-a)/60;
   if(flow&&flow.start<=e.peakEnd&&flow.end>=cut&&n>=3&&e.peak>last.close){const recent=sums(a,cut),whole=sums(e.peakEnd,cut),ri=imbalance(recent),wi=imbalance(whole);if(ri!==null&&wi!==null&&ri>=.02&&wi>=.02){const price=last.close-(e.peak-last.close)/(whole.sell-whole.buy)*(recent.sell-recent.buy)/n*15;if(Number.isFinite(price)&&price>=e.floor&&price<last.close)p.impact=price;}}
   if(p.impact!==undefined&&p.low!==undefined){const levels=[p.fib,p.low,p.impact];const lo=Math.min(...levels),hi=Math.max(...levels);if(hi/lo<=1.02)p.zone=[lo,hi];}
   points.push(p);
  }
  return {episode:e,points};
 });
}
