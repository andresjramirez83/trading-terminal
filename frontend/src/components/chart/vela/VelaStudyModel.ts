import type { CleanBar, StudyVisibility } from "../ChartTypes";
import { buildCanonicalStructureSnapshot } from "../studies/StructureStudy";
import { buildChartLiquidityBlocks } from "../analysis/LiquiditySweepEngine";
import { detectBattleOwnershipFlags } from "../studies/BattleFlagsStudy";
import { detectFlankDefenses } from "../studies/FlankDefenseStudy";
import { detectBattleZones } from "../studies/BattleZonesStudy";
import { buildAutomaticDemandZones } from "../DemandZoneEngine";
import { buildSmartSwingFailures } from "../analysis/SwingFailureEngine";
import { analyzeLiquidity, canonicalLiquidityStructure, analyzeClassifiedLiquidity, buildDynamicLiquidityTargets, buildSessionLiquidityLevels } from "../analysis/LiquiditySweepEngine";
import { detectStructuralPatterns, patternBoundaryAt, detectReversalPatterns, reversalNecklineAt, detectRoundedPatterns } from "../studies/ConsolidationStudy";
import { buildPocStdDevLines, shouldResetPocEachSession } from "../studies/PocStdDevStudy";
import type { VelaStudyContext } from "./VelaFeed";
export type PaintItem = {kind:"line"|"box"|"text"|"path"; points?:[number,number][]; t:number; p:number; t2?:number; p2?:number; label?:string; color:string; fill?:string; dashed?:boolean; extend?:boolean};
export function makeVelaStudies(bars:CleanBar[], visibility:StudyVisibility, timeframe:string,context:VelaStudyContext={},onError:(name:string,error:unknown)=>void=()=>{}):PaintItem[] {
  if(bars.length<3)return [];
  const snapshot=buildCanonicalStructureSnapshot(bars), last=snapshot.asOfIndex;
  const items:PaintItem[]=[];
  const t=(i:number)=>Number(bars[i]?.time)*1000;
  const line=(time:number,price:number,to:number,color:string,label?:string,extend=false,dashed=false)=>{if(Number.isFinite(time)&&Number.isFinite(price)&&Number.isFinite(to))items.push({kind:"line",t:time,p:price,t2:Math.max(time,to),p2:price,color,label,extend,dashed});};
  const text=(time:number,price:number,label:string,color:string)=>{if(Number.isFinite(time)&&Number.isFinite(price))items.push({kind:"text",t:time,p:price,label,color});};
  const box=(time:number,low:number,to:number,high:number,color:string,label:string,extend=false)=>{if([time,low,to,high].every(Number.isFinite)&&high>=low)items.push({kind:"box",t:time,p:low,t2:Math.max(time,to),p2:high,color,fill:color+"22",label,extend});};
  const safe=(name:string,work:()=>void)=>{try{work()}catch(e){onError(name,e);}};
  const lastTime=t(last);
  const path=(points:[number,number][],color:string,label?:string,fill?:string)=>{if(points.length>=2&&points.every(p=>p.every(Number.isFinite)))items.push({kind:"path",t:points[0][0],p:points[0][1],points,color,label,fill});};
  const patterns=visibility.patterns!==false?(()=>{try{return detectStructuralPatterns(bars,"hybrid")}catch(e){onError("Patterns",e);return []}})():[];
  const minor=(index:number,confirmation:number,price:number)=>patterns.some(p=>{const end=p.breakout?p.endIndex-1:p.endIndex;if(index<p.confirmationIndex||confirmation>end||index>end)return false;const edge=patternBoundaryAt(p,index),margin=Math.max(p.tolerance,(edge.high-edge.low)*.15);return price>edge.low+margin&&price<edge.high-margin;});
  if(visibility.marketStructure){
    for(const p of snapshot.confirmedPoints.filter(x=>x.confirmationIndex<=last).sort((a,b)=>a.index-b.index).slice(-90)){
      if(p.layer!=="major"&&minor(p.index,p.confirmationIndex,p.price))continue;
      const label=p.layer==="major"?(p.side==="high"?"TH":"TL"):p.label;
      text(t(p.index),p.wickPrice,label,p.side==="high"?"#22c55e":"#ef4444");
    }
    for(const b of snapshot.breaks.filter(x=>x.index<=last).sort((a,b)=>a.index-b.index).slice(-55))line(t(b.referenceIndex),b.price,t(b.index),b.side==="high"?"#22c55e":"#ef4444",b.label,false,true);
  }
  if(visibility.liquidityBlocks)safe("Liquidity blocks",()=>{
    const blocks=buildChartLiquidityBlocks(bars,snapshot).filter(b=>b.confirmationIndex<=last).slice(-45);
    for(const b of blocks){
      const color=b.side==="sell-side"?"#22c55e":"#ef4444", label=b.layer==="internal"?"ILB":"LB";
      const stop=Math.min(last,b.zoneEndIndex??last,b.zoneInvalidationIndex??last), active=b.zoneEndIndex==null&&b.zoneInvalidationIndex==null;
      const sweep=bars[b.sweepIndex]; if(!sweep||stop<b.sweepIndex)continue;
      const low=b.zoneLow??Math.min(b.price,b.side==="sell-side"?sweep.low:sweep.high),high=b.zoneHigh??Math.max(b.price,b.side==="sell-side"?sweep.low:sweep.high);
      box(t(b.sweepIndex),low,t(stop),high,color,label,active);
      if(b.layer!=="internal")line(t(b.sweepIndex),b.price,t(stop),color,undefined,active,true);
    }
  });
  if(["1m","1min"].includes(timeframe.toLowerCase())&&visibility.battleFlags)safe("Battle flags",()=>{for(const f of detectBattleOwnershipFlags(bars,snapshot).filter(f=>f.confirmationIndex<=last).slice(-30))text(t(f.index),f.wickPrice,"⚑",f.side==="bull"?"#22c55e":"#ef4444");});
    if(["1m","1min"].includes(timeframe.toLowerCase())&&visibility.flankDefense)safe("Flank defense",()=>{for(const b of detectFlankDefenses(bars,snapshot).slice(-5)){
      for(const a of b.alamos.slice(-15))line(a.sourceTime*1000,a.price,t(Math.min(last,b.endIndex??last)),a.breachIndex!=null&&a.breachIndex<=last?"#ef4444":"#22c55e","ALAMO",b.endIndex==null,true);
      for(const f of b.flanks.slice(-10))box(t(f.sweepIndex),f.low,t(Math.min(last,f.resolvedIndex??b.endIndex??last)),f.high,f.status==="lost"?"#ef4444":"#60a5fa",`FLANK ${f.number}`,f.resolvedIndex==null&&b.endIndex==null);
    }});
    if(["1m","1min"].includes(timeframe.toLowerCase())&&visibility.battleZones)safe("Battle zones",()=>{for(const z of detectBattleZones(bars).slice(-18))line(z.startTime*1000,z.price,z.endTime*1000,"#60a5fa","BATTLE",false,true);for(const z of (context.historicalBattleZones??[]).slice(-6)){if(z.breakTime*1000<=lastTime)line(Math.max(t(0),z.breakTime*1000),z.price,lastTime,z.state==="waiting"?"#eab308":z.side==="support"?"#22c55e":"#ef4444","BATTLE",true,true);}});
  if(visibility.bullishFvg||visibility.bearishFvg)safe("FVG",()=>{for(const bull of [true,false]){if(!(bull?visibility.bullishFvg:visibility.bearishFvg))continue;const gaps:{i:number;low:number;high:number}[]=[];for(let i=2;i<=last;i++){const a=bars[i-2],c=bars[i],low=bull?a.high:c.high,high=bull?c.low:a.low;if(high<=low)continue;if(bars.slice(i+1).some(b=>bull?b.low<=high:b.high>=low))continue;gaps.push({i,low,high});}for(const g of gaps.slice(-32))box(t(g.i-1),g.low,lastTime,g.high,bull?"#22c55e":"#ef4444",bull?"Bull FVG":"Bear FVG",true);}});
  if(visibility.demandZones)safe("Demand zones",()=>{for(const z of buildAutomaticDemandZones(bars,{structure:snapshot,includeReversalZones:true,maxZones:24})){if(z.confirmationIndex>last)continue;box(t(z.originIndex),z.bottom,t(Math.min(last,z.invalidationIndex??last)),z.top,z.active?"#22c55e":"#64748b","DEMAND",z.active);}});
  if(visibility.patterns!==false)safe("Patterns",()=>{for(const p of patterns.slice(-24)){const a=patternBoundaryAt(p,p.startIndex),b=patternBoundaryAt(p,p.endIndex);path([[t(p.startIndex),a.high],[t(p.endIndex),b.high],[t(p.endIndex),b.low],[t(p.startIndex),a.low]],"#eab308",p.kind,"#eab30818");}for(const p of detectReversalPatterns(bars).slice(-12)){path(p.points.map(x=>[t(x.index),x.price]),"#eab308",p.kind);path([[t(p.necklineStart),p.necklinePrice],[t(p.endIndex),reversalNecklineAt(p,p.endIndex)]],"#eab308");}for(const p of detectRoundedPatterns(bars).slice(-12))path(p.curve.map(x=>[t(x.index),x.price]),"#eab308",p.kind);});
  if(visibility.swingFailurePatterns||visibility.liquiditySweeps)safe("Sweeps / SFP",()=>{const events=analyzeLiquidity(bars,canonicalLiquidityStructure(snapshot)).sweepEvents;if(visibility.swingFailurePatterns)for(const p of buildSmartSwingFailures(bars,snapshot,events).slice(-50)){if(p.confirmationBarIndex<=last)text(t(p.barIndex),p.direction==="bearish"?bars[p.barIndex].high:bars[p.barIndex].low,`SFP ${p.grade}`,p.direction==="bullish"?"#22c55e":"#ef4444");}if(visibility.liquiditySweeps)for(const e of events.filter(x=>x.source!=="structure"&&(x.confirmationBarIndex??x.barIndex)<=last).slice(-80))text(t(e.barIndex),e.price,"SWEEP",e.side==="sell-side"?"#22c55e":"#ef4444");});
  if(visibility.liquidityTargets||visibility.liquidityTrapSetup||visibility.liquiditySweeps)safe("Classified liquidity",()=>{const seconds:Record<string,number>={"1m":60,"5m":300,"15m":900,"30m":1800,"1h":3600,"4h":14400,"1d":86400,"1w":604800};const duration=seconds[timeframe.toLowerCase()]??60;const levels=[...(context.levels??[]),...buildSessionLiquidityLevels(bars,duration,Number(bars[last].time),true)];const cls=analyzeClassifiedLiquidity(bars,levels,duration,snapshot);if(visibility.liquidityTargets)for(const q of buildDynamicLiquidityTargets(bars,cls,last)){const l=q.record.level;line(Math.max(t(0),l.availableAt*1000),l.price,lastTime,l.side==="sell-side"?"#22c55e":"#ef4444",`${l.label} ${q.reason}`,true,true);}if(visibility.liquiditySweeps)for(const r of (cls.chartStudyLevels??[]).filter(r=>r.status==="swept"&&r.confirmationIndex!=null&&r.confirmationIndex<=last).slice(-30))text(t(r.breachIndex??r.confirmationIndex!),r.level.price,`${r.level.label} SWEEP`,r.side==="sell-side"?"#22c55e":"#ef4444");if(visibility.liquidityTrapSetup)for(const q of (cls.chartTrapSetups??[]).filter(q=>q.confirmationIndex<=last).slice(-12)){const end=t(Math.min(last,q.endIndex??last));text(t(q.confirmationIndex),q.triggerPrice,`TRAP ${q.status.toUpperCase()}`,"#fbbf24");line(t(q.confirmationIndex),q.stopPrice,end,"#ef4444","STOP",q.endIndex==null,true);line(t(q.confirmationIndex),q.targetPrice,end,"#22c55e","TARGET",q.endIndex==null,true);}});
  if(visibility.pocStdDev)safe("POC bands",()=>{const bands=buildPocStdDevLines(bars,{resetEachSession:shouldResetPocEachSession(timeframe)});for(const [k,values] of Object.entries(bands))path(values.map(v=>[Number(v.time)*1000,v.value]),k==="poc"?"#fbbf24":k.startsWith("upper")?"#ef4444":"#22c55e");});
  if(visibility.historicalRange)safe("Historical range",()=>{const all=(context.historicalRanges??[]).filter(z=>z.breakTime*1000<=lastTime);const primary=all.filter(z=>!z.reactivated).at(-1);if(!primary)return;const day=(time:number)=>new Date(time*1000).toLocaleDateString("en-US",{timeZone:"America/New_York"});const selected=[primary];for(const z of all.filter(z=>z!==primary&&day(z.breakTime)===day(primary.breakTime)).sort((a,b)=>Number(!!b.reactivated)-Number(!!a.reactivated)||b.breakTime-a.breakTime)){if(selected.length>=3)break;if(!selected.some(p=>Math.min(p.high,z.high)>Math.max(p.low,z.low)))selected.push(z);}for(const z of selected){const start=bars.findIndex(b=>Number(b.time)>=z.breakTime);if(start<0)continue;const broken=z.brokenTime!=null&&z.brokenTime*1000<=lastTime;const finish=broken?bars.findIndex(b=>Number(b.time)>=z.brokenTime!):last;const end=t(finish<0?last:finish);box(t(start),z.low,end,z.high,broken?"#ef4444":"#eab308","HISTORICAL RANGE",!broken);for(const [price,label] of [[z.poc,"POC"],[z.midpoint,"MID"],[z.lower25,"25%"]] as const)line(t(start),price,end,"#eab308",label,!broken,true);}});
  if(visibility.vwap3Expansion)safe("VWAP3 expansion",()=>{const q=context.vwap3,ms=Date.parse(q?.displacementTime??"");if(!q||!Number.isFinite(ms)||ms<t(0)||ms>t(bars.length-1))return;let i=bars.length-1;while(i>=0&&Number(bars[i].time)*1000>ms)i--;if(i<0)return;const invalid=["invalidated","target_hit_after_invalidation"].includes(q.outcome??"")||q.status==="INVALIDATED";text(t(i),q.displacementHigh??bars[i].high,`${timeframe==="5m"?"EXP":"5m EXP"} ${q.grade??""}${invalid?" INVALID":""}`,invalid?"#ef4444":"#38bdf8");});
  return items;
}
