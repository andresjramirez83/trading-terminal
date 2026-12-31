import type { TapeSnapshot } from "../../../services/tapeWarnings";

export type TapeMark = { end: number; level: "early" | "strong" };
export type TapePin = { time: number; level: TapeMark["level"] };
const keyFor = (ticker: string) => "adaline.tapeVolume.v1." + ticker.trim().toUpperCase();
const changed = "adaline:tape-volume-change";
const fallback = new Map<string, TapeMark[]>();
const limit = 64;

export function readMarks(symbol: string): TapeMark[] {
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

// Called only for a validated, live notification. Repainting never plays sound.
export function rememberMark(s: TapeSnapshot): void {
  if (!s.warning) return;
  const key = keyFor(s.symbol);
  const marks = readMarks(s.symbol);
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

type Frame = {
  width: number;
  x: (time: number) => number;
  bars: (from: number, to: number) => readonly { time: number; volume?: number }[];
  proj: {
    paneRect?: (id: string) => { top: number; height: number } | null;
    pxToPoint: (x: number, y: number, pane: string) => { time: number };
    barsBetween?: (a: number, b: number) => number;
  };
  theme: { font: string };
};

let measure: CanvasRenderingContext2D | null = null;

// Vela centers text using a middle baseline. Center the visible glyphs too:
// at 1m zoom even one extra pixel can stick out of a narrow column.
function lettering(text: string, font: string, width: number, height: number) {
  if (!measure && typeof document !== "undefined") measure = document.createElement("canvas").getContext("2d");
  if (!measure) return;
  measure.textAlign = "center";
  measure.textBaseline = "middle";
  for (let size = Math.min(12, width + 3); size >= 8; size--) {
    measure.font = `bold ${size}px ${font}`;
    const { actualBoundingBoxAscent: ascent, actualBoundingBoxDescent: descent,
      actualBoundingBoxLeft: left, actualBoundingBoxRight: right } = measure.measureText(text);
    if (ascent + descent > 0 && ascent + descent <= width &&
        left + right > 0 && left + right + 4 <= height) {
      // Rotate the correction along with the text, bottom to top.
      return { size, dx: (ascent - descent) / 2, dy: (right - left) / 2 };
    }
  }
}

// Mirror the native volume overlay, using Vela's current rendered bars rather
// than a second copy of the feed. Refit on every zoom, pan and volume change.
export function tapeShapes(c: Frame, pins: readonly TapePin[], heightPct = 20) {
  if (!pins.length || !(c.width > 0)) return [];
  const pane = c.proj?.paneRect?.("price");
  if (!pane || !(pane.height > 0) || !c.proj.barsBetween || !c.bars) return [];
  const timeAt = (x: number) => c.proj.pxToPoint(x, pane.top, "price").time;
  const step = c.width / c.proj.barsBetween(timeAt(0), timeAt(c.width));
  const width = Math.floor(step * 0.7 + 1e-8);
  if (!Number.isFinite(width) || width < 6) return [];
  const inView = pins.filter(pin => {
    const x = c.x(pin.time);
    return x >= width / 2 && x <= c.width - width / 2;
  });
  if (!inView.length) return [];

  // Native volume normalizes to floor(left index)..ceil(right index).
  // Include the two partial edge bars, but no fully off-screen volume spikes.
  const bars = c.bars(timeAt(-step), timeAt(c.width + step));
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
  for (const pin of inView) {
    const volume = visible.get(pin.time);
    if (!volume) continue;
    const height = maxHeight * (volume / peak);
    const text = pin.level === "strong" ? "BUYERS+" : "BUYERS";
    const fit = lettering(text, c.theme.font, width, height);
    if (!fit) continue;
    shapes.push({
      kind: "text", text, at: [c.x(pin.time) + fit.dx, bottom - height / 2 + fit.dy],
      angle: -Math.PI / 2, color: "#ffffff", bold: true, size: fit.size,
      align: "center", baseline: "middle", front: true, hit: false,
    });
  }
  return shapes;
}
