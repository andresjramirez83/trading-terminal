import { lazy, Suspense, useState } from "react";
import { useTradeHistoryStore } from "../../../../trading/hooks/useTradeHistoryStore";
import type { JournalTradeState } from "./trading/TradingTypes";
import PreTradeAIAnalysis from "./PreTradeAIAnalysis";
import CollapsibleCard from "./CollapsibleCard";
import TradeJournalWidget from "./trading/TradeJournalWidget";
import "./coach/coach-review.css";

const CoachTradeReview=lazy(()=>import("./coach/CoachTradeReview"));
type CoachWorkspacePanelProps={symbol:string};
const money=(n:number)=>Number.isFinite(n)?n.toLocaleString("en-US",{style:"currency",currency:"USD"}):"—";
export default function CoachWorkspacePanel({symbol}:CoachWorkspacePanelProps){
  const store=useTradeHistoryStore(), summary=store.vwap3CoachPersonalSummary;
  const [selected,setSelected]=useState<JournalTradeState|null>(null);
  const [filter,setFilter]=useState("all"), [limit,setLimit]=useState(20);
  const safeSymbol=String(symbol||"—").trim().toUpperCase()||"—";
  const trades=store.journalTrades.filter(t=>filter==="all"||t.symbol===safeSymbol);
  const current=selected?(store.journalTrades.find(t=>t.id===selected.id)??selected):null;
  const score=summary.averageEntryQuality;
  return <div className="cr-rail">
    <section className="cr-rail-overview"><div className="cr-eyebrow">TRADE COACH</div><h2>Performance review</h2><div className="cr-rail-kpis"><div><span>Reviewed</span><strong>{summary.reviewedTrades}</strong></div><div><span>Avg entry</span><strong>{score!=null?`${Math.round(score)}/100`:"—"}</strong></div><div><span>Early exits</span><strong>{summary.likelyEarlyExits}</strong></div><div><span>Stop flags</span><strong>{summary.stopPlacementIssues}</strong></div></div></section>
    <section className="cr-rail-journal"><div className="cr-rail-title"><h3>Closed trades</h3><select aria-label="Filter reviewed trades" value={filter} onChange={e=>{setFilter(e.target.value);setLimit(20);}}><option value="all">All symbols</option><option value="symbol">{safeSymbol} only</option></select></div><div className="cr-muted">{trades.length} trades · select to open full review</div>
    {!trades.length?<p className="cr-muted">No completed trades for this selection.</p>:<div className="cr-rail-list">{trades.slice(0,limit).map(t=>{const r=store.vwap3CoachReviews[t.id];return <button type="button" key={t.id} className="cr-trade-row" onClick={()=>setSelected(t)}><div><strong>{t.symbol} <small>{t.side.toUpperCase()}</small></strong><span>{t.date} · {t.time}</span><span className="cr-row-verdict">{r?.headline||"Coach review pending"}</span></div><div><strong className={t.netPnl>=0?"cr-positive":"cr-negative"}>{money(t.netPnl)}</strong><span>Review →</span></div></button>;})}</div>}
    {limit<trades.length&&<button type="button" className="cr-more" onClick={()=>setLimit(n=>n+20)}>Show more trades</button>}</section>
    <CollapsibleCard workspace="coach" id="pretrade" title="Pre-trade analysis" defaultOpen={false}><PreTradeAIAnalysis symbol={safeSymbol}/></CollapsibleCard>
    <details className="cr-research"><summary>3-VWAP research &amp; coaching patterns</summary><TradeJournalWidget trades={[]} coachStudy={store.vwap3CoachStudy} personalSummary={summary} showCoach researchOnly/></details>
    {current&&<Suspense fallback={<div className="cr-muted" role="status">Opening trade review…</div>}><CoachTradeReview key={current.id} trade={current} review={store.vwap3CoachReviews[current.id]} onClose={()=>setSelected(null)}/></Suspense>}
  </div>;
}
