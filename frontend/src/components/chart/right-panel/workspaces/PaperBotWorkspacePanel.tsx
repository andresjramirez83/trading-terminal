import { useEffect, useState } from "react";
import { API_BASE } from "../../../../services/api";
import "./paper-bot.css";

type Trade = { symbol: string; day: string; state: string; reason: string; target_source: string; signal_time: number | null; signal_price: number | null; gain: number | null; zone: (number | null)[]; csma: (number | null)[]; quantity: number | null; requested_qty: number | null; remaining: number | null; entry: number | null; entry_limit: number | null; entry_time: number | null; stop: number | null; target: number | null; exit: number | null; pnl: number | null };
type Snapshot = { mode: string; now: number; service: string; paused: boolean; emergency: boolean; journal_available: boolean; heartbeat: {time: string; active: number; paused: boolean; emergency: boolean} | null; scan: {time: string; covered: number; universe: number; prior_known: number; candidates: number; seconds: number} | null; universe: {time: string; symbols: number; day: string} | null; stats: {completed: number; priced: number; skipped: number; wins: number; losses: number; breakeven: number; pnl: number; win_rate: number | null; profit_factor: number | null; gross_profit: number; gross_loss: number; invalid_rows: number}; active: Trade[]; closed: Trade[]; skipped: Trade[]; reasons: Record<string, number>; errors: {time: string; event: string; symbol: string; error: string}[] };
const STORAGE = "adaline.paper-dashboard-key";
const money = (n: number | null | undefined) => n == null ? "—" : n.toLocaleString("en-US", {style:"currency",currency:"USD"});
const price = (n: number | null | undefined) => n == null ? "—" : n.toFixed(n < 1 ? 4 : 2);
const fmt = (n: number | null | undefined) => n == null ? "—" : n.toLocaleString("en-US", {maximumFractionDigits:2});
const dateTime = (s: string | number | null | undefined) => s == null || s === "" ? "—" : new Date(typeof s === "number" ? s*1000 : s).toLocaleString("en-US", {timeZone:"America/Los_Angeles",month:"short",day:"numeric",hour:"numeric",minute:"2-digit",second:"2-digit"}) + " PT";
const readKey = () => { try { return sessionStorage.getItem(STORAGE) || ""; } catch { return ""; } };
const saveKey = (key: string) => { try { if (key) sessionStorage.setItem(STORAGE,key); else sessionStorage.removeItem(STORAGE); } catch { /* optional */ } };

function TradeCard({trade, now}: {trade:Trade; now:number}) {
  const elapsed = trade.entry_time == null ? null : Math.max(0, now-trade.entry_time);
  return <div className="pb-trade">
    <div className="pb-line"><strong>{trade.symbol}</strong><span>{trade.state} · {trade.day}</span></div>
    <div className="pb-muted">{dateTime(trade.signal_time)} · HOD gain {trade.gain == null ? "—" : `${fmt(trade.gain)}%`}</div>
    <div className="pb-pairs"><span>Entry <b>{price(trade.entry ?? trade.entry_limit)}</b></span><span>Quantity <b>{fmt(trade.quantity ?? trade.requested_qty)}</b></span><span>Stop <b>{price(trade.stop)}</b></span><span>Target <b>{price(trade.target)}</b></span><span>Demand <b>{trade.zone.map(price).join(" – ") || "—"}</b></span><span>CSMA <b>{trade.csma.map(price).join(" / ") || "—"}</b></span></div>
    {trade.state === "CLOSED" && <div className="pb-line"><span>Exit {price(trade.exit)}</span><b className={(trade.pnl ?? 0)>=0 ? "pb-green" : "pb-red"}>{money(trade.pnl)}</b></div>}
    {elapsed != null && trade.state !== "CLOSED" && <div className="pb-muted">Hold: {Math.floor(elapsed/60)}m {Math.floor(elapsed%60)}s · Remaining shares: {fmt(trade.remaining)}</div>}
    {(trade.reason || trade.target_source) && <div className="pb-muted">{[trade.reason,trade.target_source].filter(Boolean).join(" · ")}</div>}
  </div>;
}

