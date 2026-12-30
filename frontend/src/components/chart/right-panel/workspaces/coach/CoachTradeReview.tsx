import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { fetchBars } from "../../../../../services/api";
import type { JournalTradeState } from "../trading/TradingTypes";
import { CoachReview } from "../trading/TradeJournalWidget";
import CoachEvidenceChart from "./CoachEvidenceChart";
import { barAt, buildEvidence, clock, MINUTE, normalizeReviewBars, price, reviewDates, timestamp, type DeepReview, type Evidence, type ReviewBar } from "./CoachReviewModel";
import "./coach-review.css";

const usd=(n:number)=>Number.isFinite(n)?n.toLocaleString("en-US",{style:"currency",currency:"USD"}):"—";
const count=(n:number)=>Number.isFinite(n)?n.toLocaleString():"—";
const goodBad=(n:number)=>n>=0?"cr-positive":"cr-negative";
export default function CoachTradeReview({trade, review, onClose}: {trade:JournalTradeState;review?:DeepReview;onClose:()=>void}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const details=useRef<HTMLDivElement>(null);
  const chart=useRef<HTMLElement>(null);
  const [bars,setBars]=useState<ReviewBar[]>([]), [loading,setLoading]=useState(true), [warning,setWarning]=useState("");
  const [overview,setOverview]=useState(true);
  const [showMarkup,setShowMarkup]=useState(true);
  const [cursor,setCursor]=useState(0),[playing,setPlaying]=useState(false),[replay,setReplay]=useState(false),[speed,setSpeed]=useState(2),[selected,setSelected]=useState<string|null>(null);
  const entry=timestamp(trade.entryTimestamp), exit=timestamp(trade.exitTimestamp);
  const entryIdx=barAt(bars,entry),exitIdx=barAt(bars,exit);
  const findings=useMemo(()=>buildEvidence(trade,review,bars),[trade,review,bars]);
  const active=findings.find(f=>f.id===selected);
  const numbered=useMemo(()=>findings.map((f,i)=>({...f,number:i+1})),[findings]);
  const startIdx=entryIdx>=0?Math.max(0,entryIdx-15):0;
  const maxIdx=Math.max(0,bars.length-1);
  useEffect(()=>{const d=dialog.current;if(d&&!d.open)d.showModal();return()=>{if(d?.open)d.close();};},[]);
  useEffect(()=>{
    const ctl=new AbortController();let current=true;
    setLoading(true);setWarning("");setBars([]);setPlaying(false);setReplay(false);setSelected(null);setOverview(true);
    const dates=reviewDates(trade);
    if(!dates.length){setLoading(false);setWarning("Exact entry timestamp unavailable, or the trade spans more than eight calendar days. The recorded review remains available.");return()=>{current=false;ctl.abort();};}
    void (async()=>{
      const results=await Promise.allSettled(dates.map(date=>fetchBars(trade.symbol,"1m",{date,session:"extended",limit:5000,signal:ctl.signal})));
      if(!current)return;
      const merged=new Map<number,ReviewBar>();let missing=0;
      for(const result of results){if(result.status!=="fulfilled"){missing++;continue;}const list=normalizeReviewBars(result.value);if(!list.length)missing++;for(const b of list)if(b.time+MINUTE<=Date.now())merged.set(b.time,b);}
      const next=[...merged.values()].sort((a,b)=>a.time-b.time);setBars(next);
      const ei=barAt(next,entry),xi=barAt(next,exit);
      setCursor(Math.min(Math.max(0,next.length-1),Math.max(ei>=0?ei+15:0,xi>=0?xi+10:0)));
      const notes:string[]=[];if(!next.length)notes.push("Historical 1-minute bars unavailable.");else {if(missing)notes.push(`${missing} requested session(s) had no available candles or could not load.`);if(ei<0)notes.push("No candle contains the exact entry timestamp.");if(exit!=null&&xi<0)notes.push("No candle contains the exact exit timestamp.");}
      setWarning(notes.join(" "));setLoading(false);
    })().catch(e=>{if(current){setWarning(e instanceof Error?e.message:"Historical bars unavailable");setLoading(false);}});
    return()=>{current=false;ctl.abort();};
  },[trade.symbol,trade.entryTimestamp,trade.exitTimestamp,entry,exit]);
  useEffect(()=>{if(!playing)return;if(cursor>=maxIdx){setPlaying(false);return;}const timer=window.setTimeout(()=>setCursor(c=>Math.min(maxIdx,c+1)),1000/speed);return()=>window.clearTimeout(timer);},[playing,cursor,maxIdx,speed]);
  useEffect(()=>{if(details.current)for(const d of details.current.querySelectorAll("details"))d.open=true;},[review, replay]);
  const fills=[{label:"Entry",time:entry,price:trade.entry,color:"#56baff"},{label:"Exit",time:exit,price:trade.exit,color:"#ffcf71"}];
  const levels=[{label:"Stop",price:trade.stop,color:"#f16b78"},{label:"Target",price:trade.target,color:"#36d7ac"}];
  const evidenceIndices=numbered.map(f=>barAt(bars,f.time)).filter(i=>i>=0);
  const lastFinding=Math.max(-1,...evidenceIndices);
  const reviewEnd=Math.min(maxIdx,Math.max(entryIdx+15,exitIdx+10,lastFinding+5,0));
  const end=overview&&!replay?reviewEnd:Math.min(maxIdx,Math.max(0,cursor));
  // Replay displays only completed candles up to the playhead. Static snapshots are hidden during replay.
  const overviewStart=overview&&!replay&&entryIdx>=0?Math.max(0,Math.min(startIdx,...evidenceIndices),end-1199):Math.max(0,end-99);
  const visible=bars.slice(overviewStart,end+1);
  const visibleFills=replay?fills.filter(f=>f.time!=null&&visible.length>0&&f.time<visible[visible.length-1].time+MINUTE):fills;
  const reached=numbered.filter(f=>{const i=barAt(bars,f.time);return i>=0&&(!replay||i<=end);});
  const chartFindings=showMarkup?reached.filter(f=>barAt(visible,f.time)>=0):[];
  const selectMarkup=(id:string)=>{setPlaying(false);setSelected(id);};
  const focus=(f:Evidence)=>{const i=barAt(bars,f.time);if(i<0)return;setPlaying(false);setReplay(false);setOverview(false);setSelected(f.id);setShowMarkup(true);setCursor(Math.min(maxIdx,i+Math.min(12,maxIdx-i)));chart.current?.scrollIntoView({block:"start",behavior:"auto"});};
  const startReplay=()=>{setSelected(null);setOverview(false);if(!replay||cursor>=maxIdx)setCursor(startIdx);setReplay(true);setPlaying(true);};
  const reviewMode=()=>{setPlaying(false);setReplay(false);setSelected(null);setOverview(true);setCursor(reviewEnd);};
  const saveChart=()=>{const svg=chart.current?.querySelector("svg");if(!svg)return;const blob=new Blob([new XMLSerializer().serializeToString(svg)],{type:"image/svg+xml;charset=utf-8"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=`${trade.symbol}-trade-review.svg`;a.click();window.setTimeout(()=>URL.revokeObjectURL(url),1000);};
  return createPortal(<dialog className="cr-dialog" ref={dialog} onCancel={e=>{e.preventDefault();onClose();}} role="dialog" aria-modal="true" aria-labelledby="cr-review-title" onKeyDown={e=>e.stopPropagation()} onKeyUp={e=>e.stopPropagation()}>
    <header className="cr-header"><div><div className="cr-eyebrow">ADALINE / TRADE REVIEW</div><h1 id="cr-review-title">{trade.symbol} <span>{trade.side.toUpperCase()} · {trade.date}</span></h1></div><div className="cr-header-actions"><span className="cr-tag">READ ONLY</span><button type="button" onClick={onClose} autoFocus>← Back to terminal</button></div></header>
    <main className="cr-page">
      <section className="cr-kpis" aria-label="Trade summary">
        {[["Net P/L",usd(trade.netPnl),goodBad(trade.netPnl)],["Entry",price(trade.entry),""],["Exit",price(trade.exit),""],["Recorded stop",price(trade.stop),""],["Recorded target",price(trade.target),""],["Shares",count(trade.shares),""],["Hold time",trade.holdTime||"—",""],["Exit reason",trade.exitReason||"—",""]].map(([label,value,c])=><div key={label}><span>{label}</span><strong className={c}>{value}</strong></div>)}
      </section>
      <div className="cr-context"><span>Entry · {clock(entry,true)} PT</span><span>Exit · {clock(exit,true)} PT</span><span>{trade.strategy||"Trade"} · {Number.isFinite(trade.rMultiple)?trade.rMultiple.toFixed(2)+"R":"R unavailable"}</span></div>
      <section className="cr-panel cr-main-chart" ref={chart}>
        <div className="cr-panel-head"><div><div className="cr-eyebrow">HISTORICAL PRICE ACTION</div><h2>{active&&!replay?active.title:"Annotated trade chart & replay"}</h2></div><div className="cr-markup-controls"><label><input type="checkbox" checked={showMarkup} onChange={e=>setShowMarkup(e.target.checked)}/> Coach markup</label><button type="button" onClick={saveChart} disabled={!visible.length}>Save chart image</button></div></div>
        {loading?<div className="cr-chart-empty" role="status">Loading recorded 1-minute candles…</div>:<><CoachEvidenceChart bars={visible} fills={visibleFills} levels={replay?[]:levels} evidence={showMarkup&&active&&chartFindings.some(f=>f.id===active.id)?active:undefined} annotations={chartFindings} onAnnotation={selectMarkup}/>{warning&&<p className="cr-warning" role="status">{warning}</p>}</>}
        <div className="cr-replay-bar"><button type="button" disabled={!bars.length||entryIdx<0} onClick={()=>playing?setPlaying(false):startReplay()}>{playing?"Ⅱ Pause":replay?"▶ Resume":"▶ Play from before entry"}</button><button type="button" disabled={!bars.length} onClick={()=>{setPlaying(false);setReplay(true);setOverview(false);setSelected(null);setCursor(startIdx);}}>Restart</button><button type="button" disabled={!bars.length||end<=0} onClick={()=>{setPlaying(false);setOverview(false);setReplay(true);setSelected(null);setCursor(Math.max(0,end-1));}}>‹ Candle</button><button type="button" disabled={!bars.length||end>=maxIdx} onClick={()=>{setPlaying(false);setOverview(false);setReplay(true);setSelected(null);setCursor(Math.min(maxIdx,end+1));}}>Candle ›</button><button type="button" disabled={!bars.length} onClick={reviewMode}>Review snapshot</button><label>Speed <select value={speed} onChange={e=>setSpeed(Number(e.target.value))}>{[1,2,5,10].map(n=><option key={n} value={n}>{n}×</option>)}</select></label><span className="cr-muted">{bars.length?`${end+1}/${bars.length} · ${clock(bars[end]?.time??null,true)} PT`:"No replay data"}</span></div>
        <label className="cr-slider"><span>Recorded session timeline</span><input type="range" aria-label="Replay candle" min={0} max={maxIdx} value={end} disabled={!bars.length} onChange={e=>{setPlaying(false);setOverview(false);setReplay(true);setSelected(null);setCursor(Number(e.target.value));}}/></label>
        <p className="cr-muted">{replay?"Replay mode · one completed historical candle at a time. Coach annotations are retrospective findings revealed at their event candle, not proof they were known then. Recorded stop/target levels are hidden in replay because changes are not timestamped. Uncheck Coach markup for unmarked replay. Exact intraminute movement is unavailable.":"Retrospective snapshot · recorded fills and plan levels, not an original screenshot. Stop/target changes are not reconstructed. A complete entry candle can contain trades after the fill."} Candles are spaced by recorded bars; gaps and session breaks may be compressed. Overview shows up to 1,200 bars; use event snapshots or the timeline for longer trades.</p>
        {showMarkup&&<div className="cr-markup-list"><div className="cr-panel-head"><strong>Chart observations</strong><span className="cr-muted">{chartFindings.length} on chart · {reached.length} located {replay?"so far":"in history"}</span></div>{reached.length?<div className="cr-markup-chips">{reached.map(f=><button type="button" key={f.id} className={`cr-markup-chip ${f.tone}${selected===f.id?" selected":""}`} onClick={()=>{if(replay){setPlaying(false);setSelected(f.id);const i=barAt(bars,f.time);if(i>=0&&!chartFindings.some(x=>x.id===f.id)){setCursor(i);setOverview(false);}}else focus(f);}}><b>{f.number}</b> {f.title}</button>)}</div>:<p className="cr-muted">No timestamped observations at this point.</p>}{active&&reached.some(f=>f.id===active.id)&&<div className="cr-markup-detail"><strong>{active.title}</strong><span>{clock(active.time,true)} PT · {active.source}{replay?" · retrospective":""}</span><p>{active.text}</p></div>}</div>}
      </section>
      {!replay?<>
        <section className="cr-panel"><div className="cr-panel-head"><div><div className="cr-eyebrow">COACH ASSESSMENT</div><h2>{review?.headline||"Review not yet available"}</h2></div><span className="cr-tag">{review?.deep_analysis?.session_complete?"Session complete":review?"Recorded review":"Pending"}</span></div><p>{review?.summary||"The journal and historical candle evidence can still be reviewed. The coach has not returned a report for this trade."}</p>{review?.deep_analysis&&<><div className="cr-grades">{Object.entries(review.deep_analysis.grades).map(([label,g])=><div key={label}><span>{label}</span><strong>{g.grade} · {g.score}/100</strong><small>{g.label}</small></div>)}</div><p>{review.deep_analysis.summary}</p></>}</section>
        <section className="cr-panel"><div className="cr-panel-head"><div><div className="cr-eyebrow">VISUAL EVIDENCE</div><h2>What the coach saw</h2></div><span className="cr-tag">{findings.length} observations</span></div><p className="cr-muted">Click any marked snapshot to locate the event on the main chart. Recorded coach observations are distinguished from newly reconstructed volume evidence.</p>
          {!findings.length?<p className="cr-muted">No timestamped findings or entry context available.</p>:<div className="cr-evidence-grid">{findings.map(f=>{const i=barAt(bars,f.time),sample=i>=0?bars.slice(Math.max(0,i-12),i+7):[];return <article className="cr-evidence" key={f.id}><div className="cr-evidence-top"><span className={`cr-dot ${f.tone}`}/><strong>{f.title}</strong><span>{clock(f.time,true)}</span></div><p>{f.text}</p><button type="button" className="cr-evidence-image" disabled={i<0} onClick={()=>focus(f)} aria-label={`Locate ${f.title} on chart`}><CoachEvidenceChart compact bars={sample} fills={fills} evidence={f}/></button><div className="cr-evidence-foot"><small>{f.source}</small><button type="button" disabled={i<0} onClick={()=>focus(f)}>{i<0?"No matching candle":"Locate on chart ↑"}</button></div></article>;})}</div>}
        </section>
        <section className="cr-panel"><div className="cr-panel-head"><div><div className="cr-eyebrow">FULL REPORT</div><h2>All recorded coach analysis</h2></div></div>{review?<div ref={details} className="cr-existing-analysis"><CoachReview review={review}/></div>:<p className="cr-muted">No coach report saved yet.</p>}{trade.decisionSnapshot&&<details className="cr-raw"><summary>Recorded entry decision snapshot</summary><pre>{JSON.stringify(trade.decisionSnapshot,null,2)}</pre></details>}{review&&<details className="cr-raw"><summary>Complete recorded coach data · including additional fields</summary><pre>{JSON.stringify(review,null,2)}</pre></details>}{trade.notes&&<p className="cr-muted">Journal notes: {trade.notes}</p>}</section>
      </>:<section className="cr-panel"><h2>Replay in progress</h2><p className="cr-muted">The complete retrospective report is hidden in replay mode. Chart markup is optional and shows recorded events only once the replay reaches their candle; it does not simulate a real-time coach. Select Review snapshot to return to the full report.</p></section>}
    </main>
  </dialog>,document.body);
}
