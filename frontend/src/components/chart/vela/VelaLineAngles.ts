import type { RendererLayerArgs, RendererLayerDefinition, SerializedDrawing } from "@luxalgo/vela/plugin";

export type LineLabelMode = "angle" | "both" | "off";
const storageKey = "adaline.vela.lineLabels.v1";
const types = new Set(["trendline", "ray", "extendedline", "arrow", "infoline", "hline", "hray", "vline"]);

export function readLineLabels(): LineLabelMode {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved === "off" || saved === "both") return saved;
  } catch { /* Storage is optional. */ }
  return "angle";
}

// Use the same time bands as Vela's drawing visibility settings.
function band(ms: number): string {
  const minutes = ms / 60_000;
  if (minutes >= 40320) return "M";
  if (minutes >= 10080) return "W";
  if (minutes >= 1440) return "D";
  return String([240, 60, 15, 5, 1].find(n => minutes >= n) ?? "s");
}

function isLine(d: SerializedDrawing): boolean {
  // Trend Angle already paints its own degrees. Never label studies or orders.
  return d.paneId === "price" && d.visible !== false && types.has(d.type);
}

function rate(value: number): string {
  const n = Math.abs(value);
  const digits = n >= 1 ? 2 : n >= 0.01 ? 4 : n >= 0.0001 ? 5 : 7;
  const magnitude = n > 0 && n < 1e-7 ? n.toExponential(2) : n.toFixed(digits);
  return (value < 0 ? "−" : value > 0 ? "+" : "") + "$" + magnitude + "/bar";
}

type Frame = Pick<RendererLayerArgs, "coords" | "scale" | "bounds">;

// Clip to the visible part of the line, including a ray that starts off screen.
function labelFor(d: SerializedDrawing, f: Frame, slope: boolean) {
  const { coords, bounds, scale } = f;
  const [a, b] = d.anchors;
  if (!a || (d.showOn && coords.barInterval > 0 && !d.showOn.includes(band(coords.barInterval)))) return;
  let x = coords.timeToX(a.time), y = coords.priceToY(a.price, scale, bounds);
  let dx: number, dy: number, perBar: number | undefined;
  if (d.type === "hline" || d.type === "hray") {
    if (d.type === "hline") x = 0;
    if (x >= coords.width) return;
    dx = coords.width - x; dy = 0; perBar = 0;
  } else if (d.type === "vline") {
    y = bounds.top; dx = 0; dy = bounds.height;
  } else {
    if (!b) return;
    dx = coords.timeToX(b.time) - x;
    dy = coords.priceToY(b.price, scale, bounds) - y;
    if (slope) {
      // Logical distance counts chart bars, so weekends and session gaps add no phantom candles.
      const bars = coords.timeToLogical(b.time) - coords.timeToLogical(a.time);
      if (bars !== 0) perBar = (b.price - a.price) / bars;
    }
  }
  if (![x, y, dx, dy].every(Number.isFinite) || (dx === 0 && dy === 0)) return;
  let lo = d.type === "extendedline" || (d.type === "trendline" && d.style.extendLeft) ? -Infinity : 0;
  let hi = d.type === "extendedline" || d.type === "ray" ||
    (d.type === "trendline" && d.style.extendRight) ? Infinity : 1;
  function clip(p: number, delta: number, min: number, max: number) {
    if (delta === 0) return p >= min && p <= max;
    const one = (min - p) / delta, two = (max - p) / delta;
    lo = Math.max(lo, Math.min(one, two));
    hi = Math.min(hi, Math.max(one, two));
    return hi > lo;
  }
  if (!clip(x, dx, 0, coords.width) || !clip(y, dy, bounds.top, bounds.top + bounds.height)) return;

  // The sign always reads from left to right, even when placed backwards.
  const degrees = dx === 0 ? 90 : Math.atan(-dy / dx) * 180 / Math.PI;
  const angle = (Math.abs(degrees) < 0.05 ? 0 : degrees).toFixed(1) + "°";
  const text = slope && perBar != null && Number.isFinite(perBar) ? angle + " · " + rate(perBar) : angle;
  const t = lo + (hi - lo) * (d.type === "infoline" ? 0.75 : 0.5);
  return { text, x: x + t * dx, y: y + t * dy, degrees, color: d.style.lineColor };
}

