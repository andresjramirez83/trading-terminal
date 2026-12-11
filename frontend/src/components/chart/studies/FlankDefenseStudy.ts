import {detectBattleZones} from "./BattleZonesStudy";
import type {CleanBar} from "../ChartTypes";
import {buildCanonicalStructureSnapshot,sliceCanonicalStructureSnapshot} from "./StructureStudy";
import {buildChartLiquidityBlocks} from "../analysis/LiquiditySweepEngine";
import {detectBattleFlags} from "./BattleFlagsStudy";
export interface DefenseBoundary {price:number;sourceTime:number;knownIndex:number;breachIndex?:number;}
export interface FlankDefense {alamo?:DefenseBoundary;previousBattleZone?:DefenseBoundary;number:number;sweepIndex:number;low:number;high:number;status:"standby"|"under-attack"|"defended"|"lost";firstTouchIndex?:number;resolvedIndex?:number;bullVolume:number;bearVolume:number;neutralVolume:number;bullTroops:number;bearTroops:number;}
export interface EngulfingSignal {type:"displacement"|"rejection";count:number;}
export interface FlankEvent {engulfing?:EngulfingSignal;index:number;flankNumber:number;side:"bull"|"bear"|"neutral";volume:number;troops:number;rvol5:number;rvol20:number;zoneTouch:boolean;kind:"troop"|"counterattack"|"strike";}
export interface StrikeResponse {strikeIndex:number;flankNumber:number;nuclear:boolean;status:"pending"|"weak"|"strong"|"counter-strike"|"invalidated";decisionIndex?:number;confirmationIndex?:number;cancelIndex?:number;maxBearRvol:number;}
export interface TerritoryLevel {kind:"blue"|"red"|"yellow"|"battle-zone";low:number;high:number;sourceTime:number;events:{index:number;kind:"recaptured"|"lost"|"reached"}[];}
export interface FlankTerritory {flankNumber:number;knownIndex:number;levels:TerritoryLevel[];objectives:{confirmationIndex:number;target:TerritoryLevel;reachedIndex?:number}[];}
export type BattlefieldState="standby"|"defending"|"awaiting-response"|"weak-response"|"countered"|"counterattack-confirmed"|"objective-reached"|"flank-lost"|"retreat"|"battle-ended";
export interface BattlefieldDecision {nextAlamoPrice?:number;flankAlamoPrice?:number;index:number;state:BattlefieldState;flankNumber?:number;strikeIndex?:number;objectivePrice?:number;alamoLost:boolean;recaptured:number;}
export interface FlankSweepReclaim {battleKnownIndex?:number;flankNumber:number;sweepIndex:number;sweepLow:number;battlePrice?:number;confirmationIndex?:number;target?:number;endIndex?:number;status:"waiting"|"confirmed"|"dead"|"target-reached"|"no-battle-zone"|"no-red-target"|"outside-flank";}
export interface FlankBattle {alamos:DefenseBoundary[];sweepReclaims:FlankSweepReclaim[];decisions:BattlefieldDecision[];territory:FlankTerritory[];responses:StrikeResponse[];alamo?:DefenseBoundary;events:FlankEvent[];flagIndex:number;confirmationIndex:number;wickPrice:number;baseline:number;endIndex?:number;flanks:FlankDefense[];}
export function detectFlankDefenses(bars:readonly CleanBar[],snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>,useProvidedHistory=false,liquidityProvider:typeof buildChartLiquidityBlocks=buildChartLiquidityBlocks):FlankBattle[]{
 const eps=1e-9,last=Math.min(bars.length-2,snapshot.asOfIndex),battles:FlankBattle[]=[];
 const flags=detectBattleFlags(bars,snapshot,useProvidedHistory).filter(f=>f.side==="bear"&&f.confirmationIndex<=last).sort((a,b)=>a.confirmationIndex-b.confirmationIndex);
 for(const flag of flags){
  const previous=battles[battles.length-1];if(previous&&(previous.endIndex===undefined||flag.confirmationIndex<=previous.endIndex))continue;
  const prior=bars.slice(0,flag.index).filter(b=>b.volume>0).slice(-20);if(prior.length<20)continue;
  const baseline=prior.reduce((s,b)=>s+b.volume,0)/prior.length;if(baseline<=0)continue;
  const prefix=bars.slice(0,flag.confirmationIndex+1),tail=prefix[prefix.length-1];
  const interval=Math.max(1,Number(tail.time)-Number(prefix[prefix.length-2].time));
  prefix.push({...tail,time:(Number(tail.time)+interval) as CleanBar["time"],open:tail.close,high:tail.close,low:tail.close,volume:0});
  const ps=useProvidedHistory?sliceCanonicalStructureSnapshot(prefix,snapshot):buildCanonicalStructureSnapshot(prefix);
  if(!detectBattleFlags(prefix,ps,useProvidedHistory).some(f=>f.side==="bear"&&f.index===flag.index&&f.confirmationIndex<=flag.confirmationIndex))continue;
  const blocks=liquidityProvider(prefix,ps).filter(b=>b.side==="sell-side"&&b.legRole==="origin"&&b.zoneLow!==undefined&&b.zoneHigh!==undefined&&b.zoneHigh<flag.wickPrice&&Math.max(b.confirmationIndex,b.structureConfirmationIndex??b.confirmationIndex)<=flag.confirmationIndex&&(b.zoneEndIndex==null||b.zoneEndIndex>flag.confirmationIndex)).sort((a,b)=>b.zoneHigh!-a.zoneHigh!);
  const flanks:FlankDefense[]=[];
  for(const b of blocks){const low=b.zoneLow!,high=b.zoneHigh!;if(flanks.some(f=>low>=f.low-eps&&high<=f.high+eps))continue;if(bars[flag.confirmationIndex].close<low-eps)continue;flanks.push({number:flanks.length+1,sweepIndex:b.sweepIndex,low,high,status:"standby",bullVolume:0,bearVolume:0,neutralVolume:0,bullTroops:0,bearTroops:0});}
  const battle:FlankBattle={flagIndex:flag.index,confirmationIndex:flag.confirmationIndex,wickPrice:flag.wickPrice,baseline,flanks,events:[],responses:[],territory:[],decisions:[],sweepReclaims:[],alamos:[]};
  for(let i=flag.confirmationIndex+1;i<=last;i++){
   const b=bars[i];if(b.volume<=0)continue;let allocated=false;
   for(const f of flanks){
    if(f.status==="lost")continue;
    const touches=b.low<=f.high+eps&&b.high>=f.low-eps;
    if(touches){if(f.firstTouchIndex===undefined)f.firstTouchIndex=i;f.status="under-attack";if(!allocated){if(b.close>b.open)f.bullVolume+=b.volume;else if(b.close<b.open)f.bearVolume+=b.volume;else f.neutralVolume+=b.volume;allocated=true;}}
    if(b.close<f.low-eps){f.status="lost";f.resolvedIndex=i;}
    else if(f.status==="under-attack"&&b.close>f.high+eps){f.status="defended";f.resolvedIndex=i;}
    f.bullTroops=f.bullVolume/baseline;f.bearTroops=f.bearVolume/baseline;
   }
   if(b.close>flag.wickPrice+eps){battle.endIndex=i;break;}
  }
  battle.events=buildBattleTimeline(bars,battle,last);
  attachDefensiveBoundaries(bars,battle,last);
  battle.alamos=buildAlamoChain(bars,battle,ps.confirmedPoints,last);
  battle.alamo=battle.alamos[0];
  for(const f of battle.flanks)f.alamo=assignFlankAlamo(battle,f);
  battle.responses=detectStrikeResponses(bars,battle,last);
  battle.territory=trackFlankTerritory(bars,battle,prefix,ps,last,useProvidedHistory?snapshot:undefined,liquidityProvider);
  battle.decisions=buildBattlefieldDecisions(bars,battle,last);
  battle.sweepReclaims=trackFlankSweepReclaims(bars,battle,last,getFlankBattleLine,(bs,i)=>getFirstRedObjective(bs,i,useProvidedHistory?snapshot:undefined,liquidityProvider));
  battles.push(battle);
 }
 return battles;
}

