import { bodyBattles } from "./BodyBattle";
import { demandBattle } from "./DemandBattle";
import { equalLiquidity } from "./EqualLiquidity";
import { activeSellerZones, trackSellerZones, protectedLegHighBoxes, swingHighs } from "./InternalProtectedHigh";
import { sellerBaseHistory } from "./OriginalProtectedLow";
import { bosZones, nearestBands, zoneReaction } from "./BosZones";
import type { CleanBar } from "../ChartTypes";
import type { AutomaticDemandZone } from "../DemandZoneEngine";
import type { buildCanonicalStructureSnapshot } from "../studies/StructureStudy";

type Structure=ReturnType<typeof buildCanonicalStructureSnapshot>;
type Zone=Pick<AutomaticDemandZone,"active"|"top"|"bottom"|"originIndex"|"confirmationIndex"|"previousHigh">;
type Mark={time:number;price:number;label:string;above:boolean;trap?:boolean;induced?:boolean;section?:{from:number;level:number}};
export type TrapSource={tf:string;time:number;structure:string;
  inducedAt:number;wickAt:number;level:number;close:number;low:number};
export type Story=NonNullable<ReturnType<typeof demandStory>>;
export type NamedStory=Story & {symbol:string; tape?:string; headline?:string; csma?:string; observed?:number};
const periods:Record<string,number>={"1m":60,"5m":300,"15m":900,"1h":3600,"30m":1800,"4h":14400,"1d":86400};

