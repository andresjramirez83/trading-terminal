import { useEffect, useRef, useState } from "react";
import { fetchScannerMarket, type ScannerMarketSnapshot, type ScannerCatalystSnapshot } from "../services/api";
import { useScannerCatalystSnapshot, ageLabel, safeLink } from "./ScannerNewsBadge";

type Props = { onOpenChart: (symbol: string) => void };
const control = { background: "#071731", color: "#e5e7eb", border: "1px solid #475569", borderRadius: 6, padding: "6px 8px" };
const categories = ["Reverse split", "Convertible financing", "Offering / financing", "Financing mention", "FDA / clinical setback", "Clinical / FDA event upcoming", "FDA approval headline", "FDA / regulatory news", "Clinical / trial news", "Contract / partnership", "Merger / acquisition", "Patent news", "Earnings / results", "Company news", "Legal notice", "SEC / registration or prospectus", "SEC / current report"];

type AlertArticle = NonNullable<ScannerCatalystSnapshot["articles"]>[number];
const ALERT_MAX_AGE = 5 * 60 * 1000;
function alertKeys(row: AlertArticle) {
  return [`${row.provider || "unknown"}:${row.id}`, `headline:${row.headline.trim().toLowerCase().replace(/\s+/g, " ")}`];
}
function collectNewAlerts(rows: AlertArticle[], seen: Set<string>, previous: number, current: number) {
  const out: AlertArticle[] = [];
  for (const row of rows) {
    const keys = alertKeys(row);
    const known = keys.some(k => seen.has(k));
    keys.forEach(k => seen.add(k));
    const published = Date.parse(row.created_at);
    const detected = Date.parse(row.detected_at || "");
    if (!previous || known || row.provider === "sec_edgar" || row.tone === "neutral" || row.label === "Legal notice") continue;
    if (published >= current - ALERT_MAX_AGE && published <= current + 300000 && detected >= previous && detected <= current + 5000) out.push(row);
  }
  return out;
}
function playNewsChime(context: AudioContext) {
  if (context.state !== "running") return;
  const now = context.currentTime;
  for (const [offset, hz] of [[0, 660], [0.15, 880]]) {
    const osc = context.createOscillator();
    const gain = context.createGain();
    osc.frequency.value = hz;
    osc.type = "sine";
    gain.gain.setValueAtTime(0.0001, now + offset);
    gain.gain.exponentialRampToValueAtTime(0.08, now + offset + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.18);
    osc.connect(gain); gain.connect(context.destination);
    osc.onended = () => { osc.disconnect(); gain.disconnect(); };
    osc.start(now + offset); osc.stop(now + offset + 0.2);
  }
}