export function buildBattleTimeline(bars:readonly CleanBar[],battle:FlankBattle,last:number):FlankEvent[]{
 const events:FlankEvent[]=[],eps=1e-9,stop=Math.min(last,battle.endIndex??last);
 for(let i=battle.confirmationIndex+1;i<=stop;i++){
  const b=bars[i];if(!b||b.volume<=0)continue;
  const eligible=battle.flanks.filter(f=>f.firstTouchIndex!==undefined&&f.firstTouchIndex<=i&&(f.status!=="lost"||f.resolvedIndex===undefined||i<=f.resolvedIndex));
  const touching=eligible.filter(f=>b.low<=f.high+eps&&b.high>=f.low-eps);
  const f=touching[0]??eligible.filter(f=>b.close>=f.low-eps).sort((a,c)=>(c.firstTouchIndex??0)-(a.firstTouchIndex??0)||c.high-a.high)[0];
  if(!f)continue;
  const prior:CleanBar[]=[];for(let j=i-1;j>=0&&prior.length<20;j--)if(bars[j].volume>0)prior.push(bars[j]);
  const avg=(n:number)=>prior.length>=n?prior.slice(0,n).reduce((sum,x)=>sum+x.volume,0)/n:0;
  const v5=avg(5),v20=avg(20),rvol5=v5>0?b.volume/v5:0,rvol20=v20>0?b.volume/v20:0;
  const side=b.close>b.open?"bull":b.close<b.open?"bear":"neutral";
  const range=Math.max(eps,b.high-b.low),body=Math.abs(b.close-b.open)/range;
  const position=(b.close-b.low)/range,lowerWick=(Math.min(b.open,b.close)-b.low)/range,upperWick=(b.high-Math.max(b.open,b.close))/range;
  const force=side==="bull"?position>=0.60&&(body>=0.25||lowerWick>=0.35):side==="bear"?position<=0.40&&(body>=0.25||upperWick>=0.35):false;
  const strike=rvol5>=2&&rvol20>=1.5&&force;
  const reclaim=side==="bull"&&touching.length>0&&b.close>f.high+eps&&body>=0.5&&rvol5>=1.5;
  const engulfing=touching.length>0&&(side==="bear"||b.close>=f.low-eps)?classifyEngulfing(bars,i):undefined;
  events.push({engulfing,index:i,flankNumber:f.number,side,volume:b.volume,troops:b.volume/battle.baseline,rvol5,rvol20,zoneTouch:touching.length>0,kind:strike?"strike":reclaim?"counterattack":"troop"});
 }
 return events;
}

