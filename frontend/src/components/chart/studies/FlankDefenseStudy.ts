import type {CleanBar} from "../ChartTypes";
import {buildCanonicalStructureSnapshot} from "./StructureStudy";
import {buildChartLiquidityBlocks} from "../analysis/LiquiditySweepEngine";
import {detectBattleFlags} from "./BattleFlagsStudy";
export interface FlankDefense {number:number;sweepIndex:number;low:number;high:number;status:"standby"|"under-attack"|"defended"|"lost";firstTouchIndex?:number;resolvedIndex?:number;bullVolume:number;bearVolume:number;neutralVolume:number;bullTroops:number;bearTroops:number;}
export interface FlankBattle {flagIndex:number;confirmationIndex:number;wickPrice:number;baseline:number;endIndex?:number;flanks:FlankDefense[];}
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
  const battle:FlankBattle={flagIndex:flag.index,confirmationIndex:flag.confirmationIndex,wickPrice:flag.wickPrice,baseline,flanks};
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
  battles.push(battle);
 }
 return battles;
}
