import type { CleanBar } from "../ChartTypes";

type Level = {
  side: "low" | "high";
  index: number;
  confirmationIndex: number;
  layer: "internal" | "external" | "major";
};
type Zone = {
  side: "sell-side" | "buy-side";
  layer: "internal" | "external";
  price: number;
  sweepIndex: number;
  zoneLow: number;
  zoneHigh: number;
  end?: number;
};

const equalLookback = 50; // Default swing length used by the chart's Liquidity dots.

// Chart only. Track unbroken swing levels and repeated prints independently
// of the campaign, breakout, reclaim and protected-structure studies.
export function liquiditySweepZones(
  bars: readonly CleanBar[],
  snapshot: { asOfIndex: number; confirmedPoints: readonly Level[] },
): Zone[] {
  const last = Math.min(snapshot.asOfIndex, bars.length - 2);
  const zones: Zone[] = [];
  for (const side of ["low", "high"] as const) {
    const bull = side === "low";
    const pivots = new Map<number, Level[]>();
    for (const p of snapshot.confirmedPoints) {
      if (p.side !== side || p.confirmationIndex > last) continue;
      const list = pivots.get(p.index) ?? [];
      list.push(p);
      pivots.set(p.index, list);
    }
    // Nearest unswept price on top. Even an unconfirmed pivot is consumed
    // on first crossing, so later confirmation cannot backfill an old raid.
    const stack: { price: number; touch: number; internal: number; external: number }[] = [];
    const active = new Set<Zone>();
    for (let i = 0; i <= last; i++) {
      const b = bars[i];
      if (!(b.volume > 0)) continue;
      const wick = b[side];
      for (const z of active) {
        if (bull ? b.high < z.zoneLow : b.low > z.zoneHigh) {
          z.end = i;
          active.delete(z);
        }
      }
      while (stack.length) {
        const level = stack[stack.length - 1];
        if (bull ? wick >= level.price : wick <= level.price) break;
        stack.pop();
        if (Math.min(level.external, level.internal) > i) continue;
        const zone: Zone = {
          side: bull ? "sell-side" : "buy-side",
          layer: level.external <= i ? "external" : "internal",
          price: level.price, sweepIndex: i,
          zoneLow: Math.min(level.price, wick), zoneHigh: Math.max(level.price, wick),
        };
        // A later overlapping sweep ends projection without resizing the old box.
        for (const z of active) {
          if (z.sweepIndex < i && zone.zoneLow < z.zoneHigh && zone.zoneHigh > z.zoneLow) {
            z.end = i;
            active.delete(z);
          }
        }
        zones.push(zone);
        active.add(zone);
      }
      if (b.high <= b.low) continue;
      let top = stack.at(-1);
      if (!top || top.price !== wick) {
        top = { price: wick, touch: i, internal: Infinity, external: Infinity };
        stack.push(top);
      } else {
        if (i - top.touch <= equalLookback) top.internal = Math.min(top.internal, i);
        top.touch = i;
      }
      for (const p of pivots.get(i) ?? []) {
        const rank = p.layer === "internal" ? "internal" : "external";
        top[rank] = Math.min(top[rank], p.confirmationIndex);
      }
    }
  }
  return zones.sort((a, b) => a.sweepIndex - b.sweepIndex);
}