export function findDefenseBreach(bars:readonly CleanBar[],price:number,start:number,end:number,wick:boolean):number|undefined{
 for(let i=start;i<=Math.min(end,bars.length-1);i++){const b=bars[i];if(!b||b.volume<=0)continue;if(wick?b.low<=price+1e-9:b.close<price-1e-9)return i;}
 return undefined;
}
function attachDefensiveBoundaries(bars:readonly CleanBar[],battle:FlankBattle,last:number):void{
 const stop=Math.min(last,battle.endIndex??last);
 for(const f of battle.flanks){
  if(f.firstTouchIndex===undefined)continue;
  const touch=f.firstTouchIndex,history=bars.slice(0,touch),originTime=Number(bars[f.sweepIndex].time);
  const zones=detectBattleZones(history).filter(z=>z.price<f.low-1e-9&&z.endTime<originTime&&history.some(b=>Number(b.time)>z.endTime&&b.close>z.price&&b.volume>0)).sort((a,b)=>b.price-a.price||b.endTime-a.endTime);
  const z=zones[0];if(!z)continue;
  const next=battle.flanks.filter(x=>x.number>f.number&&x.firstTouchIndex!==undefined&&x.firstTouchIndex!>touch).sort((a,b)=>a.firstTouchIndex!-b.firstTouchIndex!)[0];
  const end=Math.min(stop,next?next.firstTouchIndex!-1:stop);
  f.previousBattleZone={price:z.price,sourceTime:z.startTime,knownIndex:touch,breachIndex:findDefenseBreach(bars,z.price,touch,end,true)};
 }
}

