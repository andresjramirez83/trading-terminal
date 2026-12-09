import { useEffect, useState } from "react";
import { fetchScannerCatalysts, type ScannerCatalystSnapshot } from "../services/api";

type State = { data: ScannerCatalystSnapshot | null; error: boolean };
let state: State = { data: null, error: false };
const listeners = new Set<(value: State) => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let inFlight = false;

function publish(next: State) {
  state = next;
  listeners.forEach(listener => listener(next));
}
async function refresh() {
  if (inFlight) return;
  inFlight = true;
  try { publish({ data: await fetchScannerCatalysts(), error: false }); }
  catch { publish({ data: state.data, error: true }); }
  finally { inFlight = false; }
}
export function ageLabel(value: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 60000));
  if (!Number.isFinite(minutes)) return "?";
  return minutes < 1 ? "<1m" : minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`;
}
export function safeLink(url?: string | null) {
  try { const link = new URL(url || ""); return ["https:", "http:"].includes(link.protocol) ? link.href : undefined; }
  catch { return undefined; }
}

export function useScannerCatalystSnapshot() {
  const [snapshot, setSnapshot] = useState(state);
  useEffect(() => {
    listeners.add(setSnapshot);
    setSnapshot(state);
    if (!timer) { void refresh(); timer = setInterval(() => void refresh(), 30000); }
    return () => {
      listeners.delete(setSnapshot);
      if (!listeners.size && timer) { clearInterval(timer); timer = undefined; }
    };
  }, []);
  return snapshot;
}

export default function ScannerNewsBadge({ symbol, compact = false }: { symbol: unknown; compact?: boolean }) {
  const snapshot = useScannerCatalystSnapshot();
  const data = snapshot.data;
  const partial = snapshot.error || !data || !Object.keys(data.feeds).length || Object.values(data.feeds).some(ok => !ok);
  const item = data?.items[String(symbol || "").trim().toUpperCase()];
  const fresh = item && Date.parse(item.created_at) >= Date.now() - 86400000 ? item : undefined;
  if (!fresh) return <span title="Public press releases only; absence is not proof of no news. Alpaca and SEC remain in the News panel." style={{ fontSize: 10, color: "#8492a6" }}>{!data && !snapshot.error ? "News…" : partial ? "Wire unavailable / partial" : "No wire match ≤24h"}</span>;
  const risk = fresh.tone === "risk" || Boolean(fresh.recent_risk && Date.parse(fresh.recent_risk.created_at) >= Date.now() - 86400000);
  const color = risk ? "#fca5a5" : fresh.tone === "review" ? "#fcd34d" : "#93c5fd";
  const hint = `${fresh.headline} — ${fresh.source} — ${fresh.created_at}${fresh.recent_risk ? `\nRecent risk: ${fresh.recent_risk.headline}` : ""}${partial ? "\nPartial or cached coverage" : ""}`;
  const label = `${fresh.label} · ${ageLabel(fresh.created_at)}${risk && fresh.tone !== "risk" ? " · RISK" : ""}${partial ? " · partial" : ""}`;
  const url = safeLink(fresh.url);
  const style = { color, fontSize: 10, fontWeight: 700, whiteSpace: "nowrap" as const };
  // Compact scanner cards can be buttons themselves; do not nest anchors.
  if (compact || !url) return <span title={hint} style={style}>{label}</span>;
  return <a title={hint} href={url} target="_blank" rel="noopener noreferrer" onClick={event => event.stopPropagation()} style={style}>{label}</a>;
}
