type Bar = { time: number; open: number; high: number; low: number; close: number };
type Setup = { t: number; high: number; low?: number; breakIndex?: number };
type Zone = { t: number; p: number; p2: number; t2?: number };

// Native bars are in milliseconds. Ignore the forming candle, including
// when confirming a pivot with its right-hand neighbor.
export function internalHighBoxes(bars: readonly Bar[], tf: string) {
  const zones: Zone[] = [];
  let pending: Setup[] = [];
  for (let i = 2; i < bars.length - 1; i++) {
    const left = bars[i - 2], pivot = bars[i - 1], bar = bars[i];
    const peak = pivot.high > left.high && pivot.high > bar.high;
    const trough = pivot.low <= left.low && pivot.low < bar.low;
    for (const z of zones) {
      if (z.t2 === undefined && bar.high > z.p2) z.t2 = bar.time;
    }

    // A sweep wick or an ordinary swing high can anchor the ceiling.
    // Keep the first pullback low fixed through subsequent inside swings.
    if (peak && !zones.some(z => z.t2 === undefined && pivot.high >= z.p && pivot.high <= z.p2)) {
      pending.push({ t: pivot.time, high: pivot.high });
    }
    let winner: Setup | undefined;
    pending = pending.filter(s => {
      if (bar.high > s.high) return false;
      if (s.breakIndex === undefined) {
        if (s.low === undefined && trough && pivot.time > s.t) s.low = pivot.low;
        if (s.low !== undefined && bar.close < s.low) s.breakIndex = i;
        return true;
      }
      // The lower high itself must occur strictly after the bearish internal BOS.
      if (!peak || i - 1 <= s.breakIndex || pivot.high >= s.high) return true;
      if (!winner || s.high > winner.high) winner = s;
      return false;
    });
    if (winner) {
      zones.push({ t: winner.t, p: pivot.high, p2: winner.high });
      if (zones.length > 24) zones.shift();
    }
  }
  return zones.map(({ t, p, p2, t2 }) => ({
    kind: "box" as const, t, p, p2, t2, extend: t2 === undefined,
    color: "#facc15", fill: "#facc152e",
    label: t2 === undefined ? tf + " IPH " + p.toFixed(4) + "–" + p2.toFixed(4) : ""
  }));
}