function paintLabel(ctx: CanvasRenderingContext2D, f: Frame, d: SerializedDrawing, slope: boolean) {
  const label = labelFor(d, f, slope);
  if (!label) return;
  const { top, height } = f.bounds;
  const width = f.coords.width;
  const half = Math.ceil(ctx.measureText(label.text).width / 2) + 6;
  if (width < half * 2 + 4 || height < 24) return;

  // Keep the text upright, just clear of the stroke. Flip sides at a pane edge.
  const rad = label.degrees * Math.PI / 180;
  const nx = Math.sin(rad), ny = Math.cos(rad);
  const gap = half * Math.abs(nx) + 9 * Math.abs(ny) + 4;
  const side = label.y - gap * ny < top + 11 || label.x - gap * nx < half + 2 ||
    label.x - gap * nx > width - half - 2 ? 1 : -1;
  const x = Math.max(half + 2, Math.min(width - half - 2, label.x + side * gap * nx));
  const y = Math.max(top + 11, Math.min(top + height - 11, label.y + side * gap * ny));
  ctx.beginPath();
  ctx.roundRect(x - half, y - 9, half * 2, 18, 4);
  ctx.fillStyle = "rgba(12,20,30,0.96)";
  ctx.fill();
  ctx.strokeStyle = label.color || "#38bdf8";
  ctx.stroke();
  ctx.fillStyle = "#f1f5f9";
  ctx.fillText(label.text, x, y);
}

type Labels = {
  mode: LineLabelMode;
  lines: SerializedDrawing[];
  draft: SerializedDrawing | null;
  redraw?: () => void;
};

// One state per chart. This layer is display-only and never changes drawing
// documents, pointer events, alert geometry or undo history.
const byHost = new WeakMap<Element, Labels>();
function labelsFor(host: Element): Labels {
  let state = byHost.get(host);
  if (!state) {
    state = { mode: readLineLabels(), lines: [], draft: null };
    byHost.set(host, state);
  }
  return state;
}

export function setLineLabels(host: Element, mode: LineLabelMode) {
  const state = labelsFor(host);
  state.mode = mode;
  state.redraw?.();
  try { localStorage.setItem(storageKey, mode); } catch { /* Keep this chart's selection. */ }
}

export function lineLabelEvents(host: Element) {
  const state = labelsFor(host);
  return {
    update(drawings: SerializedDrawing[]) {
      state.lines = drawings.filter(isLine);
      state.redraw?.();
    },
    preview({ doc }: { doc: SerializedDrawing | null }) {
      if (doc && !isLine(doc) && !state.draft) return;
      state.draft = doc && isLine(doc) ? doc : null;
      state.redraw?.();
    },
    clear() {
      state.draft = null;
      state.lines = [];
      state.redraw?.();
    },
  };
}

export const lineAngleLayer: RendererLayerDefinition = {
  id: "adaline.line-angles",
  placement: "top",
  create() {
    let ctx: CanvasRenderingContext2D | null = null;
    let state: Labels | undefined;
    let frame: Frame | undefined;
    let painted = false;
    function draw() {
      if (!ctx || !state || !frame) return;
      if (painted) ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      painted = false;
      if (state.mode === "off" || (!state.draft && !state.lines.length)) return;
      ctx.save();
      try {
        ctx.scale(frame.coords.dpr, frame.coords.dpr);
        ctx.font = "600 11px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const both = state.mode === "both";
        painted = true;
        for (const d of state.lines) paintLabel(ctx, frame, d, both);
        if (state.draft) paintLabel(ctx, frame, state.draft, both);
      } finally { ctx.restore(); }
    }
    return {
      mount(canvas) {
        const host = canvas.closest("[data-adaline-vela-plot]");
        if (!host) return;
        ctx = canvas.getContext("2d");
        state = labelsFor(host);
        state.redraw = draw;
      },
      render({ coords, bounds, scale }) {
        frame = { coords, bounds, scale };
        draw();
      },
      destroy() {
        if (state?.redraw === draw) state.redraw = undefined;
        ctx = null;
        frame = state = undefined;
      },
    };
  },
};
