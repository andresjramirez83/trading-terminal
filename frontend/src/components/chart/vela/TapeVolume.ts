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

type Frame = { width: number; height?: number; view?: { height?: number }; x: (time: number) => number };

// Coordinates follow the volume columns through zoom, pan and resize. Resolve
// collisions only for this frame so zooming back in reveals the original marks.
export function tapeShapes(c: Frame, pins: readonly TapePin[]) {
  const w = Number(c.width), h = Number(c.height ?? c.view?.height);
  if (!pins.length || !Number.isFinite(w + h) || w < 24 || h < 48) return [];
  const ordered = [...pins].sort((a, b) =>
    Number(b.level === "strong") - Number(a.level === "strong") || b.time - a.time);
  const occupied: number[] = [];
  const shapes = [];
  const y = Math.round(h - 12);
  for (const pin of ordered) {
    const x = Math.round(c.x(pin.time));
    if (!Number.isFinite(x) || x < 8 || x > w - 8 || occupied.some(prev => Math.abs(x - prev) < 19)) continue;
    occupied.push(x);
    const strong = pin.level === "strong";
    shapes.push(
      { kind: "rect", from: [x-7,y-7], to: [x+7,y+7], fill: strong ? "#fb7185" : "#fbbf24", front: true, hit: false },
      { kind: "text", at: [x,y], text: strong ? "S" : "E", color: "#101318", size: 11,
        align: "center", baseline: "middle", front: true, hit: false },
    );
  }
  return shapes;
}
