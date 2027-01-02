import { battleShapes } from "./BattleShapes";
import { sessionStamp } from "./SessionStamp";
import { dailyProtectedHistory, dailyProtectedDrawings, dailySqueezeWatches, visibleSellerZones, trackSellerZones, protectedLegHighBoxes, type SwingHigh } from "./InternalProtectedHigh";
import { equalLiquidity, liquidityShapes } from "./EqualLiquidity";
import { protectionBoxes, sellerBaseHistory } from "./OriginalProtectedLow";
import { useReversalProjection } from "./useReversalProjection";
import { useEffect, useRef, useState } from "react";
import type { StudyVisibility, CleanBar, CrosshairInfo } from "../ChartTypes";
import type { ChartSettings } from "../ChartSettingsTypes";
import type { PaintItem } from "./VelaStudyModel";
import { buildCanonicalStructureSnapshot } from "../studies/StructureStudy";
import { LUXALGO_STRUCTURE_SOURCE } from "./LuxAlgoStructureSource";
import { PROTECTED_STRUCTURE_SOURCE } from "./ProtectedStructureSource";
const JUNS_TRACE_PINE = "\n// JUNS diagnostic only. These values observe the confirmed state after the study.\nadzTraceNear(float price) =>\n    not na(price) and price >= 3.43 and price <= 3.51\n\nfloat adzTraceNativeInternalGuard = na\nfloat adzTraceNativeMajorGuard = na\nfloat adzTraceNativeInternalOld = na\nfloat adzTraceNativeMajorOld = na\nint adzTraceNativeInternalTime = na\nint adzTraceNativeMajorTime = na\nfor p in adzBullLows\n    if p.pending and adzTraceNear(p.extreme)\n        if p.rank == 3\n            if na(adzTraceNativeMajorTime) or p.sweepTime > adzTraceNativeMajorTime\n                adzTraceNativeMajorTime := p.sweepTime\n                adzTraceNativeMajorGuard := p.breakLevel\n                adzTraceNativeMajorOld := p.oldLevel\n        else\n            if na(adzTraceNativeInternalTime) or p.sweepTime > adzTraceNativeInternalTime\n                adzTraceNativeInternalTime := p.sweepTime\n                adzTraceNativeInternalGuard := p.breakLevel\n                adzTraceNativeInternalOld := p.oldLevel\n\nbool adzTraceZone = false\nbool adzTraceNewZone = false\nbool adzTraceMajor = false\nbool adzTraceInternal = false\nfor z in adzZones\n    if z.bullish and adzTraceNear(z.extreme)\n        adzTraceZone := true\n        adzTraceNewZone := adzTraceNewZone or z.confirmedAt == time\n        adzTraceMajor := adzTraceMajor or z.major\n        adzTraceInternal := adzTraceInternal or not z.major\n\nplot(high, title=\"JTrace_high\", display=display.none)\nplot(low, title=\"JTrace_low\", display=display.none)\nplot(close, title=\"JTrace_close\", display=display.none)\nplot(adzSwMark, title=\"JTrace_swept\", display=display.none)\nplot(adzBullChochTime, title=\"JTrace_bullChochTime\", display=display.none)\nplot(adzTraceNativeInternalGuard, title=\"JTrace_internalGuard\", display=display.none)\nplot(adzTraceNativeMajorGuard, title=\"JTrace_majorGuard\", display=display.none)\nplot(adzTraceNativeInternalOld, title=\"JTrace_internalOld\", display=display.none)\nplot(adzTraceNativeMajorOld, title=\"JTrace_majorOld\", display=display.none)\nplot(adzTraceNear(adzShortBull.extreme) and not na(adzShortBull.sweepTime) ? adzShortBull.guard : na, title=\"JTrace_twoBarGuard\", display=display.none)\nplot(adzTraceNear(adzOneBull.extreme) and not na(adzOneBull.sweepTime) ? adzOneBull.guard : na, title=\"JTrace_oneBarGuard\", display=display.none)\nplot(adzShortBull.refPrice, title=\"JTrace_twoBarRef\", display=display.none)\nplot(adzOneBull.refPrice, title=\"JTrace_oneBarRef\", display=display.none)\nplot((adzTraceZone ? 1 : 0) + (adzTraceNewZone ? 2 : 0) + (adzTraceMajor ? 4 : 0) + (adzTraceInternal ? 8 : 0), title=\"JTrace_zones\", display=display.none)\nplot((adzShow ? 1 : 0) + (adzShowInternal ? 2 : 0) + (adzShowMajor ? 4 : 0) + (adzShowShort ? 8 : 0) + (adzShowOneBar ? 16 : 0) + (adzSwShow ? 32 : 0) + (barstate.isconfirmed ? 64 : 0) + (adzShowHistory ? 128 : 0), title=\"JTrace_settings\", display=display.none)\n";
const junsTraceEnabled=(ticker:string,tf:string)=>ticker.toUpperCase().split(":").at(-1)==="JUNS"&&["1","1m","1min"].includes(String(tf).toLowerCase())&&new URLSearchParams(window.location.search).get("traceJuns")==="1";

