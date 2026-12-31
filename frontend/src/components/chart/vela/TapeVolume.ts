import type { TapeSnapshot } from "../../../services/tapeWarnings";

export type TapeMark = { end: number; level: "early" | "strong" };
export type TapePin = { time: number; level: TapeMark["level"] };
const keyFor = (ticker: string) => "adaline.tapeVolume.v1." + ticker.trim().toUpperCase();
const changed = "adaline:tape-volume-change";
const fallback = new Map<string, TapeMark[]>();
const limit = 64;

function liveMarks(symbol: string): TapeMark[] {
  const key = keyFor(symbol);
  const cached = fallback.get(key);
  if (cached) return cached;
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(data)) return data.slice(-limit).filter(m =>
      Number.isSafeInteger(m?.end) && m.end > 0 && m.end % 15 === 0 &&
      (m.level === "early" || m.level === "strong"));
  } catch { /* Storage is optional. */ }
  return [];
}

// Historical results are separate from the bounded live-notification storage.
type TapeDay = { day: string; state: "ready" | "loading" | "failed"; through: number; marks: TapeMark[] };
const historical = new Map<string, Map<string, TapeDay>>();
export function readMarks(symbol: string): TapeMark[] {
  const merged = new Map<number, TapeMark>();
  for (const m of [...Array.from(historical.get(keyFor(symbol))?.values() ?? []).flatMap(d => d.marks), ...liveMarks(symbol)]) {
    if (merged.get(m.end)?.level !== "strong") merged.set(m.end, m);
  }
  return [...merged.values()].sort((a,b) => a.end-b.end);
}

export function applyTapeHistory(symbol: string, day: string, data: unknown, now: number): TapeDay | undefined {
  const value = data as {symbol: string; days: TapeDay[]};
  if (value?.symbol !== symbol.trim().toUpperCase() || !Array.isArray(value.days) || value.days.length > 1)
    throw Error("Wrong tape history");
  const d = value.days[0];
  if (!d) return undefined;
  if (d.day !== day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !["ready","loading","failed"].includes(d.state)
      || !Number.isSafeInteger(d.through) || d.through < 0 || d.through > now + 5
      || !Array.isArray(d.marks)
      || d.marks.some(m => !Number.isSafeInteger(m?.end) || m.end <= 0 || m.end % 15 !== 0
        || m.end > d.through || m.end <= d.through - 16 * 3600
        || (m.level !== "early" && m.level !== "strong")))
    throw Error("Invalid tape history");
  const key = keyFor(symbol);
  const byDay = historical.get(key) ?? new Map<string, TapeDay>();
  const old = byDay.get(day);
  // A failed/late response must not erase a more complete replay already drawn.
  if (!old || d.through >= old.through) {
    byDay.set(day, d);
    historical.set(key, byDay);
    if (JSON.stringify(old?.marks ?? []) !== JSON.stringify(d.marks))
      window.dispatchEvent(new CustomEvent(changed, { detail: key }));
  }
  return d;
}

const etClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
export function tapeSessionDays(bars: readonly {time: number}[], minutes: number): string[] {
  if (!(minutes > 0 && minutes < 1440)) return [];
  const days = new Set<string>();
  for (const bar of bars) {
    if (!Number.isFinite(bar.time) || bar.time <= 0) continue;
    const p = Object.fromEntries(etClock.formatToParts(bar.time).map(x => [x.type, x.value]));
    const minute = Number(p.hour)*60+Number(p.minute);
    if (p.weekday === "Sat" || p.weekday === "Sun" || minute >= 1200 || minute+minutes <= 240) continue;
    days.add(p.year+"-"+p.month+"-"+p.day);
  }
  return [...days].sort().reverse();
}

type HistoryStatus = { total: number; ready: number; failed: number; busy: boolean; day?: string };
const statusBySymbol = new Map<string, HistoryStatus>();
const statusEvent = "adaline:tape-history-status";
const retryEvent = "adaline:tape-history-retry";
export function readTapeHistoryStatus(symbol: string): HistoryStatus | undefined {
  return statusBySymbol.get(keyFor(symbol));
}
export function watchTapeHistoryStatus(symbol: string, refresh: () => void) {
  const listener = (e: Event) => { if ((e as CustomEvent).detail === keyFor(symbol)) refresh(); };
  window.addEventListener(statusEvent, listener);
  return () => window.removeEventListener(statusEvent, listener);
}
export function retryTapeHistory(symbol: string) {
  window.dispatchEvent(new CustomEvent(retryEvent,{detail:keyFor(symbol)}));
}

