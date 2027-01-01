type Bar = { time: number; open: number; high: number; low: number; close: number };
type Setup = { t: number; high: number; low?: number; lowerHigh?: number };
type Zone = { t: number; p: number; p2: number; t2?: number };

// Native bars are in milliseconds. Ignore the forming candle, including
// when confirming a pivot with its right-hand neighbor.
export function internalHighBoxes(bars: readonly Bar[], tf: string, origins?: ReadonlySet<number>) {
  const zones: Zone[] = [];
  let pending: Setup[] = [];
  for (let i = 2; i < bars.length - 1; i++) {
    const left = bars[i - 2], pivot = bars[i - 1], bar = bars[i];
    const peak = pivot.high > left.high && pivot.high > bar.high;
    // A failed retest can match the pullback candle's wick. Confirm on
    // the first lower bar, without treating equal highs as new sweeps.
    const failedHigh = pivot.high >= left.high && pivot.high > bar.high;
    const trough = pivot.low <= left.low && pivot.low < bar.low;
    for (const z of zones) {
      if (z.t2 === undefined && bar.high > z.p2) z.t2 = bar.time;
    }

    // A sweep wick or an ordinary swing high can anchor the ceiling.
    // Keep the first pullback low fixed through subsequent inside swings.
    if (peak && (!origins || origins.has(pivot.time)) && !zones.some(z => z.t2 === undefined && pivot.high >= z.p && pivot.high <= z.p2)) {
      pending.push({ t: pivot.time, high: pivot.high });
    }
    let winner: Setup | undefined;
    pending = pending.filter(s => {
      if (bar.high > s.high) return false;
      // Track the highest confirmed rebound after the low until the close
      // breaks it. An early flat retest can be overtaken before that close.
      if (s.low === undefined) {
        if (trough && pivot.time > s.t) s.low = pivot.low;
        return true;
      }
      if (failedHigh && pivot.high < s.high && pivot.high > (s.lowerHigh ?? -Infinity)) {
        s.lowerHigh = pivot.high;
      }
      if (bar.close >= s.low) return true;
      if (s.lowerHigh === undefined) return false;
      if (!winner || s.high > winner.high) winner = s;
      return false;
    });
    if (winner && winner.lowerHigh !== undefined) {
      const { t, lowerHigh: p, high: p2 } = winner;
      zones.push({ t, p, p2 });
      pending = pending.filter(s => s.high < p || s.high > p2);
      if (zones.length > 24) zones.shift();
    }
  }
  return zones.map(({ t, p, p2, t2 }) => ({
    kind: "box" as const, t, p, p2, t2, extend: t2 === undefined,
    color: "#facc15", fill: "#facc152e",
    label: t2 === undefined ? tf + " IPH " + p.toFixed(4) + "–" + p2.toFixed(4) : ""
  }));
}

type BullishBase = { t: number; baseTf: string; baseLayer: "PL" | "IPL" };

// Use the displayed bullish structure as a visibility filter. A new IPL
// starts another leg but does not erase prior legs within the same PL.
export function protectedLegHighBoxes(
  bars: readonly Bar[], tf: string, bases: readonly BullishBase[],
) {
  const native = bases.filter(b => b.baseTf === tf)
    .sort((a, b) => a.t - b.t);
  if (!native.length) return [];
  const major = native.filter(b => b.baseLayer === "PL").at(-1);
  const start = major?.t ?? native[0].t;
  const origins = new Set<number>();
  let next = 0, legHigh = -Infinity;
  for (let i = 0; i < bars.length - 1; i++) {
    const b = bars[i];
    if (b.time < start) continue;
    while (next < native.length && native[next].t <= b.time) {
      legHigh = -Infinity;
      next++;
    }
    if (b.high <= legHigh) continue;
    legHigh = b.high;
    if (b.time > native[next - 1].t) origins.add(b.time);
  }
  return internalHighBoxes(bars, tf, origins);
}
