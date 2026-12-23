import { useEffect, useRef, useState } from "react";
import type { DraggablePositionOverlayLevel as Level, PositionOverlaySnapshot as Snapshot } from "../PositionOverlayManager";
import { canCancelVelaOrder, canEditVelaLevel, sameOrderSnapshot, type VelaOrderPort, type VelaOrderView } from "./VelaOrderPolicy";
import { roundToTick, getTickSize } from "../../../trading/pricing/TickSizeManager";
import type { VelaFeed } from "./VelaFeed";
const DISPLAY = "adaline.orders.display.v1";
const PREVIEW = "adaline.orders.preview.v1";
const PLAN = "adaline.orders.quick-limit.v1";
const PENDING = "adaline.orders.pending-price.v1";
type QuickLimit = { entry: number; stop: number; target: number };
const emptyPlan=():QuickLimit=>({entry:0,stop:0,target:0});
// Pure state transition. The first click is entry, subsequent clicks must
// establish one level on each side. No prices are inferred or submitted.
export function advanceQuickLimit(plan:QuickLimit,price:number):QuickLimit {
  if(!Number.isFinite(price)||price<=0)return plan;
  if(!plan.entry)return {entry:price,stop:0,target:0};
  if(plan.stop&&plan.target)return plan;
  if(price<plan.entry&&!plan.stop)return {...plan,stop:price};
  if(price>plan.entry&&!plan.target)return {...plan,target:price};
  return plan;
}
type PlotGeometry={width:number;height:number;y:number;top:number;paneHeight:number};
const geometry=new Map<string,PlotGeometry>();
let sequence=0;
const levels = ["entry", "stop", "target"] as const;
const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
// Check anchors in price-tick space, never a rounded anchor against an
// unrounded broker price. Broker identity and snapshot checks stay exact.
const sameDragTick=(a:unknown,b:unknown):boolean=>valid(a)&&valid(b)&&(
  Math.abs(a-b)<=1e-8||Math.abs(roundToTick(a)-roundToTick(b))<=1e-8
);
const ORDER_DRAG_MIN_PX=0.5;
// An adjacent tradable tick, including the $1.00 precision boundary.
// No order is changed by this calculation.
function stepTargetPrice(price:number,direction:-1|1):number{
  const current=roundToTick(price);
  if(!valid(current))return 0;
  const tick=direction<0&&current===1?getTickSize(0.9999):getTickSize(current);
  const next=roundToTick(current+direction*tick);
  return valid(next)?next:current;
}
const fmt = (p: number) => p < 1 ? p.toFixed(4) : p.toFixed(2);
const color = (s: Snapshot, l: Level) => l === "entry" ? (s.entryIsLive ? "#facc15" : "#60a5fa") : l === "stop" ? (s.entryIsLive || s.stopIsLive ? "#ef4444" : "#f59e0b") : (s.entryIsLive || s.targetIsLive ? "#22c55e" : "#eab308");
export function registerVelaOrderDrawings(define: (definition: any) => unknown) {
  define({type: DISPLAY, label: "Confirmed order levels", group: "annotations", toolbar: false, anchors: 1, autoscale: false, timeExtent: () => "all", props: {snapshot: null,geometryKey:"",mode:"unknown"}, shapes: (c: any) => {
    if(c.props.geometryKey)geometry.delete(c.props.geometryKey);
    const s = c.props.snapshot as Snapshot | null;
    if (!s?.hasPosition || !valid(s.entry)) return [];
    const out: any[] = [];
    const entryY = c.y(s.entry);
    if (!Number.isFinite(entryY)) return out;
    const pane=c.proj?.paneRect?.("price");
    if(c.props.geometryKey&&Number.isFinite(c.width)&&Number.isFinite(c.height)&&pane&&pane.height>0)geometry.set(c.props.geometryKey,{width:c.width,height:c.height,y:entryY,top:pane.top,paneHeight:pane.height});
    for (const l of ["stop", "target"] as const) {
      if (!valid(s[l])) continue;
      const y = c.y(s[l]); if (!Number.isFinite(y)) continue;
      out.push({kind:"rect", from:[0,Math.min(y,entryY)], to:[c.width,Math.max(y,entryY)], fill:l === "stop" ? "rgba(239,68,68,.13)" : "rgba(34,197,94,.13)", hit:false});
    }
    for (const l of levels) {
      if (!valid(s[l])) continue;
      const y = c.y(s[l]); if (!Number.isFinite(y)) continue;
      const live = l === "entry" ? s.entryIsLive : l === "stop" ? s.stopIsLive : s.targetIsLive;
      const label = s.protectedOrderPhase !== undefined
        ? (l === "entry" ? `${String(c.props.mode??"").toUpperCase()} PROTECTED ${live ? "ORDER" : "ENTRY"}` : `PROTECTED ${l.toUpperCase()}`)
        : l === "entry" ? `${String(c.props.mode??"").toUpperCase()} ${live ? "ORDER" : "ENTRY"}` : (live ? "LIVE " : "") + l.toUpperCase();
      out.push({kind:"line",from:[0,y],to:[c.width,y],stroke:{color:color(s,l),width:2,dash:live||l==="entry"?"solid":"dashed"},hit:false});
      out.push({kind:"text",at:[Math.max(8,c.width-(l==="entry"?38:10)),y-3],text:`${label} ${fmt(s[l])}`,color:color(s,l),size:12,align:"right",baseline:"bottom",front:true,hit:false});
    }
    return out;
  }});
  define({type:PLAN,label:"Quick limit draft (not submitted)",group:"annotations",toolbar:false,anchors:1,autoscale:false,timeExtent:()=>"all",props:{plan:emptyPlan()},shapes:(c:any)=>{
    const p=c.props.plan as QuickLimit;
    if(!p)return [];
    const out:any[]=[];
    for(const l of levels){
      if(!valid(p[l]))continue;
      const y=c.y(p[l]);if(!Number.isFinite(y))continue;
      const ink=l==="entry"?"#facc15":l==="stop"?"#ef4444":"#22c55e";
      out.push({kind:"line",from:[0,y],to:[c.width,y],stroke:{color:ink,width:2,dash:"dashed"},hit:false});
      out.push({kind:"text",at:[Math.max(8,c.width-10),y-3],text:`DRAFT ${l.toUpperCase()} ${fmt(p[l])}`,color:ink,size:12,align:"right",baseline:"bottom",front:true,hit:false});
    }
    return out;
  }});
  define({type:PENDING,label:"Pending broker price change",group:"annotations",toolbar:false,anchors:1,autoscale:false,timeExtent:()=>"all",props:{label:"ORDER"},shapes:(c:any)=>{
    const price=c.anchors?.[0]?.price;
    if(!valid(price))return [];
    const y=c.y(price);if(!Number.isFinite(y))return [];
    return [
      {kind:"line",from:[0,y],to:[c.width,y],stroke:{color:"#facc15",width:2,dash:"dashed"},hit:false},
      {kind:"text",at:[Math.max(8,c.width-10),y+4],text:`PENDING ${c.props.label} ${fmt(price)} — awaiting confirmation`,color:"#facc15",size:12,align:"right",baseline:"top",front:true,hit:false}
    ];
  }});
  define({type:PREVIEW,label:"Draggable broker order level",group:"annotations",toolbar:false,anchors:1,autoscale:false,timeExtent:()=>"all",style:{lineColor:"#f8fafc",lineWidth:2},props:{label:"ORDER",original:0,color:"#f8fafc"},shapes:(c:any)=>{
    const price=c.anchors?.[0]?.price;
    if(!valid(price))return [];
    const y=c.y(price);if(!Number.isFinite(y))return [];
    const moved=!sameDragTick(price,Number(c.props.original));
    const ink=moved?"#f8fafc":c.props.color;
    return [
      {kind:"line",from:[0,y],to:[c.width,y],stroke:{color:ink,width:moved?3:3,dash:moved?"dashed":"solid"},hit:true},
      {kind:"text",at:[Math.max(8,c.width-10),y+4],text:moved?`DRAFT ${c.props.label} ${fmt(price)} — release to modify`:`↕ DRAG ${c.props.label}`,color:ink,size:12,align:"right",baseline:"top",front:true,hit:true}
    ];
  }});
}
type Gesture={pointer:number;x:number;y:number;moved:boolean;edited:Set<string>;released:boolean;handles:Handle[]};
type Handle={id:string;level:Level;expected:Snapshot;mode:string};
const empty:VelaOrderView={mode:"unknown",editable:false,snapshot:null};
const button={background:"#202631",color:"#e2e8f0",border:"1px solid #48515e",borderRadius:4,padding:"5px 8px",fontSize:11,cursor:"pointer"};
export default function VelaOrdersPanel({chart,symbol,timeframe,feed,port}:{chart:any;symbol:string;timeframe:string;feed:VelaFeed;port:VelaOrderPort}) {
  const portRef=useRef(port);portRef.current=port;
  const [view,setView]=useState<VelaOrderView>(empty);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const [awaitingConfirmation,setAwaitingConfirmation]=useState(false);
  const [precision,setPrecision]=useState<{expected:Snapshot;mode:string;price:string}|null>(null);
  const precisionApplyRef=useRef<((expected:Snapshot,mode:string,price:number)=>Promise<boolean>)|null>(null);
  const root=useRef<HTMLDivElement|null>(null);
  const cancelRef=useRef<HTMLButtonElement|null>(null);
  const geometryKey=useRef("");
  if(!geometryKey.current)geometryKey.current=`order-ui-${++sequence}`;
  const gesture=useRef<Gesture|null>(null);
  const handles=useRef<Handle[]>([]);
  const baseline=useRef<VelaOrderView>(empty);
  const displayId=useRef<string|null>(null);
  const lastPaint=useRef("");
  const pending=useRef(false);
  const painting=useRef(false);
  const liveChart=useRef<any>(null);
  const ticker=symbol.trim().toUpperCase();
  const readCurrent=():VelaOrderView=>{
    const next=portRef.current.read();
    return next.snapshot?.symbol===ticker&&next.snapshot.hasPosition?{...next,editable:(next.mode==="paper"||next.mode==="live")&&next.editable}:{...next,snapshot:null,editable:false};
  };
  // Adaline order drag isolation v2: one serialized snapshot per validation,
  // not one full drawing document for each handle/price lookup.
  const records=():any[]=>{try{const rows=chart.drawings.toJSON()?.drawings;return Array.isArray(rows)?rows.filter((d:any)=>d.type===PREVIEW):[];}catch{return [];}};
  const record=(id:string)=>records().find((d:any)=>d.id===id)??null;
  const missingHandles=()=>{try{const ids=new Set(chart.drawings.all().filter((d:any)=>d.type===PREVIEW).map((d:any)=>d.id));return handles.current.some(h=>!ids.has(h.id));}catch{return true;}};
  const mutate=(action:()=>void)=>{const prior=painting.current;painting.current=true;try{action();}finally{painting.current=prior;}};
  const removeHandles=()=>{
    const old=handles.current;handles.current=[];
    mutate(()=>{for(const h of old)try{chart.drawings.remove(h.id);}catch{}});
  };
  const resetHandle=(h:Handle)=>{
    const r=record(h.id);const b=feed.snapshot(symbol,timeframe).at(-1);
    // Do not write identical anchors: ordinary chart clicks/pans must not redraw order lines.
    if(r?.anchors?.[0]&&b&&r.anchors[0].price!==h.expected[h.level])mutate(()=>chart.drawings.update(h.id,{anchors:[{...r.anchors[0],time:b.time,price:h.expected[h.level]}]}));
  };
  const discard=()=>{
    gesture.current=null;
    for(const h of handles.current)try{resetHandle(h);}catch{}
  };
  useEffect(()=>{
    if(!chart)return;
    liveChart.current=chart;baseline.current=empty;lastPaint.current="";setView(empty);setMessage("");setBusy(pending.current);setAwaitingConfirmation(false);setPrecision(null);gesture.current=null;
    let dead=false;
    let quick:QuickLimit|null=null;
    let clickAvailable=false;
    let quickId:string|null=null;
    let pointerInPlot=false;
    let lastClickAt=0;
    let quickPointer:{id:number;x:number;y:number}|null=null;
    let pendingPreview:{id:string;level:Level;price:number;mode:string;accepted:boolean;until:number}|null=null;
    const clearPendingPreview=()=>{
      const preview=pendingPreview;pendingPreview=null;if(!dead)setAwaitingConfirmation(false);
      if(preview)mutate(()=>{try{chart.drawings.remove(preview.id);}catch{}});
    };
    const showPendingPreview=(h:Handle,price:number)=>{
      clearPendingPreview();
      const b=feed.snapshot(symbol,timeframe).at(-1);if(!b)return;
      try{mutate(()=>{
        const d=chart.drawings.add(PENDING,{paneId:"price",anchors:[{time:b.time,price}],props:{label:h.level.toUpperCase()}});
        if(!d)return;
        pendingPreview={id:d.id,level:h.level,price,mode:h.mode,accepted:false,until:0};if(!dead)setAwaitingConfirmation(true);
        chart.drawings.lock(d.id);
      });}catch(e){console.warn("[VelaOrders] Pending price preview unavailable",e);}
    };
    const plotHost=()=>root.current?.closest('[data-adaline-vela="true"]')?.querySelector<HTMLElement>('[data-adaline-vela-plot="true"]')??null;
    const isPlotTarget=(target:EventTarget|null)=>{const host=plotHost();return !!host&&target instanceof Node&&host.contains(target);};
    const isControl=(target:EventTarget|null)=>target instanceof Element&&!!target.closest('button,input,textarea,select,[role="menu"],[role="dialog"],[contenteditable="true"]');
    const clearQuick=(notice?:string)=>{
      quick=null;quickPointer=null;lastClickAt=0;
      const id=quickId;quickId=null;
      if(id)mutate(()=>{try{chart.drawings.remove(id);}catch{}});
      if(notice&&!dead)setMessage(notice);
    };
    const quickAllowed=()=>{const now=readCurrent();return now.mode==="paper"&&!now.snapshot&&!pending.current;};
    const drawQuick=()=>{
      if(!quick?.entry)return;
      const b=feed.snapshot(symbol,timeframe).at(-1);if(!b)throw Error("No chart history");
      const plan={...quick};
      mutate(()=>{
        if(quickId&&chart.drawings.all().some((d:any)=>d.id===quickId&&d.type===PLAN))chart.drawings.update(quickId,{props:{plan}});
        else{const d=chart.drawings.add(PLAN,{paneId:"price",anchors:[{time:b.time,price:plan.entry}],props:{plan}});if(!d)throw Error("Draft drawing unavailable");quickId=d.id;chart.drawings.lock(d.id);}
      });
    };
    const quickKey=(e:KeyboardEvent)=>{
      if(dead||!e.isTrusted)return;
      if(e.key==="Escape"&&quick){clearQuick("Limit draft discarded.");e.preventDefault();e.stopImmediatePropagation();return;}
      if(e.repeat||e.ctrlKey||e.metaKey||e.altKey||!e.shiftKey||e.key.toLowerCase()!=="l"||!pointerInPlot||isControl(e.target))return;
      e.preventDefault();e.stopImmediatePropagation();
      if(quick){clearQuick("Limit draft discarded.");return;}
      if(!clickAvailable){setMessage("Quick limit unavailable: native chart click callback missing.");return;}
      if(!quickAllowed()){setMessage("Quick limit requires PAPER mode and no working order or position on this symbol.");return;}
      if(!feed.snapshot(symbol,timeframe).length){setMessage("Wait for chart history before selecting prices.");return;}
      discard();chart.drawings.setTool(null);chart.drawings.setMode(null);
      quick=emptyPlan();setMessage("PAPER long limit: click entry price. Esc to discard.");
    };
    const quickClick=(e:any)=>{
      if(dead||!quick||performance.now()-lastClickAt>750||!lastClickAt)return;
      lastClickAt=0;
      if(!quickAllowed()){clearQuick("Order state or execution mode changed. Draft discarded.");return;}
      if(chart.drawings.getTool?.()||chart.drawings.getMode?.()){clearQuick("Drawing tool selected. Draft discarded.");return;}
      if(e?.paneId!=="price"||(e?.paneKind!=null&&e.paneKind!=="price")||!valid(e.price))return;
      const price=roundToTick(e.price);if(!valid(price))return;
      const next=advanceQuickLimit(quick,price);
      if(next===quick){setMessage(quick.stop?"Select a target above entry.":quick.target?"Select a stop below entry.":"Select a stop below or target above entry.");return;}
      quick=next;
      try{drawQuick();}catch(err){clearQuick(`Unable to draw limit draft: ${String(err)}`);return;}
      if(!next.stop||!next.target){setMessage(!next.stop&&!next.target?"Click stop below entry or target above entry.":!next.stop?"Click stop below entry.":"Click target above entry.");return;}
      if(!quickAllowed()){clearQuick("Order state changed. Draft discarded.");return;}
      const riskPerShare=next.entry-next.stop,rewardPerShare=next.target-next.entry;
      if(!(riskPerShare>0&&rewardPerShare>0)){clearQuick("Invalid bracket. Draft discarded.");return;}
      // Same event contract as the existing mobile chart price picker. This
      // loads a ticket only; the existing submission button remains explicit.
      const detail={source:"mobileChartTrade",destination:"quick",symbol:ticker,side:"buy",...next,riskPerShare,rewardPerShare,rr:rewardPerShare/riskPerShare,drawingId:null};
      clearQuick("Limit draft selected. Verify PAPER, quantity and prices in Quick Trade, then submit there.");
      window.dispatchEvent(new CustomEvent("trading-mobile-workspace",{detail:{workspace:"trade",action:"open"}}));
      // Allow the existing trade workspace to mount before delivery.
      const chartAtSelection=chart;
      window.setTimeout(()=>{if(!dead&&!quick&&liveChart.current===chartAtSelection&&quickAllowed())window.dispatchEvent(new CustomEvent("trading-terminal:quick-trade-plan",{detail}));},250);
    };
    const read=()=>{
      if(dead)return;
      const next=readCurrent();const s=next.snapshot;
      // Adaline drag isolation: native Vela owns the drawing throughout pointerdown/up.
      // Ordinary 200ms overlay refreshes must not serialize, replace or repaint it.
      // Loss of editability, symbol/position or mode still invalidates immediately.
      // Any other broker change is checked against the captured snapshot on release.
      if(gesture.current&&s&&next.editable&&next.mode===baseline.current.mode)return;
      if(pendingPreview){
        const p=pendingPreview;
        if(!s||next.mode!==p.mode){clearPendingPreview();}
        else if(p.accepted&&sameDragTick(s[p.level],p.price)){clearPendingPreview();}
        else if(p.accepted&&performance.now()>=p.until){
          clearPendingPreview();setMessage("No matching broker confirmation yet. Check the confirmed order price before dragging again.");
        }
      }
      if(quick&&(!quickAllowed()||chart.drawings.getTool?.()||chart.drawings.getMode?.()||(quickId&&!chart.drawings.all().some((d:any)=>d.id===quickId&&d.type===PLAN))))clearQuick("Limit draft discarded: order or drawing state changed.");
      setView(old=>old.mode===next.mode&&old.editable===next.editable&&sameOrderSnapshot(old.snapshot,s)?old:next);
      const changed=baseline.current.mode!==next.mode||baseline.current.editable!==next.editable||!sameOrderSnapshot(baseline.current.snapshot,s);
      try{
        const missing=missingHandles();
        if(changed||missing){
          if(gesture.current)setMessage("Order or drawing state changed. Drag discarded.");
          gesture.current=null;removeHandles();baseline.current=next;
        }
        // Undo, deletion and drawing imports must not restore a stale actionable line.
        const known=new Set(handles.current.map(h=>h.id));
        mutate(()=>{for(const x of chart.drawings.all())if((x.type===PREVIEW&&!known.has(x.id))||(x.type===DISPLAY&&x.id!==displayId.current)||(x.type===PLAN&&x.id!==quickId)||(x.type===PENDING&&x.id!==pendingPreview?.id))chart.drawings.remove(x.id);});
        const existing=chart.drawings.all().find((x:any)=>x.id===displayId.current&&x.type===DISPLAY);
        if(!s){geometry.delete(geometryKey.current);if(existing)mutate(()=>chart.drawings.remove(existing.id));displayId.current=null;lastPaint.current="";return;}
        const key=JSON.stringify([next.mode,s]);const b=feed.snapshot(symbol,timeframe).at(-1);if(!b)return;
        if(!existing){mutate(()=>{const line=chart.drawings.add(DISPLAY,{paneId:"price",anchors:[{time:b.time,price:s.entry}],props:{snapshot:s,geometryKey:geometryKey.current,mode:next.mode}});if(!line)throw Error("Order overlay unavailable");displayId.current=line.id;chart.drawings.lock(line.id);lastPaint.current=key;});}
        else if(key!==lastPaint.current){mutate(()=>chart.drawings.update(existing.id,{props:{snapshot:s,geometryKey:geometryKey.current,mode:next.mode}}));lastPaint.current=key;}
        if(next.editable&&!pending.current&&!pendingPreview){
          for(const level of levels){
            if(!canEditVelaLevel(s,level)||handles.current.some(h=>h.level===level))continue;
            mutate(()=>{const line=chart.drawings.add(PREVIEW,{paneId:"price",anchors:[{time:b.time,price:s[level]}],props:{label:`${next.mode.toUpperCase()} ${level.toUpperCase()}`,original:s[level],color:color(s,level)}});if(!line)throw Error("Draggable order line unavailable");handles.current.push({id:line.id,level,expected:{...s},mode:next.mode});});
          }
        }
      }catch(e){setMessage(`Order controls unavailable: ${String(e)}`);}
    };
    // Both a verified native drag and the explicit Apply button use this
    // one guarded path. Retain the precise order snapshot/mode/identity checks.
    const submitPriceChange=async(h:Handle,requestedPrice:number):Promise<boolean>=>{
      const now=readCurrent(),price=roundToTick(requestedPrice);
      if(dead||pending.current||Boolean(pendingPreview)||gesture.current||!now.editable||
         now.mode!==h.mode||!sameOrderSnapshot(h.expected,now.snapshot)||
         !canEditVelaLevel(h.expected,h.level)||!valid(price)||sameDragTick(price,h.expected[h.level])){
        if(!dead){discard();setMessage("Order changed, price is unchanged, or another update is pending. No modification submitted.");}
        return false;
      }
      pending.current=true;setBusy(true);setMessage(`Submitting ${h.mode.toUpperCase()} change...`);removeHandles();
      showPendingPreview(h,price);
      try{
        const ok=await portRef.current.apply(h.expected,h.level,price,h.mode);
        if(liveChart.current===chart&&!dead){
          if(ok&&pendingPreview){pendingPreview.accepted=true;pendingPreview.until=performance.now()+5000;}
          else if(!ok)clearPendingPreview();
          setMessage(ok?`${h.mode.toUpperCase()} change accepted; reconciling broker state.`:"Change rejected or order changed. Original level restored.");
        }
        return ok;
      }catch(e){
        if(liveChart.current===chart&&!dead){clearPendingPreview();setMessage(`Order change failed: ${String(e)}`);}
        return false;
      }finally{
        pending.current=false;if(liveChart.current===chart&&!dead){setBusy(false);read();}
      }
    };
    precisionApplyRef.current=async(expected,mode,price)=>{
      const now=readCurrent();
      if(dead||pending.current||pendingPreview||gesture.current||quick||!now.editable||
         now.mode!==mode||!sameOrderSnapshot(expected,now.snapshot)||!canEditVelaLevel(expected,"target")){
        if(!dead)setMessage("Target changed or is not currently editable. No modification submitted.");
        return false;
      }
      const h=handles.current.find(h=>h.level==="target"&&h.mode===mode&&sameOrderSnapshot(h.expected,expected));
      if(!h){setMessage("Target is not available for editing; wait for broker reconciliation.");return false;}
      return submitPriceChange(h,price);
    };
    const edited=(e:any)=>{
      if(dead||painting.current||pending.current)return;
      const h=handles.current.find(x=>x.id===e?.id);if(!h)return;
      const g=gesture.current;
      if(!g){resetHandle(h);return;}
      if(g.handles.some(x=>x.id===h.id))g.edited.add(h.id);
    };
    const invalidate=()=>{
      if(dead||painting.current)return;
      if(missingHandles()){gesture.current=null;removeHandles();setMessage("Drawing removed; no order changed.");}
      if(!gesture.current&&!pending.current&&handles.current.length){
        const rows=records();
        for(const h of handles.current){const p=rows.find(d=>d.id===h.id)?.anchors?.[0]?.price;if(valid(p)&&!sameDragTick(p,h.expected[h.level]))resetHandle(h);}
      }
      if(!gesture.current)lastPaint.current="";
    };
    // Only a trusted pointer gesture in the chart plot can submit a price change.
    // Native drawing edits, undo/redo, imports and programmatic updates alone never submit.
    const inside=(event:PointerEvent)=>isPlotTarget(event.target);
    const down=(event:PointerEvent)=>{
      // Modified gestures belong to navigation or measurement, never order edits.
      if(event.ctrlKey||event.metaKey||event.shiftKey||event.altKey){quickPointer=null;lastClickAt=0;if(gesture.current)discard();return;}
      if(quick){lastClickAt=0;quickPointer=event.isTrusted&&event.isPrimary&&event.button===0&&inside(event)&&!isControl(event.target)?{id:event.pointerId,x:event.clientX,y:event.clientY}:null;return;}
      if(dead||pending.current||!event.isTrusted||!event.isPrimary||event.button!==0||!inside(event))return;
      if(event.target instanceof Element&&event.target.closest('button,input,textarea,select,[role="menu"],[role="dialog"],[contenteditable="true"]'))return;
      if(chart.drawings.getTool?.()||chart.drawings.getMode?.())return;
      const now=readCurrent();if(!now.editable||!now.snapshot||!handles.current.length)return;
      const rows=records();
      if(handles.current.some(h=>{const p=rows.find(d=>d.id===h.id)?.anchors?.[0]?.price;return h.mode!==now.mode||!sameOrderSnapshot(h.expected,now.snapshot)||!sameDragTick(p,h.expected[h.level]);})){discard();return;}
      gesture.current={pointer:event.pointerId,x:event.clientX,y:event.clientY,moved:false,edited:new Set(),released:false,handles:[...handles.current]};
    };
    const move=(event:PointerEvent)=>{
      pointerInPlot=inside(event)&&!isControl(event.target);
      if(quickPointer&&(Math.abs(event.clientX-quickPointer.x)>4||Math.abs(event.clientY-quickPointer.y)>4))quickPointer=null;
      const g=gesture.current;if(!g||g.released||!event.isTrusted||event.pointerId!==g.pointer)return;
      if(Math.abs(event.clientY-g.y)>=ORDER_DRAG_MIN_PX)g.moved=true;
    };
    const abort=()=>{if(gesture.current){discard();setMessage("Drag discarded; no order changed.");}};
    const up=(event:PointerEvent)=>{
      if(quick){const p=quickPointer;quickPointer=null;lastClickAt=p&&event.isTrusted&&event.pointerId===p.id&&inside(event)&&Math.abs(event.clientX-p.x)<=4&&Math.abs(event.clientY-p.y)<=4?performance.now():0;return;}
      const g=gesture.current;if(!g||g.released||event.pointerId!==g.pointer||!event.isTrusted)return;
      const verticalTravel=Math.abs(event.clientY-g.y);
      if(!inside(event)||verticalTravel<ORDER_DRAG_MIN_PX){abort();return;}
      g.moved=g.moved||verticalTravel>=ORDER_DRAG_MIN_PX;
      g.released=true;
      // Native Vela can deliver its last drawing edit just after pointerup.
      // Wait briefly for that edit, but never submit without a trusted gesture,
      // one changed handle, one native edit and the exact current broker snapshot.
      let settlingFrames=0;
      const finish=()=>{
        if(dead||gesture.current!==g)return;
        const now=readCurrent();
        const rows=records();
        const changed=g.handles.filter(h=>{const p=rows.find(d=>d.id===h.id)?.anchors?.[0]?.price;return valid(p)&&!sameDragTick(p,h.expected[h.level]);});
        if(!pending.current&&now.editable&&g.edited.size<=1&&settlingFrames<3&&
           (changed.length===0||(changed.length===1&&!g.edited.has(changed[0].id)))){
          settlingFrames++;requestAnimationFrame(finish);return;
        }
        if(pending.current||!now.editable||changed.length!==1||changed[0]?.mode!==now.mode||!g.edited.has(changed[0]?.id)||g.edited.size!==1||!sameOrderSnapshot(changed[0]?.expected??null,now.snapshot)){
          if(changed.length===1&&!sameOrderSnapshot(changed[0]?.expected??null,now.snapshot))setMessage("Broker order changed during drag; original price retained. Drag again.");
          else if(changed.length>0)setMessage("Drag could not be validated; no order changed.");
          discard();return;
        }
        const h=changed[0];const raw=rows.find(d=>d.id===h.id)?.anchors?.[0]?.price;const price=valid(raw)?roundToTick(raw):0;
        if(!valid(price)||!canEditVelaLevel(h.expected,h.level)||sameDragTick(price,h.expected[h.level])){discard();return;}
        gesture.current=null;
        void submitPriceChange(h,price);
      };
      requestAnimationFrame(finish);
    };
    const off=[chart.on("drawing:edited",edited),chart.on("drawing:removed",invalidate),chart.on("drawing:history",invalidate),chart.on("drawing:replaced",invalidate)];
    // Vela exposes a direct onClick callback, not a typed "click" event.
    try {
      if(typeof chart.onClick==="function") {
        const unsubscribe=chart.onClick(quickClick);
        if(typeof unsubscribe==="function"){off.push(unsubscribe);clickAvailable=true;}
      }
    } catch(error) { console.warn("[VelaOrders] Quick limit callback unavailable",error); }
    if(!clickAvailable) console.warn("[VelaOrders] No native onClick subscription; quick limit disabled, drag and cancel retained.");
    window.addEventListener("pointerdown",down,true);window.addEventListener("pointermove",move,true);window.addEventListener("pointerup",up,true);
    const abortQuickPointer=()=>{quickPointer=null;lastClickAt=0;};
    window.addEventListener("keydown",quickKey,true);
    window.addEventListener("pointercancel",abortQuickPointer,true);window.addEventListener("blur",abortQuickPointer);
    window.addEventListener("pointercancel",abort,true);window.addEventListener("blur",abort);window.addEventListener("keydown",abort,true);window.addEventListener("wheel",abort,true);
    // Align the small X with the entry using the native plot projection. If the
    // renderer's canvas extent cannot be identified unambiguously, keep the X
    // in the lower corner rather than pretending to know its screen coordinate.
    let frame=0;
    const layout=()=>{
      if(dead)return;
      if(gesture.current){frame=requestAnimationFrame(layout);return;}
      const el=cancelRef.current, host=plotHost(), ui=root.current, g=geometry.get(geometryKey.current);
      if(el&&host&&ui){
        const base=ui.getBoundingClientRect(), hr=host.getBoundingClientRect();
        const rects=g?Array.from(host.querySelectorAll('canvas')).map(c=>c.getBoundingClientRect()).filter(r=>Math.abs(r.width-g.width)<=2&&Math.abs(r.height-g.height)<=2&&r.width>0&&r.height>0):[];
        const r=rects[0];
        const unique=r&&rects.every(x=>Math.abs(x.left-r.left)<=2&&Math.abs(x.top-r.top)<=2);
        if(g&&unique&&r&&g.y>=g.top+10&&g.y<=g.top+g.paneHeight-10){el.style.left=`${r.right-base.left-24}px`;el.style.top=`${r.top-base.top+g.y-10}px`;el.style.right="auto";el.style.bottom="auto";}
        else{el.style.left="auto";el.style.top=`${Math.max(0,hr.bottom-base.top-45)}px`;el.style.right=`${Math.max(8,base.right-hr.right+76)}px`;el.style.bottom="auto";}
      }
      frame=requestAnimationFrame(layout);
    };
    const timer=window.setInterval(read,200);read();frame=requestAnimationFrame(layout);
    return()=>{dead=true;precisionApplyRef.current=null;clearQuick();clearPendingPreview();window.removeEventListener("keydown",quickKey,true);window.removeEventListener("pointercancel",abortQuickPointer,true);window.removeEventListener("blur",abortQuickPointer);liveChart.current=null;gesture.current=null;window.clearInterval(timer);cancelAnimationFrame(frame);geometry.delete(geometryKey.current);window.removeEventListener("pointerdown",down,true);window.removeEventListener("pointermove",move,true);window.removeEventListener("pointerup",up,true);window.removeEventListener("pointercancel",abort,true);window.removeEventListener("blur",abort);window.removeEventListener("keydown",abort,true);window.removeEventListener("wheel",abort,true);for(const f of off)try{f();}catch{};removeHandles();const id=displayId.current;displayId.current=null;if(id)try{chart.drawings.remove(id);}catch{};};
  },[chart,symbol,timeframe,feed]);
  const cancel=async(expected:Snapshot,expectedMode:string)=>{
    const now=readCurrent();const s=now.snapshot;
    if(pending.current||now.mode!==expectedMode||!now.editable||!s||!sameOrderSnapshot(expected,s)||!canCancelVelaOrder(s))return;
    setMessage(`Canceling ${expectedMode.toUpperCase()} order...`);
    pending.current=true;setBusy(true);removeHandles();gesture.current=null;
    try{const ok=await portRef.current.cancel(s,expectedMode);if(liveChart.current===chart)setMessage(ok?`${expectedMode.toUpperCase()} cancellation accepted; reconciling broker state.`:"Cancellation rejected or state changed.");}catch(e){if(liveChart.current===chart)setMessage(`Cancellation failed: ${String(e)}`);}finally{pending.current=false;if(liveChart.current===chart)setBusy(false);}
  };
  // A draft is tied to the exact snapshot it was opened against: any
  // actual price, mode, order or position change requires a new draft.
  useEffect(()=>{
    setPrecision(old=>old&&view.editable&&view.mode===old.mode&&sameOrderSnapshot(old.expected,view.snapshot)&&canEditVelaLevel(old.expected,"target")?old:null);
  },[view]);
  const s=view.snapshot;
  const targetEditable=!!s&&view.editable&&canEditVelaLevel(s,"target");
  const locked=busy||awaitingConfirmation;
  const openPrecision=()=>{
    const now=readCurrent(),snapshot=now.snapshot;
    if(locked||!s||!snapshot||!now.editable||now.mode!==view.mode||
       !sameOrderSnapshot(s,snapshot)||!canEditVelaLevel(snapshot,"target"))return;
    setPrecision({expected:{...snapshot},mode:now.mode,price:fmt(roundToTick(snapshot.target))});
  };
  const adjustPrecision=(direction:-1|1)=>{
    setPrecision(old=>{
      if(!old)return old;
      const typed=Number(old.price),base=valid(typed)?typed:old.expected.target;
      const price=stepTargetPrice(base,direction);
      return valid(price)?{...old,price:fmt(price)}:old;
    });
  };
  const proposed=Number(precision?.price??"");
  const applyEnabled=!!precision&&!locked&&valid(proposed)&&valid(roundToTick(proposed))&&!sameDragTick(proposed,precision.expected.target);
  const applyPrecision=()=>{
    const draft=precision,apply=precisionApplyRef.current;
    if(!draft||!applyEnabled||!apply)return;
    void apply(draft.expected,draft.mode,proposed).then(ok=>{if(ok)setPrecision(old=>old===draft?null:old);});
  };
  return <div ref={root} data-adaline-vela-orders="true" style={{position:"absolute",inset:0,zIndex:24,pointerEvents:"none",fontSize:11}}>
    {s&&view.editable&&canCancelVelaOrder(s)&&<button ref={cancelRef} aria-label={`Cancel ${view.mode.toUpperCase()} ${s.symbol} working order`} title={`Cancel ${view.mode.toUpperCase()} ${s.symbol} order at ${fmt(s.entry)}`} style={{...button,position:"absolute",right:76,bottom:45,width:22,height:22,padding:0,color:"#fca5a5",background:"#441d25",pointerEvents:"auto",fontSize:16,lineHeight:"20px"}} disabled={busy} onClick={e=>{if(e.nativeEvent.isTrusted)void cancel(s,view.mode);}}>×</button>}
    {targetEditable&&<div aria-label="Precision target adjustment" style={{position:"absolute",right:82,bottom:72,display:"flex",alignItems:"center",gap:5,padding:5,border:"1px solid #48515e",borderRadius:6,background:"#171c24ee",color:"#e2e8f0",pointerEvents:"auto",boxShadow:"0 2px 8px #0008"}}>
      {!precision?<button type="button" style={button} disabled={locked} onClick={e=>{if(e.nativeEvent.isTrusted)openPrecision();}} title="Fine tune the target by individual price ticks">Target {fmt(s!.target)} · Fine tune</button>:<>
        <span style={{fontSize:10,color:"#94a3b8"}}>{precision.mode.toUpperCase()} TARGET</span>
        <button type="button" style={{...button,padding:"4px 8px"}} disabled={locked} onClick={()=>adjustPrecision(-1)} aria-label="Decrease target by one tick" title="Decrease one price tick">−</button>
        <input aria-label="Proposed target price" inputMode="decimal" type="text" value={precision.price} disabled={locked} onChange={e=>setPrecision(old=>old?{...old,price:e.target.value}:old)} style={{width:70,padding:"4px 5px",fontSize:12,textAlign:"right",background:"#11161d",color:"#f8fafc",border:"1px solid #48515e",borderRadius:4}}/>
        <button type="button" style={{...button,padding:"4px 8px"}} disabled={locked} onClick={()=>adjustPrecision(1)} aria-label="Increase target by one tick" title="Increase one price tick">+</button>
        <button type="button" style={{...button,background:applyEnabled?"#17613c":"#202631",opacity:applyEnabled?1:0.45}} disabled={!applyEnabled} onClick={e=>{if(e.nativeEvent.isTrusted)applyPrecision();}}>Apply</button>
        <button type="button" style={{...button,padding:"4px 7px"}} disabled={locked} aria-label="Close target price editor" onClick={()=>setPrecision(null)}>×</button>
      </>}
    </div>}
    {message&&<span role="status" style={{position:"absolute",bottom:8,left:36,maxWidth:"70%",padding:"2px 5px",background:"#171c24d9",color:"#fbbf24",pointerEvents:"none"}}>{message}</span>}
  </div>;
}