export function detectStrikeResponses(bars:readonly CleanBar[],battle:FlankBattle,last:number):StrikeResponse[]{
 const result:StrikeResponse[]=[],eps=1e-9,stop=Math.min(last,battle.endIndex??last),events=new Map(battle.events.map(e=>[e.index,e]));
 for(const strike of battle.events){
  if(strike.kind!=="strike"||strike.side!=="bull"||strike.index>stop)continue;
  const f=battle.flanks.find(x=>x.number===strike.flankNumber);if(!f)continue;
  const source=bars[strike.index],r:StrikeResponse={strikeIndex:strike.index,flankNumber:f.number,nuclear:strike.rvol5>=4,status:"pending",maxBearRvol:0};
  const failed=(i:number)=>bars[i].close<f.low-eps||(f.status==="lost"&&f.resolvedIndex!==undefined&&f.resolvedIndex<=i)||(f.previousBattleZone!==undefined&&bars[i].low<=f.previousBattleZone.price+eps)||(f.previousBattleZone?.breachIndex!==undefined&&f.previousBattleZone.breachIndex<=i);
  if(failed(strike.index)){r.status="invalidated";r.decisionIndex=strike.index;result.push(r);continue;}
  let seen=0,priceFailed=false;
  for(let i=strike.index+1;i<=stop;i++){
   const b=bars[i];if(!b||b.volume<=0)continue;seen++;
   const prior:CleanBar[]=[];for(let j=i-1;j>=0&&prior.length<5;j--)if(bars[j].volume>0)prior.push(bars[j]);
   const avg=prior.reduce((s,x)=>s+x.volume,0)/Math.max(1,prior.length),rv=avg>0?b.volume/avg:0;
   const event=events.get(i),bear=b.close<b.open,counter=bear&&event?.kind==="strike";
   if(r.status==="pending"){
    if(bear)r.maxBearRvol=Math.max(r.maxBearRvol,rv);
    if(b.close<source.low-eps)priceFailed=true;
    if(failed(i)){r.status="invalidated";r.decisionIndex=i;break;}
    if(counter){r.status="counter-strike";r.decisionIndex=i;break;}
    if(seen>=2){r.status=r.maxBearRvol>=1.2?"strong":priceFailed?"invalidated":"weak";r.decisionIndex=i;if(r.status!=="weak")break;}
   }
   if(r.status==="weak"){
    if(failed(i)||b.close<source.low-eps||counter||(bear&&rv>=1.2)||(event?.side==="bull"&&event.kind==="strike"&&event.flankNumber===f.number)){r.cancelIndex=i;break;}
    if(b.close>Math.max(source.high,f.high)+eps){r.confirmationIndex=i;break;}
    if(seen>=7){r.cancelIndex=i;break;}
   }
  }
  result.push(r);
 }
 return result;
}

export function trackFlankTerritory(bars:readonly CleanBar[],battle:FlankBattle,flagBars:readonly CleanBar[],flagSnapshot:ReturnType<typeof buildCanonicalStructureSnapshot>,last:number,fullSnapshot?:ReturnType<typeof buildCanonicalStructureSnapshot>,liquidityProvider:typeof buildChartLiquidityBlocks=buildChartLiquidityBlocks):FlankTerritory[]{
 const result:FlankTerritory[]=[],eps=1e-9,original=liquidityProvider(flagBars,flagSnapshot);
 for(const f of battle.flanks){
  if(f.firstTouchIndex===undefined)continue;
  const touch=f.firstTouchIndex,history=bars.slice(0,touch);if(history.length<2)continue;
  const tail=history[history.length-1],interval=Math.max(1,Number(tail.time)-Number(history[history.length-2].time));
  const prefix=[...history,{...tail,time:(Number(tail.time)+interval) as CleanBar["time"],open:tail.close,high:tail.close,low:tail.close,volume:0}];
  const snapshot=fullSnapshot?sliceCanonicalStructureSnapshot(prefix,fullSnapshot):buildCanonicalStructureSnapshot(prefix),knownBlocks=liquidityProvider(prefix,snapshot),levels:TerritoryLevel[]=[];
  const add=(level:TerritoryLevel)=>{if(!levels.some(x=>x.kind===level.kind&&Math.abs(x.low-level.low)<eps&&Math.abs(x.high-level.high)<eps))levels.push(level);};
  for(const z of original){if(z.side!=="sell-side"||z.legRole!=="continuation"||z.zoneLow===undefined||z.zoneHigh===undefined||z.zoneLow<=Math.max(f.high,bars[touch].close)+eps||z.zoneHigh>battle.wickPrice||Math.max(z.confirmationIndex,z.structureConfirmationIndex??z.confirmationIndex)>battle.confirmationIndex||(z.zoneEndIndex!=null&&z.zoneEndIndex<=battle.confirmationIndex))continue;add({kind:"blue",low:z.zoneLow,high:z.zoneHigh,sourceTime:Number(bars[z.sweepIndex].time),events:[]});}
  for(const z of knownBlocks){if(z.side!=="buy-side"||z.zoneLow===undefined||z.zoneHigh===undefined||z.zoneLow<=Math.max(f.high,bars[touch].close)+eps||z.zoneLow>battle.wickPrice||Math.max(z.confirmationIndex,z.structureConfirmationIndex??z.confirmationIndex)>snapshot.asOfIndex||(z.zoneEndIndex!=null&&z.zoneEndIndex<=snapshot.asOfIndex))continue;add({kind:z.legRole==="continuation"?"yellow":"red",low:z.zoneLow,high:z.zoneHigh,sourceTime:Number(bars[z.sweepIndex].time),events:[]});}
  for(const z of detectBattleZones(history)){if(z.price<=Math.max(f.high,bars[touch].close)+eps||z.price>battle.wickPrice||z.endTime>=Number(bars[touch].time))continue;add({kind:"battle-zone",low:z.price,high:z.price,sourceTime:z.startTime,events:[]});}
  levels.sort((a,b)=>a.low-b.low||a.high-b.high);
  const failure=Math.min(f.status==="lost"?(f.resolvedIndex??Infinity):Infinity,f.previousBattleZone?.breachIndex??Infinity),stop=Math.min(last,battle.endIndex??last,failure);
  for(const level of levels){let captured=false,reached=false;for(let i=touch+1;i<=stop;i++){const b=bars[i];if(!b||b.volume<=0)continue;if(level.kind==="blue"){if(captured&&b.close<level.low-eps){captured=false;level.events.push({index:i,kind:"lost"});}else if(i<failure&&!captured&&b.close>level.high+eps){captured=true;level.events.push({index:i,kind:"recaptured"});}}else if(i<failure&&!reached&&b.high>=level.low-eps){reached=true;level.events.push({index:i,kind:"reached"});}}}
  const territory:FlankTerritory={flankNumber:f.number,knownIndex:touch,levels,objectives:[]};
  for(const response of battle.responses){const i=response.confirmationIndex;if(response.flankNumber!==f.number||i===undefined||i>=failure||i>stop)continue;const target=levels.find(l=>l.kind!=="blue"&&l.low>bars[i].close+eps);if(!target)continue;let reachedIndex:number|undefined;for(let j=i+1;j<=stop&&j<failure;j++){if(bars[j].volume>0&&bars[j].high>=target.low-eps){reachedIndex=j;break;}}territory.objectives.push({confirmationIndex:i,target,reachedIndex});}
  result.push(territory);
 }
 return result;
}

