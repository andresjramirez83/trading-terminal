// Adapted from LuxAlgo Smart Money Concepts (Pine Script v6), supplied 2026-12-14.
// Copyright LuxAlgo. CC BY-NC-SA 4.0: https://creativecommons.org/licenses/by-nc-sa/4.0/
// Source: https://www.luxalgo.com/library/indicator/smart-money-concepts-smc/
// Changes: TypeScript port of leg/getCurrentStructure/displayStructure; Adaline
// 1/5/12 lengths, independent major layer, closed candles and event mapping.
// This adapted module is licensed CC BY-NC-SA 4.0; no commercial permission implied.
import type { CleanBar } from "../ChartTypes";
import type { StructureLabel, StructureLayer, StructureLineSide, StructureStudyLine, StructureStudySettings } from "./StructureStudy";

type Pivot = { index: number; price: number; crossed: boolean };
type State = { layer: StructureLayer; size: number; leg: 0 | 1; bias: -1 | 0 | 1; high?: Pivot; low?: Pivot };

// The source initializes each leg to bearish (0); strict comparisons and high
// precedence match leg(size). The final input bar is reserved for live updates.
export function buildLuxAlgoStructureLines(bars: CleanBar[], settings: StructureStudySettings): StructureStudyLine[] {
  const last = bars.length - 2;
  const lines: StructureStudyLine[] = [];
  const states: State[] = [
    { layer: "external", size: settings.swingStrength, leg: 0, bias: 0 },
    { layer: "internal", size: settings.internalSwingStrength, leg: 0, bias: 0 },
    { layer: "major", size: settings.majorSwingStrength, leg: 0, bias: 0 },
  ];
  const prefix = (layer: StructureLayer) => layer === "internal" ? "i" : layer === "major" ? "m" : "";
  function emit(s: State, side: StructureLineSide, pivot: Pivot, index: number, label: string, isBreak: boolean) {
    const pointTime = bars[isBreak ? index : pivot.index].time as StructureStudyLine["pointTime"];
    const confirmationTime = bars[index].time as StructureStudyLine["confirmationTime"];
    const startTime = bars[pivot.index].time as StructureStudyLine["startTime"];
    const color = isBreak ? (side === "high" ? settings.bullishHighColor : settings.bearishLowColor) :
      label.endsWith("HH") ? settings.bullishHighColor : label.endsWith("HL") ? settings.bullishLowColor :
      label.endsWith("LH") ? settings.bearishHighColor : settings.bearishLowColor;
    lines.push({ id: `luxalgo-${s.layer}-${isBreak ? "break" : "point"}-${side}-${String(startTime)}-${String(confirmationTime)}`,
      layer: s.layer, side, label: (prefix(s.layer) + label) as StructureLabel, price: pivot.price,
      pointTime, confirmationTime, startTime, endTime: confirmationTime, color,
      lineWidth: s.layer === "major" ? Math.min(4, settings.lineWidth + 1) : s.layer === "internal" ? 1 : settings.lineWidth,
      lineStyle: s.layer === "internal" ? "dashed" : "solid", pending: false });
  }
  for (let i = 0; i <= last; i++) {
    // Preserve the previous bar's pivot-level series before getCurrentStructure
    // changes them. Pine crossover/crossunder compare both previous series values.
    const previous = states.map(s => ({ high: s.high?.price, low: s.low?.price }));
    for (const s of states) {
      const j = i - s.size;
      if (j < 0) continue;
      const candidate = bars[j];
      let newHigh = true, newLow = true;
      for (let k = j + 1; k <= i; k++) {
        if (!(candidate.high > bars[k].high)) newHigh = false;
        if (!(candidate.low < bars[k].low)) newLow = false;
        if (!newHigh && !newLow) break;
      }
      const nextLeg = newHigh ? 0 : newLow ? 1 : s.leg;
      if (nextLeg === s.leg) continue;
      s.leg = nextLeg;
      const side: StructureLineSide = nextLeg === 1 ? "low" : "high";
      const price = side === "low" ? candidate.low : candidate.high;
      const old = s[side]?.price;
      // Pine's na comparison selects HL/LH for the first pivot; equal prices
      // also select HL/LH. They are not separate liquidity sweeps.
      const label = side === "low" ? (old !== undefined && price < old ? "LL" : "HL") :
        (old !== undefined && price > old ? "HH" : "LH");
      const pivot = { index: j, price, crossed: false };
      s[side] = pivot;
      emit(s, side, pivot, i, label, false);
    }
    if (i === 0) continue;
    const close = bars[i].close, prevClose = bars[i - 1].close;
    // Source updates swing and internal pivots before evaluating breaks. The
    // default LuxAlgo confluence filter is OFF. Internal breaks at identical
    // swing levels are suppressed; our added major layer is independent.
    for (const si of [1, 0, 2]) {
      const s = states[si], old = previous[si];
      for (const side of ["high", "low"] as const) {
        const p = s[side], prior = old[side];
        if (!p || p.crossed || prior === undefined) continue;
        if (s.layer === "internal" && (!states[0][side] || p.price === states[0][side]?.price)) continue;
        const crossed = side === "high" ? close > p.price && prevClose <= prior : close < p.price && prevClose >= prior;
        if (!crossed) continue;
        const direction = side === "high" ? 1 : -1;
        emit(s, side, p, i, s.bias === -direction ? "CHoCH" : "BOS", true);
        p.crossed = true;
        s.bias = direction;
      }
    }
  }
  return lines;
}