// Read only closed candles. Build the overhead map as it stood before
// the first visit, so a later high cannot be backfilled as a target.
export function demandStory(input:CleanBar[], tf:string, snap:Structure, zones:Zone[], observations=bosZones(input,snap)){
  const n=snap.asOfIndex;
  if(n<2 || !periods[tf])return;
  const bars=input.slice(0,n+1);
  const ms=(i:number)=>Number(bars[i].time)*1000;
  const price=bars[n].close;
  const bands=nearestBands(observations,price);
  const supply=bands.supply[0];
  const internalDemand=bands.demand.find(b=>b.internal && zones.some(z=>z.active &&
    z.originIndex===b.originIndex && z.top===b.top && z.bottom===b.bottom));
  const events=snap.breaks.filter(b=>b.index<=n && b.referenceIndex<b.index &&
    !snap.lines.some(l=>l.id===b.id && l.pending) && /(BOS|CHoCH)$/.test(b.label) &&
    (b.side==="high"?bars[b.index].close>b.price:bars[b.index].close<b.price))
    .sort((a,b)=>a.index-b.index);
  const analysisZones=zones;
  const candidates=analysisZones.filter(z=>z.active && z.confirmationIndex<=n && z.top>z.bottom &&
    bars[z.confirmationIndex].high>z.previousHigh).map(z=>{
    const c=z.confirmationIndex;
    let touch=-1, valid=true;
    for(let i=c+1;i<=n;i++){
      if(!valid){valid=bars[i].close>z.top;continue;}
      if(bars[i].close<z.bottom){valid=false;touch=-1;continue;}
      if(touch<0 && bars[i].low<=z.top && bars[i].high>=z.bottom)touch=i;
    }
    if(!valid)return;
    // A distinct second base requires a visit to the earlier zone and
    // a higher wick above the first push.
    const parent=analysisZones.filter(a=>a.confirmationIndex<z.originIndex && a.top<z.top)
      .sort((a,b)=>b.confirmationIndex-a.confirmationIndex).find(a=>{
        let peak=bars[a.confirmationIndex].high, visited=false;
        for(let i=a.confirmationIndex+1;i<c;i++){
          if(bars[i].close<a.bottom)return false;
          if(bars[i].low<=a.top && bars[i].high>=a.bottom)visited=true;
          if(!visited)peak=Math.max(peak,bars[i].high);
        }
        return visited && bars[c].high>peak;
      });
    const distance=Math.max(0,price/z.top-1);
    const rank=c===n?12:touch===n?11:touch<0?(distance<=.10?8:parent?5:2):
      n-touch<=12?4:0;
    return {z,c,touch,parent,distance,rank};
  }).filter(v=>v!==undefined).sort((a,b)=>b.rank-a.rank||b.c-a.c);
  const choice=candidates[0];
  if(!choice)return;
  const {z,c,touch,parent,distance}=choice;
  const cutoff=touch<0?n:touch-1;
  const native=bars.slice(0,cutoff+1).map((b,i)=>({...b,time:ms(i)}));
  if(!native.length)return;
  const tail=native[native.length-1];
  native.push({...tail,time:tail.time+periods[tf]*1000});
  const bases=sellerBaseHistory(native,tf);
  const swings=swingHighs(bars,snap.confirmedPoints,cutoff,events);
  const raw=protectedLegHighBoxes(native,tf,bases,true,swings,undefined,[],true);
  const highs=activeSellerZones(trackSellerZones(native,tf,raw))
    .filter(h=>h.p2>Math.max(z.top,tail.close))
    .sort((a,b)=>a.p2-b.p2);
  const targets=highs.filter((h,i)=>!i||h.p2!==highs[i-1].p2).slice(0,2).map(h=>{
    const hit=bars.findIndex((b,i)=>i>cutoff && b.high>h.p2);
    return {low:h.p,high:h.p2,origin:h.origin,hit:hit<0?null:ms(hit)};
  });
  const equal=equalLiquidity(native.slice(0,-1)).filter(p=>p.high&&!p.taken&&p.first>=ms(c)&&p.level>z.top)
    .sort((a,b)=>a.level-b.level).slice(0,3).map(p=>({
      level:p.level, time:p.last, inside:highs.some(h=>p.level>=h.p&&p.level<=h.p2),
      swept:bars.some((b,i)=>i>cutoff&&b.high>p.level)
    }));
  const marks:Mark[]=[];
  const fullNative=bars.map((b,i)=>({...b,time:ms(i)}));
  fullNative.push({...fullNative[n],time:ms(n)+periods[tf]*1000});
  const sellerHistory=trackSellerZones(fullNative,tf,protectedLegHighBoxes(fullNative,tf,sellerBaseHistory(fullNative,tf),true,swingHighs(bars,snap.confirmedPoints,n,events),undefined,[],true));
  for(const h of sellerHistory){
    if(h.tapAt===undefined || h.tapAt<ms(c))continue;
    marks.push({time:h.tapAt,price:h.p2,label:tf+" Sellers induced",above:true});
    const trapped=bars.findIndex((b,i)=>ms(i)>h.tapAt! && b.close>h.p2);
    if(trapped>=0)marks.push({time:ms(trapped),price:bars[trapped].high,label:tf+" Seller trap",above:true});
  }
  for(const p of equal)if(!p.swept)marks.push({time:p.time,price:p.level,label:"Equal highs",above:true});
  function mark(i:number,label:string,above:boolean){
    marks.push({time:ms(i),price:above?bars[i].high:bars[i].low,label,above});
  }
  if(parent)mark(parent.originIndex,"First demand",false);
  mark(z.originIndex,parent?"Second demand":"Demand base",false);
  // Lock the low known when the upward break closes. Prefer the last
  // confirmed pullback pivot, then the lowest wick of the breakout leg.
  // A continuation high in the prior rally cannot induce the later bounce.
  // Require a break of the latest confirmed lower high in the same layer.
  const up=events.filter(e=>{
    if(e.side!=="high" || e.referenceIndex<0 || e.index<c || e.index>cutoff)return false;
    const high=snap.confirmedPoints.filter(p=>p.side==="high" && p.layer===e.layer &&
      p.index<e.index && p.confirmationIndex<=e.index).sort((a,b)=>b.index-a.index)[0];
    return high?.label.endsWith("LH") && high.index===e.referenceIndex &&
      bars[e.index].close>bars[high.index].high;
  });
  const setups=up.map(u=>{
    const pivot=snap.confirmedPoints.filter(p=>p.side==="low" && p.layer===u.layer &&
      p.index>u.referenceIndex && p.index<u.index && p.confirmationIndex<=u.index)
      .sort((a,b)=>b.index-a.index)[0];
    let wick=pivot?.index??(u.index===u.referenceIndex+1?u.referenceIndex:u.referenceIndex+1);
    for(let j=wick+1;j<=u.index;j++)if(bars[j].low<=bars[wick].low)wick=j;
    const level=bars[wick].low;
    let hit=-1;
    for(let j=u.index+1;j<=n;j++)if(bars[j].close<level){hit=j;break;}
    return {u,wick,level,hit};
  });
  const setup=setups.filter(s=>s.hit>=0).sort((a,b)=>a.hit-b.hit||b.u.index-a.u.index)[0]??setups.at(-1);
  const induced=setup?.u;
  const down=setup && setup.hit>=0?{index:setup.hit,
    label:events.find(e=>e.side==="low" && e.index===setup.hit && e.referenceIndex===setup.wick)?.label??"Wick break"}:undefined;
  const induction=setup?{tf,time:ms(setup.u.index),wickAt:ms(setup.wick),level:setup.level}:undefined;
  if(induced?.index!==c)mark(c,"New high",true);
  const bullish=events.find(e=>e.side==="high" && e.index>=c && e.index<=cutoff && e.label.endsWith("BOS"));
  if(!induced && bullish && bullish.index!==c)mark(bullish.index,"Bullish BOS",true);
  if(induced){
    marks.push({time:ms(induced.index),price:bars[induced.index].high,
      label:tf+" "+induced.label+" ↑ · Buyers induced",above:true,induced:true});
  }
  const trap:TrapSource|undefined=down && induced && setup?{
    tf,time:ms(down.index),structure:down.label,inducedAt:ms(induced.index),
    level:setup.level,wickAt:ms(setup.wick),
    close:bars[down.index].close,low:bars[down.index].low
  }:undefined;
  if(trap)marks.push({time:trap.time,price:trap.low,
    label:tf+" "+trap.structure+" ↓ · Buyer trap",above:false,trap:true,section:{from:trap.inducedAt,level:trap.level}});
  // Only call a retest defended if a confirmed lower high existed at
  // the break, then a later bar tested it and closed below the band.
  let defended=-1;
  if(down && highs.length){
    for(const h of highs){
      if(h.formedAt>ms(down.index))continue;
      defended=bars.findIndex((b,i)=>i>down.index && i<=cutoff && ms(i)>=h.tapAt &&
        b.high>=h.p && b.high<=h.p2 && b.close<h.p);
      if(defended>=0){mark(defended,"Seller zone held",true);break;}
    }
  }
  if(touch>=0)mark(touch,"Demand test",false);
  const reaction=touch>=0?events.find(e=>e.side==="high"&&e.index>touch):undefined;
  if(reaction)mark(reaction.index,reaction.label+" ↑",false);
  targets.forEach((t,i)=>{
    marks.push({time:t.origin,price:t.high,label:"T"+(i+1)+" "+t.high,above:true});
    if(t.hit)marks.push({time:t.hit,price:t.high,label:"T"+(i+1)+" swept",above:true});
  });
  const next=targets.find(t=>!t.hit);
  const sweep=targets[0]?.hit;
  const continuation=sweep && next ? reclaimedBase(bars,analysisZones,z.top,sweep,next.high) : undefined;
  if(continuation){
    mark(continuation.failed,"Demand failed",false);
    mark(continuation.reclaim,"Reclaimed",true);
    if(continuation.test>=0)mark(continuation.test,"Reclaim test",false);
  }
  const stage=continuation?(continuation.test<0?"Watch reclaimed demand":continuation.held?"Reclaim held":"Reclaim tested"):touch<0?(distance<=.10?"Near demand":"Wait for demand"):
    targets.length&&!next?"Targets swept":targets[0]?.hit?"First sweep":
    reaction?"Bullish break":"Demand tested";
  const baseline=continuation?(continuation.held?"Monitor the remaining protected high.":"Wait for a separate pullback and a close above the reclaimed band."):touch<0?"Watch for potential buyer inducement and a bounce on a return to demand.":
    stage==="Targets swept"?"Earlier targets consumed. Wait for new structure.":
    stage==="First sweep"?"Watch the pullback. A wick alone does not confirm continuation.":
    reaction?"Check whether the broken level holds on a retest.":"Wait for a bullish close through structure.";
  const demandReaction=zoneReaction(bars,n,z,"demand");
  const lows=equalLiquidity(bars.map((b,i)=>({...b,time:ms(i)})))
    .filter(p=>!p.high && !p.taken && p.level<=price).sort((a,b)=>b.level-a.level);
  const equalLow=lows[0]?.level;
  const lastTest=supply?.reaction.latest;
  const guide=touch===n?"Demand retested. Watch for a buyer response or a close below the zone.":stage==="Targets swept"||continuation?baseline:
    lastTest?.time===ms(n) && lastTest.signal==="Upper wick rejection"?
      "Supply rejected the latest test. Watch whether the next close recovers the zone.":
    lastTest?.time===ms(n) && lastTest.signal==="Strong body into zone"?
      "Strong close into supply. Watch for a close above the wick high or a return below the band.":
    demandReaction.peak!=null && demandReaction.priorPeak!=null && demandReaction.peak<demandReaction.priorPeak?
      "The current rebound is below the previous reaction high. Watch for a reclaim or a deeper test.":
    equalLow!=null && internalDemand && equalLow>=internalDemand.top?
      "Watch for a sweep of equal lows into demand and a close back above the lows.":baseline;
  const battle=demandBattle(bars,z,n);
  const bodyBattle=bodyBattles(bars,n).filter(b=>b.lost===null && b.low<=price)
    .sort((a,b)=>b.low-a.low || b.confirmed-a.confirmed)[0];
  return {tf,equal,supply,internalDemand,bodyBattle,battle,demandReaction,equalLow,continuation,origin:ms(z.originIndex),confirmed:ms(c)+periods[tf]*1000,
    touched:touch<0?null:ms(touch),asOf:ms(n)+periods[tf]*1000,price,stage,guide,top:z.top,bottom:z.bottom,
    second:!!parent,induction,trap,lowerTrap:undefined as TrapSource|undefined,buyerTrap:!!down,defended:defended>=0,targets,marks,
    resolved:stage==="Targets swept",
    watch:continuation!==undefined || (touch<0?distance<=.10||n-c<=2:n-touch<=12 && stage!=="Targets swept"),
    priority:(continuation?12:0)+rankStory(stage,!!parent,!!down,defended>=0,!!next),distance};
}
function rankStory(stage:string,second:boolean,trap:boolean,defended:boolean,target:boolean){
  return (stage==="Near demand"?8:stage==="Wait for demand"?0:4)+
    Number(second)*2+Number(trap)+Number(defended)+Number(target);
}