// One session at a time; no history request is made by the live tick handler.
// Aborting this client does not discard a replay already running on the server.
export function createTapeHistoryLoader(symbol: string, apiBase: string) {
  const ticker = symbol.trim().toUpperCase(), key = keyFor(ticker);
  const ctl = new AbortController();
  const done = new Set<string>(), failed = new Set<string>(), waiting = new Set<string>();
  let days: string[] = [], running = false, timer: ReturnType<typeof setTimeout> | undefined;
  let active: string | undefined;
  const publish = () => {
    statusBySymbol.set(key,{total:days.length,ready:days.filter(d=>done.has(d)).length,
      failed:days.filter(d=>failed.has(d)).length,busy:running||timer!==undefined,day:active});
    window.dispatchEvent(new CustomEvent(statusEvent,{detail:key}));
  };
  const schedule = (ms: number) => {
    if (ctl.signal.aborted || timer !== undefined || running) return;
    timer=setTimeout(()=>{timer=undefined;void run();},ms);
    publish();
  };
  async function call(day: string, method: "GET"|"POST") {
    const response = await fetch(apiBase+"/tape-history?"+new URLSearchParams({symbol:ticker,day}),
      {method,cache:"no-store",signal:ctl.signal});
    if (response.status === 429) return "busy" as const;
    if (!response.ok) throw Error("Tape history "+response.status);
    const data: unknown = await response.json();
    if (ctl.signal.aborted) return undefined;
    return applyTapeHistory(ticker,day,data,Date.now()/1000);
  }
  async function run() {
    if (ctl.signal.aborted || running) return;
    const day = days.find(d=>!done.has(d)&&!failed.has(d));
    if (!day) {active=undefined;publish();return;}
    active=day;running=true;publish();
    let delay=0;
    try {
      const existing=await call(day,"GET");
      if (ctl.signal.aborted) return;
      // POST also checks the server's freshness boundary, including the current session.
      const result = waiting.has(day) || (existing !== "busy" && existing?.state==="loading")
        ? existing : await call(day,"POST");
      if (ctl.signal.aborted) return;
      if (result==="busy") delay=3000;
      else if (result?.state==="loading") {waiting.add(day);delay=3000;}
      else {
        waiting.delete(day);
        if (result?.state==="ready") done.add(day);
        else failed.add(day);
      }
    } catch {
      if (!ctl.signal.aborted) {waiting.delete(day);failed.add(day);}
    } finally {
      running=false;
      if (!ctl.signal.aborted) {
        active=undefined;
        if (days.some(d=>!done.has(d)&&!failed.has(d))) schedule(delay || 100);
        else publish();
      }
    }
  }
  const retry = (e: Event) => {
    if ((e as CustomEvent).detail !== key) return;
    failed.clear();done.clear();schedule(0);
  };
  window.addEventListener(retryEvent,retry);
  return {
    update(bars: readonly {time:number}[], minutes: number) {
      if (ctl.signal.aborted) return;
      const next=tapeSessionDays(bars,minutes);
      if (next.join()===days.join()) return;
      days=next;
      if (days.some(d=>!done.has(d)&&!failed.has(d))) schedule(200);
      else publish();
    },
    dispose() {
      ctl.abort();if(timer!==undefined)clearTimeout(timer);
      window.removeEventListener(retryEvent,retry);
      statusBySymbol.delete(key);
      window.dispatchEvent(new CustomEvent(statusEvent,{detail:key}));
    },
  };
}

// Called only for a validated, live notification. Repainting never plays sound.
export function rememberMark(s: TapeSnapshot): void {
  if (!s.warning) return;
  const key = keyFor(s.symbol);
  const marks = liveMarks(s.symbol);
  const same = marks.find(m => m.end === s.end);
  if (same && (same.level === "strong" || same.level === s.warning)) return;
  const next = [...marks.filter(m => m.end !== s.end), { end: s.end, level: s.warning }]
    .sort((a, b) => a.end - b.end).slice(-limit);
  try { localStorage.setItem(key, JSON.stringify(next)); fallback.delete(key); }
  catch { fallback.set(key, next); }
  window.dispatchEvent(new CustomEvent(changed, { detail: key }));
}

export function watchMarks(symbol: string, refresh: () => void) {
  const key = keyFor(symbol);
  const local = (e: Event) => { if ((e as CustomEvent).detail === key) refresh(); };
  const other = (e: StorageEvent) => { if (e.key === key || e.key === null) refresh(); };
  window.addEventListener(changed, local);
  window.addEventListener("storage", other);
  return () => {
    window.removeEventListener(changed, local);
    window.removeEventListener("storage", other);
  };
}

// Map [end-15s, end) to a real Vela bar. In particular, a warning at :00
// belongs to the candle that just finished. Do not mark a gap or a future bar.
export function tapePins(marks: readonly TapeMark[], bars: readonly { time: number }[], minutes: number): TapePin[] {
  if (!marks.length || !bars.length || !Number.isFinite(minutes) || minutes <= 0) return [];
  const pins = new Map<number, TapePin>();
  for (const m of marks) {
    const at = m.end * 1000 - 1;
    let lo = 0, hi = bars.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (bars[mid]!.time <= at) lo = mid + 1;
      else hi = mid;
    }
    const time = bars[lo - 1]?.time;
    if (time == null || at - time >= minutes * 60_000) continue;
    if (pins.get(time)?.level !== "strong") pins.set(time, { time, level: m.level });
  }
  return Array.from(pins.values());
}

type VolumeBar = {time:number; volume?:number};
type Frame = {
  width:number;
  height?:number;
  view?:{height?:number};
  x:(time:number)=>number;
  theme?:{font?:string};
  proj?:{paneRect?:(id:string)=>{top:number;height:number}|null};
};

