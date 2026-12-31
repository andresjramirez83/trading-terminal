// Chart-only notifications. No account, order entry or automation dependencies.
export const TAPE_EVENT = "adaline:tape15";
export const TAPE_SOUND_KEY = "adaline.tape15.sound";

export type TapeSnapshot = {
  type: "tape15";
  symbol: string;
  end: number;
  state: "warming" | "quiet" | "thin" | "watching";
  warning: "early" | "strong" | null;
  volume: number;
  ask: number;
  bid: number;
  close: number;
  largestAsk: number;
  multiple: number;
};

export function readTape(raw: unknown, symbol: string, lastEnd: number, now: number): TapeSnapshot | null {
  const s = raw as TapeSnapshot | null;
  if (!s || s.type !== "tape15" || s.symbol !== symbol || !Number.isSafeInteger(s.end)
    || s.end % 15 || s.end <= lastEnd || now - s.end > 10 || s.end > now + 5
    || !["warming", "quiet", "thin", "watching"].includes(s.state)
    || (s.warning !== null && s.warning !== "early" && s.warning !== "strong")
    || ![s.volume, s.ask, s.bid, s.largestAsk, s.multiple, s.close].every(v => Number.isFinite(v) && v >= 0)
    || s.ask + s.bid > s.volume || s.largestAsk > s.ask
    || (s.warning && (s.state !== "watching" || !s.close || s.ask <= s.bid))) return null;
  return s;
}

export function soundTape(ctx: AudioContext, level: "early" | "strong") {
  if (ctx.state !== "running") return;
  const strong = level === "strong";
  for (let n = 0; n < (strong ? 2 : 1); n++) {
    const at = ctx.currentTime + .02 + n * .23;
    const tone = ctx.createOscillator();
    const volume = ctx.createGain();
    tone.frequency.value = strong ? 1040 : 720;
    volume.gain.setValueAtTime(0, at);
    volume.gain.linearRampToValueAtTime(.13, at + .012);
    volume.gain.exponentialRampToValueAtTime(.0001, at + .18);
    tone.connect(volume);
    volume.connect(ctx.destination);
    tone.start(at);
    tone.stop(at + .19);
  }
}
