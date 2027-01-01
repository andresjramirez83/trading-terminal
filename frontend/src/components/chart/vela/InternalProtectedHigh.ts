type Bar = { time: number; open: number; high: number; low: number; close: number };
type Setup = { t: number; high: number; low?: number; lowerHigh?: number };
type Zone = { t: number; p: number; p2: number; t2?: number };

// Native bars are in milliseconds. Ignore the forming candle, including
// when confirming a pivot with its right-hand neighbor.
export function internalHighBoxes(bars: readonly Bar[], tf: string, eligible: (time: number) => boolean = () => true) {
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
    if (peak && eligible(pivot.time) &&
        !zones.some(z => z.t2 === undefined && pivot.high === z.p2)) {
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
      // Consume the rebound peaks used by this zone, preserving independent setups.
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
  bars: readonly Bar[], tf: string, bases: readonly BullishBase[], includeCandidates = false,
) {
  const native = bases.filter(b => b.baseTf === tf)
    .sort((a, b) => a.t - b.t);
  if (!native.length) return [];
  const major = native.filter(b => b.baseLayer === "PL").at(-1);
  const start = major?.t ?? native[0].t;
  // A local swing can qualify below an earlier peak in the same leg.
  // The base candle itself cannot also be a protected high.
  const baseTimes = new Set(native.map(b => b.t));
  const eligible = (t: number) => t > start && !baseTimes.has(t);
  const confirmed = internalHighBoxes(bars, tf, eligible);
  if (!includeCandidates) return confirmed;

  // A provisional wick pair is visible one completed candle after a strict
  // local high. It cannot confirm a break or generate a trading signal.
  const known = new Set(confirmed.map(z => z.t));
  const candidates: Zone[] = [];
  for (let i = 2; i < bars.length - 1; i++) {
    const left = bars[i - 2], peak = bars[i - 1], right = bars[i];
    for (const z of candidates) {
      if (z.t2 === undefined && right.high > z.p2) z.t2 = right.time;
    }
    if (!eligible(peak.time) || known.has(peak.time) ||
        peak.high <= left.high || peak.high <= right.high) continue;
    // An equal retest belongs to the original level.
    if (candidates.some(z => z.t2 === undefined && z.p2 === peak.high) ||
        confirmed.some(z => z.t < peak.time && (z.t2 === undefined || z.t2 > peak.time) &&
          z.p2 === peak.high)) continue;
    candidates.push({t: peak.time, p: right.high, p2: peak.high});
    if (candidates.length > 24) candidates.shift();
  }
  return [...candidates.map(({t, p, p2, t2}) => ({
    kind: "box" as const, t, p, p2, t2, extend: t2 === undefined,
    color: "#facc15", fill: "#facc1514", dashed: true, label: ""
  })), ...confirmed];
}

type DemandImpulse = {
  layer: string; confirmationIndex: number; previousHigh: number; invalidationIndex?: number;
};

// A demand impulse can take its structural high without ever confirming
// a bearish IPH. Keep the first completed peak even if later swept.
export function internalDemandSweeps(
  bars: readonly { high: number }[], asOf: number, demands: readonly DemandImpulse[],
) {
  const last = Math.min(asOf, bars.length - 2);
  const peaks = new Set<number>();
  for (const d of demands) {
    if (d.layer !== "internal") continue;
    let i = d.confirmationIndex;
    if (i < 0 || i >= last || !(bars[i].high > d.previousHigh)) continue;
    while (i < last && bars[i + 1].high >= bars[i].high) i++;
    if (i >= last || (d.invalidationIndex !== undefined && i >= d.invalidationIndex)) continue;
    peaks.add(i);
  }
  return [...peaks].sort((a, b) => a - b);
}

export function demandSweepMarkers(
  bars: readonly { high: number }[], asOf: number, demands: readonly DemandImpulse[],
) {
  return internalDemandSweeps(bars, asOf, demands).slice(-24).map(index => ({
    index, price: bars[index].high, label: "SWEEP",
  }));
}