// Retain only time and volume on the overlay. No drawing-engine bar lookup
// is required, even when the custom drawing has no projection helpers.
export function tapeOverlay(marks:readonly TapeMark[], bars:readonly VolumeBar[], minutes:number) {
  const tapePinsForChart = tapePins(marks,bars,minutes);
  return {
    tapePins:tapePinsForChart,
    tapeBars:tapePinsForChart.length ? bars.map(({time,volume})=>({time,volume})) : [],
  };
}

let measure: CanvasRenderingContext2D | null = null;

// Vela centers text using a middle baseline. Center the visible glyphs too:
// at 1m zoom even one extra pixel can stick out of a narrow column.
function lettering(text: string, font: string, width: number) {
  if (!measure && typeof document !== "undefined") measure = document.createElement("canvas").getContext("2d");
  if (!measure) return;
  measure.textAlign = "center";
  measure.textBaseline = "middle";
  for (let size = Math.min(12, width + 3); size >= 8; size--) {
    measure.font = `bold ${size}px ${font}`;
    const { actualBoundingBoxAscent: ascent, actualBoundingBoxDescent: descent,
      actualBoundingBoxLeft: left, actualBoundingBoxRight: right } = measure.measureText(text);
    if (ascent + descent > 0 && ascent + descent <= width &&
        left + right > 0) {
      // Rotate the correction along with the text, bottom to top.
      return { size, dx: (ascent - descent) / 2, dy: (right - left) / 2, length: left + right };
    }
  }
}

// Use the price-pane coordinates shared by the session and sweep overlays.
export function tapeShapes(c:Frame,pins:readonly TapePin[],heightPct=20,bars:readonly VolumeBar[]=[]) {
  if (!pins.length || !bars.length || !(c.width>0)) return [];
  const height = Number(c.height ?? c.view?.height);
  const pane = height>0 ? {top:0,height} : c.proj?.paneRect?.("price");
  if (!pane || !(pane.height>0)) return [];
  const inView = pins.filter(pin=>{
    const x=c.x(pin.time);
    return x>=0 && x<=c.width;
  });
  if (!inView.length) return [];
  const anchor = bars.findIndex(b=>b.time===inView[0]!.time);
  const neighbor = bars[anchor+1] ?? bars[anchor-1];
  const spacing = neighbor ? Math.abs(c.x(neighbor.time)-c.x(inView[0]!.time)) : 0;
  const step = Number.isFinite(spacing) && spacing>0 ? spacing : 10;
  const width = Math.max(1, Math.floor(step * .7 + 1e-8));
  const visible = new Map<number, number>();
  let peak = 0;
  for (const bar of bars) {
    const v = bar.volume ?? 0;
    if (!Number.isFinite(v) || v <= 0) continue;
    const x = c.x(bar.time);
    if (!(x > -step + 1e-6 && x < c.width + step - 1e-6)) continue;
    peak = Math.max(peak, v);
    visible.set(bar.time, v);
  }
  if (!peak) return [];
  const maxHeight = pane.height * Math.max(.05, Math.min(.5, heightPct / 100));
  const bottom = pane.top + pane.height;
  const shapes = [];
  const occupied: {x:number; y:number; half:number; radius:number}[] = [];
  // Give strong signals first choice of space in dense views.
  const ordered = [...inView].sort((a,b) =>
    Number(b.level==="strong")-Number(a.level==="strong") || b.time-a.time);
  for (const pin of ordered) {
    const volume = visible.get(pin.time);
    if (!volume) continue;
    const height = maxHeight * (volume / peak);
    const text = pin.level === "strong" ? "BUYERS+" : "BUYERS";
    const font = c.theme?.font || "sans-serif";
    const fit = lettering(text, font, width) ?? lettering(text, font, 9);
    if (!fit || fit.length + 4 > pane.height) continue;
    const x = c.x(pin.time), half = fit.length / 2, radius = fit.size * 0.4;
    const margin = Math.max(radius, width/2);
    if (x < margin || x > c.width - margin) continue;
    let y = bottom - Math.max(height / 2, half + 2);
    // Keep the time fixed. Stagger neighboring words vertically, staying
    // near the volume band, even when the histogram columns are very thin.
    const floor = bottom - Math.min(pane.height, maxHeight + fit.length + 4);
    const near = occupied.filter(o => Math.abs(x-o.x) < radius+o.radius+1);
    for (const o of near.sort((a,b)=>b.y-a.y)) {
      if (Math.abs(y-o.y) < half+o.half+3) y = o.y-o.half-half-3;
    }
    if (y-half < floor) continue;
    occupied.push({x,y,half,radius});
    shapes.push({
      kind: "text", text, at: [x + fit.dx, y + fit.dy],
      angle: -Math.PI / 2, color: "#ffffff", bold: true, size: fit.size,
      align: "center", baseline: "middle", front: true, hit: false,
    });
  }
  return shapes.sort((a,b)=>a.at[0]!-b.at[0]!);
}
