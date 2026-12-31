import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { History, Volume2, VolumeX } from "lucide-react";
import { readTape, soundTape, TAPE_EVENT, TAPE_SOUND_KEY, type TapeSnapshot } from "../../services/tapeWarnings";
import { readMarks, watchMarks, readTapeHistoryStatus, rememberMark, retryTapeHistory, watchTapeHistoryStatus } from "./vela/TapeVolume";

const statuses = {
  warming: "Learning the previous minute",
  quiet: "Waiting for continuous trading",
  thin: "Too few shares matched the bid or ask",
  watching: "Watching live trades and quotes",
};
const clock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function mutedPreference() {
  try { return localStorage.getItem(TAPE_SOUND_KEY) === "off"; }
  catch { return false; }
}

function TapeHistoryStatus({ ticker }: { ticker: string }) {
  const [status,setStatus]=useState(()=>readTapeHistoryStatus(ticker));
  const [count,setCount]=useState(()=>readMarks(ticker).length);
  useEffect(()=>{
    const update=()=>setCount(readMarks(ticker).length);
    const off=watchMarks(ticker,update);
    update();
    return off;
  },[ticker]);
  useEffect(()=>{
    const refresh=()=>setStatus(readTapeHistoryStatus(ticker));
    const off=watchTapeHistoryStatus(ticker,refresh);
    refresh();
    return off;
  },[ticker]);
  if(!status?.total)return null;
  const progress=status.busy
    ? "Loading historical SIP warnings · "+(status.day??"")+" · "+status.ready+"/"+status.total+" sessions"
    : "Historical SIP warnings · "+status.ready+"/"+status.total+" sessions loaded"+(status.failed?" · "+status.failed+" failed · click to retry":" · click to refresh");
  const title=ticker+" · "+count+" tape warnings across loaded and saved sessions · "+progress;
  return <button type="button" disabled={status.busy} aria-label={title} title={title}
    onClick={()=>retryTapeHistory(ticker)}
    style={{display:"inline-flex",alignItems:"center",gap:3,height:28,padding:"0 6px",borderRadius:6,
      border:"1px solid #374151",background:"#111923",color:status.failed?"#fbbf24":"#cbd5e1",fontSize:11,
      cursor:status.busy?"wait":"pointer"}}>
    <History size={14}/>{count}{status.busy?"…":status.failed?"!": "✓"}
  </button>;
}

