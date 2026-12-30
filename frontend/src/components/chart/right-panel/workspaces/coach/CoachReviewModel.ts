import type { Vwap3TradeCoachReview } from "../../../../../services/api";
import type { Vwap3DeepTradeAnalysis } from "../../../../../trading/coach/Vwap3TradeCoachService";
import type { JournalTradeState } from "../trading/TradingTypes";

export type ReviewBar = { time: number; open: number; high: number; low: number; close: number; volume: number | null };
export type DeepReview = Vwap3TradeCoachReview & { deep_analysis?: Vwap3DeepTradeAnalysis };
export type Evidence = { id: string; title: string; text: string; time: number | null; tone: "good" | "warn" | "neutral"; price?: number | null; zone?: {low:number;high:number}; volume?: boolean; source: string };
export const MINUTE = 60000;
export function timestamp(value: unknown): number | null {
  if (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) {
    const n = Number(value); return Number.isFinite(n) && n > 0 ? (n < 1e10 ? n * 1000 : n) : null;
  }
  if (typeof value !== "string" || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return null;
  const n = Date.parse(value); return Number.isFinite(n) ? n : null;
}
export function tradingDate(time: number): string {
  const p = new Intl.DateTimeFormat("en-US", {timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(time);
  return ["year","month","day"].map(k=>p.find(x=>x.type===k)?.value).join("-");
}
export function reviewDates(trade: JournalTradeState): string[] {
  const start = timestamp(trade.entryTimestamp), end = timestamp(trade.exitTimestamp);
  if (start == null) return [];
  const a = Date.parse(tradingDate(start)+"T00:00:00Z"), b = Date.parse(tradingDate(Math.max(start,end??start))+"T00:00:00Z");
  if (b-a > 7*86400000) return []; // bounded history; do not silently truncate
  const out: string[] = [];
  for(let t=a;t<=b;t+=86400000) out.push(new Date(t).toISOString().slice(0,10));
  return out;
}
export function normalizeReviewBars(payload: unknown): ReviewBar[] {
  const obj = payload as Record<string,unknown> | null;
  const rows = Array.isArray(payload) ? payload : [obj?.bars,obj?.data,obj?.rows,obj?.items].find(Array.isArray) ?? [];
  const map = new Map<number,ReviewBar>();
  for (const item of rows) {
    if(!item || typeof item!=="object") continue;
    const r=item as Record<string,unknown>, time=timestamp(r.time??r.t??r.timestamp??r.dt_et);
    const raw=[r.open??r.o,r.high??r.h,r.low??r.l,r.close??r.c];
    if(raw.some(v=>v==null||v==="")) continue;
    const [open,high,low,close]=raw.map(Number), rawVolume=r.volume??r.v, v=Number(rawVolume);
    if(time==null || ![open,high,low,close].every(n=>Number.isFinite(n)&&n>0) || high<Math.max(open,close,low) || low>Math.min(open,close)) continue;
    map.set(time,{time,open,high,low,close,volume:rawVolume!=null&&rawVolume!==""&&Number.isFinite(v)&&v>=0?v:null});
  }
  return [...map.values()].sort((a,b)=>a.time-b.time);
}
export function barAt(bars: ReviewBar[], time: number | null): number {
  if(time==null) return -1;
  return bars.findIndex(b=>b.time<=time && time<b.time+MINUTE);
}
export function price(value: number | null | undefined): string {
  return typeof value==="number"&&Number.isFinite(value)&&value>0 ? `$${value.toFixed(value<1?4:2)}` : "Not recorded";
}
export function clock(time: number | null, date=false): string {
  return time==null ? "Time not recorded" : new Intl.DateTimeFormat("en-US",{timeZone:"America/Los_Angeles",...(date?{month:"short",day:"numeric"}:{}),hour:"numeric",minute:"2-digit",second:date?"2-digit":undefined,hour12:true}).format(time);
}
export function buildEvidence(trade: JournalTradeState, review: DeepReview | undefined, bars: ReviewBar[]): Evidence[] {
  const entry=timestamp(trade.entryTimestamp), d=review?.deep_analysis, out: Evidence[]=[];
  const add=(id:string,title:string,text:string,time:number|null,tone:Evidence["tone"],source="Recorded coach",p?:number|null,volume=false)=>out.push({id,title,text,time,tone,source,price:p,volume});
  if(review?.entry_after_invalidation) add("invalid","Entry after setup invalidation",`Coach marked the setup invalid before the fill. ${review.minutes_after_invalidation!=null?`${review.minutes_after_invalidation.toFixed(1)} minutes late.`:""}`,timestamp(review.setup_invalidation_time),"warn","Recorded coach",review.displacement_low);
  if(d?.counter_trend_entry) add("trend","Counter-trend entry",`Coach recorded ${d.structure_at_entry?.trend??"opposing"} structure at entry.`,entry,"warn","Recorded coach · entry structure",trade.entry);
  const trend=review?.trend_context;
  if(trend?.above_vwap===false || trend?.above_vwap===true) {
    const adverse=trade.side==="sell"?trend.above_vwap:!trend.above_vwap;
    add("vwap",`${trend.above_vwap?"Above":"Below"} VWAP at entry`, `Coach's entry VWAP: ${price(trend.vwap)}. This is the recorded entry context, not a historical VWAP curve.`,entry,adverse?"warn":"good","Recorded coach · VWAP",trend.vwap);
  }
  const structure=d?.structure_at_entry??review?.structure_context?.["1m"];
  if(structure?.trend&&!d?.counter_trend_entry) add("structure","Market structure at entry",`Recorded 1-minute trend: ${structure.trend}. ${structure.last_break_direction?`Last recorded break: ${structure.last_break_direction}.`:""} Highlight is the entry minute, not a newly inferred break.`,entry,"neutral","Recorded coach · entry structure",trade.entry);
  if(trend?.ema_alignment) add("ema","EMA alignment at entry",`${trend.ema_alignment} alignment · EMA9 ${price(trend.ema9)} · EMA20 ${price(trend.ema20)}. The marker shows the recorded EMA9 value at entry, not an historical EMA curve.`,entry,"neutral","Recorded coach · EMA context",trend.ema9);
  const dz=d?.support_context.demand_zone??review?.demand_context?.zone;
  if(dz&&Number.isFinite(dz.bottom)&&Number.isFinite(dz.top)&&dz.bottom>0&&dz.top>=dz.bottom){add("demand","Recorded demand area",`Coach identified a demand area at ${price(dz.bottom)}–${price(dz.top)}. Shading shows the recorded price band near entry, not its full historical lifetime.`,entry,"neutral","Recorded coach · support context");out[out.length-1].zone={low:dz.bottom,high:dz.top};}
  const fvg=d?.support_context.bullish_fvg;
  if(fvg&&Number.isFinite(fvg.bottom)&&Number.isFinite(fvg.top)&&fvg.bottom>0&&fvg.top>=fvg.bottom){add("fvg","Recorded bullish fair value gap",`Coach identified a bullish FVG at ${price(fvg.bottom)}–${price(fvg.top)}. ${fvg.reclaimed?"Recorded as reclaimed.":fvg.held?"Recorded as held.":""} Shading is a retrospective price band.`,timestamp(fvg.created_at),"neutral","Recorded coach · FVG context");out[out.length-1].zone={low:fvg.bottom,high:fvg.top};}
  if(d?.entry_was_early_into_support) add("early","Entry before support confirmation","Coach flagged entry timing into the support area. Check the entry candle and the later confirmation separately.",entry,"warn","Recorded coach",trade.entry);
  if(d?.support_context.bullish_liquidity_sweep) add("sweep","Bullish liquidity sweep","Coach identified a bullish sweep at the marked level. The chart shows the recorded event minute.",timestamp(d.support_context.sweep_time),"neutral","Recorded coach",d.support_context.sweep_level);
  else if(review?.liquidity_context?.latest_sweep) {const s=review.liquidity_context.latest_sweep;add("sweep","Recorded liquidity sweep",`${s.side??""} · ${s.direction??"direction unavailable"}${s.reclaimed===true?" · reclaimed":""}`,timestamp(s.time),"neutral","Recorded coach",s.price);}
  if(d?.first_bullish_structure_shift_after_entry) add("bull","Bullish structure shift after entry","The coach recorded a bullish structural shift after the fill. This was not known at entry.",timestamp(d.first_bullish_structure_shift_after_entry),"neutral");
  if(d?.first_bearish_structure_break_after_entry) add("bear","Bearish structure break after entry","The coach recorded a bearish break after the fill. This was not known at entry.",timestamp(d.first_bearish_structure_break_after_entry),"neutral");
  if(review?.first_confirmation_after_entry) {const c=review.first_confirmation_after_entry;add("confirm","Later technical confirmation",c.reasons?.join(" · ")||"Recorded confirmation after the entry.",timestamp(c.time),"neutral","Recorded coach",c.price);}
  if(d?.deepest_pullback_time) add("pullback","Deepest recorded pullback",`Coach recorded ${price(d.deepest_pullback_price)}${d.adverse_excursion_pct!=null?` · ${d.adverse_excursion_pct.toFixed(2)}% adverse excursion`:""}.`,timestamp(d.deepest_pullback_time),"neutral","Recorded coach",d.deepest_pullback_price);
  if(d?.stop_hit_before_exit||d?.stop_hit_after_exit) add("stop","Recorded stop-level touch",`${d.stop_source.replaceAll("_"," ")} level; candle touch does not prove an order filled.`,timestamp(d.stop_hit_before_exit_time??d.stop_hit_after_exit_time),"warn","Recorded coach",d.stop_price);
  if(d?.target_hit_before_exit||d?.target_hit_after_exit||review?.target_hit_after_exit) add("target",d?.target_hit_after_exit||review?.target_hit_after_exit?"Target reached after exit":"Target-level touch before exit","Coach recorded a price touch, not an executed order.",timestamp(d?.target_hit_before_exit_time??d?.target_hit_after_exit_time??review?.target_hit_after_exit_time),"neutral","Recorded coach",d?.target_price??review?.frozen_target);
  const i=barAt(bars,entry);
  if(i>=0 && entry!=null){
    // Only complete preceding bars are eligible. The entry-minute final volume is not known at the fill.
    const pre=bars.slice(0,i).filter(b=>b.time+MINUTE<=entry).slice(-20), last=pre.at(-1), prior=pre.slice(0,-1);
    if(last&&entry-last.time<=2*MINUTE&&last.volume!=null&&prior.length>=5&&prior.every(b=>b.volume!=null)){
      const avg=prior.reduce((sum,b)=>sum+(b.volume??0),0)/prior.length;
      if(avg>0){const ratio=last.volume/avg;add("volume",ratio<0.7?"Light volume before entry":ratio>1.5?"Elevated volume before entry":"Volume before entry",`Last completed candle: ${last.volume.toLocaleString()} shares vs ${Math.round(avg).toLocaleString()} average across ${prior.length} preceding recorded bars (${ratio.toFixed(2)}×). Volume alone does not establish a good or bad entry.`,last.time,ratio<0.7?"warn":"neutral","Reconstructed · 1m volume",null,true);}
    }
    add("entry","Actual entry candle",`Recorded fill ${price(trade.entry)} at ${clock(entry,true)} PT. The full minute's OHLC is retrospective; it may include trades after your fill.`,entry,"neutral","Journal + historical candles",trade.entry);
  }
  if(timestamp(trade.exitTimestamp)!=null) add("exit","Actual exit candle",`Recorded exit ${price(trade.exit)}. ${trade.exitReason||"Exit reason not recorded"}.`,timestamp(trade.exitTimestamp),"neutral","Journal",trade.exit);
  return out;
}
