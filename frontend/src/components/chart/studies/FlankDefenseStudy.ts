import {detectBattleZones} from "./BattleZonesStudy";
import type {CleanBar} from "../ChartTypes";
import {buildCanonicalStructureSnapshot} from "./StructureStudy";
import {buildChartLiquidityBlocks} from "../analysis/LiquiditySweepEngine";
import {detectBattleFlags} from "./BattleFlagsStudy";
export interface DefenseBoundary {price:number;sourceTime:number;knownIndex:number;breachIndex?:number;}
export interface FlankDefense {previousBattleZone?:DefenseBoundary;number:number;sweepIndex:number;low:number;high:number;status:"standby"|"under-attack"|"defended"|"lost";firstTouchIndex?:number;resolvedIndex?:number;bullVolume:number;bearVolume:number;neutralVolume:number;bullTroops:number;bearTroops:number;}
export interface FlankEvent {index:number;flankNumber:number;side:"bull"|"bear"|"neutral";volume:number;troops:number;rvol5:number;rvol20:number;zoneTouch:boolean;kind:"troop"|"counterattack"|"strike";}
export interface StrikeResponse {strikeIndex:number;flankNumber:number;nuclear:boolean;status:"pending"|"weak"|"strong"|"counter-strike"|"invalidated";decisionIndex?:number;confirmationIndex?:number;cancelIndex?:number;maxBearRvol:number;}
export interface TerritoryLevel {kind:"blue"|"red"|"yellow"|"battle-zone";low:number;high:number;sourceTime:number;events:{index:number;kind:"recaptured"|"lost"|"reached"}[];}
export interface FlankTerritory {flankNumber:number;knownIndex:number;levels:TerritoryLevel[];objectives:{confirmationIndex:number;target:TerritoryLevel;reachedIndex?:number}[];}
export interface FlankBattle {territory:FlankTerritory[];responses:StrikeResponse[];alamo?:DefenseBoundary;events:FlankEvent[];flagIndex:number;confirmationIndex:number;wickPrice:number;baseline:number;endIndex?:number;flanks:FlankDefense[];}
export function detectFlankDefenses(bars:readonly CleanBar[],snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>):FlankBattle[]{
 const eps=1e-9,last=Math.min(bars.length-2,snapshot.asOfIndex),battles:FlankBattle[]=[];
 const flags=detectBattleFlags(bars,snapshot).filter(f=>f.side==="bear"&&f.confirmationIndex<=last).sort((a,b)=>a.confirmationIndex-b.confirmationIndex);
 for(const flag of flags){
  const previous=battles[battles.length-1];if(previous&&(previous.endIndex===undefined||flag.confirmationIndex<=previous.endIndex))continue;
  const prior=bars.slice(0,flag.index).filter(b=>b.volume>0).slice(-20);if(prior.length<20)continue;
  const baseline=prior.reduce((s,b)=>s+b.volume,0)/prior.length;if(baseline<=0)continue;
  const prefix=bars.slice(0,flag.confirmationIndex+1),tail=prefix[prefix.length-1];
  const interval=Math.max(1,Number(tail.time)-Number(prefix[prefix.length-2].time));
  prefix.push({...tail,time:(Number(tail.time)+interval) as CleanBar["time"],open:tail.close,high:tail.close,low:tail.close,volume:0});
  const ps=buildCanonicalStructureSnapshot(prefix);
  if(!detectBattleFlags(prefix,ps).some(f=>f.side==="bear"&&f.index===flag.index&&f.confirmationIndex<=flag.confirmationIndex))continue;
  const blocks=buildChartLiquidityBlocks(prefix,ps).filter(b=>b.side==="sell-side"&&b.legRole==="origin"&&b.zoneLow!==undefined&&b.zoneHigh!==undefined&&b.zoneHigh<flag.wickPrice&&Math.max(b.confirmationIndex,b.structureConfirmationIndex??b.confirmationIndex)<=flag.confirmationIndex&&(b.zoneEndIndex==null||b.zoneEndIndex>flag.confirmationIndex)).sort((a,b)=>b.zoneHigh!-a.zoneHigh!);
  const flanks:FlankDefense[]=[];
  for(const b of blocks){const low=b.zoneLow!,high=b.zoneHigh!;if(flanks.some(f=>low>=f.low-eps&&high<=f.high+eps))continue;if(bars[flag.confirmationIndex].close<low-eps)continue;flanks.push({number:flanks.length+1,sweepIndex:b.sweepIndex,low,high,status:"standby",bullVolume:0,bearVolume:0,neutralVolume:0,bullTroops:0,bearTroops:0});}
  const battle:FlankBattle={flagIndex:flag.index,confirmationIndex:flag.confirmationIndex,wickPrice:flag.wickPrice,baseline,flanks,events:[],responses:[],territory:[]};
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
  attachDefensiveBoundaries(bars,battle,ps,last);
  battle.responses=detectStrikeResponses(bars,battle,last);
  battle.territory=trackFlankTerritory(bars,battle,prefix,ps,last);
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
  events.push({index:i,flankNumber:f.number,side,volume:b.volume,troops:b.volume/battle.baseline,rvol5,rvol20,zoneTouch:touching.length>0,kind:strike?"strike":reclaim?"counterattack":"troop"});
 }
 return events;
}

export function findDefenseBreach(bars:readonly CleanBar[],price:number,start:number,end:number,wick:boolean):number|undefined{
 for(let i=start;i<=Math.min(end,bars.length-1);i++){const b=bars[i];if(!b||b.volume<=0)continue;if(wick?b.low<=price+1e-9:b.close<price-1e-9)return i;}
 return undefined;
}
function attachDefensiveBoundaries(bars:readonly CleanBar[],battle:FlankBattle,snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>,last:number):void{
 const stop=Math.min(last,battle.endIndex??last),known=battle.confirmationIndex;
 const points=snapshot.confirmedPoints.filter(p=>p.side==="low"&&p.index<battle.flagIndex&&p.confirmationIndex<=known&&p.wickPrice<bars[known].close).sort((a,b)=>b.index-a.index);
 const alamo=points.find(p=>p.layer==="major")??points.find(p=>p.layer==="external")??points.find(p=>p.layer==="internal");
 if(alamo)battle.alamo={price:alamo.wickPrice,sourceTime:Number(bars[alamo.index].time),knownIndex:known,breachIndex:findDefenseBreach(bars,alamo.wickPrice,known+1,stop,false)};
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

export function trackFlankTerritory(bars:readonly CleanBar[],battle:FlankBattle,flagBars:readonly CleanBar[],flagSnapshot:ReturnType<typeof buildCanonicalStructureSnapshot>,last:number):FlankTerritory[]{
 const result:FlankTerritory[]=[],eps=1e-9,original=buildChartLiquidityBlocks(flagBars,flagSnapshot);
 for(const f of battle.flanks){
  if(f.firstTouchIndex===undefined)continue;
  const touch=f.firstTouchIndex,history=bars.slice(0,touch);if(history.length<2)continue;
  const tail=history[history.length-1],interval=Math.max(1,Number(tail.time)-Number(history[history.length-2].time));
  const prefix=[...history,{...tail,time:(Number(tail.time)+interval) as CleanBar["time"],open:tail.close,high:tail.close,low:tail.close,volume:0}];
  const snapshot=buildCanonicalStructureSnapshot(prefix),knownBlocks=buildChartLiquidityBlocks(prefix,snapshot),levels:TerritoryLevel[]=[];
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