// Keep a single audio context across symbol and timeframe switches.
export default function TapeWarnings({ symbol, connected }: { symbol: string; connected: boolean }) {
  const audio = useRef<AudioContext | null>(null);
  const control = useRef<HTMLDivElement>(null);
  const [strip, setStrip] = useState<HTMLElement | null>(null);
  const [muted, setMuted] = useState(mutedPreference);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [snapshot, setSnapshot] = useState<TapeSnapshot | null>(null);
  const [notice, setNotice] = useState<TapeSnapshot | null>(null);
  const ticker = symbol.trim().toUpperCase();

  async function enable(preview = false) {
    try {
      const ctx = audio.current ??= new AudioContext();
      ctx.onstatechange = () => setReady(ctx.state === "running");
      if (ctx.state !== "running") await ctx.resume();
      if (ctx !== audio.current) return;
      setReady(ctx.state === "running");
      setFailed(false);
      if (preview) soundTape(ctx, "early");
    } catch { setFailed(true); }
  }

  useEffect(() => () => {
    const ctx = audio.current;
    audio.current = null;
    if (ctx) {
      ctx.onstatechange = null;
      void ctx.close().catch(() => {});
    }
  }, []);

  // Unlock on a user gesture. Muting affects audio only.
  useEffect(() => {
    if (muted || ready) return;
    const unlock = (e: Event) => {
      if (!(e.target instanceof Element && e.target.closest("[data-tape-sound]"))) void enable();
    };
    window.addEventListener("pointerdown", unlock);
    window.addEventListener("keydown", unlock);
    return () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }, [muted, ready]);

  function toggle() {
    const off = !muted && ready && !failed;
    setMuted(off);
    try { localStorage.setItem(TAPE_SOUND_KEY, off ? "off" : "on"); } catch { /* private mode */ }
    if (!off) void enable(true);
  }

  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  useEffect(() => {
    setSnapshot(null);
    setNotice(null);
    setStrip(null);
    if (!connected || !ticker) return;
    let last = 0;
    let expire = 0;
    let stale = 0;
    function received(event: Event) {
      const s = readTape((event as CustomEvent).detail, ticker, last, Date.now() / 1000);
      if (!s) return;
      last = s.end;
      setSnapshot(s);
      window.clearTimeout(stale);
      stale = window.setTimeout(() => setSnapshot(null), 35000);
      if (!s.warning) return;
      rememberMark(s);
      const panel = control.current?.closest(".chart-toolbar-v2")?.parentElement;
      setStrip(panel?.querySelector<HTMLElement>("[data-tape-strip]") ?? null);
      setNotice(s);
      window.clearTimeout(expire);
      expire = window.setTimeout(() => setNotice(null), 20000);
      const ctx = audio.current;
      if (mutedRef.current || !ctx || ctx.state !== "running") return;
      try {
        // Suppress a second chime if the same symbol is open in another tab.
        const key = "adaline.tape15.played." + ticker;
        if (Number(localStorage.getItem(key)) >= s.end) return;
        localStorage.setItem(key, String(s.end));
      } catch { /* the per-socket check still applies */ }
      try { soundTape(ctx, s.warning); } catch { setFailed(true); }
    }
    window.addEventListener(TAPE_EVENT, received);
    return () => {
      window.removeEventListener(TAPE_EVENT, received);
      window.clearTimeout(stale);
      window.clearTimeout(expire);
    };
  }, [ticker, connected]);

  const current = connected && snapshot?.symbol === ticker ? snapshot : null;
  const status = !connected ? "Chart disconnected" : current ? statuses[current.state] : "Waiting for live SIP data";
  const sound = !muted && ready && !failed;
  const action = sound ? "Mute tape sound" : "Enable and test tape sound";
  const alert = connected && notice?.symbol === ticker ? notice : null;
  const color = current?.state === "watching" ? "#5eead4" : "#cbd5e1";
  const ink = alert?.warning === "strong" ? "#5eead4" : "#fbbf24";
  const details = alert ? ` · ${clock.format(alert.end * 1000)} PT · ${alert.multiple}× volume · +${(alert.ask - alert.bid).toLocaleString("en-US")} delta · ${(100 * alert.ask / (alert.ask + alert.bid)).toFixed(1)}% ask of matched · ${Math.round(100 * (alert.ask + alert.bid) / alert.volume)}% matched` : "";
  const banner = alert && <div role="status" aria-live="polite" aria-atomic="true"
    style={{ display: "flex", alignItems: "center", justifyContent: "center", pointerEvents: "none" }}>
    <span style={{ flex: 1, height: 1, background: `linear-gradient(to right, transparent, ${ink}99)` }} />
    <span style={{ background: "#101318f2", color: ink, padding: "3px 10px", borderRadius: 4, fontWeight: 700,
      fontSize: 11, lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
      {alert.warning === "strong" ? "STRONG BUY PRESSURE" : "BUY PRESSURE"} · {ticker} · ${alert.close.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}
      {" · "}{alert.multiple.toFixed(1)}× VOL · {Math.round(100 * alert.ask / (alert.ask + alert.bid))}% OF MATCHED AT ASK
    </span>
    <span style={{ flex: 1, height: 1, background: `linear-gradient(to left, transparent, ${ink}99)` }} />
  </div>;
  return (
    <div ref={control} style={{ position: "relative", flexShrink: 0, display:"flex",gap:4 }}>
      <button type="button" data-tape-sound="" onClick={toggle} aria-pressed={sound}
        aria-label={"Tape warnings · " + action} title={status + " · " + action + " · BUYERS = early buying pressure, BUYERS+ = strong buying pressure" + details}
        style={{ display: "flex", alignItems: "center", gap: 5, height: 28, borderRadius: 6, fontSize: 11,
          fontWeight: 700, background: "#111923", border: "1px solid #374151", color, cursor: "pointer", padding: "0 8px" }}>
        {sound ? <Volume2 size={14} /> : <VolumeX size={14} />}
        {failed ? "Tape · Retry" : "Tape 15s"}
      </button>
      <TapeHistoryStatus key={ticker} ticker={ticker}/>
      {banner && (strip ? createPortal(banner, strip) :
        <div style={{ position: "absolute", top: 38, right: 0, width: "max-content", pointerEvents: "none" }}>{banner}</div>)}
    </div>
  );
}