const isLuxAlgoStructureSource=(source:string)=>/indicator\s*\(\s*['"]Smart Money Concepts['"]/.test(source);
import { createTapeHistoryLoader, readMarks, tapeOverlay, tapeShapes, watchMarks } from "./TapeVolume";
import { VelaFeed, type VelaBar, type VelaStudyContext } from "./VelaFeed";
import { rangeReclaims } from "./RangeReclaims";
import { majorLabel, majorSweepLows, visibleMajorLows, newMajorSweep, soundMajorSweep } from "./MajorSweepLow";
import { prepareSweeps, sweepShapes, SweepList, type Sweep } from "./SignificantSweeps";
import { lineAngleLayer, lineLabelEvents, readLineLabels, setLineLabels, type LineLabelMode } from "./VelaLineAngles";
import { ADALINE_TOOLS, registerAdalineTools } from "./AdalineVelaTools";
import { API_BASE, fetchBars } from "../../../services/api";
import type { ChartAlertDraft } from "../ChartAlertDialog";
import { velaAlertGeometry, velaAlertDraft, loadVelaAlertGeometries, saveVelaAlertGeometry, removeVelaAlertGeometry, type VelaAlertGeometry } from "./VelaDrawingAlerts";
import VelaOrdersPanel, { registerVelaOrderDrawings } from "./VelaOrdersPanel";
import type { VelaOrderPort } from "./VelaOrderPolicy";

import type {Story, NamedStory} from "./DemandStory";
type Props={onStory:(s?:NamedStory)=>void;showStory:boolean;symbol:string;timeframe:string;visibility:StudyVisibility;chartSettings:ChartSettings;onChartSettingsChange:(settings:ChartSettings)=>void;feed:VelaFeed;orders:VelaOrderPort;onAlertDraft:(draft:ChartAlertDraft)=>void;onCrosshairInfo:(info:CrosshairInfo|null)=>void;onFailure:(message:string)=>void};
const OVERLAY="adaline.studies.v1";
// Pine uses canonical D/W and minute-count intervals; Adaline uses 1d/1w.
function velaInterval(tf:string):string{
  const raw=String(tf).trim(), lower=raw.toLowerCase();
  if(raw==="M"||raw==="1M"||lower==="1mo")return "1mo";
  if(lower==="d")return "1440";
  if(lower==="w")return "10080";
  const m=lower.match(/^(\d+)([mhdw]?)$/);
  if(!m)return lower;
  return String(Number(m[1])*(({m:1,h:60,d:1440,w:10080} as Record<string,number>)[m[2]||"m"]??1));
}
type PineHistoryRange={from?:number;to?:number;limit?:number;session?:string};
function pineHistorySpec(tf:string,range:PineHistoryRange,now:number){
  const interval=velaInterval(tf);
  const timeframe=interval==="1440"?"1d":interval==="10080"?"1w":null;
  if(!timeframe)return null;
  const count=Number.isFinite(range.limit)?Math.max(1,Math.min(5000,Math.floor(range.limit!))):1500;
  const day=86400000;
  // Initial history requests need pre-range bars; from-only live tail polls do not.
  const history=Number.isFinite(range.limit)||!Number.isFinite(range.from)||Number.isFinite(range.to);
  const warmup=history?(timeframe==="1d"?500:250):0;
  const from=Number.isFinite(range.from)?range.from!:now;
  const to=Number.isFinite(range.to)?Math.min(now,range.to!):now;
  const calendarPerBar=timeframe==="1d"?1.7:7;
  const days=Math.min(3650,Math.max(timeframe==="1d"?850:1850,Math.ceil((now-from)/day)+Math.ceil(warmup*calendarPerBar)+14,Math.ceil((now-to)/day)+Math.ceil(Math.max(count,warmup)*calendarPerBar)+14));
  return {timeframe,lookback:`${days}d`,limit:5000,session:(range.session==="regular"?"regular":"extended") as "regular"|"extended",count,warmup};
}
function selectPineBars(raw:unknown,range:PineHistoryRange,count:number,warmup:number):VelaBar[]{
  const rows=Array.isArray(raw)?raw:[];
  const bars=new Map<number,VelaBar>();
  for(const row of rows){
    const t=Number(row?.time), time=t>1e10?t:t*1000;
    const b={time,open:Number(row?.open),high:Number(row?.high),low:Number(row?.low),close:Number(row?.close),volume:Number(row?.volume??row?.v??0)};
    if(!Object.values(b).every(Number.isFinite)||time<=0||b.low<=0||b.high<b.low||b.open<b.low||b.open>b.high||b.close<b.low||b.close>b.high||b.volume<0)continue;
    if(time>(range.to??Infinity))continue;
    bars.set(time,b);
  }
  const ordered=[...bars.values()].sort((a,b)=>a.time-b.time);
  if(!Number.isFinite(range.from))return ordered.slice(-Math.max(count,warmup));
  const from=range.from!;
  const inside=ordered.filter(b=>b.time>=from);
  if(!warmup)return inside.slice(-count);
  // Keep the requested window plus earlier real bars for rolling calculations.
  // Never return data beyond the requested end. Never fabricate missing bars.
  const before=ordered.filter(b=>b.time<from).slice(-warmup);
  return [...before,...inside].slice(-5000);
}
// Built-in study; the source is independent of the editable Pine draft.
const CSMA_SOURCE=`//@version=6
indicator("Adaline CSMA 50/200", overlay=true)
sma50 = request.security(syminfo.tickerid, "D", ta.sma(close, 50)[1], lookahead=barmerge.lookahead_on)
sma200 = request.security(syminfo.tickerid, "D", ta.sma(close, 200)[1], lookahead=barmerge.lookahead_on)
plot(sma50, title="50 Day SMA", color=color.yellow, linewidth=2)
plot(sma200, title="200 Day SMA", color=color.red, linewidth=2)`;
const CSMA_ENABLED_KEY="adaline.vela.csma.enabled.v1";
function loadCsmaEnabled(){try{return localStorage.getItem(CSMA_ENABLED_KEY)!=="off";}catch{return true;}}
function saveCsmaEnabled(enabled:boolean){try{localStorage.setItem(CSMA_ENABLED_KEY,enabled?"on":"off");}catch{}}
const normalizeCsma=(s:string)=>s.replace(/\s+/g,"");
function isOriginalCsma(source:string){
  const normalized=normalizeCsma(source);
  return normalized===normalizeCsma(CSMA_SOURCE)||normalized===normalizeCsma(CSMA_SOURCE.replace("Adaline CSMA 50/200","Daily SMA 50 and 200"));
}
const PINE_DRAFT_KEY="adaline.vela.pine.draft.v1";
const PINE_ACTIVE_KEY="adaline.vela.pine.active.v1";
// Keep the last successfully applied script across workspace remounts.
let pineActiveSession:string|null|undefined;
function loadPineActive():string|null{
  if(pineActiveSession!==undefined)return pineActiveSession;
  try{pineActiveSession=localStorage.getItem(PINE_ACTIVE_KEY)||null;}catch{pineActiveSession=null;}
  return pineActiveSession;
}
function storePineActive(source:string|null):boolean{
  pineActiveSession=source;
  try{if(source===null)localStorage.removeItem(PINE_ACTIVE_KEY);else localStorage.setItem(PINE_ACTIVE_KEY,source);return true;}catch{return false;}
}
const PINE_EXAMPLE=`//@version=6
indicator("SMA 50", overlay=true)
length = input.int(50, "Length", minval=1)
plot(ta.sma(close, length), color=color.yellow, linewidth=2)`;
const pineError=(e:unknown)=>e instanceof Error?e.message:typeof e==="object"&&e!==null&&"message" in e?String(e.message):String(e);
function loadPineDraft(){try{return localStorage.getItem(PINE_DRAFT_KEY)??loadPineActive()??PINE_EXAMPLE;}catch{return loadPineActive()??PINE_EXAMPLE;}}
// Automatic analysis drawings (and any future order overlay) are not user drawings.
const isProtectedDrawing=(d:any)=>d?.type===OVERLAY||String(d?.type??"").startsWith("adaline.orders.");
const repeatTool=(id:unknown)=>ADALINE_TOOLS.some(t=>t.id===id&&t.fx!==null);
const isFiniteId=(id:unknown):id is string=>typeof id==="string"&&id.length>0;
// Keep Vela in charge of actual navigation, including the native price scale.
const freePanGesture=(e:MouseEvent)=>!e.shiftKey&&!e.ctrlKey&&!e.metaKey&&(e.button===0||e.button===1);
// Adaline Ctrl-drag zoom: only the documented viewport and autoscale APIs.
function adalineBoxZoomRange(a:number|null,b:number|null,dx:number,dy:number){
  if(a===null||b===null||!Number.isFinite(a)||!Number.isFinite(b)||a<=0||b<=0||a===b||Math.abs(dx)<12||Math.abs(dy)<8)return null;
  return {from:Math.min(a,b),to:Math.max(a,b)};
}
function installAdalineBoxZoom(host:HTMLElement,chart:any,report:(message:string)=>void):()=>void{
  const renderer=chart?.renderer;
  if(typeof renderer?.onCrosshairMove!=="function"||typeof chart?.setVisibleRange!=="function"||typeof renderer?.supports!=="function"||!renderer.supports("autoScale")||typeof renderer.set!=="function"){
    console.warn("[Adaline zoom] Required public viewport API unavailable");return ()=>{};
  }
  type Cursor={x:number;y:number;time:number|null;at:number};
  type Drag={id:number;x:number;y:number;start:number|null;allowed:boolean};
  let cursor:Cursor|null=null,mouse:{x:number;y:number}|null=null,drag:Drag|null=null,box:HTMLDivElement|null=null,suppressUntil=0,dead=false;
  const inside=(target:EventTarget|null)=>target instanceof Node&&host.contains(target)&&!(target instanceof Element&&target.closest('button,input,textarea,select,[role="menu"],[role="dialog"],[contenteditable="true"],a'));
  const sample=(e:MouseEvent)=>cursor&&Math.abs(cursor.x-e.clientX)<=3&&Math.abs(cursor.y-e.clientY)<=3&&performance.now()-cursor.at<30000?cursor.time:null;
  const block=(e:Event)=>{e.preventDefault();e.stopImmediatePropagation();};
  const removeBox=()=>{box?.remove();box=null;};
  const clear=()=>{drag=null;removeBox();};
  const cancel=()=>{if(drag){suppressUntil=performance.now()+300;clear();}};
  const idle=()=>!chart.drawings?.getTool?.()&&!chart.drawings?.getMode?.();
  const paint=(e:PointerEvent)=>{
    if(!drag?.allowed||!box)return;
    const r=host.getBoundingClientRect();
    const x=Math.max(r.left,Math.min(e.clientX,r.right)),y=Math.max(r.top,Math.min(e.clientY,r.bottom));
    Object.assign(box.style,{left:`${Math.min(drag.x,x)-r.left}px`,top:`${Math.min(drag.y,y)-r.top}px`,width:`${Math.abs(x-drag.x)}px`,height:`${Math.abs(y-drag.y)}px`});
  };
  const move=(e:PointerEvent)=>{
    if(!e.isTrusted||!e.isPrimary||e.pointerType!=="mouse")return;
    // The renderer still receives moves, so its native crosshair supplies the exact bar time.
    mouse=inside(e.target)?{x:e.clientX,y:e.clientY}:null;
    if(!mouse)cursor=null;
    if(drag&&e.pointerId===drag.id){if(!(e.buttons&1)){cancel();return;}paint(e);}
  };
  const off=renderer.onCrosshairMove((e:any)=>{
    if(dead||!mouse)return;
    cursor={...mouse,time:e?.paneKind==="price"&&typeof e.time==="number"&&Number.isFinite(e.time)&&Number.isFinite(e.price)?e.time:null,at:performance.now()};
  });
  const down=(e:PointerEvent)=>{
    if(!e.isTrusted||!e.isPrimary||e.pointerType!=="mouse"||e.button!==0||!inside(e.target))return;
    if(!e.ctrlKey||e.shiftKey||e.altKey||e.metaKey){if(!drag)suppressUntil=0;return;}
    // Reserve Ctrl+left in the plot; no native drawing press or order drag begins.
    block(e);cancel();
    const start=sample(e),allowed=idle()&&start!==null;
    drag={id:e.pointerId,x:e.clientX,y:e.clientY,start,allowed};
    if(!allowed){report("Ctrl zoom: move over a price candle and finish any active drawing tool first.");return;}
    box=document.createElement("div");box.setAttribute("aria-hidden","true");
    Object.assign(box.style,{position:"absolute",zIndex:"30",pointerEvents:"none",border:"1px solid #60a5fa",background:"rgba(59,130,246,.15)",boxSizing:"border-box"});
    host.appendChild(box);paint(e);
  };
  const up=(e:PointerEvent)=>{
    if(!drag||e.pointerId!==drag.id||!e.isTrusted)return;
    block(e);const g=drag;const end=inside(e.target)?sample(e):null;clear();suppressUntil=performance.now()+300;
    if(!g.allowed||!idle()||e.button!==0)return;
    const range=adalineBoxZoomRange(g.start,end,e.clientX-g.x,e.clientY-g.y);
    if(!range)return;
    try{renderer.set("autoScale",true);chart.setVisibleRange(range);report("Vela: Ctrl box zoom (time range + auto price fit)");}
    catch(err){report(`Vela zoom unavailable: ${String(err)}`);}
  };
  const compat=(e:MouseEvent)=>{if(inside(e.target)&&(drag||performance.now()<suppressUntil))block(e);};
  const key=(e:KeyboardEvent)=>{if(drag&&e.key==="Escape"){block(e);cancel();}};
  const wheel=()=>{cursor=null;cancel();};
  window.addEventListener("pointermove",move,true);window.addEventListener("pointerdown",down,true);window.addEventListener("pointerup",up,true);
  window.addEventListener("mousedown",compat,true);window.addEventListener("mouseup",compat,true);window.addEventListener("click",compat,true);
  window.addEventListener("pointercancel",cancel,true);window.addEventListener("blur",cancel);window.addEventListener("keydown",key,true);window.addEventListener("wheel",wheel,true);
  return ()=>{dead=true;clear();try{off?.();}catch{}window.removeEventListener("pointermove",move,true);window.removeEventListener("pointerdown",down,true);window.removeEventListener("pointerup",up,true);window.removeEventListener("mousedown",compat,true);window.removeEventListener("mouseup",compat,true);window.removeEventListener("click",compat,true);window.removeEventListener("pointercancel",cancel,true);window.removeEventListener("blur",cancel);window.removeEventListener("keydown",key,true);window.removeEventListener("wheel",wheel,true);};
}

// Adaline PT sessions v1. Only the chart's display uses AM/PM.
type SessionSettings = ChartSettings["sessionBands"] & {
  sessionMode?: "us" | "global";
  labels?: boolean;
  levels?: boolean;
  sweeps?: boolean;
  significantSweeps?: boolean;
  majorSweepSound?: boolean;
  closed?: boolean;
  asia?: boolean;
  london?: boolean;
  newYork?: boolean;
  asiaColor?: string;
  londonColor?: string;
  newYorkColor?: string;
};
const sessionDefs = {
  closed:     ["Overnight", "ON", "5:00 PM - 1:00 AM",  "#c0c0c0"],
  premarket:  ["Premarket", "PM", "1:00 AM - 6:30 AM",  "#3b82f6"],
  regular:    ["Regular",   "RTH","6:30 AM - 1:00 PM",  "#94a3b8"],
  afterHours: ["After hours","AH","1:00 PM - 5:00 PM",  "#a855f7"],
  asia:       ["Asia",      "AS", "4:00 PM - 12:00 AM", "#a855f7"],
  london:     ["London",    "LDN","12:00 AM - 8:00 AM", "#3b82f6"],
  newYork:    ["New York",  "NY", "8:00 AM - 4:00 PM",  "#22c55e"],
} as const;
type SessionKey = keyof typeof sessionDefs;
const usKeys: readonly SessionKey[] = ["closed","premarket","regular","afterHours"];
const globalKeys: readonly SessionKey[] = ["asia","london","newYork"];
const sessionKeys = (s:SessionSettings) => s.sessionMode==="global" ? globalKeys : usKeys;
const sessionColorKey = (key:SessionKey) => `${key}Color` as const;
function sessionColor(s:SessionSettings, key:SessionKey) {
  const value=s[sessionColorKey(key)];
  return typeof value==="string" && /^#[0-9a-f]{6}$/i.test(value) ? value : sessionDefs[key][3];
}
const sessionFill = (hex:string,alpha:number) =>
  `rgba(${parseInt(hex.slice(1,3),16)},${parseInt(hex.slice(3,5),16)},${parseInt(hex.slice(5,7),16)},${alpha})`;
const sessionShaded = (s:SessionSettings, key:SessionKey) =>
  key==="regular" ? s.regular===true : s[key]!==false;
function sessionSlot(time:number,global:boolean) {
  const {day,minute,early}=sessionStamp(time);
  // Use consecutive wall-clock slots so midnight stays inside one overnight band.
  if(global) {
    const i=Math.floor(minute/480);
    return {key:globalKeys[(i+1)%3]!,id:day*3+i,elapsed:minute%480,left:480-minute%480};
  }
  const close=early?600:780;
  const i=minute<60 ? 0 : minute<390 ? 1 : minute<close ? 2 : minute<1020 ? 3 : 4;
  const start=[-420,60,390,close,1020][i]!;
  const end=[60,390,close,1020,1500][i]!;
  return {key:usKeys[i%4]!,id:day*4+i,elapsed:minute-start,left:end-minute};
}
type SessionSegment = {
  id:number; key:SessionKey; first:number; last:number; startOffset:number; endOffset:number;
  high:number; low:number; highAt:number; lowAt:number; partial:boolean; approx:boolean;
  highSweep?:number; lowSweep?:number;
};
type SessionPaint = { times:number[]; segments:SessionSegment[]; settings:SessionSettings };
function makeSessionPaint(bars:readonly VelaBar[],tf:string,settings:SessionSettings):SessionPaint|null {
  const minutes=Number(velaInterval(tf));
  if(!settings.enabled || !Number.isFinite(minutes) || minutes<=0 || minutes>=1440 || !bars.length) return null;
  const times:number[]=[], segments:SessionSegment[]=[];
  const global=settings.sessionMode==="global";
  let seg:SessionSegment|undefined, prior:SessionSegment|undefined;
  let prevLeft=0;
  for(const b of bars) {
    if(![b.time,b.high,b.low].every(Number.isFinite) || b.high<b.low) continue;
    const slot=sessionSlot(b.time,global);
    if(!seg || seg.id!==slot.id) {
      prior=seg && slot.id===seg.id+1 ? seg : undefined;
      // Anchor shading to the true boundary within a continuous coarse candle.
      // OHLC cannot be split. Assign the price range by bar open and mark it.
      let offset=0;
      if(prior && prevLeft<minutes && b.time-prior.last===minutes*60000 && slot.elapsed===minutes-prevLeft) {
        offset=prevLeft/minutes-1;
        prior.endOffset=offset;
        prior.approx=true;
      }
      seg={id:slot.id,key:slot.key,first:b.time,last:b.time,startOffset:offset,endOffset:0,
        high:b.high,low:b.low,highAt:b.time,lowAt:b.time,
        partial:times.length===0 && slot.elapsed>0,approx:offset!==0};
      segments.push(seg);
    }
    times.push(b.time);
    seg.last=b.time;
    if(b.high>seg.high) {seg.high=b.high; seg.highAt=b.time;}
    if(b.low<seg.low) {seg.low=b.low; seg.lowAt=b.time;}
    if(slot.left<minutes) seg.approx=true;
    prevLeft=slot.left;
    // First strict wick break in the next slot only. Never promote truncated history.
    if(prior && !prior.partial) {
      if(b.high>prior.high && prior.highSweep===undefined) prior.highSweep=b.time;
      if(b.low<prior.low && prior.lowSweep===undefined) prior.lowSweep=b.time;
    }
  }
  return times.length ? {times,segments,settings} : null;
}
function sessionBandShapes(c:any,paint:SessionPaint|null|undefined,events:readonly Sweep[]=[]):any[] {
  if(!paint?.settings.enabled) return [];
  const width=Number(c.width), height=Number(c.height??c.view?.height);
  if(!Number.isFinite(width) || !Number.isFinite(height) || width<=0 || height<=0) return [];
  const {times,segments,settings:s}=paint;
  const out:any[]=[], captions:any[]=[];
  let step=6;
  for(let i=1;i<times.length;i++) {
    const gap=c.x(times[i]!)-c.x(times[i-1]!);
    if(Number.isFinite(gap) && gap>0) {step=gap; break;}
  }
  const opacity=Number.isFinite(s.opacity)?Math.min(.25,Math.max(0,s.opacity)):.08;
  const edge=(z:SessionSegment)=>c.x(z.last)+step*(.5+z.endOffset);
  const occupied:{l:number;r:number;y:number}[]=[];
  function caption(x:number,y:number,text:string,color:string) {
    const half=text.length*3.2+3;
    if(!Number.isFinite(x+y) || x-half<1 || x+half>width-1 || y<6 || y>height-7) return;
    if(x-half<Math.min(230,width*.38) && y<110) return;
    if(occupied.some(t=>Math.abs(t.y-y)<13 && x+half>t.l && x-half<t.r)) return;
    occupied.push({l:x-half,r:x+half,y});
    captions.push({kind:"text",at:[x,y],text,color,size:10,align:"center",baseline:"middle",hit:false,front:true});
  }
  for(let i=0;i<segments.length;i++) {
    const z=segments[i]!, raw=c.x(z.first)+step*(z.startOffset-.5), end=edge(z);
    const left=Math.max(0,raw),right=Math.min(width,end);
    if(!Number.isFinite(raw+end)) continue;
    const color=sessionColor(s,z.key);
    const [name,short]=sessionDefs[z.key];
    const textColor=sessionFill(color,1);
    if(right>left) {
      if(sessionShaded(s,z.key) && opacity>0)
        out.push({kind:"rect",from:[left,0],to:[right,height],fill:sessionFill(color,opacity),
          stroke:{color:"transparent",width:1},front:false,hit:false});
      if(s.separators && i>0 && raw>=0 && raw<=width)
        out.push({kind:"line",from:[raw,0],to:[raw,height],stroke:{color:sessionFill(color,.35),width:1,dash:"dashed"},hit:false,front:false});
      if(s.labels!==false) {
        const l=Math.max(left,Math.min(235,width*.38)), span=right-l;
        const label=span>name.length*6.6+12 ? name : short;
        if(span>=label.length*6.4+8) caption((l+right)/2,12,label,textColor);
      }
    }
    if(z.partial || (s.levels===false && s.sweeps===false)) continue;
    const n=segments[i+1], next=n && n.id===z.id+1?n:undefined;
    if(raw>width || (next?edge(next):end)<0) continue;
    for(const high of [true,false]) {
      const price=high?z.high:z.low, at=high?z.highAt:z.lowAt;
      const swept=high?z.highSweep:z.lowSweep;
      const y=c.y(price), x=c.x(at);
      if(!Number.isFinite(x+y) || y<0 || y>height) continue;
      const code=short+(high?"H":"L");
      const finish=swept!==undefined?c.x(swept):next?edge(next):end;
      if(!Number.isFinite(finish)) continue;
      const x1=Math.max(0,x),x2=Math.min(width,finish);
      if(s.levels!==false && x2>x1) {
        out.push({kind:"line",from:[x1,y],to:[x2,y],stroke:{color:sessionFill(color,.64),width:1,dash:"dashed"},hit:false,front:false});
        const priceText=price.toFixed(Math.abs(price)<1?4:2);
        const full=(z.approx?"~":"")+code+" "+priceText;
        const room=Math.min(width,end)-x1;
        const label=room>full.length*6.4+12?full:(z.approx?"~":"")+code;
        if(room>label.length*6.4+10) caption(x1+label.length*3.2+6,y+(high?-9:9),label,textColor);
      }
      if(s.sweeps!==false && swept!==undefined && finish>=0 && finish<=width &&
         !events.some(e=>e.time===swept && e.hits.some(h=>h.label===code && h.price===price))) {
        const ink=high?"#fda4af":"#6ee7b7";
        out.push({kind:"line",from:[finish,y-4],to:[finish,y+4],stroke:{color:ink,width:2},hit:false,front:true});
      }
    }
  }
  return out.concat(captions);
}
// End Adaline PT sessions v1.

let registered=false;
function setupOverlay(defineDrawing: (definition:any)=>unknown){
 if(registered)return;
 registerAdalineTools(defineDrawing);
 registerVelaOrderDrawings(defineDrawing);
 defineDrawing({type:OVERLAY,label:"Adaline study overlay",group:"annotations",toolbar:false,anchors:1,timeExtent:()=>"all",style:{lineColor:"#64748b",lineWidth:1},props:{storyMarks:[],majorLows:[],items:[],equalPairs:[],markersOnly:false,liveWick:null,sessionBands:null,significantSweeps:[],tapePins:[],tapeBars:[]},shapes:(c:any)=>{
   const events:Sweep[]=c.props.significantSweeps??[];
   const out:any[]=sessionBandShapes(c,c.props.sessionBands,events);
   out.push(...sweepShapes(c,events));
   const items=c.props.items as PaintItem[]|undefined;
   const battleOverlay:any[]=[];
   for(const item of items??[]){
     if(item.battleOrigin!=null){battleOverlay.push(...battleShapes(c,item));continue;}
     if(item.kind==="path"){const pts=(item.points??[]).map(([t,p])=>[c.x(t),c.y(p)]).filter(p=>p.every(Number.isFinite));if(pts.length<2)continue;out.push({kind:"path",points:pts,closed:!!item.fill,fill:item.fill,stroke:{color:item.color,width:1},hit:false});if(item.label)out.push({kind:"text",at:pts[0],text:item.label,color:item.color,size:10,baseline:"bottom",hit:false,front:true});continue;}
     const x=c.x(item.t),y=c.y(item.p);if(!Number.isFinite(x)||!Number.isFinite(y))continue;
     if(item.demandSweep){
       // Place the label above session levels and IPH labels at the wick.
       out.push({kind:"line",from:[x,y-2],to:[x,y-19],stroke:{color:item.color,width:1},hit:false,front:true});
       out.push({kind:"text",at:[x,y-20],text:item.label,color:item.color,size:11,align:"center",baseline:"bottom",hit:false,front:true});
       continue;
     }
     if(item.kind==="highlight"){
       const endX=c.x(item.t2??item.t),endY=c.y(item.p2??item.p);
       if(!Number.isFinite(endX)||!Number.isFinite(endY))continue;
       const ref=item.spacingTime==null?NaN:c.x(item.spacingTime);
       const step=Number.isFinite(ref)?Math.min(Math.abs(ref-x),Math.abs(ref-endX)):NaN;
       const half=Number.isFinite(step)&&step>0?Math.max(2,step*.43):4;
       out.push({kind:"rect",from:[Math.min(x,endX)-half,Math.min(y,endY)-2],to:[Math.max(x,endX)+half,Math.max(y,endY)+2],fill:item.fill,stroke:{color:item.color,width:2},hit:false});
       if(item.label)out.push({kind:"text",at:[(x+endX)/2,Math.min(y,endY)-4],text:item.label,color:item.color,size:11,align:"center",baseline:"bottom",hit:false,front:true});
       continue;
     }
     const x2=item.extend&&item.kind==="box"?c.width:item.t2==null?x:c.x(item.t2),y2=item.p2==null?y:c.y(item.p2);
     if(item.kind==="text") {out.push({kind:"text",at:[x,y],text:item.label??"",color:item.color,size:10,align:"center",baseline:"bottom",hit:false,front:true});continue;}
     if(!Number.isFinite(x2)||!Number.isFinite(y2))continue;
     const stroke={color:item.color,width:1,dash:item.dashed?"dashed":"solid"};
     if(item.kind==="box")out.push({kind:"rect",from:[x,y],to:[Math.max(x+1,x2),y2],fill:item.fill,stroke,hit:false});
     else out.push({kind:"line",from:[x,y],to:[Math.max(x+1,x2),y2],stroke,extend:item.extend?"right":undefined,hit:false});
     if(item.label)out.push({kind:"text",at:[(/^(?:\S+) (?:PL|IPL|IPH|Liquidity|Untapped) /.test(item.label)?Math.max(0,x):x)+4,item.kind==="box"?Math.min(y,y2)-2:y-2],text:item.label,color:item.color,size:10,baseline:"bottom",hit:false,front:true});
   }
   out.push(...battleOverlay);
   // Offset compact callouts away from wicks and stack nearby labels.
   const slots:{x:number;y:number;w:number}[]=[];
   for(const m of (c.props.storyMarks??[]) as Story["marks"]){
     const x=c.x(m.time),y=c.y(m.price);
     if(!Number.isFinite(x)||!Number.isFinite(y)||x<0||x>c.width)continue;
     if(m.section){
       const from=c.x(m.section.from),level=c.y(m.section.level);
       if(Number.isFinite(from)&&Number.isFinite(level)){
         out.push({kind:"line",from:[Math.max(0,from-4),level],to:[x+4,level],
           stroke:{color:"#f6ab75",width:1,dash:"dashed"},hit:false,front:true});
       }
     }
     const w=m.label.length*6.5+12;
     const cx=Math.max(w/2,Math.min(c.width-w/2,x)),side=m.above?-1:1;
     let cy=y+side*33;
     for(let i=0;i<5&&slots.some(s=>Math.abs(s.x-cx)<(w+s.w)/2+4&&Math.abs(s.y-cy)<19);i++)cy+=side*20;
     if(cy<10||cy>c.height-10)continue;
     slots.push({x:cx,y:cy,w});
     const ink=m.label.startsWith("T")?"#ffdb74":m.above?"#f9b79a":"#7ae9ce";
     out.push({kind:"line",from:[x,y],to:[cx,cy-side*8],stroke:{color:ink,width:1},hit:false,front:true});
     out.push({kind:"rect",from:[cx-w/2,cy-8],to:[cx+w/2,cy+8],fill:"#101923ed",hit:false,front:true});
     out.push({kind:"text",at:[cx,cy],text:m.label,color:ink,size:10,align:"center",baseline:"middle",hit:false,front:true});
   }
   for(const z of c.props.majorLows??[]){
     const x=c.x(z.time), top=c.y(z.top), bottom=c.y(z.floor);
     if(![x,top,bottom].every(Number.isFinite)||x>=c.width)continue;
     const start=Math.max(0,x),width=c.width-start;
     out.push({kind:"rect",from:[start,top],to:[c.width,bottom],fill:"#ffffff24",stroke:{color:"#ffffff",width:1.3},hit:false});
     const size=Math.min(11,Math.round(bottom-top),Math.floor(width/35));
     if(size>=8)out.push({kind:"text",at:[start+width/2,(top+bottom)/2],text:majorLabel,color:"#ffffff",size,align:"center",baseline:"middle",hit:false,front:true});
     else if(width>=60 && bottom-top>=8)out.push({kind:"text",at:[start+width/2,(top+bottom)/2],text:"MAJOR PL",color:"#ffffff",size:8,align:"center",baseline:"middle",hit:false,front:true});
   }
   if(c.props.equalPairs)out.push(...liquidityShapes(c,c.props.equalPairs,c.props.liveWick,c.props.markersOnly));
   out.push(...tapeShapes(c,c.props.tapePins??[],c.props.tapeHeightPct,c.props.tapeBars));
   return out;
 }});
 registered=true;
}
export default function VelaViewport({onStory,showStory,symbol,timeframe,visibility,chartSettings,onChartSettingsChange,feed,orders,onAlertDraft,onCrosshairInfo,onFailure}:Props){
 const showStoryRef=useRef(showStory);
 const reversalStatus=useReversalProjection(feed,symbol,timeframe,!!visibility.reversalProjection);
 const host=useRef<HTMLDivElement>(null), visibilityRef=useRef(visibility), failureRef=useRef(onFailure), refreshRef=useRef<(()=>void)|null>(null);
 const [status,setStatus]=useState("Loading Vela…");
 const [orderChart,setOrderChart]=useState<any>(null);
 const [toolsOpen,setToolsOpen]=useState(false);
 const [lineMode,setLineMode]=useState<LineLabelMode>(readLineLabels);
 useEffect(()=>{if(host.current)setLineLabels(host.current,lineMode);},[lineMode]);
 const [settingsOpen,setSettingsOpen]=useState(false);
 const sessionOptions:SessionSettings=chartSettings.sessionBands;
 const [sweepRows,setSweepRows]=useState<Sweep[]>([]);
 const sessionSettingsRef=useRef<SessionSettings>(chartSettings.sessionBands);
 const sessionRefreshRef=useRef<(()=>void)|null>(null);
 const updateSessionSettings=(patch:Partial<SessionSettings>)=>onChartSettingsChange({...chartSettings,sessionBands:{...chartSettings.sessionBands,...patch}});
 useEffect(()=>{sessionSettingsRef.current=chartSettings.sessionBands;sessionRefreshRef.current?.();},[chartSettings.sessionBands]);
 const [pineOpen,setPineOpen]=useState(false);
 const [pineCode,setPineCode]=useState(loadPineDraft);
 const [pineBusy,setPineBusy]=useState(false);
 const [pineMessage,setPineMessage]=useState("Run a script to add it to the chart.");
 const pineRunRef=useRef<((source:string)=>Promise<void>)|null>(null);
 const pineRemoveRef=useRef<(()=>void)|null>(null);
 const pineActiveSource=useRef<string|null>(loadPineActive());
 const [csmaEnabled,setCsmaEnabled]=useState(loadCsmaEnabled);
 const csmaEnabledRef=useRef(csmaEnabled);
 const [csmaStatus,setCsmaStatus]=useState("Loading");
 const [luxStructureStatus,setLuxStructureStatus]=useState("Loading");
 const csmaToggleRef=useRef<(()=>void)|null>(null);
 const savePine=()=>{try{localStorage.setItem(PINE_DRAFT_KEY,pineCode);setPineMessage("Script saved in this browser.");}catch(e){setPineMessage(`Save failed: ${pineError(e)}`);}};
 const [toolReady,setToolReady]=useState(false);
 const toolRef=useRef<((id:string)=>void)|null>(null);
 const [activeTool,setActiveTool]=useState<string|null>(null);
 const [selectedCount,setSelectedCount]=useState(0);
 const [freePan,setFreePan]=useState(true);
 const freePanRef=useRef(true);
 const [revision,setRevision]=useState(0);
 const autoPriceRef=useRef(true);
 const [autoPrice,setAutoPrice]=useState(true);
 const preservedRange=useRef<any>(null);
 useEffect(()=>{showStoryRef.current=showStory;refreshRef.current?.();},[showStory]);
 useEffect(()=>{visibilityRef.current=visibility;refreshRef.current?.();},[visibility]);
 useEffect(()=>{if(!pineBusy)refreshRef.current?.();},[pineBusy]);
 useEffect(()=>{failureRef.current=onFailure;},[onFailure]);
 useEffect(()=>{
   const minutes=Number(velaInterval(timeframe));
   if(!symbol || !(minutes>0 && minutes<1440))return;
   const loader=createTapeHistoryLoader(symbol,API_BASE);
   let last:number|undefined;
   const sync=(force=false)=>{
     const bars=feed.snapshot(symbol,timeframe),tail=bars.at(-1)?.time;
     if(force||tail!==last){last=tail;loader.update(bars,minutes);}
   };
   sync(true);
   const off=feed.subscribe(symbol,timeframe,(kind)=>{if(kind==="history")sync(true);else if(kind==="bar")sync();});
   return()=>{off();loader.dispose();};
 },[symbol,timeframe,feed]);
 useEffect(()=>{
   let dead=false, ready=false, workspace:any=null, chart:any=null, worker:Worker|null=null, offFeed:(()=>void)|null=null, resize:ResizeObserver|null=null, saveTimer:number|undefined, timer:number|undefined, workTimer:number|undefined;
   let overlayId:string|undefined, running=false, queued=false, job=0, lastKey="", latest:PaintItem[]=[];
   let selectedIds:string[]=[], repairQueued=false, overlayPainting=false;
   let alertSyncTimer:number|undefined;
   let alertQueue:Promise<void>=Promise.resolve();
   const monitored=new Map<string,string|null>();
   let knownLocal=new Set<string>();
    // Read the actual candle from the same Alpaca feed used by Vela.
    // Vela timestamps are milliseconds; Adaline CrosshairInfo uses seconds.
    let hoveredTime:number|null=null;
    let lastInfoKey:string|undefined;
    const publishCrosshair=()=>{
      if(dead)return;
      const bars=feed.snapshot(symbol,timeframe);
      const bar=(hoveredTime===null?undefined:bars.find(b=>b.time===hoveredTime))??bars.at(-1);
      const info:CrosshairInfo|null=bar?{time:bar.time/1000 as CleanBar["time"],open:bar.open,high:bar.high,low:bar.low,close:bar.close,range:bar.high-bar.low,volume:bar.volume}:null;
      const key=JSON.stringify(info);
      if(key!==lastInfoKey){lastInfoKey=key;onCrosshairInfo(info);}
    };
   let sessionPaint:SessionPaint|null=null,sessionTail:number|undefined,sessionFirst:number|undefined,sessionCount=-1,sessionConfig:SessionSettings|undefined;
   let sessionHigh:number|undefined,sessionLow:number|undefined;
   let readSweeps:ReturnType<typeof prepareSweeps>|undefined, sweepVersion=-1;
   let majorLows:ReturnType<typeof majorSweepLows>=[];
   let significantSweeps:Sweep[]=[], chartReclaims:Sweep[]=[], traded=false;
   setSweepRows([]);
   setToolReady(false);setActiveTool(null);setSelectedCount(0);
   let pineHandle:any=null, csmaHandle:any=null, luxStructureHandle:any=null, pineEngineReady=false, pineRunning=false;
   let luxStructureAttempted=false;
   setLuxStructureStatus(visibilityRef.current.marketStructure?"Loading":"Off");
   let pineFetchHistory:((ticker:string,tf:string,range:PineHistoryRange)=>Promise<VelaBar[]>)|null=null;
   let pineTrace="";
   const pineHistoryStats=new Map<string,string>();
   setPineBusy(false);
   setPineMessage(pineActiveSource.current?"Restoring script...":"Run a script to add it to the chart.");
   setCsmaStatus(csmaEnabledRef.current?"Loading":"Off");
   const runPine=async(source:string,restoring=false,builtIn=false,nativeStructure=false)=>{
     if(dead||!ready||!chart||pineRunning)return;
     if(!source.trim()){setPineMessage("Enter a Pine script first.");return;}
     if(!nativeStructure&&!builtIn&&isLuxAlgoStructureSource(source)){
       setPineMessage("LuxAlgo SMC is managed by the Market Structure study toggle. No duplicate added.");return;
     }
     if(!builtIn&&csmaHandle&&chart.indicators().some((h:any)=>h.id===csmaHandle.id)&&isOriginalCsma(source)){
       setPineMessage("Adaline CSMA 50/200 is already enabled as a built-in study.");return;
     }
     pineRunning=true;pineTrace="";pineHistoryStats.clear();setPineBusy(true);
     if(nativeStructure)setLuxStructureStatus("Loading");else if(builtIn)setCsmaStatus("Loading");else setPineMessage("Running Pine script...");
     try{
       if(!pineEngineReady){
         const {PineWorkerEngine}=await import("@luxalgo/vela-pinets");
         if(dead)return;
         if(typeof chart.registerEngine!=="function"||typeof chart.runIndicator!=="function")throw Error("Pine API unavailable in this Vela version");
         const engine=new PineWorkerEngine();
         const execute=engine.execute.bind(engine);
         engine.execute=(req,handlers)=>{
           const originalFetch=req.fetchSeries;
           // Explicitly supply the secondary-series gateway at the engine boundary.
           // Primary chart bars still come from Vela's existing feed.
           const fetchSeries:NonNullable<typeof req.fetchSeries>=async(ticker,tf,range)=>{
             if(dead)return [];
             const name=String(ticker), interval=String(tf);
             const same=name.toUpperCase().split(":").at(-1)===symbol.toUpperCase();
             const supported=!!pineHistorySpec(interval,range??{},Date.now());
             pineTrace=`${name} ${interval}: requesting history`;
             console.info("[Adaline Pine gateway]",name,interval,range);
             try{
               const rows=same&&supported&&pineFetchHistory
                 ? await pineFetchHistory(name,interval,range??{})
                 : originalFetch ? await originalFetch(ticker,tf,range) : [];
               pineTrace=`${name} ${interval}: ${rows.length} candles${same&&supported&&pineHistoryStats.has(velaInterval(interval))?" | "+pineHistoryStats.get(velaInterval(interval)):""}`;
               console.info("[Adaline Pine gateway]",pineTrace);
               return rows;
             }catch(error){pineTrace=`${name} ${interval}: ${pineError(error)}`;console.warn("[Adaline Pine gateway]",error);throw error;}
           };
           // Read-only diagnostic of the existing native indicator execution.
            // The original renderer still receives the unmodified model.
            let auditSession:ReturnType<typeof execute>|undefined;
            let auditBusy=false,auditLastBar=-1,auditReports=0,auditLastAttempt=0;
            const auditExpected:string[]=["Bridge_swingHigh_price","Bridge_swingHigh_time","Bridge_swingLow_price","Bridge_swingLow_time","Bridge_internalHigh_price","Bridge_internalHigh_time","Bridge_internalLow_price","Bridge_internalLow_time","Bridge_swing_bias","Bridge_swingBullishBOS","Bridge_swingBullishCHoCH","Bridge_swingBearishBOS","Bridge_swingBearishCHoCH","Bridge_internal_bias","Bridge_internalBullishBOS","Bridge_internalBullishCHoCH","Bridge_internalBearishBOS","Bridge_internalBearishCHoCH","Bridge_bar_time","Bridge_bar_index"];
            auditSession=execute({...req,fetchSeries},{...handlers,onModel(model){
              handlers.onModel(model);
              if(dead||!/^Smart Money Concepts(?:\s|$)/.test(model.title)||auditBusy||(!junsTraceEnabled(symbol,timeframe)&&auditReports>=3)||Date.now()-auditLastAttempt<1000)return;
              auditBusy=true;auditLastAttempt=Date.now();
              void Promise.resolve().then(async()=>{
                if(dead)return;
                if(!auditSession?.getContext){console.warn("[LuxAlgo Bridge Audit] getContext unavailable");auditReports=3;return;}
                const ctx=await auditSession.getContext(["plots","barIndex","meta"]);
                if(dead||!ctx)return;
                const missing=auditExpected.filter(k=>!Array.isArray(ctx.plots?.[k])||!ctx.plots[k].length);
                const tail=ctx.plots?.Bridge_bar_time?.at(-1);
                const tailTime=typeof tail?.value==="number"?tail.value:-1;
                if(!junsTraceEnabled(symbol,timeframe)&&!missing.length&&tailTime===auditLastBar)return;
                const details=Object.fromEntries(auditExpected.map(k=>{
                  const values=ctx.plots?.[k]??[];
                  return [k,{count:values.length,first:values[0],last:values.at(-1),ones:/(BOS|CHoCH)$/.test(k)?values.filter(v=>v.value===1).length:undefined}];
                }));
                const clock=ctx.plots?.Bridge_bar_time??[];
                const clockAligned=clock.length>0&&clock.every(v=>v.time===v.value);
                const seriesAligned=!missing.length&&auditExpected.every(k=>ctx.plots[k].length===clock.length&&ctx.plots[k].every((v,i)=>v.time===clock[i].time));

                if(junsTraceEnabled(symbol,timeframe)){
                  const traceNames=Array.from(JUNS_TRACE_PINE.matchAll(/title="(JTrace_[^"]+)"/g),m=>m[1]);
                  const keys=[...auditExpected,...traceNames];
                  const series=Object.fromEntries(keys.map(k=>[k,(ctx.plots?.[k]??[]).map(v=>[v.time,typeof v.value==="number"&&Number.isFinite(v.value)?v.value:null])]));
                  const trace={schema:1,symbol,timeframe,barIndex:ctx.barIndex,tailTime,keys,missing:keys.filter(k=>!Array.isArray(ctx.plots?.[k])),counts:Object.fromEntries(keys.map(k=>[k,series[k].length])),series};
                  (window as unknown as {__adalineJunsTrace:typeof trace}).__adalineJunsTrace=trace;
                  console.info("[JUNS Protected Trace]",JSON.stringify({symbol,timeframe,barIndex:ctx.barIndex,tailTime,missing:trace.missing,counts:trace.counts}));
                }
                console.info("[LuxAlgo Bridge Audit]",JSON.stringify({symbol,timeframe,barIndex:ctx.barIndex,tailTime,missing,clockAligned,seriesAligned,keys:Object.keys(ctx.plots??{}),details}));
                auditLastBar=tailTime;auditReports++;
              }).catch(error=>{if(!dead)console.warn("[LuxAlgo Bridge Audit]",pineError(error));}).finally(()=>{auditBusy=false;});
            }});
            return auditSession;
         };
         chart.registerEngine("pine",engine);pineEngineReady=true;
       }
       const result=await chart.runIndicator(source,{language:"pine"});
       if(dead)return;
       if(!result?.ok||!result.handle)throw Error(pineError(result?.error??"Pine execution failed"));
       const next=result.handle;
       if(nativeStructure){
         luxStructureHandle=next;
         if(!visibilityRef.current.marketStructure){next.remove();luxStructureHandle=null;luxStructureAttempted=false;setLuxStructureStatus("Off");return;}
         if(typeof next.on==="function")disposers.push(next.on("error",(event:any)=>{
           if(!dead&&luxStructureHandle===next){const message=pineError(event?.error??event);setLuxStructureStatus(`Error: ${message}`);console.warn("[LuxAlgo SMC]",message);}
         }));
         setLuxStructureStatus("Pine applied - verify chart");
         console.info("[LuxAlgo SMC] native Pine applied",symbol,timeframe);
         return;
       }
       if(builtIn){
         if(csmaHandle&&csmaHandle.id!==next.id&&chart.indicators().some((h:any)=>h.id===csmaHandle.id))csmaHandle.remove();
         csmaHandle=next;
         if(typeof next.on==="function")disposers.push(next.on("error",(event:any)=>{if(!dead&&csmaHandle===next)setCsmaStatus(`Error: ${pineError(event?.error??event)}`);}));
         // Migrate only an exact match of our old CSMA script; preserve its editor draft.
         const oldSource=pineActiveSource.current;
         if(oldSource&&isOriginalCsma(oldSource)){
           if(pineHandle&&pineHandle.id!==next.id&&chart.indicators().some((h:any)=>h.id===pineHandle.id))pineHandle.remove();
           pineHandle=null;pineActiveSource.current=null;storePineActive(null);
           setPineMessage("CSMA is now a built-in Adaline study. Your saved draft is unchanged.");
         }
         setCsmaStatus("Applied");
         console.info("[Adaline CSMA] applied",symbol,timeframe,pineTrace);
         return;
       }
       if(pineHandle&&pineHandle.id!==next.id&&chart.indicators().some((h:any)=>h.id===pineHandle.id))pineHandle.remove();
       pineHandle=next;pineActiveSource.current=source;
       const saved=storePineActive(source);
       if(!restoring){try{localStorage.setItem(PINE_DRAFT_KEY,source);}catch{}}
       if(typeof next.on==="function")disposers.push(next.on("error",(event:any)=>{if(!dead&&pineHandle===next)setPineMessage(`Pine error: ${pineError(event?.error??event)}`);}));
       const note=pineTrace||(source.includes("request.security")?"No secondary fetch observed during initial run.":"");
       setPineMessage((saved?"Script applied. Automatically restored on stock/timeframe changes.":"Script applied for this browser session; persistent storage unavailable.")+(note?" | "+note:""));
     }catch(e){if(!dead){
       const message=`${pineError(e)}${pineTrace?" | "+pineTrace:""}`;
       if(nativeStructure){setLuxStructureStatus(`Error: ${message}`);console.warn("[LuxAlgo SMC]",message);}
       else if(builtIn){setCsmaStatus(`Error: ${message}`);console.warn("[Adaline CSMA]",message);}else setPineMessage(`Pine error: ${message}`);
     }}
     finally{pineRunning=false;if(!dead)setPineBusy(false);}
   };
   const toggleCsma=()=>{
     if(dead||!ready||!chart||pineRunning)return;
     try{
       if(csmaEnabledRef.current){
         if(csmaHandle&&chart.indicators().some((h:any)=>h.id===csmaHandle.id))csmaHandle.remove();
         csmaHandle=null;csmaEnabledRef.current=false;setCsmaEnabled(false);saveCsmaEnabled(false);setCsmaStatus("Off");
       }else{
         csmaEnabledRef.current=true;setCsmaEnabled(true);saveCsmaEnabled(true);void runPine(CSMA_SOURCE,true,true);
       }
     }catch(e){setCsmaStatus(`Error: ${pineError(e)}`);}
   };
   const removePine=()=>{
     if(dead||pineRunning)return;
     try{if(pineHandle&&chart?.indicators().some((h:any)=>h.id===pineHandle.id))pineHandle.remove();pineHandle=null;pineActiveSource.current=null;const cleared=storePineActive(null);setPineMessage(cleared?"Pine script removed. Auto-restore disabled.":"Pine script removed for this session; persistent storage could not be cleared.");}
     catch(e){setPineMessage(`Remove failed: ${pineError(e)}`);}
   };
   const savedKey=`adaline.vela.drawings.v1.${symbol}`;
   const disposers:(()=>void)[]=[];
   const report=(message:string)=>{if(!dead)setStatus(message);};
   const fail=(message:string)=>{if(!dead){report(message);failureRef.current(message);}};
   const persist=()=>{if(!chart||!ready)return;try{const doc=chart.drawings.toJSON();if(Array.isArray(doc?.drawings)){doc.drawings=doc.drawings.filter((d:any)=>!isProtectedDrawing(d)&&d.id!==overlayId);localStorage.setItem(savedKey,JSON.stringify(doc));}}catch(e){console.warn("[Vela drawing save]",e);}};
   const scheduleSave=()=>{window.clearTimeout(saveTimer);saveTimer=window.setTimeout(persist,300);};
   const drawingSnapshot=():any[]=>{
     try{const doc=chart?.drawings?.toJSON?.();return Array.isArray(doc?.drawings)?doc.drawings:[];}catch{return [];}
   };
   const geometrySnapshot=()=>{
     const geometries=drawingSnapshot().map(velaAlertGeometry).filter((g):g is VelaAlertGeometry=>g!==null);
     return new Map(geometries.map(g=>[g.id,g]));
   };
   const enqueueAlert=(task:()=>Promise<void>)=>{
     const step=alertQueue.then(task);
     alertQueue=step.catch(e=>{console.warn("[Vela drawing alert]",e);report("Drawing alert: "+String(e));});
     return step;
   };
   const openDrawingAlert=(drawing:any)=>{
     const g=velaAlertGeometry(drawing);
     if(!g){report("Select a price line, trendline, ray, box or Fibonacci retracement.");return;}
     void enqueueAlert(async()=>{
       // Save exact geometry before asking the backend to arm the alert.
       await saveVelaAlertGeometry(symbol,g);
       monitored.set(g.id,JSON.stringify(g));
       if(!dead)onAlertDraft(velaAlertDraft(symbol,timeframe,g));
     }).catch(()=>{});
   };
   const reconcileAlertGeometry=()=>{
     if(!chart||!ready)return;
     const current=geometrySnapshot(),previous=knownLocal;
     knownLocal=new Set(current.keys());
     // Never delete a remote record merely because another browser hasn't restored it.
     // Only reconcile alert-linked drawings and explicit removal of a known local object.
     void enqueueAlert(async()=>{
       for(const [id,fingerprint] of monitored){
         const g=current.get(id);
         if(g&&JSON.stringify(g)!==fingerprint){
           await saveVelaAlertGeometry(symbol,g);monitored.set(id,JSON.stringify(g));
         }else if(!g&&previous.has(id)&&fingerprint!==null){
           await removeVelaAlertGeometry(symbol,id);monitored.set(id,null);
         }
       }
     }).catch(()=>{});
   };
   const scheduleAlertSync=()=>{window.clearTimeout(alertSyncTimer);alertSyncTimer=window.setTimeout(reconcileAlertGeometry,220);};
   const handles=new Map<string,any>();
   let tapeMarks=readMarks(symbol);
   let volumeInPrice=true;
   let equalTail:number|undefined,equalPairs:ReturnType<typeof equalLiquidity>=[];
   let story:Story|undefined;
   let swingPoints:SwingHigh[]=[];
   let dailyHistory:ReturnType<typeof dailyProtectedHistory>=[];
   let protectionTail:number|undefined,protectionItems:PaintItem[]=[],highItems:ReturnType<typeof trackSellerZones>=[];
   // Share the same 1500-bar protection window with the shorter demand worker.
   let protectionLowKey="";
   const syncProtectionItems=(bars:readonly VelaBar[])=>{
     const tail=bars.at(-1)?.time;
     const lowKey=majorLows.map(z=>[z.time,z.confirmedAt].join(":")).join("|");
     if(tail===undefined || (protectionTail===tail && protectionLowKey===lowKey))return;
     protectionLowKey=lowKey;
     const bases=protectionBoxes(bars,timeframe);
     protectionItems=bases;
     const demandSweeps=new Set(latest.filter(item=>item.demandSweep).map(item=>item.t));
     const history=sellerBaseHistory(bars,timeframe);
     const zones=protectedLegHighBoxes(bars,timeframe,history,true,swingPoints,demandSweeps,majorLows,true);
     highItems=trackSellerZones(bars,timeframe,zones);
     if(timeframe==="1d")dailyHistory=dailyProtectedHistory(bars,highItems);
     protectionTail=tail;
   };
   let dailyWatches:ReturnType<typeof dailySqueezeWatches>=[];
   let swingDisplayKey="", swingDisplayStart=0;
   const displaySwingStart=(bars:readonly VelaBar[])=>{
     const key=[bars[0]?.time,bars.at(-1)?.time,bars.length].join(":");
     if(key!==swingDisplayKey){
       const clean=bars.map(b=>({...b,time:b.time/1000})) as CleanBar[];
       const snap=buildCanonicalStructureSnapshot(clean);
       if(timeframe==="1d")dailyWatches=dailySqueezeWatches(clean,snap.confirmedPoints,snap.asOfIndex,snap.breaks);
       const reversal=snap.breaks.filter(b=>b.layer==="major" && b.label==="mCHoCH" && b.index<=snap.asOfIndex && !snap.lines.some(l=>l.id===b.id&&l.pending)).sort((a,b)=>b.index-a.index)[0];
       let origin=reversal?.referenceIndex??0;
       if(reversal){
         for(let i=origin+1;i<=reversal.index;i++){
           if(reversal.side==="high"?bars[i].low<bars[origin].low:bars[i].high>bars[origin].high)origin=i;
         }
         if(origin>0 && (reversal.side==="high"?bars[origin].close>=bars[origin].open && bars[origin-1].close<bars[origin-1].open:bars[origin].close<=bars[origin].open && bars[origin-1].close>bars[origin-1].open))origin--;
       }else{
         const points=snap.confirmedPoints.filter(p=>p.layer==="major" && p.confirmationIndex<=snap.asOfIndex);
         origin=points.at(-2)?.index??points.at(-1)?.index??Math.max(0,snap.asOfIndex);
       }
       swingDisplayStart=bars[origin]?.time??Number.POSITIVE_INFINITY;
       swingDisplayKey=key;
     }
     return swingDisplayStart;
   };
   const paint=()=>{
     if(!ready||dead||!chart||overlayPainting)return false;
     overlayPainting=true;
     try {
       const bars=feed.snapshot(symbol,timeframe), first=bars[0];if(!first)return false;
       // Include available lead-in bars for the previous range. Never add candles to the chart.
       const sessionBars=bars.slice(-1500), lastSessionBar=sessionBars.at(-1);
       const tail=lastSessionBar?.time,head=sessionBars[0]?.time,config=sessionSettingsRef.current;
       const context=feed.context(symbol,timeframe);
       const reset=sessionTail!==tail || sessionFirst!==head || sessionCount!==sessionBars.length;
       const wick=reset || sessionHigh!==lastSessionBar?.high || sessionLow!==lastSessionBar?.low ||
         traded!==!!lastSessionBar?.volume;
       if(sessionConfig!==config || wick || sweepVersion!==context.version) {
         if(config.significantSweeps!==false && lastSessionBar) {
           if(reset || !readSweeps || sweepVersion!==context.version) {
             readSweeps=prepareSweeps(sessionBars,Number(velaInterval(timeframe)),context.data,sessionStamp);
           }
           const next=readSweeps(lastSessionBar);
           const nativeLows=majorSweepLows(sessionBars,next);
           majorLows=visibleMajorLows(nativeLows,context.data.majorSweep15??[],bars,Number(velaInterval(timeframe)));
           if(config.majorSweepSound && newMajorSweep(sessionTail,sessionBars,nativeLows) &&
              Math.abs(Date.now()-lastSessionBar.time)<90000) soundMajorSweep();
           if(reset || sessionConfig!==config || sweepVersion!==context.version) {
             chartReclaims=rangeReclaims(sessionBars,next);
           }
           if(next!==significantSweeps) {significantSweeps=next;setSweepRows(next);}
         } else if(readSweeps) {
           readSweeps=undefined; majorLows=[]; significantSweeps=[]; chartReclaims=[]; setSweepRows([]);
         }
         traded=!!lastSessionBar?.volume;
         sweepVersion=context.version;
         sessionPaint=makeSessionPaint(sessionBars,timeframe,config);
         sessionConfig=config; sessionTail=tail; sessionFirst=head; sessionCount=sessionBars.length;
         sessionHigh=lastSessionBar?.high; sessionLow=lastSessionBar?.low;
       }
       const volume=handles.get("volume") ?? chart.indicators().find((h:any)=>h.id==="adaline.volume");
       const showTape=volumeInPrice && visibilityRef.current.volume && volume?.visible!==false;
       const showPL=visibilityRef.current.demandZones;
       if(showPL)syncProtectionItems(sessionBars);
       const markersOnly=!!visibilityRef.current.marketStructure;
       const showPairs=showPL || markersOnly;
       if(showPairs && equalTail!==tail){
         equalPairs=equalLiquidity(sessionBars.slice(0,-1));
         equalTail=tail;
       }
       const sellers=showPL&&!markersOnly?visibleSellerZones(highItems,timeframe,lastSessionBar):[];
       const historicalSellers=showPL&&!markersOnly&&timeframe!=="1d"?highItems.filter(z=>z.t2!==undefined).map(z=>({...z,extend:false,label:"",color:"#d1d5db",fill:"#d1d5db20"})):[];
       const storyMarks=showStoryRef.current?story?.marks.flatMap(m=>{
         if(!/^T[0-9]/.test(m.label))return [m];
         const zone=sellers.find(z=>z.tapAt!==undefined && z.p2===m.price && z.origin===m.time);
         return zone?.tapAt!==undefined?[{...m,time:zone.tapAt}]:[];
       })??[]:[];
       const swingStart=displaySwingStart(sessionBars);
       const visibleItems:PaintItem[]=(showPL?[...latest,...protectionItems,...historicalSellers,...(timeframe==="1d"?[]:sellers)]:latest).filter(item=>item.kind==="path" || item.t>=swingStart || historicalSellers.some(z=>z===item));
       // Show daily objectives across swings. Never project a swept ceiling forward.
       if(showPL && timeframe==="1d" && lastSessionBar){
         const recent=dailyWatches.filter(z=>z.taken!==undefined).sort((a,b)=>(b.taken??0)-(a.taken??0)).slice(0,2);
         const watches=[...recent,...dailyWatches.filter(z=>z.taken===undefined).slice(0,3)];
         const origins=new Set(watches.map(z=>sessionBars[z.origin].time));
         for(const box of dailyProtectedDrawings(dailyHistory,lastSessionBar)){
           if(origins.has(box.t))continue;
           const target=sellers.find(z=>z.origin===box.t);
           if(target && box.extend)box.label=target.label;
           if(target && box.t2!==undefined && target.t>box.t2)visibleItems.push(target);
           visibleItems.push(box);
         }
         for(const z of watches){
           const end=z.taken===undefined?(lastSessionBar.high>z.top?lastSessionBar.time:undefined):sessionBars[z.taken].time;
           const prefix=end!==undefined?"High swept":lastSessionBar.high>=z.bottom?"Squeeze watch · tested":"Squeeze watch";
           visibleItems.push({kind:"box",t:sessionBars[z.origin].time,p:z.bottom,p2:z.top,t2:end,
             extend:end===undefined,color:end===undefined?"#fbbf24":"#94a3b8",fill:end===undefined?"#fbbf2414":"#94a3b810",
             dashed:true,label:prefix+" · "+z.top.toFixed(4)});
         }
       }
       const overlayProps={storyMarks:storyMarks.filter(m=>m.time>=swingStart),majorLows:majorLows.filter(z=>z.time>=swingStart),markersOnly,equalPairs:showPairs?equalPairs.filter(z=>z.first>=swingStart):[],liveWick:lastSessionBar,items:visibleItems,sessionBands:sessionPaint,significantSweeps:chartReclaims,
         tapeHeightPct:typeof volume?.inputValues==="function"?(volume.inputValues()?.heightPct??20):20,
         ...tapeOverlay(showTape?tapeMarks:[],bars,Number(velaInterval(timeframe)))};
       const existing=chart.drawings.all().find((d:any)=>d.type===OVERLAY&&d.id===overlayId)??chart.drawings.all().find((d:any)=>d.type===OVERLAY);
       overlayId=existing?.id;
       if(!overlayId){
         const d=chart.drawings.add(OVERLAY,{paneId:"price",anchors:[{time:first.time,price:first.close}],props:overlayProps});
         if(!d)throw Error("Adaline overlay could not mount");overlayId=d.id;chart.drawings.lock(d.id);
       }else chart.drawings.update(overlayId,{props:overlayProps});
     return true;
     }catch(e){report(`Vela chart ready • custom overlay unavailable: ${String(e)}`);return false;}
     finally{overlayPainting=false;}
   };
   disposers.push(watchMarks(symbol,()=>{tapeMarks=readMarks(symbol);paint();}));
   sessionRefreshRef.current=paint;
   // Native "remove all drawings" also removes locked objects. Repair only the
   // automatic overlay, once after the synchronous drawing transaction ends.
   const repairOverlay=()=>{
     if(repairQueued||dead||!ready||overlayPainting)return;
     repairQueued=true;
     queueMicrotask(()=>{repairQueued=false;if(dead||!ready||!chart)return;
       const found=chart.drawings.all().find((d:any)=>d.type===OVERLAY);
       if(!found)paint();else if(found.id!==overlayId){overlayId=found.id;paint();}
     });
   };
   const updateSelection=(ids:unknown[])=>{
     const allowed=new Set(chart.drawings.all().filter((d:any)=>!isProtectedDrawing(d)).map((d:any)=>d.id));
     selectedIds=ids.filter(isFiniteId).filter(id=>allowed.has(id));
     if(!dead)setSelectedCount(selectedIds.length);
   };
   const syncTool=()=>{
     const id=chart.drawings.getTool?.()??null;
     if(!dead)setActiveTool(typeof id==="string"?id:null);
     if(repeatTool(id)&&chart.drawings.getStayMode?.()!==true)chart.drawings.setStayMode?.(true);
   };
   const rendererSet=(key:string,value:unknown)=>{
     const renderer=chart?.renderer;
     if(typeof renderer?.set!=="function"||(typeof renderer.supports==="function"&&!renderer.supports(key)))return false;
     renderer.set(key,value);
     if(key==="autoScale"&&typeof value==="boolean"){autoPriceRef.current=value;if(!dead)setAutoPrice(value);}
     return true;
   };
   const action=(id:string)=>{
     if(dead||!ready||!chart)return;
     try{
       const drawings=chart.drawings;
       if(id==="clear-all"||id==="clear-selected"){
         const selected=new Set(selectedIds);
         const ids:string[]=drawings.all().filter((d:any)=>!isProtectedDrawing(d)&&(id==="clear-all"||selected.has(d.id))).map((d:any)=>d.id).filter(isFiniteId);
         if(ids.length){
           if(typeof drawings.removeMany==="function")drawings.removeMany(ids);
           else for(const item of ids)drawings.remove(item);
           updateSelection([]);persist();repairOverlay();
         }
         return;
       }
       if(id==="cursor"){drawings.setTool(null);drawings.setStayMode?.(false);syncTool();return;}
       if(id==="undo"){drawings.undo?.();repairOverlay();return;}
       if(id==="reset-view"){
         rendererSet("autoScale",true);
         if(typeof chart.setVisibleRangePreset==="function")chart.setVisibleRangePreset("ALL");
         else{const bars=feed.snapshot(symbol,timeframe);if(bars.length>1)chart.setVisibleRange?.({from:bars[0].time,to:bars.at(-1)!.time});}
         return;
       }
       if(id==="auto-scale"){rendererSet("autoScale",true);return;}
       if(id==="toggle-price-scale"){
         const active=chart.renderer?.get?.("autoScale");
         rendererSet("autoScale",!(typeof active==="boolean"?active:autoPriceRef.current));return;
       }
       if(id==="drawing-alert"){
         const drawing=selectedIds.length===1?drawingSnapshot().find(d=>d.id===selectedIds[0]):undefined;
         openDrawingAlert(drawing);return;
       }
       if(id==="free-pan"){
         const next=!freePanRef.current;
         if(rendererSet("freePan",next?freePanGesture:false)){freePanRef.current=next;setFreePan(next);}
         else report("Free pan unavailable in this Vela renderer");
         return;
       }
       if(!ADALINE_TOOLS.some(t=>t.id===id))return;
       if(repeatTool(id))drawings.setStayMode?.(true);
       else drawings.setStayMode?.(false);
       drawings.setTool(id);syncTool();
     }catch(e){report(`Vela tool error: ${String(e)}`);}
   };
   // Load once per completed 15m interval, independently of live ticks.
   let requestedEnd=0,sourceEnd=0,fiveMinuteBars:CleanBar[]=[];
   let sourceAbort:AbortController|undefined;
   disposers.push(()=>sourceAbort?.abort());
   const run=()=>{
     if(dead||!ready||!worker)return;
     const history=feed.snapshot(symbol,timeframe),data=history.slice(-1000);if(data.length<3)return;
     const v=visibilityRef.current;
     const context=feed.context(symbol,timeframe);
     const end=data[data.length-2].time+900000;
     if(timeframe==="15m" && requestedEnd!==end){
       requestedEnd=end;
       sourceAbort?.abort();
       const controller=sourceAbort=new AbortController();
       void fetchBars(symbol,"5m",{session:"extended",lookback:"14d",limit:5000,signal:controller.signal})
         .then(response=>{
           if(dead||controller.signal.aborted||requestedEnd!==end)return;
           const raw=Array.isArray(response)?response:response?.bars??[];
           fiveMinuteBars=selectPineBars(raw,{to:end-300000},1499,0)
             .map(b=>({...b,time:b.time/1000 as CleanBar["time"]}));
           sourceEnd=end;
           lastKey="";
           run();
         }).catch(error=>{if(!controller.signal.aborted)console.warn("5m trap history unavailable",error);});
     }
     const key=JSON.stringify([data[0].time,data.at(-2)?.time,data.length,v,context.version,(v.ema9||v.ema20||v.ema50)?data.at(-1)?.close:null]);
     if(key===lastKey)return;
     if(running){queued=true;return;}
     running=true;lastKey=key;const id=++job;
     const bars=data.map(b=>({...b,time:b.time/1000 as CleanBar["time"]}));
     // The original LuxAlgo Pine indicator is the only visible market structure overlay in Vela.
     // Adaline custom studies still use their existing port pending a validated Pine event bridge.
     // The extra reference bars are only needed on the chart thread.
     const studyContext:VelaStudyContext={...context.data};
     delete studyContext.historicalSourceBars;
     {
       syncProtectionItems(history);
       studyContext.demandStartMs=protectionItems.length?Math.min(...protectionItems.map(z=>z.t)):null;
     }
     worker.postMessage({id,bars,fiveMinuteBars:sourceEnd===end?fiveMinuteBars:undefined,visibility:{...v,marketStructure:false},timeframe,context:studyContext});
     fiveMinuteBars=[]; // Worker caches the result for this closed interval.
     workTimer=window.setTimeout(()=>{worker?.terminate();worker=null;running=false;report("Vela ready • custom study worker timed out; use Order controls for legacy studies");},20000);
   };
   const syncIndicators=()=>{
     if(!chart||!ready||dead)return;
     const v=visibilityRef.current;

     /* ADALINE_RECOVERY_EMA */
     for(const h of chart.indicators())if(["adaline.ema9","adaline.ema20","adaline.ema50"].includes(h.id))h.remove();     for(const [key,enabled,type,inputs] of [["vwap",v.vwap,"vwap",{bullColor:"#3b82f6",bearColor:"#3b82f6",color:"#3b82f6",band1:false,band2:false,band3:false,fill:false}],["volume",v.volume,"volume",{}]] as const){
       try{let h=handles.get(key);if(h&&!chart.indicators().some((i:any)=>i.id===h.id)){handles.delete(key);h=undefined;}if(enabled&&!h){h=chart.addNativeIndicator(type,{id:`adaline.${key}`,inputs});handles.set(key,h);}if(h&&h.visible!==enabled)h.setVisible(enabled);}catch(e){console.warn("[Vela indicator]",key,e);}
     }
   };
   const syncLuxStructure=async()=>{
     if(dead||!ready||!chart)return;
     try{
       const attached=luxStructureHandle&&chart.indicators().some((h:any)=>h.id===luxStructureHandle.id);
       if(luxStructureHandle&&!attached){luxStructureHandle=null;luxStructureAttempted=false;}
       if(!visibilityRef.current.marketStructure){
         if(luxStructureHandle){luxStructureHandle.remove();luxStructureHandle=null;}
         luxStructureAttempted=false;setLuxStructureStatus("Off");return;
       }
       if(pineRunning||luxStructureHandle||luxStructureAttempted)return;
       luxStructureAttempted=true;
       await runPine(LUXALGO_STRUCTURE_SOURCE+PROTECTED_STRUCTURE_SOURCE+(junsTraceEnabled(symbol,timeframe)?JUNS_TRACE_PINE:"")+"\nplot(swingHigh.currentLevel, title=\"Bridge_swingHigh_price\", display=display.none)\nplot(swingHigh.barTime, title=\"Bridge_swingHigh_time\", display=display.none)\nplot(swingLow.currentLevel, title=\"Bridge_swingLow_price\", display=display.none)\nplot(swingLow.barTime, title=\"Bridge_swingLow_time\", display=display.none)\nplot(internalHigh.currentLevel, title=\"Bridge_internalHigh_price\", display=display.none)\nplot(internalHigh.barTime, title=\"Bridge_internalHigh_time\", display=display.none)\nplot(internalLow.currentLevel, title=\"Bridge_internalLow_price\", display=display.none)\nplot(internalLow.barTime, title=\"Bridge_internalLow_time\", display=display.none)\nplot(swingTrend.bias, title=\"Bridge_swing_bias\", display=display.none)\nplot(currentAlerts.swingBullishBOS ? 1 : 0, title=\"Bridge_swingBullishBOS\", display=display.none)\nplot(currentAlerts.swingBullishCHoCH ? 1 : 0, title=\"Bridge_swingBullishCHoCH\", display=display.none)\nplot(currentAlerts.swingBearishBOS ? 1 : 0, title=\"Bridge_swingBearishBOS\", display=display.none)\nplot(currentAlerts.swingBearishCHoCH ? 1 : 0, title=\"Bridge_swingBearishCHoCH\", display=display.none)\nplot(internalTrend.bias, title=\"Bridge_internal_bias\", display=display.none)\nplot(currentAlerts.internalBullishBOS ? 1 : 0, title=\"Bridge_internalBullishBOS\", display=display.none)\nplot(currentAlerts.internalBullishCHoCH ? 1 : 0, title=\"Bridge_internalBullishCHoCH\", display=display.none)\nplot(currentAlerts.internalBearishBOS ? 1 : 0, title=\"Bridge_internalBearishBOS\", display=display.none)\nplot(currentAlerts.internalBearishCHoCH ? 1 : 0, title=\"Bridge_internalBearishCHoCH\", display=display.none)\nplot(time, title=\"Bridge_bar_time\", display=display.none)\nplot(bar_index, title=\"Bridge_bar_index\", display=display.none)\n",true,false,true);
     }catch(e){setLuxStructureStatus(`Error: ${pineError(e)}`);}
   };
   refreshRef.current=()=>{syncIndicators();paint();run();void syncLuxStructure();};
   const boot=async()=>{
     try{
       const [{VelaWorkspace},{defineDrawing,registerDrawingAction,registerRendererLayer}]=await Promise.all([import("@luxalgo/vela/workspace"),import("@luxalgo/vela/plugin")]);
       if(dead||!host.current)return;
       if(!registered)registerRendererLayer(lineAngleLayer);
       setupOverlay(defineDrawing as unknown as (definition:any)=>unknown);
       const angleLabels=lineLabelEvents(host.current);
       const normalize=velaInterval;
       const matches=(ticker:string,tf:string)=>ticker.toUpperCase().split(":").at(-1)===symbol.toUpperCase()&&normalize(tf)===normalize(timeframe);
       const pineHistoryAbort=new AbortController();
       disposers.push(()=>pineHistoryAbort.abort());
       const pendingHistory=new Map<string,Promise<unknown[]>>();
       const secondaryBars=async(ticker:string,tf:string,range:PineHistoryRange):Promise<VelaBar[]>=>{
         if(dead||ticker.toUpperCase().split(":").at(-1)!==symbol.toUpperCase())return [];
         const spec=pineHistorySpec(tf,range,Date.now());
         if(!spec)return [];
         const key=`${spec.timeframe}|${spec.lookback}|${spec.session}`;
         let pending=pendingHistory.get(key);
         if(!pending){
           pending=fetchBars(symbol,spec.timeframe,{lookback:spec.lookback,limit:spec.limit,session:spec.session,signal:pineHistoryAbort.signal})
             .then(response=>{const rows=Array.isArray(response)?response:response?.bars??[];console.info("[Vela Pine history]",symbol,spec.timeframe,spec.lookback,rows.length);return rows;})
             .finally(()=>pendingHistory.delete(key));
           pendingHistory.set(key,pending);
         }
         try{
           const rows=await pending;if(dead)return [];
           const selected=selectPineBars(rows,range,spec.count,spec.warmup);
           const prior=Number.isFinite(range.from)?selected.filter(b=>b.time<range.from!).length:0;
           const detail=`API ${rows.length}; warm-up ${prior}; lookback ${spec.lookback}`;
           pineHistoryStats.set(velaInterval(tf),detail);
           console.info("[Adaline Pine warm-up]",symbol,tf,range,detail,"returned",selected.length);
           return selected;
         }
         catch(error){if(dead)return [];console.warn("[Vela Pine history]",symbol,tf,error);throw error;}
       };
       pineFetchHistory=secondaryBars;
       const provider={listSymbols:async()=>[{ticker:symbol.toUpperCase(),type:"stock"}],getBars(ticker:string,tf:string,range:PineHistoryRange={}){
         if(!matches(ticker,tf))return secondaryBars(ticker,tf,range);
         const get=()=>feed.snapshot(symbol,timeframe).filter(b=>b.time>=(range.from??0)&&b.time<=(range.to??Infinity)).slice(-Math.max(1,range.limit??1500));
         const existing=feed.snapshot(symbol,timeframe);if(existing.length)return Promise.resolve(get());
         return new Promise<VelaBar[]>(resolve=>{let done=false;let stop:()=>void=()=>{};const finish=()=>{if(done)return;done=true;stop();window.clearTimeout(wait);resolve(dead?[]:get());};const wait=window.setTimeout(finish,12000);stop=feed.subscribe(symbol,timeframe,(kind)=>{if(kind==="history")finish();});disposers.push(finish);});
       },subscribe(ticker:string,tf:string,onBar:(bar:VelaBar)=>void){if(!matches(ticker,tf))return ()=>{};return feed.subscribe(symbol,timeframe,(kind,b)=>{if(!dead&&kind==="bar"&&b)onBar(b);});}};
       // Register with Vela's native toolbar, settings and right-click menu before
       // creating the shell. A fallback in Adaline Tools remains available.
       try{disposers.push(registerDrawingAction({
         id:"adaline.create-drawing-alert",icon:"bell",label:"Create Alert",
         surfaces:["toolbar","settings","menu"],
         when:d=>velaAlertGeometry(d)!==null,
         run:(_ctx,d)=>openDrawingAlert(d)
       }));}catch(e){console.warn("[Vela drawing action]",e);}
       workspace=new VelaWorkspace(host.current,{layout:false,symbol:`ALPACA:${symbol}`,timeframe,theme:"dark",bars:1000,live:true,session:"extended",volume:false,nativeBackend:"auto",freePan:freePanRef.current?freePanGesture:false,drawings:true,providers:{alpaca:()=>provider},timezone:"America/Los_Angeles",locale:"en-US",hourCycle:"h12",persist:false,topbar:{left:["style","indicators","undo-redo"],right:["panels","screenshot"]}} as any);
       chart=workspace.chart;
       if(!chart)throw Error("Vela workspace has no active chart");
       // A market change from Vela must never desynchronize the right-hand trading cards.
       disposers.push(chart.on("market:changed",(e:any)=>{if(e.symbol&&!matches(String(e.symbol),String(e.timeframe)))fail("Select symbol/timeframe using Adaline's top toolbar");}));
       disposers.push(chart.on("load:end",(e:any)=>{if(e.bars===0&&!dead)fail("Vela did not receive matching market data");}));
       timer=window.setTimeout(()=>{if(!ready)fail("Vela startup timed out");},18000);
       await chart.ready();if(dead)return;window.clearTimeout(timer);
       if(!feed.snapshot(symbol,timeframe).length)throw Error("No matching Alpaca history");
       if(!chart.drawings.supported)throw Error("Vela drawing tools unavailable");
    ready=true;
    setOrderChart(chart);
    toolRef.current=action;
       pineRunRef.current=runPine;pineRemoveRef.current=removePine;csmaToggleRef.current=toggleCsma;
       rendererSet("freePan",freePanRef.current?freePanGesture:false);
       rendererSet("zoomAnchor","cursor");rendererSet("scalePriceOnly",true);
       // Re-enter the user's chosen price mode, not a forced auto-fit.
       rendererSet("autoScale",autoPriceRef.current);
       const savedRange=preservedRange.current;preservedRange.current=null;
       if(savedRange){try{chart.setVisibleRange(savedRange);}catch(e){console.warn("[Vela view restore]",e);}}
       // Vela's native free-pan owns scale changes. Do not run a parallel
       // pointermove handler that could switch the scale underneath a broker
       // order drawing during its native drag. The explicit AUTO/MANUAL control
       // and price-only autoscale remain available.
       const syncPriceMode=()=>queueMicrotask(()=>{
         if(dead)return;
         const value=chart?.renderer?.get?.("autoScale");
         if(typeof value==="boolean"){autoPriceRef.current=value;setAutoPrice(value);}
       });
       window.addEventListener("pointerup",syncPriceMode,true);
       window.addEventListener("pointercancel",syncPriceMode,true);
       disposers.push(()=>{window.removeEventListener("pointerup",syncPriceMode,true);window.removeEventListener("pointercancel",syncPriceMode,true);});
       if(host.current)disposers.push(installAdalineBoxZoom(host.current,chart,report));
       if(typeof chart.renderer?.onCrosshairMove==="function"){
         const resetCrosshair=()=>{hoveredTime=null;publishCrosshair();};
         const off=chart.renderer.onCrosshairMove((e:any)=>{
           if(dead)return;
           const t=e?.time;
           hoveredTime=typeof t==="number"&&Number.isFinite(t)&&t>0?(t<1e11?t*1000:t):null;
           publishCrosshair();
         });
         if(typeof off==="function")disposers.push(off);
         const plot=host.current;
         if(plot){plot.addEventListener("pointerleave",resetCrosshair);disposers.push(()=>plot.removeEventListener("pointerleave",resetCrosshair));}
       }
       publishCrosshair();
       setToolReady(true);
       // Serialize engine registration and execution. The editor owns only its own handle.
       void (async()=>{
         if(csmaEnabledRef.current)await runPine(CSMA_SOURCE,true,true);
         if(!dead&&pineActiveSource.current)await runPine(pineActiveSource.current,true);
         // Pine may finish well after the user has panned. Never re-enable
         // autoscaling or reapply the entire scale configuration at that point.
         if(!dead)await syncLuxStructure();
       })();
       try{const saved=localStorage.getItem(savedKey);if(saved){const doc=JSON.parse(saved);if(Array.isArray(doc?.drawings)){doc.drawings=doc.drawings.filter((d:any)=>!isProtectedDrawing(d));chart.drawings.fromJSON(doc);}}}catch(e){console.warn("[Vela drawing restore]",e);}
       angleLabels.update(chart.drawings.all());
       disposers.push(chart.on("drawing:draft",angleLabels.preview),angleLabels.clear);
       knownLocal=new Set(geometrySnapshot().keys());
       void enqueueAlert(async()=>{
         for(const g of await loadVelaAlertGeometries(symbol))if(!monitored.has(g.id))monitored.set(g.id,JSON.stringify(g));
       }).then(()=>{if(!dead)reconcileAlertGeometry();}).catch(()=>{});
       for(const event of ["drawing:created","drawing:edited","drawing:removed","drawing:history","drawing:replaced","drawing:defaults","drawing:templates","drawing:groups"]){
         disposers.push(chart.on(event,(e:any)=>{
           if(overlayPainting)return;
           if(e?.id===overlayId&&event!=="drawing:removed")return;
           // Adaline order drag isolation v2: broker drawings are transient and
           // are already excluded from saved drawings. Their native pointer edits
           // must not start annotation persistence or study-overlay repair.
           // Keep removed/history/replaced handling and the order panel's own
           // edit/invalidation subscriptions untouched.
           if((event==="drawing:edited"||event==="drawing:created")&&e?.id){
             try{if(chart.drawings.all().some((d:any)=>d.id===e.id&&String(d.type??"").startsWith("adaline.orders.")))return;}catch{}
           }
           if(["drawing:created","drawing:edited","drawing:removed","drawing:history","drawing:replaced"].includes(event))
             angleLabels.update(chart.drawings.all());
           scheduleSave();repairOverlay();
           if(["drawing:created","drawing:edited","drawing:removed","drawing:history","drawing:replaced"].includes(event))scheduleAlertSync();
           if(event==="drawing:removed"||event==="drawing:history"||event==="drawing:replaced")updateSelection(selectedIds);
         }));
       }
       disposers.push(chart.on("drawing:selected",(e:any)=>updateSelection(Array.isArray(e?.ids)?e.ids:[e?.id])));
       disposers.push(chart.on("drawing:tool",syncTool));
       for(const event of ["indicator:inputs","indicator:visibility","indicator:moved","indicator:removed","indicator:added"]){
         disposers.push(chart.on(event,(e:any)=>{
           if(e.id!=="adaline.volume" && e.id!==handles.get("volume")?.id)return;
           if(event==="indicator:removed")volumeInPrice=false;
           if(event==="indicator:moved")volumeInPrice=e.paneId==="price";
           if(event==="indicator:added")volumeInPrice=true;
           if(tapeMarks.length)queueMicrotask(paint);
         }));
       }
       syncTool();
       resize=new ResizeObserver(()=>{if(!dead)chart?.resize();});if(host.current)resize.observe(host.current);
       offFeed=feed.subscribe(symbol,timeframe,(kind)=>{if(dead)return;publishCrosshair();if(kind==="history"){
         // True history replacement, not ordinary streaming updates.
         try{
           const range=chart.getVisibleRange?.()??chart.renderer?.getVisibleRange?.();
           if(range&&Number.isFinite(range.from)&&Number.isFinite(range.to))preservedRange.current=range;
           const mode=chart.renderer?.get?.("autoScale");if(typeof mode==="boolean")autoPriceRef.current=mode;
         }catch{}
         persist();setRevision(x=>x+1);
       }else{if(kind==="context" && sessionSettingsRef.current.significantSweeps!==false) paint();
       if(kind==="bar" && ((visibilityRef.current.demandZones && !visibilityRef.current.marketStructure) || tapeMarks.length>0 || sessionSettingsRef.current.enabled || sessionSettingsRef.current.significantSweeps!==false)){
         const lastBar=feed.snapshot(symbol,timeframe).at(-1);
         if(lastBar && (lastBar.time!==sessionTail || lastBar.high!==sessionHigh || lastBar.low!==sessionLow || !!lastBar.volume!==traded)) paint();
       }run();}});
       worker=new Worker(new URL("./VelaStudy.worker.ts",import.meta.url),{type:"module"});
       worker.onmessage=(e:MessageEvent<{id:number;items?:PaintItem[];highs?:SwingHigh[];story?:Story;error?:string;warnings?:string[]}>)=>{if(dead||e.data.id!==job)return;window.clearTimeout(workTimer);running=false;story=e.data.story;onStory(story?{...story,symbol}:undefined);if(e.data.items){latest=e.data.items;swingPoints=e.data.highs??[];protectionTail=undefined;if(paint())report(`Vela • ${symbol} ${timeframe} • ${latest.length} study objects / BZ2 ${latest.filter(item=>item.battleOrigin!=null).length} lines${e.data.warnings?.length?" • "+e.data.warnings.join("; "):""}`);}else report(`Vela ready • study error: ${e.data.error??"unknown"}`);if(queued){queued=false;run();}};
       worker.onerror=(e)=>{window.clearTimeout(workTimer);running=false;report(`Vela ready • study worker error: ${e.message||"unknown"}`);};
       report(`Vela • ${symbol} ${timeframe}`);syncIndicators();if(tapeMarks.length || sessionSettingsRef.current.enabled || sessionSettingsRef.current.significantSweeps!==false)paint();run();
     }catch(error){fail(`Vela unavailable: ${error instanceof Error?error.message:String(error)}`);}
   };
   void boot();
   return()=>{window.clearTimeout(alertSyncTimer);if(ready&&chart)reconcileAlertGeometry();persist();dead=true;setOrderChart(null);pineRunRef.current=null;pineRemoveRef.current=null;csmaToggleRef.current=null;refreshRef.current=null;sessionRefreshRef.current=null;toolRef.current=null;window.clearTimeout(timer);window.clearTimeout(workTimer);window.clearTimeout(saveTimer);worker?.terminate();offFeed?.();resize?.disconnect();for(const off of disposers){try{off();}catch{}}try{workspace?.destroy();}catch(e){console.warn("[Vela dispose]",e);}if(host.current)host.current.replaceChildren();};
 },[symbol,timeframe,feed,revision,onCrosshairInfo,onAlertDraft]);
 const buttonStyle={textAlign:"left" as const,padding:"7px 9px",background:"#202631",color:"#e2e8f0",border:0,borderRadius:3,cursor:"pointer"};
 const menuAction=(id:string)=>{toolRef.current?.(id);setToolsOpen(false);};
 return <div data-adaline-vela="true" style={{position:"absolute",inset:0,display:"flex",flexDirection:"column",background:"#101318",minHeight:0}}>
   <div style={{position:"absolute",top:8,left:240,zIndex:20}}>
     <button type="button" disabled={!toolReady} onPointerDown={e=>e.preventDefault()} onClick={()=>{setToolsOpen(x=>!x);setSettingsOpen(false);}} style={{background:activeTool?.startsWith("adaline.")?"#24433d":"#202631",color:"#e2e8f0",border:"1px solid #48515e",borderRadius:5,padding:"5px 9px",fontSize:12,cursor:"pointer"}}>Adaline Tools ▾</button>
     <button type="button" disabled={!toolReady} onClick={()=>{setPineOpen(x=>!x);setToolsOpen(false);setSettingsOpen(false);}} style={{background:pineOpen?"#214b70":"#202631",color:"#e2e8f0",border:"1px solid #48515e",borderRadius:5,padding:"5px 9px",marginLeft:6,fontSize:12,cursor:"pointer"}} title="Open Pine Editor">&lt;/&gt; Pine Editor</button>
     <button type="button" aria-label="Chart Settings" aria-expanded={settingsOpen} onClick={()=>{setSettingsOpen(x=>!x);setToolsOpen(false);}} style={{...buttonStyle,background:settingsOpen?"#214b70":"#202631",border:"1px solid #48515e",marginLeft:6,padding:"5px 9px",fontSize:12}} title="Chart Settings">&#9881; Settings</button>
     {settingsOpen&&<section aria-label="Vela chart settings" onKeyDown={e=>{e.stopPropagation();if(e.key==="Escape")setSettingsOpen(false);}} onKeyUp={e=>e.stopPropagation()} style={{position:"absolute",top:34,left:0,width:254,maxHeight:"65vh",overflowY:"auto",padding:12,display:"flex",flexDirection:"column",gap:9,background:"#1b2028",color:"#e2e8f0",border:"1px solid #48515e",borderRadius:6,boxShadow:"0 8px 22px #0008",fontSize:12,zIndex:25}}>
       <div style={{display:"flex",alignItems:"center",justifyContent:"space-between"}}><strong>Chart Settings</strong><button type="button" onClick={()=>setSettingsOpen(false)} style={buttonStyle} aria-label="Close settings">Close</button></div>
       <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
         <strong style={{fontSize:11,color:"#cbd5e1"}}>SESSIONS &amp; SWEEPS</strong>
         <span style={{color:"#94a3b8",fontSize:11}}>Pacific · AM/PM</span>
       </div>
       <label style={{display:"flex",alignItems:"center",gap:6}}>
         <input type="checkbox" checked={sessionOptions.significantSweeps!==false} onChange={e=>updateSessionSettings({significantSweeps:e.target.checked})}/>
         Day/week reclaims, major swing lows and sweep list
       </label>
       <label style={{display:"flex",alignItems:"center",gap:6}}>
         <input type="checkbox" disabled={sessionOptions.significantSweeps===false} checked={!!sessionOptions.majorSweepSound} onChange={e=>updateSessionSettings({majorSweepSound:e.target.checked})}/>
         Major sweep sound
       </label>
       <label style={{display:"flex",alignItems:"center",gap:6}}>
         <input type="checkbox" checked={sessionOptions.enabled} onChange={e=>updateSessionSettings({enabled:e.target.checked})}/>
         Show session bands
       </label>
       <select aria-label="Session schedule" value={sessionOptions.sessionMode??"us"}
         onChange={e=>updateSessionSettings({sessionMode:e.target.value==="global"?"global":"us",enabled:true})}
         style={{width:"100%",border:"1px solid #475569",borderRadius:4,padding:"6px 8px",background:"#10151e",color:"#e2e8f0",fontSize:12}}>
         <option value="us">U.S. stocks</option>
         <option value="global">Asia / London / New York</option>
       </select>
       <div style={{fontSize:11,lineHeight:1.4,color:"#a8b7cc"}}>
         {sessionOptions.sessionMode==="global"?"Custom 8-hour blocks in Pacific time.":"U.S. schedule in Pacific time. Regular hours are unshaded by default."}
       </div>
       <div style={{borderTop:"1px solid #374151",borderBottom:"1px solid #374151",padding:"6px 0"}}>
         {sessionKeys(sessionOptions).map(key=>{
           const [name,,hours]=sessionDefs[key];
           return <div key={key} style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"4px 0",gap:6}}>
             <label style={{display:"flex",alignItems:"center",gap:6,cursor:"pointer"}}>
               <input type="checkbox" disabled={!sessionOptions.enabled} checked={sessionShaded(sessionOptions,key)}
                 aria-label={"Shade "+name} onChange={e=>updateSessionSettings({[key]:e.target.checked})}/>
               <span>{name}<span style={{display:"block",marginTop:2,fontSize:10,color:"#9dafc7"}}>{hours}</span></span>
             </label>
             <input type="color" aria-label={name+" color"} disabled={!sessionOptions.enabled}
               value={sessionColor(sessionOptions,key)} onChange={e=>updateSessionSettings({[sessionColorKey(key)]:e.target.value})}
               style={{width:33,height:24,padding:0,background:"transparent",border:0}}/>
           </div>;
         })}
       </div>
       <label>Shading {Math.round(sessionOptions.opacity*100)}%
         <input aria-label="Session band opacity" type="range" min={2} max={20} step={1} disabled={!sessionOptions.enabled}
           value={Math.round(sessionOptions.opacity*100)} onChange={e=>updateSessionSettings({opacity:Number(e.target.value)/100})}
           style={{display:"block",width:"100%"}}/>
       </label>
       {([["labels","Session names"],["levels","Session highs and lows"],["sweeps","Next-session sweep ticks"],["separators","Session separator lines"]] as const).map(([key,label])=>
         <label key={key} style={{display:"flex",alignItems:"center",gap:6}}>
           <input type="checkbox" disabled={!sessionOptions.enabled} checked={sessionOptions[key]??(key!=="separators")}
             onChange={e=>updateSessionSettings({[key]:e.target.checked})}/>{label}
         </label>)}
       <span style={{fontSize:10,lineHeight:1.45,color:"#a8b7cc"}}>
         The list tracks wick sweeps. Day/week markers require a close back inside on the sweep candle or the next candle.
         {" "}~ marks estimates when candles cross a boundary. Use 1m for finer detail.
       </span>
     </section>}
     <span role="status" title={luxStructureStatus} style={{marginLeft:8,fontSize:11,color:luxStructureStatus.startsWith("Error")?"#fca5a5":"#94a3b8"}}>LuxAlgo SMC: {luxStructureStatus.startsWith("Error")?"Error (see console)":luxStructureStatus}</span>
     {visibility.reversalProjection&&<span role="status" style={{marginLeft:8,fontSize:10,color:"#94a3b8"}}>REV: {reversalStatus}</span>}
     {toolsOpen&&<div style={{display:"flex",flexDirection:"column",padding:6,gap:3,minWidth:224,maxHeight:"70vh",overflowY:"auto",background:"#1b2028",border:"1px solid #48515e",borderRadius:6,boxShadow:"0 8px 22px #0008"}}>
       <div style={{fontSize:10,color:"#94a3b8",padding:"5px 8px"}}>ADALINE STUDIES</div>
       <button type="button" disabled={!toolReady||pineBusy} aria-pressed={csmaEnabled} onClick={()=>csmaToggleRef.current?.()} style={{...buttonStyle,opacity:pineBusy?0.6:1}}>Adaline CSMA 50/200: {csmaEnabled?"ON":"OFF"}</button>
       <div role="status" style={{fontSize:10,padding:"2px 8px",color:csmaStatus.startsWith("Error")?"#fca5a5":"#94a3b8"}}><span style={{color:"#eab308"}}>50</span> / <span style={{color:"#ef4444"}}>200</span> daily ? {csmaStatus}</div>
       <div style={{fontSize:10,color:"#94a3b8",padding:"5px 8px",borderTop:"1px solid #35404c"}}>DRAWING TOOLS</div>
       <label style={{...buttonStyle,display:"flex",gap:8,alignItems:"center",justifyContent:"space-between"}}
         title="Degrees follow the chart zoom. $/bar uses the price change per candle.">
         Line labels
         <select aria-label="Line labels" value={lineMode} onChange={e=>setLineMode(e.target.value as LineLabelMode)}
           style={{color:"#e2e8f0",background:"#101318",border:"1px solid #475569",borderRadius:4,padding:"3px 5px",fontSize:12}}>
           <option value="angle">Angle</option>
           <option value="both">Angle + $/bar</option>
           <option value="off">Off</option>
         </select>
       </label>
       {ADALINE_TOOLS.map(tool=><button type="button" key={tool.id} onPointerDown={e=>e.preventDefault()} onClick={()=>menuAction(tool.id)} style={{...buttonStyle,color:activeTool===tool.id?"#5eead4":"#e2e8f0"}}>{tool.label}{tool.fx!==null?" · repeat":""}</button>)}
       <button type="button" onPointerDown={e=>e.preventDefault()} onClick={()=>menuAction("cursor")} style={buttonStyle}>Cursor / stop drawing</button>
       <div style={{fontSize:10,color:"#94a3b8",padding:"5px 8px",borderTop:"1px solid #35404c"}}>MANAGE DRAWINGS</div>
       <button type="button" onPointerDown={e=>e.preventDefault()} onClick={()=>menuAction("clear-selected")} disabled={!selectedCount} style={{...buttonStyle,opacity:selectedCount?1:0.45}}>Delete selected{selectedCount?` (${selectedCount})`:""}</button>
       <button type="button" onPointerDown={e=>e.preventDefault()} onClick={()=>menuAction("clear-all")} style={{...buttonStyle,color:"#fca5a5"}}>Clear all manual drawings</button>
       <button type="button" onPointerDown={e=>e.preventDefault()} onClick={()=>menuAction("undo")} style={buttonStyle}>Undo drawing change</button>
       <div style={{fontSize:10,color:"#94a3b8",padding:"5px 8px",borderTop:"1px solid #35404c"}}>NAVIGATION</div>
       <button type="button" onClick={()=>menuAction("free-pan")} style={buttonStyle}>Free pan: {freePan?"ON":"OFF"}</button>
       <button type="button" onClick={()=>menuAction("drawing-alert")} disabled={selectedCount!==1} style={{...buttonStyle,opacity:selectedCount===1?1:0.45}}>Create Alert on selected drawing</button>
       <button type="button" onClick={()=>menuAction("toggle-price-scale")} style={buttonStyle}>Price scale: {autoPrice?"AUTO":"MANUAL"}</button>
       <button type="button" onClick={()=>menuAction("auto-scale")} style={buttonStyle}>Auto-fit price</button>
       <button type="button" onClick={()=>menuAction("reset-view")} style={buttonStyle}>Fit all loaded candles</button>
     </div>}
   </div>
   <div style={{flex:1,minHeight:0,minWidth:0,position:"relative",overflow:"hidden"}}>
     <div ref={host} data-adaline-vela-plot="true" style={{position:"absolute",inset:0,overflow:"hidden"}}/>
     <div data-tape-strip="" style={{position:"absolute",left:42,right:68,bottom:"clamp(84px, 18%, 175px)",zIndex:9,pointerEvents:"none"}}/>
     {orderChart && sessionOptions.significantSweeps!==false && <SweepList events={sweepRows} locate={time=>{
       const bars=feed.snapshot(symbol,timeframe).slice(-1000);
       const i=bars.findIndex(b=>b.time===time);
       if(i<0 || bars.length<2) return;
       const left=Math.max(0,Math.min(i-40,bars.length-81));
       const right=Math.min(bars.length-1,left+80);
       orderChart.setVisibleRange?.({from:bars[left]!.time,to:bars[right]!.time});
     }}/>}
   </div>
   {orderChart&&<VelaOrdersPanel chart={orderChart} symbol={symbol} timeframe={timeframe} feed={feed} port={orders}/>}
   {pineOpen&&<section aria-label="Pine Editor" onKeyDown={e=>e.stopPropagation()} onKeyUp={e=>e.stopPropagation()} style={{display:"flex",flexDirection:"column",gap:6,height:"min(300px, 40%)",flexShrink:0,minHeight:130,padding:8,background:"#171c24",borderTop:"1px solid #48515e",color:"#e2e8f0"}}>
     <div style={{display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
       <strong style={{fontSize:12,marginRight:8}}>Pine Editor</strong>
       <button type="button" disabled={pineBusy||!toolReady} onClick={()=>void pineRunRef.current?.(pineCode)} style={{...buttonStyle,background:"#166534",opacity:pineBusy||!toolReady?0.5:1}}>Run</button>
       <button type="button" onClick={savePine} disabled={pineBusy} style={buttonStyle}>Save</button>
       <button type="button" disabled={pineBusy||!toolReady} onClick={()=>pineRemoveRef.current?.()} style={buttonStyle}>Remove</button>
       <button type="button" onClick={()=>setPineOpen(false)} style={{...buttonStyle,marginLeft:"auto"}}>Close</button>
     </div>
     <textarea aria-label="Pine Script source" spellCheck={false} value={pineCode} onChange={e=>setPineCode(e.target.value)} style={{flex:1,minHeight:0,width:"100%",boxSizing:"border-box",resize:"none",background:"#101318",color:"#e2e8f0",border:"1px solid #35404c",borderRadius:4,padding:8,fontFamily:"Consolas, monospace",fontSize:12,tabSize:4}}/>
     <div role="status" style={{fontSize:11,overflowY:"auto",maxHeight:55,whiteSpace:"pre-wrap",color:pineMessage.includes("error")||pineMessage.includes("failed")?"#fca5a5":"#94a3b8"}}>{pineMessage}</div>
     <div style={{fontSize:10,color:"#94a3b8"}}>One active script. Run remembers the applied script; Save stores the draft; Remove disables auto-restore. Same-symbol daily/weekly history enabled; other secondary intervals and symbols not supported. Verify history availability. Strategy markers are simulated only.</div>
   </section>}
   <div role="status" style={{padding:"3px 9px",fontSize:11,color:"#94a3b8",background:"#101318",borderTop:"1px solid #252a31"}}>{activeTool&&repeatTool(activeTool)?"Repeat drawing • Esc or Cursor to finish • ":""}{status} • Battlefield is 1m only • Vela order controls</div>
 </div>;
}