export function getBattlefieldDecision(battle:FlankBattle,i:number):BattlefieldDecision{
 const d:BattlefieldDecision={index:i,state:"standby",alamoLost:false,recaptured:0};
 if(i<battle.confirmationIndex)return d;
 d.nextAlamoPrice=getAlamoObjective(battle,i)?.price;
 const f=battle.flanks.filter(x=>x.firstTouchIndex!==undefined&&x.firstTouchIndex<=i).sort((a,b)=>b.firstTouchIndex!-a.firstTouchIndex!||a.number-b.number)[0];
 if(battle.endIndex!==undefined&&battle.endIndex<=i){d.state="battle-ended";return d;}
 if(!f)return d;
 d.flankNumber=f.number;d.state="defending";
 d.flankAlamoPrice=f.alamo?.price;
 d.alamoLost=f.alamo?.breachIndex!==undefined&&f.alamo.breachIndex<=i;
 const territory=battle.territory.find(t=>t.flankNumber===f.number);
 d.recaptured=territory?.levels.filter(l=>l.kind==="blue"&&l.events.filter(e=>e.index<=i).slice(-1)[0]?.kind==="recaptured").length??0;
 if(f.previousBattleZone?.breachIndex!==undefined&&f.previousBattleZone.breachIndex<=i){d.state="retreat";return d;}
 if(f.status==="lost"&&f.resolvedIndex!==undefined&&f.resolvedIndex<=i){d.state="flank-lost";return d;}
 const response=battle.responses.filter(r=>r.flankNumber===f.number&&r.strikeIndex<=i).sort((a,b)=>b.strikeIndex-a.strikeIndex)[0];
 if(!response)return d;
 d.strikeIndex=response.strikeIndex;
 if(response.decisionIndex===undefined||response.decisionIndex>i){d.state="awaiting-response";return d;}
 if(response.cancelIndex!==undefined&&response.cancelIndex<=i){d.state="countered";return d;}
 if(response.status!=="weak"){d.state="countered";return d;}
 if(response.confirmationIndex===undefined||response.confirmationIndex>i){d.state="weak-response";return d;}
 d.state="counterattack-confirmed";
 const target=territory?.objectives.find(o=>o.confirmationIndex===response.confirmationIndex);
 if(target){d.objectivePrice=target.target.low;if(target.reachedIndex!==undefined&&target.reachedIndex<=i)d.state="objective-reached";}
 return d;
}
export function buildBattlefieldDecisions(bars:readonly CleanBar[],battle:FlankBattle,last:number):BattlefieldDecision[]{
 const result:BattlefieldDecision[]=[];let previous="";
 for(let i=battle.confirmationIndex;i<=Math.min(last,battle.endIndex??last);i++){
  if(!bars[i]||bars[i].volume<=0)continue;
  const decision=getBattlefieldDecision(battle,i),key=JSON.stringify({...decision,index:undefined});
  if(key!==previous){result.push(decision);previous=key;}
 }
 return result;
}