export default function BreakingNewsScanner({ onOpenChart }: Props) {
  const snapshot = useScannerCatalystSnapshot();
  const [maxAge, setMaxAge] = useState(1440);
  const [market, setMarket] = useState<ScannerMarketSnapshot | null>(null);
  const [marketError, setMarketError] = useState(false);
  const [filtersOn, setFiltersOn] = useState(false);
  const [minPrice, setMinPrice] = useState("0.50");
  const [maxPrice, setMaxPrice] = useState("20");
  const [minVolume, setMinVolume] = useState("500000");
  useEffect(() => {
    let active = true;
    let running = false;
    const abort = new AbortController();
    const refresh = async () => {
      if (running) return;
      running = true;
      try { const next = await fetchScannerMarket(abort.signal); if (active) { setMarket(next); setMarketError(false); } }
      catch { if (active) setMarketError(true); }
      finally { running = false; }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 45000);
    return () => { active = false; abort.abort(); window.clearInterval(timer); };
  }, []);
  const filterValid = minPrice.trim() !== "" && maxPrice.trim() !== "" && minVolume.trim() !== "" && [minPrice,maxPrice,minVolume].every(v => Number.isFinite(Number(v)) && Number(v) >= 0) && Number(minPrice) <= Number(maxPrice);
  const marketUsable = !!market && !marketError && Date.now() - Date.parse(market.as_of) <= 120000;
  const sessionDate = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleDateString("en-CA", {timeZone:"America/New_York"}) : "";
  const marketPasses = (symbol: string) => {
    if (!filtersOn) return true;
    if (!filterValid || !marketUsable) return false;
    const row = market?.items[symbol];
    if (!row || row.price === null || row.volume === null || !row.price_time || !row.volume_time) return false;
    // Do not use yesterday's daily volume with today's trade price.
    if (sessionDate(row.price_time) !== sessionDate(row.volume_time)) return false;
    return row.price >= Number(minPrice) && row.price <= Number(maxPrice) && row.volume >= Number(minVolume);
  };

  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("all");
  const [riskOnly, setRiskOnly] = useState(false);
  const [includeLegal, setIncludeLegal] = useState(false);
  const data = snapshot.data;
  const [alerts, setAlerts] = useState<AlertArticle[]>([]);
  const [sound, setSound] = useState(false);
  const [soundError, setSoundError] = useState("");
  const audio = useRef<AudioContext | null>(null);
  const previous = useRef(0);
  const seen = useRef(new Set<string>());
  useEffect(() => () => { const ctx = audio.current; audio.current = null; if (ctx) void ctx.close().catch(() => {}); }, []);
  useEffect(() => {
    if (snapshot.error || !data?.articles) return;
    const stamp = Date.parse(data.as_of);
    if (!Number.isFinite(stamp) || stamp <= previous.current || Date.now() - stamp > 90000) return;
    const fresh = collectNewAlerts(data.articles, seen.current, previous.current, stamp);
    previous.current = stamp;
    if (!fresh.length) return;
    setAlerts(old => [...fresh, ...old].slice(0, 5));
    if (sound && audio.current) {
      if (audio.current.state === "running") playNewsChime(audio.current);
      else setSoundError("Audio paused by browser; disable and enable sound again.");
    }
  }, [data, snapshot.error, sound]);
  const toggleSound = async () => {
    if (sound) { setSound(false); setSoundError(""); return; }
    try {
      const ctx = audio.current || new AudioContext();
      audio.current = ctx;
      await ctx.resume();
      if (audio.current !== ctx) return;
      if (ctx.state !== "running") throw new Error("Audio suspended");
      setSound(true); setSoundError(""); playNewsChime(ctx);
    } catch { setSound(false); setSoundError("Audio unavailable in this browser."); }
  };
  const totalFeeds = Object.keys(data?.feeds || {}).length;
  const online = Object.values(data?.feeds || {}).filter(Boolean).length;
  const stale = snapshot.error || !data || !Number.isFinite(Date.parse(data.as_of)) || Date.now() - Date.parse(data.as_of) > 90000 || online !== totalFeeds || totalFeeds === 0;
  const now = Date.now();
  const search = query.trim().toLowerCase();
  const matches = (data?.articles || []).filter(row => {
    const stamp = Date.parse(row.created_at);
    return Number.isFinite(stamp) && stamp >= now - maxAge * 60000 && stamp <= now + 300000
      && (category === "all" || row.label === category)
      && (provider === "all" || row.provider === provider)
      && (includeLegal || category === "Legal notice" || row.label !== "Legal notice")
      && (!riskOnly || row.tone === "risk")
      && marketPasses(row.symbol)
      && (!search || `${row.symbol} ${(row.related_symbols || []).join(" ")} ${row.headline} ${row.source}`.toLowerCase().includes(search));
  });
  return (
    <section style={{ padding: 16, marginBottom: 16, borderRadius: 14, background: "#0a1f44", overflowX: "auto" }}>
      <h2 style={{ margin: "0 0 6px" }}>Breaking News Scanner</h2>
      <p style={{ fontSize: 12, color: "#cbd5e1", marginTop: 0 }}>Market-wide cached news and SEC filing metadata | Refresh every 30s | Click ticker to open chart</p>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 12, fontSize: 12 }}>
        <span style={{ color: stale ? "#fbbf24" : "#86efac" }}>{!data && !snapshot.error ? "Loading news..." : `${online}/${totalFeeds} feeds online${stale ? " - partial / stale data" : ""}`}</span>
        <span>{matches.length} matching headlines</span>
        <label>Age <select aria-label="Maximum news age" style={control} value={maxAge} onChange={e => setMaxAge(Number(e.target.value))}>{[[5,"5 min"],[15,"15 min"],[30,"30 min"],[60,"1 hour"],[240,"4 hours"],[1440,"24 hours"]].map(([n, label]) => <option key={n} value={n}>{label}</option>)}</select></label>
        <label>Category <select style={control} value={category} onChange={e => setCategory(e.target.value)}><option value="all">All catalysts</option>{categories.map(value => <option key={value} value={value}>{value}</option>)}</select></label>
        <label>Provider <select style={control} value={provider} onChange={e => setProvider(e.target.value)}><option value="all">All providers</option><option value="public_wire">Public wires</option><option value="alpaca_news">Alpaca</option><option value="sec_edgar">SEC EDGAR</option></select></label>
        <input style={control} aria-label="Search ticker or headline" placeholder="Ticker / headline" value={query} onChange={e => setQuery(e.target.value)} />
        <label><input type="checkbox" checked={riskOnly} onChange={e => setRiskOnly(e.target.checked)} /> Risk only</label>
        <label><input type="checkbox" checked={includeLegal} onChange={e => setIncludeLegal(e.target.checked)} /> Include legal notices</label>
        <label><input type="checkbox" checked={filtersOn} onChange={e => setFiltersOn(e.target.checked)} /> Price / volume filter</label>
        <label>Min $ <input type="number" min="0" step="0.01" style={{...control,width:70}} value={minPrice} onChange={e => setMinPrice(e.target.value)} /></label>
        <label>Max $ <input type="number" min="0" step="0.01" style={{...control,width:70}} value={maxPrice} onChange={e => setMaxPrice(e.target.value)} /></label>
        <label>Min daily volume <input type="number" min="0" step="1000" style={{...control,width:100}} value={minVolume} onChange={e => setMinVolume(e.target.value)} /></label>
        <span style={{color:marketUsable && !market?.partial ? "#86efac" : "#fbbf24"}}>{marketUsable ? `SIP snapshots: ${Object.keys(market?.items || {}).length}/${market?.requested}${market?.partial ? " (partial)" : ""}` : "Market snapshots loading / unavailable"}</span>
        {filtersOn && (!filterValid || !marketUsable) && <span style={{color:"#fbbf24"}}>Filter waiting for valid inputs and market snapshots; disable to see all news.</span>}

      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 8, fontSize: 12 }}>
        <button type="button" style={control} onClick={() => void toggleSound()} aria-pressed={sound}>{sound ? "Disable news sound" : "Enable news sound (test chime)"}</button>
        <span>New review/risk headlines only · 5-minute publication window · Scanner Center only</span>
        {soundError && <span style={{ color: "#fbbf24" }}>{soundError}</span>}
        {!!alerts.length && <button type="button" style={control} onClick={() => setAlerts([])}>Clear alerts</button>}
      </div>
      <div aria-live="polite" style={{ marginBottom: 8 }}>
        {alerts.map(row => <div key={`${row.provider}-${row.id}`} style={{ padding: 8, borderLeft: `3px solid ${row.tone === "risk" ? "#fca5a5" : "#fcd34d"}`, background: "#10284c", marginBottom: 4, fontSize: 12 }}>
          <button type="button" style={control} onClick={() => onOpenChart(row.symbol)}>{row.symbol}</button> {row.label} · {row.headline}
        </div>)}
      </div>
      {data && !data.articles && <p style={{ color: "#fbbf24" }}>Breaking news list unavailable: backend update required.</p>}
      {!matches.length && data?.articles && <p style={{ fontSize: 12, color: "#94a3b8" }}>No matching cached headlines in this window. This is not proof of no news.</p>}
      {!!matches.length && <div style={{ maxHeight: 480, overflow: "auto" }}><table style={{ width: "100%", textAlign: "left", borderCollapse: "collapse", fontSize: 12 }}>
        <thead style={{ position: "sticky", top: 0, background: "#10284c" }}><tr>{["Symbol", "Last trade $", "Daily bar volume", "Catalyst", "Age", "Headline", "Source", "Published (PT)"].map(h => <th key={h} style={{ padding: 8 }}>{h}</th>)}</tr></thead>
        <tbody>{matches.slice(0,200).map(row => {
          const href = safeLink(row.url);
          return <tr key={`${row.symbol}-${row.id}`} style={{ borderTop: "1px solid #ffffff18" }}>
            <td style={{ padding: 8 }}><button type="button" style={{ ...control, cursor: "pointer", fontWeight: 700 }} onClick={() => onOpenChart(row.symbol)}>{row.symbol}</button>{(row.related_symbols?.length || 0) > 1 && <small title="Other eligible share classes"> {row.related_symbols?.filter(s => s !== row.symbol).join(", ")}</small>}</td>
            <td style={{ padding: 8, whiteSpace: "nowrap" }} title={market?.items[row.symbol]?.price_time || "No trade timestamp"}>{marketUsable && market?.items[row.symbol]?.price != null ? `$${market.items[row.symbol].price!.toFixed(2)}` : "--"}</td>
            <td style={{ padding: 8, whiteSpace: "nowrap" }} title={market?.items[row.symbol]?.volume_time || "No daily bar timestamp"}>{marketUsable && market?.items[row.symbol]?.volume != null ? market.items[row.symbol].volume!.toLocaleString() : "--"}</td>
            <td style={{ padding: 8, color: row.tone === "risk" ? "#fca5a5" : row.tone === "review" ? "#fcd34d" : "#93c5fd", whiteSpace: "nowrap" }}>{row.label}</td>
            <td style={{ padding: 8, whiteSpace: "nowrap" }}>{ageLabel(row.created_at)}</td>
            <td style={{ padding: 8, minWidth: 240 }}>{href ? <a href={href} target="_blank" rel="noopener noreferrer" style={{ color: "#e5e7eb" }}>{row.headline}</a> : row.headline}</td>
            <td style={{ padding: 8, whiteSpace: "nowrap" }}>{row.source}</td>
            <td style={{ padding: 8, whiteSpace: "nowrap" }} title={row.detected_at ? `First detected: ${row.detected_at}` : undefined}>{new Date(row.created_at).toLocaleString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" })}</td>
          </tr>;
        })}</tbody>
      </table></div>}
      {matches.length > 200 && <p style={{ fontSize: 12 }}>Showing newest 200; narrow filters to see other matches.</p>}
      <small style={{ color: "#94a3b8" }}>Headline-based classification; verify company, ticker and original release. Coverage: public wires, Alpaca and selected SEC forms. Filings require review; a registration does not prove dilution. Market values are latest available SIP trade and daily bar (timestamps on hover), not guaranteed live. Active filters exclude missing or mismatched-date values. No automatic trading.</small>
    </section>
  );
}
