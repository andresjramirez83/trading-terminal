import type { ReversalFlow, ReversalBar } from "./ReversalProjectionStudy";
import type { CleanBar } from "../ChartTypes";
import type { ExternalLiquidityLevel } from "../analysis/LiquiditySweepEngine";
import type { HistoricalRange } from "../studies/HistoricalRangeStudy";
import type { HistoricalBattleZone } from "../studies/BattleZonesStudy";
import type { Vwap3ChartSetupOverlay } from "../ChartEngine";
export type VelaHistoricalTF="D"|"4H"|"1H";
export type VelaStudyContext={reversalFlow?:ReversalFlow;reversalBars?:ReversalBar[];historicalSourceBars?:Partial<Record<VelaHistoricalTF,CleanBar[]>>;historicalAsOf?:number;levels?:ExternalLiquidityLevel[];historicalRanges?:HistoricalRange[];historicalBattleZones?:HistoricalBattleZone[];vwap3?:Vwap3ChartSetupOverlay|null};
export type VelaBar = { time:number; open:number; high:number; low:number; close:number; volume:number };
const keyOf = (symbol:string, timeframe:string) => `${symbol.toUpperCase()}|${timeframe.toLowerCase()}`;
export const toVelaBar = (bar:CleanBar):VelaBar => ({...bar,time:Number(bar.time)*1000});
const valid = (bar:VelaBar) => [bar.time,bar.open,bar.high,bar.low,bar.close,bar.volume].every(Number.isFinite) && bar.low>0 && bar.high>=bar.low;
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
    this.bars=[...new Map(bars.map(toVelaBar).filter(valid).map(b=>[b.time,b])).values()].sort((a,b)=>a.time-b.time).slice(-1500);
    this.emit("history");
  }
  tick(symbol:string,timeframe:string,bar:CleanBar) {
    if(this.key!==keyOf(symbol,timeframe)||!this.bars.length)return;
    let next=toVelaBar(bar); if(!valid(next))return;
    const last=this.bars.at(-1)!;
    if(next.time<last.time)return;
    if(next.time===last.time){next={...next,open:last.open,high:Math.max(last.high,next.high,next.open,next.close),low:Math.min(last.low,next.low,next.open,next.close),volume:Math.max(last.volume,next.volume)};this.bars[this.bars.length-1]=next;}
    else {this.bars.push(next);if(this.bars.length>1500)this.bars.shift();}
    this.emit("bar",next);
  }
  updateContext(symbol:string,timeframe:string,patch:VelaStudyContext){if(this.key!==keyOf(symbol,timeframe))return;const next={...this.studyContext,...patch};if(JSON.stringify(next)===JSON.stringify(this.studyContext))return;this.studyContext=next;this.contextVersion++;this.emit("context");}
  context(symbol:string,timeframe:string){return this.key===keyOf(symbol,timeframe)?{data:this.studyContext,version:this.contextVersion}:{data:{},version:0};}
  snapshot(symbol:string,timeframe:string){return this.key===keyOf(symbol,timeframe)?this.bars.slice():[];}
  subscribe(symbol:string,timeframe:string,fn:(kind:"history"|"bar"|"context",bar?:VelaBar)=>void){const key=keyOf(symbol,timeframe);const cb=(k:string,kind:"history"|"bar"|"context",bar?:VelaBar)=>{if(k===key)fn(kind,bar);};this.listeners.add(cb);return ()=>{this.listeners.delete(cb);};}
  private emit(kind:"history"|"bar"|"context",bar?:VelaBar){for(const cb of this.listeners){try{cb(this.key,kind,bar);}catch(e){console.warn("[Vela feed listener]",e);}}}
}