export interface BattlefieldTrade {signalIndex:number;status:"skipped"|"open"|"closed";reason:string;stop:number;target:number;entryIndex?:number;entryPrice?:number;exitIndex?:number;exitPrice?:number;grossPerShare?:number;rMultiple?:number;}
export function simulateBattlefieldBracket(bars:readonly CleanBar[],signalIndex:number,last:number,stop:number,target:number,alamo?:DefenseBoundary,entryZone?:{low:number;high:number;previousBattleZone?:DefenseBoundary},reclaimPrice?:number,allowReclaimRetest=false):BattlefieldTrade{
 const t:BattlefieldTrade={signalIndex,status:"skipped",reason:"no-next-candle",stop,target};
 const end=Math.min(last,bars.length-1);let i=signalIndex+1;
 while(i<=end&&bars[i].volume<=0)i++;
 if(i>end)return t;
 const entry=bars[i].open;
 if(!Number.isFinite(entry)||!(stop<entry&&entry<target)){t.reason="entry-outside-plan";return t;}
 if(entryZone&&(entry<entryZone.low||entry>entryZone.high)){t.reason="outside-flank";return t;}
 if(!allowReclaimRetest&&reclaimPrice!==undefined&&entry<=reclaimPrice){t.reason="reclaim-not-held";return t;}
 t.status="open";t.reason="end-of-data";t.entryIndex=i;t.entryPrice=entry;
 const close=(j:number,price:number,reason:string)=>{t.status="closed";t.reason=reason;t.exitIndex=j;t.exitPrice=price;t.grossPerShare=price-entry;t.rMultiple=(price-entry)/(entry-stop);return t;};
 const retreat=entryZone?.previousBattleZone?.price;
 const emergency=retreat!==undefined&&retreat>=stop;
 const protective=emergency?retreat!:stop;
 let structuralExit:string|undefined;
 for(let j=i;j<=end;j++){const b=bars[j];if(!b||b.volume<=0)continue;
  if(structuralExit)return close(j,b.open,structuralExit);
  if(b.open<=protective)return close(j,b.open,emergency?"retreat-gap":"stop-gap");
  if(b.open>=target)return close(j,target,"target");
  if(b.low<=protective)return close(j,protective,emergency?"emergency-retreat":"stop");
  if(b.high>=target)return close(j,target,"target");
  if(alamo&&b.close<alamo.price-1e-9)structuralExit="alamo-lost";
  else if(entryZone&&b.close<entryZone.low-1e-9)structuralExit="flank-lost";
  else if(reclaimPrice!==undefined&&b.close<reclaimPrice-1e-9)structuralExit="battle-zone-lost";
 }
 return t;
}
export function simulateBattlefieldTrades(bars:readonly CleanBar[],battle:FlankBattle,last:number,allowAfterAlamo=false):BattlefieldTrade[]{
 const result:BattlefieldTrade[]=[],seen=new Set<number>();let busyUntil=-1;
 for(const d of battle.decisions){if(d.index>last||d.state!=="counterattack-confirmed"||d.strikeIndex===undefined||seen.has(d.strikeIndex))continue;
  seen.add(d.strikeIndex);const f=battle.flanks.find(x=>x.number===d.flankNumber);if(!f)continue;
  const stop=f.low,target=d.objectivePrice??0;
  const skip=(reason:string)=>result.push({signalIndex:d.index,status:"skipped",reason,stop,target});
  if(!allowAfterAlamo&&(!f.alamo||(f.alamo.breachIndex!==undefined&&f.alamo.breachIndex<=d.index))){skip("alamo-unavailable-or-lost");continue;}
  if(d.index<=busyUntil){skip("position-already-open");continue;}
  if(!Number.isFinite(target)||target<=bars[d.index].close||stop>=bars[d.index].close){skip("invalid-bracket");continue;}
  if(bars[d.index].close<f.low||bars[d.index].close>f.high){skip("confirmation-outside-flank");continue;}
  const trade=simulateBattlefieldBracket(bars,d.index,last,stop,target,allowAfterAlamo?undefined:f.alamo,f);result.push(trade);
  if(trade.status==="closed")busyUntil=trade.exitIndex!;else if(trade.status==="open")busyUntil=last;
 }
 return result;
}

