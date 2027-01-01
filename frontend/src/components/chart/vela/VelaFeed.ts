import type { ReversalFlow, ReversalBar } from "./ReversalProjectionStudy";
import type { CleanBar } from "../ChartTypes";
import type { ExternalLiquidityLevel } from "../analysis/LiquiditySweepEngine";
import type { HistoricalRange } from "../studies/HistoricalRangeStudy";
import type { HistoricalBattleZone } from "../studies/BattleZonesStudy";
import type { Vwap3ChartSetupOverlay } from "../ChartEngine";
export type VelaHistoricalTF="D"|"4H"|"1H";
export type VelaStudyContext={majorSweep15?:ReturnType<typeof import("./MajorSweepLow").majorSweepLows>;demandStartMs?:number|null;adaptiveMirrorPrefix?:CleanBar[];reversalFlow?:ReversalFlow;reversalBars?:ReversalBar[];historicalSourceBars?:Partial<Record<VelaHistoricalTF,CleanBar[]>>;historicalAsOf?:number;levels?:ExternalLiquidityLevel[];historicalRanges?:HistoricalRange[];historicalBattleZones?:HistoricalBattleZone[];vwap3?:Vwap3ChartSetupOverlay|null};
export type VelaBar = { time:number; open:number; high:number; low:number; close:number; volume:number };
const keyOf = (symbol:string, timeframe:string) => `${symbol.toUpperCase()}|${timeframe.toLowerCase()}`;
export const toVelaBar = (bar:CleanBar):VelaBar => ({...bar,time:Number(bar.time)*1000});
const valid = (bar:VelaBar) => [bar.time,bar.open,bar.high,bar.low,bar.close,bar.volume].every(Number.isFinite) && bar.low>0 && bar.high>=bar.low;
const dailySessionClock=new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",hourCycle:"h23"});
function dailySessionTickAllowed(timeframe:string,barTime:number,now:number=Date.now()):boolean{
  if(!["1d","day","daily","d"].includes(timeframe.toLowerCase())) return true;
  const part=(ms:number)=>Object.fromEntries(dailySessionClock.formatToParts(new Date(ms)).map(p=>[p.type,p.value]));
  const current=part(now);
  const bar=part(barTime);
  const hour=Number(current.hour);
  return hour>=4&&hour<20&&current.year===bar.year&&current.month===bar.month&&current.day===bar.day;
}
// One market-data source: the existing Adaline history and websocket. No second broker subscription.
export class VelaFeed {
  private key = "";
  private bars:VelaBar[] = [];
  private studyContext:VelaStudyContext={};
  private contextVersion=0;
  private listeners = new Set<(key:string, kind:"history"|"bar"|"context", bar?:VelaBar)=>void>();
  reset(symbol:string,timeframe:string) { this.key=keyOf(symbol,timeframe); this.bars=[]; this.studyContext={}; this.contextVersion++; }
  history(symbol:string,timeframe:string,bars:readonly CleanBar[]) {
    if (this.key!==keyOf(symbol,timeframe)) return;
    const ordered=[...new Map(bars.map(toVelaBar).filter(valid).map(b=>[b.time,b])).values()].sort((a,b)=>a.time-b.time);
    const previous=this.bars;
    this.bars=ordered.slice(-1500);
    // Keep older already-loaded 1m history for AAM only; chart cap is unchanged.
    if(["1m","1min"].includes(timeframe.toLowerCase())){
      const boundary=ordered[Math.max(0,ordered.length-1000)]?.time??0;
      const prefix=ordered.filter(b=>b.time<boundary).map(b=>({...b,time:(b.time/1000) as CleanBar["time"]}));
      const older=(this.studyContext.adaptiveMirrorPrefix??[]).filter(b=>Number(b.time)*1000<boundary);
      this.studyContext={...this.studyContext,adaptiveMirrorPrefix:[...new Map([...older,...prefix].map(b=>[Number(b.time),b])).values()].sort((a,b)=>Number(a.time)-Number(b.time)).slice(-4000)};
      this.contextVersion++;
    }
    // A refresh with the same timeline, plus a changed forming candle or
    // a few new bars, is a stream update, not a new chart. Full replacements
    // and historical corrections still take the existing history path.
    const next=this.bars,oldTail=previous.at(-1)?.time;
    if(previous.length&&next.length&&oldTail!==undefined&&next[0].time>=previous[0].time&&next.at(-1)!.time>=oldTail){
      const oldOverlap=previous.filter(b=>b.time>=next[0].time);
      const newOverlap=next.filter(b=>b.time<=oldTail);
      const sameTimeline=oldOverlap.length===newOverlap.length&&oldOverlap.length>0&&oldOverlap.every((b,i)=>b.time===newOverlap[i].time);
      if(sameTimeline){
        const oldByTime=new Map(previous.map(b=>[b.time,b]));
        const changed=next.filter(b=>{const old=oldByTime.get(b.time);return !old||old.open!==b.open||old.high!==b.high||old.low!==b.low||old.close!==b.close||old.volume!==b.volume;});
        if(changed.length<=20&&changed.every(b=>b.time>=oldTail)){
          for(const bar of changed)this.emit("bar",bar);
          if(!changed.length)this.emit("context");
          return;
        }
      }
    }
    this.emit("history");
  }
  tick(symbol:string,timeframe:string,bar:CleanBar) {
    if(this.key!==keyOf(symbol,timeframe)||!this.bars.length)return;
    let next=toVelaBar(bar); if(!valid(next))return;
    // An overnight quote/bar must never mutate or create a daytime daily candle.
    if(!dailySessionTickAllowed(timeframe,next.time))return;
    const last=this.bars.at(-1)!;
    if(next.time<last.time)return;
    if(next.time===last.time){next={...next,open:last.open,high:Math.max(last.high,next.high,next.open,next.close),low:Math.min(last.low,next.low,next.open,next.close),volume:Math.max(last.volume,next.volume)};this.bars[this.bars.length-1]=next;}
    else {this.bars.push(next);if(this.bars.length>1500)this.bars.shift();
      if(["1m","1min"].includes(timeframe.toLowerCase())&&this.bars.length>1000){
        const b=this.bars[this.bars.length-1001],prefix=this.studyContext.adaptiveMirrorPrefix??[];
        if(!prefix.length||Number(prefix[prefix.length-1].time)<b.time/1000){
          this.studyContext={...this.studyContext,adaptiveMirrorPrefix:[...prefix,{...b,time:(b.time/1000) as CleanBar["time"]}].slice(-4000)};this.contextVersion++;
        }
      }
    }
    this.emit("bar",next);
  }
  updateContext(symbol:string,timeframe:string,patch:VelaStudyContext){if(this.key!==keyOf(symbol,timeframe))return;const next={...this.studyContext,...patch};if(JSON.stringify(next)===JSON.stringify(this.studyContext))return;this.studyContext=next;this.contextVersion++;this.emit("context");}
  context(symbol:string,timeframe:string):{data:VelaStudyContext;version:number}{return this.key===keyOf(symbol,timeframe)?{data:this.studyContext,version:this.contextVersion}:{data:{},version:0};}
  snapshot(symbol:string,timeframe:string){return this.key===keyOf(symbol,timeframe)?this.bars.slice():[];}
  subscribe(symbol:string,timeframe:string,fn:(kind:"history"|"bar"|"context",bar?:VelaBar)=>void){const key=keyOf(symbol,timeframe);const cb=(k:string,kind:"history"|"bar"|"context",bar?:VelaBar)=>{if(k===key)fn(kind,bar);};this.listeners.add(cb);return ()=>{this.listeners.delete(cb);};}
  private emit(kind:"history"|"bar"|"context",bar?:VelaBar){for(const cb of this.listeners){try{cb(this.key,kind,bar);}catch(e){console.warn("[Vela feed listener]",e);}}}
}
