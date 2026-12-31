import { useEffect, useRef, useState } from "react";
import { Volume2, VolumeX } from "lucide-react";
import { readTape, soundTape, TAPE_EVENT, TAPE_SOUND_KEY, type TapeSnapshot } from "../../services/tapeWarnings";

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

// Keep a single audio context across symbol and timeframe switches.
export default function TapeWarnings({ symbol, connected }: { symbol: string; connected: boolean }) {
  const audio = useRef<AudioContext | null>(null);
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
  const color = alert?.warning === "strong" ? "#fda4af" : alert ? "#fcd34d" : current?.state === "watching" ? "#5eead4" : "#cbd5e1";
  return (
    <div style={{ position: "relative", flexShrink: 0 }}>
      <button type="button" data-tape-sound="" onClick={toggle} aria-pressed={sound}
        aria-label={"Tape warnings · " + action} title={status + " · " + action + " · 1 beep early, 2 strong"}
        style={{ display: "flex", alignItems: "center", gap: 5, height: 28, borderRadius: 6, fontSize: 11,
          fontWeight: 700, background: "#111923", border: "1px solid #374151", color, cursor: "pointer", padding: "0 8px" }}>
        {sound ? <Volume2 size={14} /> : <VolumeX size={14} />}
        {failed ? "Tape · Retry" : "Tape 15s"}
      </button>
      <div role="status" aria-live="polite" aria-atomic="true">
        {alert && <div style={{ position: "absolute", top: 38, right: 0, width: "max-content", pointerEvents: "none",
          color, background: "#111923", border: "1px solid currentColor", borderRadius: 7, padding: "9px 12px",
          boxShadow: "0 6px 24px #0005", fontSize: 12, lineHeight: 1.6, fontVariantNumeric: "tabular-nums" }}>
          <strong>{ticker} · {alert.warning === "strong" ? "Strong" : "Early"} tape warning · ${Number(alert.close.toFixed(4))}</strong>
          <div style={{ color: "#e2e8f0" }}>{clock.format(alert.end * 1000)} PT · {alert.multiple}× volume · +{(alert.ask - alert.bid).toLocaleString("en-US")} delta</div>
          <div style={{ color: "#cbd5e1" }}>{(100 * alert.ask / (alert.ask + alert.bid)).toFixed(1)}% ask of matched · {Math.round(100 * (alert.ask + alert.bid) / alert.volume)}% matched</div>
        </div>}
      </div>
    </div>
  );
}