export default function PaperBotWorkspacePanel() {
  const [key,setKey] = useState(readKey);
  const [draft,setDraft] = useState("");
  const [data,setData] = useState<Snapshot | null>(null);
  const [error,setError] = useState("");
  const [refresh,setRefresh] = useState(0);
  const secure = typeof window !== "undefined" && window.isSecureContext && (window.location.protocol === "https:" || window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");
  useEffect(() => {
    if (!key || !secure) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    async function poll() {
      controller = new AbortController();
      const deadline = setTimeout(() => controller?.abort(), 12000);
      try {
        const url = new URL(`${API_BASE}/paper-bot/status`,window.location.origin);
        if (url.origin !== window.location.origin) throw new Error("Paper dashboard requires the same-origin API.");
        const res = await fetch(url.toString(), {headers:{"X-Paper-Bot-Key":key},cache:"no-store",signal:controller.signal,credentials:"same-origin",redirect:"error"});
        if (stopped) return;
        if (res.status === 401) {saveKey("");setKey("");setData(null);setError("Access key rejected. Enter the current key.");return;}
        if (!res.ok) throw new Error(`Dashboard unavailable (${res.status})`);
        const next = await res.json() as Snapshot;
        if (next.mode !== "paper" || !next.stats) throw new Error("Unexpected dashboard response");
        if (!stopped) {setData(next);setError("");}
      } catch (err) { if (!stopped) setError(err instanceof Error ? err.message : "Connection failed"); }
      finally {clearTimeout(deadline);if (!stopped) timer=setTimeout(poll,10000);}
    }
    void poll();
    return () => {stopped=true;controller?.abort();if(timer)clearTimeout(timer);};
  },[key,secure,refresh]);
  const fresh = data?.heartbeat && data.now - Date.parse(data.heartbeat.time)/1000 < 150 && data.now - Date.parse(data.heartbeat.time)/1000 >= -5;
  const status = !data ? "Connecting" : error ? "Data stale" : data.service !== "active" ? data.service : !fresh ? "Heartbeat stale" : data.emergency ? "Emergency flag" : data.paused ? "Paused" : "Running";
  const s=data?.stats;
  return <section className="pb-root">
    <div className="pb-line"><h3>CSMA Demand 100</h3><span className="pb-tag">PAPER ONLY</span></div>
    <div className="pb-muted">Read-only · Independent worker · 100% HOD gain</div>
    {!secure ? <p className="pb-alert">Open Adaline using HTTPS to access private paper trade records.</p> : !key ? <form className="pb-card" onSubmit={e=>{e.preventDefault();const k=draft.trim();if(k){saveKey(k);setKey(k);setDraft("");setError("");}}}>
      <strong>Unlock paper monitoring</strong><p className="pb-muted">Enter your server dashboard key. It is retained only in this browser tab session.</p><input type="password" aria-label="Paper dashboard access key" value={draft} onChange={e=>setDraft(e.target.value)} autoComplete="off" required/><button type="submit">Unlock</button>
    </form> : <>
      <div className="pb-line"><strong className={status==="Running"?"pb-green":"pb-amber"}>{status}</strong><div className="pb-actions"><button onClick={()=>setRefresh(v=>v+1)}>Refresh</button><button onClick={()=>{saveKey("");setKey("");setData(null);setError("");}}>Lock</button></div></div>
      {data && s && <>
        <div className="pb-metrics">
          <div><span>Realized P&amp;L (gross)</span><b className={s.pnl>=0?"pb-green":"pb-red"}>{money(s.pnl)}</b></div>
          <div><span>Completed</span><b>{s.completed}</b></div>
          <div><span>Win rate</span><b>{s.win_rate==null?"—":`${fmt(s.win_rate)}%`}</b></div>
          <div><span>Profit factor</span><b>{s.profit_factor==null?(s.gross_profit>0?"No losses":"—"):fmt(s.profit_factor)}</b></div>
        </div>
        <div className="pb-muted">{s.wins} wins · {s.losses} losses · {s.breakeven} flat. Gross fill P&amp;L excludes fees. No live quote or unrealized P&amp;L.</div>
        {(s.invalid_rows>0 || s.priced!==s.completed) && <div className="pb-alert">Incomplete records: performance may be partial.</div>}
        <div className="pb-card"><strong>Worker &amp; scanner</strong><div className="pb-pairs"><span>Service <b>{data.service}</b></span><span>Active <b>{data.active.length}</b></span><span>Heartbeat <b>{dateTime(data.heartbeat?.time)}</b></span><span>Last update <b>{dateTime(data.now)}</b></span><span>Last scan <b>{dateTime(data.scan?.time)}</b></span><span>Coverage <b>{data.scan?`${fmt(data.scan.covered)} / ${fmt(data.scan.universe)}`:"—"}</b></span><span>Prior close known <b>{fmt(data.scan?.prior_known)}</b></span><span>100% candidates <b>{fmt(data.scan?.candidates)}</b></span><span>Scan duration <b>{data.scan?`${fmt(data.scan.seconds)}s`:"—"}</b></span><span>Universe <b>{fmt(data.universe?.symbols)}</b></span></div>{!data.scan && <p className="pb-muted">No recent completed scan in the journal. The worker scans eligible sessions only.</p>}{!data.journal_available && <p className="pb-alert">Journal unavailable; trade database still readable.</p>}</div>
        <h4>Active bot trades ({data.active.length})</h4>{data.active.length?data.active.map(t=><TradeCard key={`${t.symbol}-${t.day}`} trade={t} now={data.now}/>):<div className="pb-card pb-muted">No active bot trades.</div>}
        <h4>Completed trades ({s.completed})</h4>{data.closed.length?data.closed.map(t=><TradeCard key={`${t.symbol}-${t.day}`} trade={t} now={data.now}/>):<div className="pb-card pb-muted">No completed paper trades.</div>}
        <h4>Rejected or unfilled setups ({s.skipped})</h4><div className="pb-card">{Object.entries(data.reasons).sort((a,b)=>b[1]-a[1]).map(([reason,count])=><div className="pb-line" key={reason}><span className="pb-wrap">{reason}</span><b>{count}</b></div>)}{!s.skipped&&<span className="pb-muted">No recorded skips.</span>}</div>
        {data.skipped.length>0&&<details><summary>Recent skipped signals ({data.skipped.length})</summary>{data.skipped.map(t=><TradeCard key={`${t.symbol}-${t.day}`} trade={t} now={data.now}/>)}</details>}
        <details><summary>Recent worker errors ({data.errors.length})</summary>{data.errors.map((e,i)=><div className="pb-trade" key={i}>{dateTime(e.time)} · {e.event} · {e.symbol} {e.error}</div>)}{!data.errors.length&&<p className="pb-muted">No errors in the recent journal window.</p>}</details>
        <details><summary>Frozen strategy &amp; backtest reference</summary><p>10% CSMA buffer · first fresh 5m demand touch · next-minute entry attempt · PMH or 5% fallback · 2% synthetic stop · 30m max hold · $2,500 cap · $100 planned risk · 1 active trade.</p><p>Historical selected-cohort result: 31 trades, $1,193.48 net simulated P&amp;L, 48.39% wins, PF 2.20. Includes 25 bps each side. Paper results above are gross and not directly comparable. Full-market validation pending.</p></details>
        <p className="pb-muted">Updates every 10 seconds while open. Stops and targets are worker-managed, not guaranteed broker protection. Controls are not exposed in this dashboard.</p>
      </>}
    </>}
    {error && <div role="alert" className="pb-alert">{error}{data?" — showing last successful snapshot.":""}</div>}
  </section>;
}