export function classifyEngulfing(bars:readonly CleanBar[],i:number):EngulfingSignal|undefined{
 const b=bars[i],eps=1e-9;if(!b||b.volume<=0||b.close===b.open||b.high<=b.low)return;
 const bull=b.close>b.open,range=b.high-b.low,body=Math.abs(b.close-b.open)/range,position=bull?(b.close-b.low)/range:(b.high-b.close)/range;
 const wick=bull?(Math.min(b.open,b.close)-b.low)/range:(b.high-Math.max(b.open,b.close))/range;
 const displacement=body>=0.55&&position>=0.70,rejection=body>=0.12&&wick>=0.35&&position>=0.60;
 if(!displacement&&!rejection)return;
 const low=Math.min(b.open,b.close),high=Math.max(b.open,b.close);let count=0;
 for(let j=i-1;j>=0&&count<3;j--){const p=bars[j];if(p.volume<=0)continue;if(bull?p.close>=p.open:p.close<=p.open)break;const pl=Math.min(p.open,p.close),ph=Math.max(p.open,p.close);if(low>pl+eps||high<ph-eps||!(low<pl-eps||high>ph+eps))break;count++;}
 if(count===0)return;
 return {type:displacement?"displacement":"rejection",count};
}

export function getFlankBattleLine(bars:readonly CleanBar[],f:FlankDefense,i:number):number|undefined{
 const touch=f.firstTouchIndex;if(touch===undefined||!bars[touch]||!bars[i])return;
 return detectBattleZones(bars.slice(0,i+1)).filter(z=>z.price>f.low&&z.price<f.high&&z.startTime>=Number(bars[touch].time)&&z.endTime<=Number(bars[i].time)).sort((a,b)=>b.endTime-a.endTime||b.score-a.score)[0]?.price;
}
export function getFirstRedObjective(bars:readonly CleanBar[],i:number,fullSnapshot?:ReturnType<typeof buildCanonicalStructureSnapshot>,liquidityProvider:typeof buildChartLiquidityBlocks=buildChartLiquidityBlocks):number|undefined{
 const prefix=bars.slice(0,i+1),b=prefix[prefix.length-1];if(!b||prefix.length<2)return;
 const interval=Math.max(1,Number(b.time)-Number(prefix[prefix.length-2].time));prefix.push({...b,time:(Number(b.time)+interval) as CleanBar["time"],open:b.close,high:b.close,low:b.close,volume:0});
 const snapshot=fullSnapshot?sliceCanonicalStructureSnapshot(prefix,fullSnapshot):buildCanonicalStructureSnapshot(prefix);
 return liquidityProvider(prefix,snapshot).filter(z=>z.side==="buy-side"&&z.legRole==="origin"&&z.zoneLow!==undefined&&z.zoneLow>b.close&&Math.max(z.confirmationIndex,z.structureConfirmationIndex??z.confirmationIndex)<=i&&(z.zoneEndIndex==null||z.zoneEndIndex>i)).sort((a,b)=>a.zoneLow!-b.zoneLow!)[0]?.zoneLow;
}
export function trackFlankSweepReclaims(bars:readonly CleanBar[],battle:FlankBattle,last:number,lineAt=getFlankBattleLine,targetAt=getFirstRedObjective):FlankSweepReclaim[]{
 const result:FlankSweepReclaim[]=[],eps=1e-9;
 for(const f of battle.flanks){if(f.firstTouchIndex===undefined)continue;let active:FlankSweepReclaim|undefined,previousSweep:number|undefined;
 const stop=Math.min(last,battle.endIndex??last);
 for(let i=f.firstTouchIndex;i<=stop;i++){const b=bars[i];if(!b||b.volume<=0)continue;
 const failed=(f.status==="lost"&&f.resolvedIndex!==undefined&&f.resolvedIndex<=i)||(f.previousBattleZone?.breachIndex!==undefined&&f.previousBattleZone.breachIndex<=i)||b.close<f.low-eps;
 if(failed){if(active){active.status="dead";active.endIndex=i;}break;}
 if(active){
  if(active.status==="confirmed"){
   if(b.low<=active.sweepLow+eps||b.close<active.battlePrice!-eps){active.status="dead";active.endIndex=i;active=undefined;}
   else if(active.target!==undefined&&b.high>=active.target){active.status="target-reached";active.endIndex=i;active=undefined;}
   continue;
  }
  if(b.low<=active.sweepLow+eps){active.status="dead";active.endIndex=i;active=undefined;}
  else{
   if(active.battlePrice===undefined){const line=lineAt(bars,f,i);if(line!==undefined){active.battlePrice=line;active.battleKnownIndex=i;}}
   if(active.battlePrice!==undefined&&b.close>active.battlePrice+eps){
    if(b.close>f.high+eps){active.status="outside-flank";active.endIndex=i;active=undefined;continue;}
    active.confirmationIndex=i;previousSweep=active.sweepLow;active.target=targetAt(bars,i);
    if(active.target===undefined||active.target<=b.close){active.status="no-red-target";active.endIndex=i;active=undefined;continue;}
    active.status="confirmed";
   }
   continue;
  }
 }
 if(b.close<f.low-eps||b.close>f.high+eps||b.high<=b.low)continue;
 const wick=Math.min(b.open,b.close)-b.low,range=b.high-b.low;if(wick/range<0.35||wick<Math.abs(b.close-b.open))continue;
 let j=i-1;while(j>=0&&bars[j].volume<=0)j--;if(j<0)continue;
 const sweep=previousSweep===undefined?b.low<f.low-eps&&b.low<bars[j].low-eps:b.low>previousSweep+eps&&b.low<bars[j].low-eps;
 if(!sweep)continue;
 const line=lineAt(bars,f,i);active={flankNumber:f.number,sweepIndex:i,sweepLow:b.low,battlePrice:line,battleKnownIndex:line===undefined?undefined:i,status:"waiting"};result.push(active);
 }
 }
 return result;
}
export function simulateFlankSweepTrades(bars:readonly CleanBar[],battle:FlankBattle,last:number,allowAfterAlamo=false,allowReclaimRetest=false):BattlefieldTrade[]{
 const trades:BattlefieldTrade[]= [];let busy=-1;
 for(const s of [...battle.sweepReclaims].sort((a,b)=>(a.confirmationIndex??Infinity)-(b.confirmationIndex??Infinity))){const i=s.confirmationIndex;if(i===undefined||i>last||s.target===undefined)continue;const f=battle.flanks.find(x=>x.number===s.flankNumber);if(!f)continue;
 if(!allowAfterAlamo&&(!f.alamo||f.alamo.breachIndex!==undefined&&f.alamo.breachIndex<=i)){trades.push({signalIndex:i,status:"skipped",reason:"alamo-unavailable-or-lost",stop:s.sweepLow,target:s.target});continue;}
 if(i<=busy)continue;const t=simulateBattlefieldBracket(bars,i,last,s.sweepLow,s.target,allowAfterAlamo?undefined:f.alamo,f,s.battlePrice,allowReclaimRetest);trades.push(t);if(t.status==="closed")busy=t.exitIndex!;else if(t.status==="open")busy=last;
 }return trades;
}

