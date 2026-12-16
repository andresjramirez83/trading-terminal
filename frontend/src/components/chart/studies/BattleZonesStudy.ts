import {buildCanonicalStructureSnapshot} from "./StructureStudy";
import type {CleanBar} from "../ChartTypes";
export interface BattleBar {time:number;open:number;high:number;low:number;close:number;volume:number;}
export interface BattleZone {confirmationTime?:number;startTime:number;endTime:number;price:number;candles:number;resistance:number;support:number;coverage:number;rangeRatio:number;score:number;}
interface Candidate {start:number;end:number;n:number;level:number;r:number;s:number;coverage:number;ratio:number;score:number;}
function median(a:number[]):number {const s=[...a].sort((x,y)=>x-y),m=Math.floor(s.length/2);return s.length%2?s[m]:(s[m-1]+s[m])/2;}
function detectAlignedBattleZones(input:readonly (Omit<BattleBar,"time"> & {time:unknown})[],allCandidates=false):BattleZone[]{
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
 return (allCandidates?found:selected).sort((a,b)=>a.start-b.start).map(x=>({startTime:bars[x.start].time,endTime:bars[x.end].time,price:x.level,candles:x.n,resistance:x.r,support:x.s,coverage:x.coverage,rangeRatio:x.ratio,score:x.score}));
}

// Long bases can span trading sessions; fit actual wick/body interactions, not elapsed time.
function fitExtendedBattleBase(bars:BattleBar[],start:number,end:number):BattleZone|undefined{
 const w=bars.slice(start,end+1),n=w.length;
 const typical=median(w.map(b=>b.high-b.low));
 if(!(typical>0))return;
 const ceiling=Math.max(...w.map(b=>b.high)),floor=Math.min(...w.map(b=>b.low)),width=ceiling-floor,ratio=width/typical;
 if(ratio>12)return;
 const quarter=Math.max(1,Math.floor(n/4));
 if(Math.abs(median(w.slice(0,quarter).map(b=>b.close))-median(w.slice(-quarter).map(b=>b.close)))>width*.60)return;
 const tol=typical*.35;
 const buckets=new Map<number,number>();
 for(const p of w.flatMap(b=>[b.high,b.open,b.close,b.low])){const k=Math.round(p/(tol*.25));if(!buckets.has(k))buckets.set(k,p);}
 const levels=[...buckets.values()];
 const rows=w.map(b=>({mid:(b.open+b.close)/2,high:b.high,open:b.open,low:b.low,close:b.close}));
 let best:BattleZone|undefined;
 for(const level of levels){
  let r=0,s=0,error=0,miss=0,maxMiss=0,side=0,switches=0,thirds=0;
  for(let j=0;j<n;j++){
   const b=rows[j],d=b.mid<level?Math.min(Math.abs(b.high-level),Math.abs(b.open-level)):Math.min(Math.abs(b.low-level),Math.abs(b.close-level));
   if(b.mid!==level&&d<=tol){
    const next=b.mid<level?-1:1;if(next<0)r++;else s++;
    if(side&&next!==side)switches++;side=next;error+=d;miss=0;thirds|=1<<Math.min(2,Math.floor(j*3/n));
   }else{miss++;maxMiss=Math.max(maxMiss,miss);}
  }
  const coverage=(r+s)/n,balance=Math.min(r,s)/Math.max(r,s);
  if(r<3||s<3||coverage<.35||balance<.5||switches<2||thirds!==7||maxMiss>Math.ceil(n*.30))continue;
  const score=coverage*.5+balance*.25+(1-error/((r+s)*tol))*.15+(1-ratio/12)*.1;
  const zone={startTime:w[0].time,endTime:w[n-1].time,price:level,candles:n,resistance:r,support:s,coverage,rangeRatio:ratio,score};
  if(!best||battleBaseStrength(zone)>battleBaseStrength(best))best=zone;
 }
 return best;
}
// More actual aligned touches increase strength; quality still matters.
function battleBaseStrength(z:BattleZone):number{return (z.resistance+z.support)*(.5+z.score);}

