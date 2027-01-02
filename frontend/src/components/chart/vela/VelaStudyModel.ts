import { battleEdges, type Edges } from "./BattleEdges";
import { bodyLines } from "./BodyBattle";
import { battleTargetLines } from "./DemandBattle";
import { bosZones, supplyDrawings } from "./BosZones";
import { reversalPoints } from "./ReversalProjectionStudy";
import { adaptiveMirrorResult } from "./AdaptiveMirrorStudy";
import type { CleanBar, StudyVisibility } from "../ChartTypes";
import { buildCanonicalStructureSnapshot } from "../studies/StructureStudy";
import { liquiditySweepZones } from "./LiquiditySweepZones";
import { findChartLiquidityCampaignStart } from "../analysis/LiquiditySweepEngine";
import { detectBattleOwnershipFlags } from "../studies/BattleFlagsStudy";
import { detectFlankDefenses } from "../studies/FlankDefenseStudy";
import { detectBattleZones } from "../studies/BattleZonesStudy";
import { demandSweepMarkers, swingHighs, type SwingHigh } from "./InternalProtectedHigh";
import { MarketNarrativeEngine } from "../../../trading/narrative/MarketNarrativeEngine";
import type { Story } from "./DemandStory";
import { chartDemandZones, demandDrawings, demandLegStart } from "../DemandZoneEngine";
import { buildSmartSwingFailures } from "../analysis/SwingFailureEngine";
import { analyzeLiquidity, canonicalLiquidityStructure, analyzeClassifiedLiquidity, buildDynamicLiquidityTargets, buildSessionLiquidityLevels } from "../analysis/LiquiditySweepEngine";
import { detectStructuralPatterns, patternBoundaryAt, detectReversalPatterns, reversalNecklineAt, detectRoundedPatterns } from "../studies/ConsolidationStudy";
import { buildPocStdDevLines, shouldResetPocEachSession } from "../studies/PocStdDevStudy";
import type { VelaStudyContext } from "./VelaFeed";
export type PaintItem = Edges & {targetTime?:number;battleOrigin?:number;kind:"line"|"box"|"text"|"path"|"highlight"; demandSweep?:boolean; spacingTime?:number; points?:[number,number][]; t:number; p:number; t2?:number; p2?:number; label?:string; color:string; fill?:string; dashed?:boolean; extend?:boolean};
export function makeVelaStudies(bars:CleanBar[], visibility:StudyVisibility, timeframe:string,context:VelaStudyContext={},onError:(name:string,error:unknown)=>void=()=>{}, onSwings?:(highs:SwingHigh[])=>void,onStory?:(idea?:Story)=>void):PaintItem[] {
  if(bars.length<3)return [];
  const snapshot=buildCanonicalStructureSnapshot(bars), last=snapshot.asOfIndex;
  if(visibility.demandZones)onSwings?.(swingHighs(bars,snapshot.confirmedPoints,last,snapshot.breaks));
  const items:PaintItem[]=[];
  const sweepLabelKeys=new Set<string>();
  const t=(i:number)=>Number(bars[i]?.time)*1000;
  const line=(time:number,price:number,to:number,color:string,label?:string,extend=false,dashed=false)=>{if(Number.isFinite(time)&&Number.isFinite(price)&&Number.isFinite(to))items.push({kind:"line",t:time,p:price,t2:Math.max(time,to),p2:price,color,label,extend,dashed});};
  const text=(time:number,price:number,label:string,color:string)=>{if(Number.isFinite(time)&&Number.isFinite(price))items.push({kind:"text",t:time,p:price,label,color});};
  const box=(time:number,low:number,to:number,high:number,color:string,label:string,extend=false)=>{if([time,low,to,high].every(Number.isFinite)&&high>=low)items.push({kind:"box",t:time,p:low,t2:Math.max(time,to),p2:high,color,fill:color+"22",label,extend});};
  const safe=(name:string,work:()=>void)=>{try{work()}catch(e){onError(name,e);}};
  const lastTime=t(last);
  const path=(points:[number,number][],color:string,label?:string,fill?:string)=>{if(points.length>=2&&points.every(p=>p.every(Number.isFinite)))items.push({kind:"path",t:points[0][0],p:points[0][1],points,color,label,fill});};
  /* ADALINE_RECOVERY_EMA */
  for(const [enabled,n,color] of [[visibility.ema9,9,"#22c55e"],[visibility.ema20,20,"#eab308"],[visibility.ema50,50,"#f97316"]] as const){
    if(!enabled)continue;
    let value:number|undefined;const points:[number,number][]=[];
    for(let i=0;i<bars.length;i++){const c=bars[i].close;if(!Number.isFinite(c))continue;value=value===undefined?c:value+(c-value)*2/(n+1);points.push([t(i),value]);}
    path(points,color);
  }
  const displayCampaignStart=findChartLiquidityCampaignStart(bars,Math.min(last,bars.length-2));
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
    for(const b of liquiditySweepZones(bars,snapshot)){
      sweepLabelKeys.add(b.side+":"+b.sweepIndex);
      const color="#c084fc";
      const internal=b.layer==="internal", active=b.end===undefined;
      const start=t(b.sweepIndex), stop=t(b.end??bars.length-1);
      if(b.side==="sell-side"){
        // Keep the original bullish sweep visible like demand, even after its active period.
        items.push({kind:"box",t:start,p:b.zoneLow,t2:lastTime,p2:b.zoneHigh,
          color:"#d1d5db",fill:internal?"#d1d5db2e":"#d1d5db47",extend:true});
        text(start,b.zoneHigh,internal?"ILB":"LB","#d1d5db");
        continue;
      }
      box(start,b.zoneLow,stop,b.zoneHigh,color,internal?"ILB":"LB",active);
      if(!internal)line(start,b.price,stop,color,undefined,active,true);
    }
  });
  if(["1m","1min"].includes(timeframe.toLowerCase())&&visibility.battleFlags)safe("Battle flags",()=>{for(const f of detectBattleOwnershipFlags(bars,snapshot).filter(f=>f.confirmationIndex<=last).slice(-30))text(t(f.index),f.wickPrice,"⚑",f.side==="bull"?"#22c55e":"#ef4444");});
    if(["1m","1min"].includes(timeframe.toLowerCase())&&visibility.flankDefense)safe("Flank defense",()=>{for(const b of detectFlankDefenses(bars,snapshot).slice(-5)){
      for(const a of b.alamos.slice(-15))line(a.sourceTime*1000,a.price,t(Math.min(last,b.endIndex??last)),a.breachIndex!=null&&a.breachIndex<=last?"#ef4444":"#22c55e","ALAMO",b.endIndex==null,true);
      for(const f of b.flanks.slice(-10))box(t(f.sweepIndex),f.low,t(Math.min(last,f.resolvedIndex??b.endIndex??last)),f.high,f.status==="lost"?"#ef4444":"#60a5fa",`FLANK ${f.number}`,f.resolvedIndex==null&&b.endIndex==null);
    }});
    if(visibility.battleZones)safe("Body battle",()=>{
      items.push(...bodyLines(bars,last));
    });
    if(visibility.battleZones)safe("Battle zones",()=>{
      // Exclude the in-progress candle and respect the canonical as-of boundary.
      const closed=bars.slice(0,Math.min(last+1,bars.length-1));
      for(const z of detectBattleZones(closed)){
        const formation=closed.filter(b=>Number(b.time)>=z.startTime && Number(b.time)<=z.endTime);
        const targetTime=(z.confirmationTime??z.endTime)*1000;
        items.push({kind:"line",t:z.startTime*1000,t2:targetTime,targetTime,p:z.price,p2:z.price,
          ...battleEdges(formation,z.price),color:"#60a5fa",label:"BATTLE",extend:true,dashed:true});
      }
    });
  if(visibility.bullishFvg||visibility.bearishFvg)safe("FVG",()=>{for(const bull of [true,false]){if(!(bull?visibility.bullishFvg:visibility.bearishFvg))continue;const gaps:{i:number;low:number;high:number}[]=[];for(let i=2;i<=last;i++){const a=bars[i-2],c=bars[i],low=bull?a.high:c.high,high=bull?c.low:a.low;if(high<=low)continue;if(bars.slice(i+1).some(b=>bull?b.low<=high:b.high>=low))continue;gaps.push({i,low,high});}for(const g of gaps.slice(-32))box(t(g.i-1),g.low,lastTime,g.high,bull?"#22c55e":"#ef4444",bull?"Bull FVG":"Bear FVG",true);}});
  if(visibility.demandZones || onStory)safe("Demand zones",()=>{
    const displayed = chartDemandZones(bars,snapshot,context.demandStartMs);
    const observations=bosZones(bars,snapshot);
    if(onStory)safe("Demand story",()=>onStory(MarketNarrativeEngine.reviewDemand(bars,timeframe,snapshot,displayed.map(d=>d.zone),observations)));
    if(!visibility.demandZones)return;


    const drawnDemand=demandDrawings(bars,snapshot,displayed);
    for(const {zone:z,startIndex,endIndex,color,label,extend} of drawnDemand){
      box(t(startIndex),z.bottom,t(endIndex),z.top,color,label,extend);
    }
    for(const {zone:z,end,extend} of supplyDrawings(bars,last,observations,demandLegStart(bars,snapshot))){
      const label=extend?(z.internal?"Internal supply":"Supply"):"Old supply";
      box(t(z.originIndex),z.bottom,t(end),z.top,extend?"#f87171":"#ad6464",
        label+" "+String.fromCharCode(183)+" "+z.top.toFixed(4),extend);
    }
    if(visibility.battleZones){
      const targets=battleTargetLines(bars,last,drawnDemand.map(d=>d.zone));
      for(const target of targets){
        const prior=items.findIndex(x=>x.label==="BATTLE" && x.p===target.p);
        if(prior>=0)items.splice(prior,1);
        items.push(target);
      }
    }
    if(context.demandStartMs != null){
      // A liquidity block and an internal demand sweep can share a wick.
      for(const marker of demandSweepMarkers(bars,last,drawnDemand.map(d=>d.zone),snapshot.confirmedPoints)){
        sweepLabelKeys.add("buy-side:"+marker.index);
        items.push({kind:"text",t:t(marker.index),p:marker.price,label:marker.label,color:"#facc15",demandSweep:true});
      }
    }
  });
  if(visibility.patterns!==false)safe("Patterns",()=>{for(const p of patterns.slice(-24)){const a=patternBoundaryAt(p,p.startIndex),b=patternBoundaryAt(p,p.endIndex);path([[t(p.startIndex),a.high],[t(p.endIndex),b.high],[t(p.endIndex),b.low],[t(p.startIndex),a.low]],"#eab308",p.kind,"#eab30818");}for(const p of detectReversalPatterns(bars).slice(-12)){path(p.points.map(x=>[t(x.index),x.price]),"#eab308",p.kind);path([[t(p.necklineStart),p.necklinePrice],[t(p.endIndex),reversalNecklineAt(p,p.endIndex)]],"#eab308");}for(const p of detectRoundedPatterns(bars).slice(-12))path(p.curve.map(x=>[t(x.index),x.price]),"#eab308",p.kind);});
  if(visibility.swingFailurePatterns||visibility.liquiditySweeps)safe("Sweeps / SFP",()=>{const events=analyzeLiquidity(bars,canonicalLiquidityStructure(snapshot)).sweepEvents;if(visibility.swingFailurePatterns)for(const p of buildSmartSwingFailures(bars,snapshot,events).slice(-50)){if(p.confirmationBarIndex<=last)text(t(p.barIndex),p.direction==="bearish"?bars[p.barIndex].high:bars[p.barIndex].low,`SFP ${p.grade}`,p.direction==="bullish"?"#22c55e":"#ef4444");}if(visibility.liquiditySweeps)for(const e of events.filter(x=>x.source!=="structure"&&displayCampaignStart>=0&&x.barIndex>=displayCampaignStart&&(x.confirmationBarIndex??x.barIndex)<=last).slice(-80)){const key=e.side+":"+e.barIndex;if(sweepLabelKeys.has(key))continue;sweepLabelKeys.add(key);text(t(e.barIndex),e.price,"SWEEP",e.side==="sell-side"?"#22c55e":"#ef4444");}});
  if(visibility.liquidityTargets||visibility.liquidityTrapSetup||visibility.liquiditySweeps)safe("Classified liquidity",()=>{const seconds:Record<string,number>={"1m":60,"5m":300,"15m":900,"30m":1800,"1h":3600,"4h":14400,"1d":86400,"1w":604800};const duration=seconds[timeframe.toLowerCase()]??60;const levels=[...(context.levels??[]),...buildSessionLiquidityLevels(bars,duration,Number(bars[last].time),true)];const cls=analyzeClassifiedLiquidity(bars,levels,duration,snapshot);if(visibility.liquidityTargets)for(const q of buildDynamicLiquidityTargets(bars,cls,last)){const l=q.record.level;line(Math.max(t(0),l.availableAt*1000),l.price,lastTime,l.side==="sell-side"?"#22c55e":"#ef4444",`${l.label} ${q.reason}`,true,true);}if(visibility.liquiditySweeps){const records=(cls.chartStudyLevels??[]).filter(r=>r.status==="swept"&&r.side!=null&&r.confirmationIndex!=null&&r.confirmationIndex<=last&&displayCampaignStart>=0&&(r.breachIndex??r.confirmationIndex)>=displayCampaignStart);const unique=new Map<string,typeof records[number]>();for(const r of records){const index=r.breachIndex??r.confirmationIndex!,key=r.side+":"+index;const old=unique.get(key);if(!old||(old.level.label==="LB2"&&r.level.label!=="LB2"))unique.set(key,r);}for(const r of [...unique.values()].sort((a,b)=>(a.breachIndex??a.confirmationIndex!)-(b.breachIndex??b.confirmationIndex!)).slice(-30)){const index=r.breachIndex??r.confirmationIndex!,key=r.side+":"+index;if(sweepLabelKeys.has(key))continue;sweepLabelKeys.add(key);text(t(index),r.level.price,`${r.level.label} SWEEP`,r.side==="sell-side"?"#22c55e":"#ef4444");}}if(visibility.liquidityTrapSetup)for(const q of (cls.chartTrapSetups??[]).filter(q=>q.confirmationIndex<=last).slice(-12)){const end=t(Math.min(last,q.endIndex??last));text(t(q.confirmationIndex),q.triggerPrice,`TRAP ${q.status.toUpperCase()}`,"#fbbf24");line(t(q.confirmationIndex),q.stopPrice,end,"#ef4444","STOP",q.endIndex==null,true);line(t(q.confirmationIndex),q.targetPrice,end,"#22c55e","TARGET",q.endIndex==null,true);}});
  if(visibility.pocStdDev)safe("POC bands",()=>{const bands=buildPocStdDevLines(bars,{resetEachSession:shouldResetPocEachSession(timeframe)});for(const [k,values] of Object.entries(bands))path(values.map(v=>[Number(v.time)*1000,v.value]),k==="poc"?"#fbbf24":k.startsWith("upper")?"#ef4444":"#22c55e");});
  if(visibility.historicalRange)safe("Historical range",()=>{const all=(context.historicalRanges??[]).filter(z=>z.breakTime*1000<=lastTime);const primary=all.filter(z=>!z.reactivated).at(-1);if(!primary)return;const day=(time:number)=>new Date(time*1000).toLocaleDateString("en-US",{timeZone:"America/New_York"});const selected=[primary];for(const z of all.filter(z=>z!==primary&&day(z.breakTime)===day(primary.breakTime)).sort((a,b)=>Number(!!b.reactivated)-Number(!!a.reactivated)||b.breakTime-a.breakTime)){if(selected.length>=3)break;if(!selected.some(p=>Math.min(p.high,z.high)>Math.max(p.low,z.low)))selected.push(z);}for(const z of selected){const start=bars.findIndex(b=>Number(b.time)>=z.breakTime);if(start<0)continue;const broken=z.brokenTime!=null&&z.brokenTime*1000<=lastTime;const finish=broken?bars.findIndex(b=>Number(b.time)>=z.brokenTime!):last;const end=t(finish<0?last:finish);box(t(start),z.low,end,z.high,broken?"#ef4444":"#eab308","HISTORICAL RANGE",!broken);for(const [price,label] of [[z.poc,"POC"],[z.midpoint,"MID"],[z.lower25,"25%"]] as const)line(t(start),price,end,"#eab308",label,!broken,true);}});
  if(visibility.vwap3Expansion)safe("VWAP3 expansion",()=>{
    // ADALINE_VWAP_EXPANSION_OVERLAY
    const q=context.vwap3,ms=Date.parse(q?.displacementTime??"");
    if(!q||!Number.isFinite(ms))return;
    const tf=timeframe.toLowerCase();
    const match=tf.match(/^(\d+)(m|min|h|d|w)$/);
    const duration=match?Number(match[1])*(({m:60000,min:60000,h:3600000,d:86400000,w:604800000} as Record<string,number>)[match[2]]??300000):300000;
    const tail=bars.length-1;
    if(ms>=t(tail)+duration)return;
    const fine=duration<=300000;
    let i=0,j=0,highlight=false;
    if(fine){
      i=bars.findIndex((_,k)=>t(k)>=ms&&t(k)<ms+300000);
      if(i>=0){j=i;while(j<tail&&t(j+1)<ms+300000)j++;highlight=true;}
    }else{
      i=tail;while(i>=0&&t(i)>ms)i--;
      if(i>=0&&ms<t(i)+duration){j=i;highlight=true;}
    }
    if(!highlight&&ms>=t(0))return;
    const start=highlight?t(i):t(0);
    const invalid=["invalidated","target_hit_after_invalidation"].includes(q.outcome??"")||q.status==="INVALIDATED";
    const color=invalid?"#ef4444":"#38bdf8";
    const price=(n:unknown)=>typeof n==="number"&&Number.isFinite(n)&&n>0?n:undefined;
    const high=price(q.displacementHigh),low=price(q.displacementLow);
    const label=`${duration===300000?"EXP":"5m EXP"} ${q.grade??""}${invalid?" INVALID":""}`;
    if(highlight&&high!==undefined&&low!==undefined&&high>=low){
      const spacing=i>0?t(i-1):j<tail?t(j+1):undefined;
      items.push({kind:"highlight",t:t(i),t2:t(j),p:low,p2:high,color,fill:color+"22",label,spacingTime:spacing});
    }else if(highlight)text(t(i),high??bars[i].high,label,color);
    const upper=price(q.freezeUpper3Std),lower=price(q.freezeLower3Std),target=price(q.targetPrice);
    const same=upper!==undefined&&target!==undefined&&Math.abs(upper-target)<=Math.max(0.000001,upper*0.000001);
    const draw=(p:number|undefined,c:string,l:string)=>{
      if(p===undefined)return;
      line(start,p,Math.max(start,lastTime),c,undefined,true,true);
      text(Math.max(start,lastTime),p,`${l} $${p.toFixed(p<1?4:2)}`,c);
    };
    draw(upper??target,"#38bdf8",same||upper===undefined||target===undefined?"+3 TARGET":"+3 PROJECTION");
    if(upper!==undefined&&target!==undefined&&!same)draw(target,"#22c55e","T1 TARGET");
    draw(lower,"#fb7185","-3 VWAP REF");
  });
  if(visibility.adaptiveMirror && ["1m","1min"].includes(timeframe.toLowerCase()))safe("Adaptive Mirror",()=>{
    const completed=bars.slice(0,Math.min(last+1,bars.length-1));
    const first=Number(completed[0]?.time),asOf=Number(completed.at(-1)?.time);
    const older=(context.adaptiveMirrorPrefix??[]).filter(b=>Number(b.time)<first);
    const r=adaptiveMirrorResult([...older,...completed]),z=r.zone;
    if(z&&z.start<=asOf+60&&(z.active||z.end>=first||z.day===r.day)){
      const start=Math.max(first,z.start)*1000,end=Math.max(start,z.end*1000);
      if(z.active||z.end>=first)box(start,z.low,end,z.high,"#22c55e",z.active?"AAM BETA":"AAM (HIST)",z.active);
      // A retired same-day level remains a dashed reference, not an active signal.
      if(!z.active&&z.day===r.day){const from=Math.max(first,z.end)*1000;const to=Math.max(from,lastTime);line(from,z.low,to,"#64748b","AAM HIST",false,true);line(from,z.high,to,"#64748b",undefined,false,true);}
    }
    const ref=r.reference>0?` | ref $${r.reference.toFixed(r.reference<1?4:2)}`:"";
    const retired=z&&!z.active&&z.day===r.day?` | prior zone: ${z.reason}`:"";
    const label=`AAM: ${r.status}${ref}${retired}`;
    text(lastTime,bars[last].high,label,z?.active?"#22c55e":"#fbbf24");
  });
  if(visibility.reversalProjection)safe("Reversal projection",()=>{
    // All displayed intervals use the same independent, completed 1m source.
    const completed=context.reversalBars??[];
    for(const {episode,points} of reversalPoints(completed,context.reversalFlow)){
      if(!points.length)continue;const first=points[0],end=points[points.length-1];
      line(first.time*1000,first.fib,end.time*1000,"#eab308","REV FIB 50%",episode.active,true);
      for(const [key,color,label] of [["impact","#22c55e","REV PRESS 15m"],["low","#60a5fa","REV LOW 15m"]] as const){
        let segment:[number,number][]=[];
        const flush=()=>{if(segment.length>=2)path(segment,color);else if(segment.length===1)line(segment[0][0],segment[0][1],segment[0][0]+60000,color);segment=[];};
        for(const p of points){const value=p[key];if(value===undefined){flush();continue;}if(segment.length&&p.time*1000-segment[segment.length-1][0]>60000)flush();segment.push([p.time*1000,value]);}flush();
        if(end[key]!==undefined&&episode.active)text(end.time*1000,end[key]!,`${label} $${end[key]!.toFixed(end[key]!<1?4:2)}`,color);
      }
      // Three models within 2%: experimental overlap, not an entry signal.
      for(const p of points){if(!p.zone)continue;box(p.time*1000,p.zone[0],(p.time+60)*1000,p.zone[1],"#a855f7","",false);}
      if(end.zone&&episode.active)text(end.time*1000,end.zone[1],"REV 3/3", "#a855f7");
    }
  });
  // Format remaining legacy battle levels after duplicate targets are removed.
  for(const item of items){
    if(item.kind!=="line" || item.label!=="BATTLE")continue;
    item.battleOrigin=item.t;
    item.label="Battle $"+item.p.toFixed(item.p>=1?2:4);
  }
  return items;
}