export function buildAlamoChain(bars:readonly CleanBar[],battle:Pick<FlankBattle,"flagIndex"|"confirmationIndex"|"endIndex"|"wickPrice">,points:readonly {label:string;layer:string;side:string;index:number;confirmationIndex:number;wickPrice:number}[],last:number):DefenseBoundary[]{
 const known=battle.confirmationIndex,stop=Math.min(last,battle.endIndex??last),eps=1e-9;
 if(known>stop)return [];
 const eligible=points.filter(p=>p.side==="low"&&p.index<battle.flagIndex&&p.confirmationIndex<=known&&p.wickPrice<battle.wickPrice&&bars[p.index]);
 const major=eligible.filter(p=>p.layer==="major"&&["TL","mHL","mLL","mL"].includes(p.label));
 const selected=major;
 const chain:DefenseBoundary[]=[];
 for(const p of selected.sort((a,b)=>b.wickPrice-a.wickPrice||b.index-a.index)){
  if(chain.some(a=>Math.abs(a.price-p.wickPrice)<=eps))continue;
  if(bars.slice(p.index+1,battle.flagIndex).some(b=>b.volume>0&&b.close<p.wickPrice-eps))continue;
  let breachIndex:number|undefined;
  for(let i=battle.flagIndex;i<=stop;i++){const b=bars[i];if(b&&b.volume>0&&b.close<p.wickPrice-eps){breachIndex=Math.max(i,known);break;}}
  chain.push({price:p.wickPrice,sourceTime:Number(bars[p.index].time),knownIndex:known,breachIndex});
 }
 return chain;
}
export function getAlamoObjective(battle:Pick<FlankBattle,"alamos"|"endIndex">,i:number):DefenseBoundary|undefined{
 if(battle.endIndex!==undefined&&i>=battle.endIndex)return;
 return battle.alamos.find(a=>a.knownIndex<=i&&(a.breachIndex===undefined||a.breachIndex>i));
}

export function assignFlankAlamo(battle:Pick<FlankBattle,"alamos"|"confirmationIndex">,f:Pick<FlankDefense,"low">):DefenseBoundary|undefined{
 const i=battle.confirmationIndex;
 return battle.alamos.filter(a=>a.price<=f.low+1e-9&&a.knownIndex<=i&&(a.breachIndex===undefined||a.breachIndex>i)).sort((a,b)=>b.price-a.price)[0];
}