// Confirm one consolidation only after a completed new-high break.
export function detectBattleZones(input:readonly (Omit<BattleBar,"time"> & {time:unknown})[]):BattleZone[]{
 const bars=input.filter((b):b is BattleBar=>typeof b.time==="number"&&Number.isFinite(b.time)&&b.volume>0).sort((a,b)=>a.time-b.time).filter((b,i,a)=>i===0||b.time!==a[i-1].time);
 if(bars.length<10)return [];
 const interval=median(bars.slice(1).map((b,i)=>b.time-bars[i].time).filter(x=>x>0));
 if(!Number.isFinite(interval)||interval<=0)return [];
 const intraday=interval<86400;
 const date=new Intl.DateTimeFormat("en-CA",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit"});
 const days=bars.map(b=>date.format(new Date(b.time*1000)));
 const byTime=new Map(bars.map((b,i)=>[b.time,i]));
 const byEnd=new Map<number,BattleZone[]>();
 // Preserve the original strict scoring for short ranges; require at least six bars.
 for(const z of detectAlignedBattleZones(bars,true)){
  const end=byTime.get(z.endTime);if(end===undefined)continue; // ADALINE_RECOVERY_BATTLE
  const list=byEnd.get(end)??[];list.push(z);byEnd.set(end,list);
 }
 const result:BattleZone[]=[],cache=new Map<string,BattleZone|null>();
 const lengths=[240,216,192,168,144,120,108,96,84,72,60,54,48,42,36,30,25];
 let session="",sessionHigh=-Infinity;
 for(let i=0;i<bars.length;i++){
  const b=bars[i];let priorHigh:number;
  if(intraday){if(days[i]!==session){session=days[i];sessionHigh=-Infinity;}priorHigh=sessionHigh;sessionHigh=Math.max(sessionHigh,b.high);}
  else{if(i<1)continue;priorHigh=Math.max(...bars.slice(Math.max(0,i-24),i).map(x=>x.high));}
  if(!Number.isFinite(priorHigh)||b.high<=priorHigh||i<9)continue;
  let chosen:BattleZone|undefined;
  const consider=(z:BattleZone,start:number,end:number)=>{
   const range=bars.slice(start,end+1),ceiling=Math.max(...range.map(x=>x.high)),floor=Math.min(...range.map(x=>x.low));
   if(b.close<=ceiling||bars.slice(end+1,i).some(x=>x.close<floor))return;
   // Avoid recycling the same base; a substantially stronger, longer overlapping base may supersede it.
   if(result.some(old=>{
    const a=byTime.get(old.startTime)!,c=byTime.get(old.endTime)!;
    const overlap=Math.max(0,Math.min(c,end)-Math.max(a,start)+1);
    return overlap/Math.min(old.candles,z.candles)>=.7&&!(z.candles>old.candles&&battleBaseStrength(z)>battleBaseStrength(old)*1.25);
   }))return;
   if(!chosen||battleBaseStrength(z)>battleBaseStrength(chosen)||battleBaseStrength(z)===battleBaseStrength(chosen)&&z.candles>chosen.candles)chosen=z;
  };
  // Look back through up to 24 traded bars, even across overnight/weekend closures.
  for(let end=i-1;end>=Math.max(0,i-24);end--){
   for(const z of byEnd.get(end)??[]){const start=byTime.get(z.startTime);if(start!==undefined)consider(z,start,end);}
   if((i-1-end)%4!==0)continue;
    for(const n of lengths){
    const start=end-n+1;if(start<0)continue;
    if(chosen&&n*1.5<battleBaseStrength(chosen))break;
    // Reject before fitting if the breakout has not cleared the entire candidate range.
    let ceiling=-Infinity,floor=Infinity;for(let k=start;k<=end;k++){ceiling=Math.max(ceiling,bars[k].high);floor=Math.min(floor,bars[k].low);}
    if(b.close<=ceiling||bars.slice(end+1,i).some(x=>x.close<floor))continue;
    const key=`${start}:${end}`;
    if(!cache.has(key))cache.set(key,fitExtendedBattleBase(bars,start,end)??null);
    const z=cache.get(key);if(z)consider(z,start,end);
   }
  }
  if(chosen)result.push({...chosen,confirmationTime:b.time});
 }
 return result;
}

// One line on the current timeframe: strongest confirmed base in the latest confirmation session.
export function selectDisplayedBattleZone(zones:readonly BattleZone[],timeframe:string):BattleZone|undefined{
 if(!zones.length)return;
 const latest=zones[zones.length-1];
 if(!/^(\d+)(m|min|h)$/i.test(timeframe))return latest;
 const day=new Intl.DateTimeFormat("en-CA",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit"});
 const key=(z:BattleZone)=>day.format(new Date((z.confirmationTime??z.endTime)*1000));
 return zones.filter(z=>key(z)===key(latest)).reduce((best,z)=>battleBaseStrength(z)>battleBaseStrength(best)?z:best);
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
 for(const z of detectAlignedBattleZones(history))if(z.resistance>=2||z.support>=2)add(z.price,z.startTime,z.resistance>=2,z.support>=2);
 const result:HistoricalBattleZone[]=[];
 for(const level of candidates.values()){let zone:HistoricalBattleZone|undefined;for(let i=origin;i<bars.length;i++){const b=bars[i],prev=bars[i-1],p=level.price;const up=prev.close<=p+eps&&b.close>p+eps,down=prev.close>=p-eps&&b.close<p-eps;if(!zone){if((up&&level.bull)||(down&&level.bear))zone={price:p,sourceTime:level.time,breakTime:b.time+3600,side:up?"support":"resistance",state:"waiting",defenses:0};continue;}if(up||down){const side=up?"support":"resistance";if(side!==zone.side)zone={...zone,side,state:"waiting",defenses:0};continue;}const defended=zone.side==="support"?prev.low>p+eps&&b.low<=p+eps&&b.close>=p-eps:prev.high<p-eps&&b.high>=p-eps&&b.close<=p+eps;if(defended){zone.state="defended";zone.defenses++;}}if(zone)result.push(zone);}
 return result.sort((a,b)=>a.price-b.price);
}

// Historical high-volume candle highs cleared by the most recent gap-up campaign.
// Independent of the best-fit consolidation/Battle Zone algorithm.
export interface GapClearedResistance {time:number;price:number;volume:number;relativeVolume:number;confirmationTime:number;}
export function detectGapClearedResistance(input:readonly (Omit<BattleBar,"time"> & {time:unknown})[]):GapClearedResistance[]{
 const bars=input.filter((b):b is BattleBar=>typeof b.time==="number"&&[b.time,b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite)&&b.volume>0&&b.high>=b.low&&b.low>0).sort((a,b)=>a.time-b.time).filter((b,i,a)=>i===0||b.time!==a[i-1].time);
 if(bars.length<7)return [];
 const clock=new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
 const stamps=bars.map(b=>{const parts=clock.formatToParts(new Date(b.time>1e12?b.time:b.time*1000));const get=(kind:string)=>parts.find(p=>p.type===kind)?.value??"";return {day:`${get("year")}-${get("month")}-${get("day")}`,minute:Number(get("hour"))*60+Number(get("minute"))};});
 const interval=median(bars.slice(1).map((b,i)=>b.time-bars[i].time).filter(x=>x>0));
 const intraday=interval<(bars[0].time>1e12?86400000:86400);
 let previousClose=0, campaign:{start:number;end:number;base:number}|undefined;
 for(let start=0;start<bars.length;){
  let end=start+1;while(end<bars.length&&stamps[end].day===stamps[start].day)end++;
  if(previousClose>0&&bars.slice(start,end).some(b=>b.close>=previousClose*1.15))campaign={start,end,base:previousClose};
  let regular:BattleBar|undefined;
  if(intraday)for(let i=start;i<end;i++)if(stamps[i].minute>=570&&stamps[i].minute<960)regular=bars[i];
  previousClose=(regular??bars[end-1]).close;start=end;
 }
 if(!campaign)return [];
 const {start,end,base}=campaign;
 const peak=Math.max(...bars.slice(start,end).map(b=>b.close));
 const levels:GapClearedResistance[]=[];
 for(let i=5;i<start;i++){
  const b=bars[i];
  if(b.volume<1000000||b.high<=base||b.high>=peak)continue;
  const baseline=median(bars.slice(Math.max(0,i-20),i).map(x=>x.volume));
  if(!Number.isFinite(baseline)||baseline<=0||b.volume<3*baseline)continue;
  let confirmation=-1;
  for(let j=start;j<end;j++)if(bars[j].close>b.high&&bars[j].close>=base*1.15){confirmation=j;break;}
  if(confirmation<0)continue;
  levels.push({time:b.time,price:b.high,volume:b.volume,relativeVolume:b.volume/baseline,confirmationTime:bars[confirmation].time});
 }
 // Keep the highest-volume candle in each 1% price cluster, at most eight lines.
 const selected:GapClearedResistance[]=[];
 for(const level of levels.sort((a,b)=>b.volume-a.volume||b.relativeVolume-a.relativeVolume||b.time-a.time)){
  if(selected.some(x=>Math.abs(x.price-level.price)<=0.01*Math.max(x.price,level.price)))continue;
  selected.push(level);if(selected.length===8)break;
 }
 return selected.sort((a,b)=>a.price-b.price);
}

// ADALINE_DAILY_HISTORICAL_LEVELS_V1
// Daily candles only. Input contains completed bars; keep the original volume filters.
export function detectDailyHistoricalLevels(input:readonly (Omit<BattleBar,"time"> & {time:unknown})[]):Array<GapClearedResistance & {side:"support"|"resistance"}>{
 const bars=input.filter((b):b is BattleBar=>typeof b.time==="number"&&[b.time,b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite)&&b.volume>0&&b.high>=b.low&&b.low>0).sort((a,b)=>a.time-b.time).filter((b,i,a)=>i===0||b.time!==a[i-1].time);
 if(bars.length<7)return [];
 // A campaign begins on a 15% closing gain. Do not discard it merely because
 // another 15% day occurs. End it only if price closes back at/below its base.
 let active:{start:number;base:number}|undefined;
 const campaigns:Array<{start:number;base:number}|undefined>=[];
 for(let j=0;j<bars.length;j++){
   if(active&&bars[j].close<=active.base)active=undefined;
   if(!active&&j>0&&bars[j].close>=bars[j-1].close*1.15)active={start:j,base:bars[j-1].close};
   campaigns.push(active);
 }
 const current=bars[bars.length-1].close;
 const candidates:Array<GapClearedResistance & {side:"support"|"resistance"}>=[];
 for(let i=5;i<bars.length-1;i++){
   const b=bars[i], baseline=median(bars.slice(Math.max(0,i-20),i).map(x=>x.volume));
   if(b.volume<1000000||!Number.isFinite(baseline)||baseline<=0||b.volume<3*baseline)continue;
   // Require an actual close crossing the historical wick during a campaign.
   // Once confirmed, the historical level survives subsequent gap days and retests.
   let confirmation=-1;
   for(let j=i+1;j<bars.length;j++){
     const campaign=campaigns[j];
     if(campaign&&i<campaign.start&&b.high>campaign.base&&bars[j-1].close<=b.high&&bars[j].close>b.high){confirmation=j;break;}
   }
   if(confirmation<0)continue;
   candidates.push({time:b.time,price:b.high,volume:b.volume,relativeVolume:b.volume/baseline,confirmationTime:bars[confirmation].time,side:current>=b.high?"support":"resistance"});
 }
 const selected:typeof candidates=[];
 for(const z of candidates.sort((a,b)=>b.volume-a.volume||b.relativeVolume-a.relativeVolume||b.time-a.time)){
   if(selected.some(x=>Math.abs(x.price-z.price)<=0.01*Math.max(x.price,z.price)))continue;
   selected.push(z);if(selected.length===8)break;
 }
 return selected.sort((a,b)=>a.price-b.price);
}

// ADALINE_DAILY_CLEARED_SHELVES_V1
// Additional structural route: an expansion candle whose high aligns with
// a previously tested support shelf. Independent of the high-volume detector.
export function detectDailyClearedShelves(input:readonly (Omit<BattleBar,"time"> & {time:unknown})[]):GapClearedResistance[]{
 const bars=input.filter((b):b is BattleBar=>typeof b.time==="number"&&[b.time,b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite)&&b.volume>0&&b.low>0&&b.high>=b.low).sort((a,b)=>a.time-b.time).filter((b,i,a)=>i===0||b.time!==a[i-1].time);
 if(bars.length<9)return [];
 // Keep the same 15% closing-gain campaign rule as the daily volume detector.
 let active:{start:number;base:number}|undefined;
 const campaigns:Array<{start:number;base:number}|undefined>=[];
 for(let j=0;j<bars.length;j++){
   if(active&&bars[j].close<=active.base)active=undefined;
   if(!active&&j>0&&bars[j].close>=bars[j-1].close*1.15)active={start:j,base:bars[j-1].close};
   campaigns.push(active);
 }
 const candidates:Array<GapClearedResistance & {touches:number;expansion:number}>=[];
 for(let i=7;i<bars.length-1;i++){
   const b=bars[i],prior=bars.slice(Math.max(0,i-20),i);
   const typical=median(prior.map(x=>x.high-x.low)),baseline=median(prior.map(x=>x.volume));
   const range=b.high-b.low,price=b.high;
   if(!(typical>0&&baseline>0)||range<typical*1.5||range<price*.05)continue;
   // Historical support must be tested on at least two separate daily candles.
   // Use the wick or lower body edge, and require the close to hold the shelf.
   const tol=price*.025;
   const touches=bars.slice(Math.max(0,i-40),i).filter(x=>x.close>=price-tol&&(Math.abs(x.low-price)<=tol||Math.abs(Math.min(x.open,x.close)-price)<=tol));
   if(touches.length<2)continue;
   // Require at least ordinary relative activity among the anchor or shelf tests.
   // Unlike the high-volume route, this need not be a million-share spike.
   if(Math.max(b.volume,...touches.map(x=>x.volume))<baseline)continue;
   let confirmation=-1;
   for(let j=i+1;j<bars.length;j++){
     const c=campaigns[j];
     if(c&&i<c.start&&price>c.base&&bars[j-1].close<=price&&bars[j].close>price){confirmation=j;break;}
   }
   if(confirmation<0)continue;
   candidates.push({time:b.time,price,volume:b.volume,relativeVolume:b.volume/baseline,confirmationTime:bars[confirmation].time,touches:touches.length,expansion:range/typical});
 }
 const selected:GapClearedResistance[]=[];
 for(const z of candidates.sort((a,b)=>b.touches-a.touches||b.expansion-a.expansion||b.volume-a.volume||b.time-a.time)){
   if(selected.some(x=>Math.abs(x.price-z.price)<=.01*Math.max(x.price,z.price)))continue;
   selected.push({time:z.time,price:z.price,volume:z.volume,relativeVolume:z.relativeVolume,confirmationTime:z.confirmationTime});
   if(selected.length===4)break;
 }
 return selected.sort((a,b)=>a.price-b.price);
}

// ADALINE_SIGNIFICANT_HOURLY_HISTORY_V1
// Only completed hourly bars; significant historical candles cleared by the latest gap campaign.
export function detectSignificantHourlyHistory(input:readonly (Omit<BattleBar,"time"> & {time:unknown})[]):GapClearedResistance[]{
 const bars=input.filter((b):b is BattleBar=>typeof b.time==="number"&&[b.time,b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite)&&b.volume>0&&b.low>0&&b.high>=Math.max(b.open,b.close)&&b.low<=Math.min(b.open,b.close)).sort((a,b)=>a.time-b.time).filter((b,i,a)=>i===0||b.time!==a[i-1].time);
 if(bars.length<8)return [];
 const clock=new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
 const stamps=bars.map(b=>{const p=clock.formatToParts(new Date(b.time*1000));const get=(key:string)=>p.find(x=>x.type===key)?.value??"";return {day:get("year")+"-"+get("month")+"-"+get("day"),minute:Number(get("hour"))*60+Number(get("minute"))};});
 let previousClose=0;
 type Campaign={start:number;trigger:number;base:number;end:number};
 let active:Campaign|undefined,latest:Campaign|undefined;
 for(let start=0;start<bars.length;){
   let end=start+1;while(end<bars.length&&stamps[end].day===stamps[start].day)end++;
   for(let j=start;j<end;j++){
     if(active&&bars[j].close<=active.base)active=undefined;
     if(!active&&previousClose>0&&bars[j].close>=previousClose*1.15){
       active={start,trigger:j,base:previousClose,end:j};latest=active;
     }
     if(active)active.end=j;
   }
   let regular:BattleBar|undefined;
   // Hourly bars may begin at 09:00 and overlap the regular session.
   for(let j=start;j<end;j++)if(stamps[j].minute+60>570&&stamps[j].minute<960)regular=bars[j];
   previousClose=(regular??bars[end-1]).close;start=end;
 }
 if(!latest)return [];
 const campaign=latest;
 const candidates:Array<GapClearedResistance & {score:number;shapeScore:number;shapeQualified:boolean}>=[];
 for(let i=5;i<campaign.start;i++){
   const b=bars[i],prior=bars.slice(Math.max(0,i-20),i);
   if(b.high<=campaign.base)continue;
   const typicalRange=median(prior.map(x=>x.high-x.low));
   const typicalVolume=median(prior.map(x=>x.volume));
   const body=Math.abs(b.close-b.open),wick=Math.max(b.high-Math.max(b.open,b.close),Math.min(b.open,b.close)-b.low);
   // ADALINE_HOURLY_SHAPE_PRIORITY_V2
   // Compare bodies with bodies, upper wicks with upper wicks, and lower
   // wicks with lower wicks. Keep the original whole-range test as well.
   const floor=prior[prior.length-1].close*.015;
   const typicalBody=median(prior.map(x=>Math.abs(x.close-x.open)));
   const upper=b.high-Math.max(b.open,b.close),lower=Math.min(b.open,b.close)-b.low;
   const typicalUpper=median(prior.map(x=>x.high-Math.max(x.open,x.close)));
   const typicalLower=median(prior.map(x=>Math.min(x.open,x.close)-x.low));
   const denom=(typical:number)=>Math.max(typical,floor/2.5,1e-9);
   const shapeScore=Math.max(Math.max(body,wick)/denom(typicalRange),body/denom(typicalBody),upper/denom(typicalUpper),lower/denom(typicalLower));
   const relativeVolume=typicalVolume>0?b.volume/typicalVolume:0;
   const shapeQualified=shapeScore>=2.5;
   if(!shapeQualified&&relativeVolume<3)continue;
   let confirmed=-1;
   for(let j=campaign.trigger;j<=campaign.end;j++)if(bars[j].close>b.high){confirmed=j;break;}
   if(confirmed<0)continue;
   candidates.push({time:b.time,price:b.high,volume:b.volume,relativeVolume,confirmationTime:bars[confirmed].time,score:Math.max(shapeScore/2.5,relativeVolume/3),shapeScore,shapeQualified});
 }
 const selected:typeof candidates=[];
 for(const z of candidates.sort((a,b)=>Number(b.shapeQualified)-Number(a.shapeQualified)||(a.shapeQualified&&b.shapeQualified?b.shapeScore-a.shapeScore:0)||b.volume-a.volume||b.score-a.score||b.time-a.time)){
   if(selected.some(x=>Math.abs(x.price-z.price)<=.01*Math.max(x.price,z.price)))continue;
   selected.push(z);if(selected.length===8)break;
 }
 return selected.sort((a,b)=>a.price-b.price);
}
