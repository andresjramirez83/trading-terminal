import {registerHooks} from "node:module";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";

const hooks=registerHooks({resolve(name,ctx,next){
  if(name.startsWith(".")&&!name.endsWith(".ts"))name+=".ts";
  return next(name,ctx);
}});
const chart=file=>import(pathToFileURL(resolve("src/components/chart",file+".ts")).href);
const {buildCanonicalStructureSnapshot}=await chart("studies/StructureStudy");
const {chartDemandZones}=await chart("DemandZoneEngine");
const {protectionBoxes}=await chart("vela/OriginalProtectedLow");
const {demandSweepMarkers,protectedLegHighBoxes,swingHighs}=await chart("vela/InternalProtectedHigh");
const {liquiditySweepZones}=await chart("vela/LiquiditySweepZones");
hooks.deregister();
const response=await fetch("http://127.0.0.1:8000/bars?symbol=VIVK&timeframe=15m&limit=5000");
if(!response.ok)throw Error("VIVK bars HTTP "+response.status);
const cutoff=Date.parse("2026-12-31T16:34:00-08:00");
const history=(await response.json()).bars.map(b=>({...b,time:b.time<1e11?b.time*1000:b.time}))
 .filter(b=>b.time<=cutoff).sort((a,b)=>a.time-b.time).slice(-1500);
const bars=history.slice(-1000).map(b=>({...b,time:b.time/1000}));
const bases=protectionBoxes(history,"15m");
const snapshot=buildCanonicalStructureSnapshot(bars);
const zones=chartDemandZones(bars,snapshot,bases.length?Math.min(...bases.map(z=>z.t)):null).map(d=>d.zone);
const pt=t=>new Date(t-8*3600000).toISOString().slice(5,16);
const time=i=>pt(bars[i].time*1000);
console.log("VIVK 15m PT",bars.length,"bars",bases.length,"bases");
for(const z of zones.slice(-8))console.log(z.layer,time(z.originIndex),time(z.confirmationIndex),"prior high",z.previousHigh);
const markers=demandSweepMarkers(bars,snapshot.asOfIndex,zones,snapshot.confirmedPoints);
const demandSweeps=new Set(markers.map(m=>Number(bars[m.index].time)*1000));
for(const m of markers)console.log(m.label,time(m.index),m.price);
const inView=t=>t>="12-30T17:45" && t<="12-31T11:30";
const swings=swingHighs(bars,snapshot.confirmedPoints,snapshot.asOfIndex,snapshot.breaks);
for(const s of swings)if(inView(pt(s.time)))console.log(s.external?"EXTERNAL":"INTERNAL",pt(s.time),history.find(b=>b.time===s.time)?.high);
for(const z of protectedLegHighBoxes(history,"15m",bases,true,swings,demandSweeps)){
  if(inView(pt(z.t)))console.log(z.dashed?"CANDIDATE":z.label.includes(" PH ")?"PH":"IPH",pt(z.t),z.p,z.p2,z.t2?pt(z.t2):"open");
}
for(const z of liquiditySweepZones(bars,snapshot)){
  if(z.side==="buy-side" && inView(time(z.sweepIndex)))
    console.log(z.layer==="internal"?"ILB":"LB",time(z.sweepIndex),z.zoneLow,z.zoneHigh);
}
for(const [i,b] of bars.entries())if(inView(time(i)))console.log(time(i),b.open,b.high,b.low,b.close);