// Only an already failed overhead band qualifies. Never infer intrabar
// event order from the sweep candle or count a reclaim as its own retest.
export function reclaimedBase(bars:CleanBar[],zones:Zone[],floor:number,sweep:number,target:number){
  const k=bars.findIndex(b=>Number(b.time)*1000===sweep);
  if(k<1)return;
  for(const z of [...zones].sort((a,b)=>b.confirmationIndex-a.confirmationIndex)){
    if(z.top<=floor||z.top>=target||z.confirmationIndex>=k)continue;
    let failed=-1,reclaim=-1,test=-1;
    for(let i=z.confirmationIndex+1;i<bars.length;i++){
      const b=bars[i];
      if(b.close<z.bottom){failed=i;reclaim=test=-1;continue;}
      if(failed<0||failed>=k)continue;
      if(reclaim<0 && b.close>z.top){reclaim=i;continue;}
      if(reclaim>=0 && i>k && b.low<=z.top && b.high>=z.bottom)test=i;
    }
    if(reclaim<0||failed>=k)continue;
    if(reclaim<k && bars[k].close<=z.top)continue;
    return {top:z.top,bottom:z.bottom,failed,reclaim,test,held:test>=0&&bars.at(-1)!.close>z.top};
  }
}


// Use candle open time for the anchor and require both closes before display.
// A lower-timeframe annotation never changes the native signal or ranking.
export function withFiveMinuteTrap(story:Story,parents:CleanBar[],source?:TrapSource):Story{
  if(story.tf!=="15m" || source?.tf!=="5m" || source.time+300000>story.asOf)return story;
  const parent=parents.find(b=>{
    const t=Number(b.time)*1000;
    return t<=source.time && source.time+300000<=t+900000 && t+900000<=story.asOf;
  });
  if(!parent)return story;
  const time=Number(parent.time)*1000;
  const marks=story.marks.slice();
  const match=marks.findIndex(m=>m.trap && m.time===time);
  const origin=parents.find(b=>{
    const t=Number(b.time)*1000;
    return t<=source.inducedAt && source.inducedAt+300000<=t+900000 && t+900000<=story.asOf;
  });
  if(origin){
    const at=Number(origin.time)*1000;
    const i=marks.findIndex(m=>m.induced && m.time===at);
    if(i>=0)marks[i]={...marks[i],label:"15m + 5m · Buyers induced"};
    else marks.push({time:at,price:origin.high,label:"5m Buyers induced",above:true,induced:true});
  }
  const label="5m Buyer trap";
  const section=origin?{from:Number(origin.time)*1000,level:source.level}:undefined;
  if(match>=0 && story.trap){
    marks[match]={...marks[match],section:section??marks[match].section,label:"15m "+story.trap.structure+" ↓ · "+label};
  }else{
    marks.push({time,price:parent.low,label,above:false,trap:true,section});
  }
  return {...story,marks,lowerTrap:source};
}
