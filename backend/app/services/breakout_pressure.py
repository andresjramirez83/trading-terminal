"""Research-only Level 2 pressure. All durations use the service's receipt clock."""
from __future__ import annotations

from collections import Counter, deque
from dataclasses import dataclass, field
from typing import Deque, NamedTuple, Optional

WEIGHTS = {5: 0.20, 15: 0.50, 30: 0.30}
MAX_GAP = 3.0
ENTER_SCORE, ENTER_SECONDS = 75.0, 5.0
EXIT_SCORE, EXIT_SECONDS = 55.0, 3.0
MAX_SPREAD_PCT = 1.5


def _unit(x: float) -> float:
    return max(0.0, min(1.0, x))


class Print(NamedTuple):
    ts: float
    side: str
    size: float
    ask: float  # Zero unless a buyer printed at or above the then-visible offer.


@dataclass
class Tape:
    """Incremental sums over (now - seconds, now]. Each print expires once."""
    seconds: int
    prints: Deque[Print] = field(default_factory=deque)
    buy: float = 0.0
    sell: float = 0.0
    hits: float = 0.0
    classified: int = 0
    at_price: Counter = field(default_factory=Counter)
    hit_count: Counter = field(default_factory=Counter)

    def _apply(self, trade: Print, sign: int) -> None:
        if trade.side == "buy":
            self.buy += sign * trade.size
        elif trade.side == "sell":
            self.sell += sign * trade.size
        else:
            return
        self.classified += sign
        if trade.ask:
            self.hits += sign * trade.size
            self.at_price[trade.ask] += sign * trade.size
            self.hit_count[trade.ask] += sign
            if self.hit_count[trade.ask] == 0:
                del self.at_price[trade.ask], self.hit_count[trade.ask]

    def expire(self, now: float) -> None:
        while self.prints and self.prints[0].ts <= now - self.seconds:
            self._apply(self.prints.popleft(), -1)

    def add(self, trade: Print) -> None:
        self.expire(trade.ts)
        self.prints.append(trade)
        self._apply(trade, 1)

    @property
    def pressure(self) -> float:
        volume = self.buy + self.sell
        return 100 * (self.buy - self.sell) / volume if volume > 0 else 0.0


@dataclass
class Window:
    score: float
    persistence: float
    consumption: float
    absorption: float
    bid_delta: float
    ask_delta: float


def measure(tape: Tape, history: list, current: dict, spread_pct: float) -> Optional[Window]:
    """Use the quote in force at the left edge. Weight depth by time, not update count."""
    start = current["ts"] - tape.seconds
    if not history or history[0]["ts"] > start:
        return None
    index = len(history) - 1
    while index > 0 and history[index]["ts"] > start:
        index -= 1
    ref = history[index]
    bid, ask = current["best_bid"], current["best_ask"]
    db, da = bid - ref["best_bid"], ask - ref["best_ask"]
    persistence = imbalance = 0.0
    end = current["ts"]
    for i in range(len(history) - 1, index - 1, -1):
        row = history[i]
        duration = (end - max(start, row["ts"])) / tape.seconds
        end = row["ts"]
        b, a = row["top5_bid"], row["top5_ask"]
        # A stack must remain near the market, not simply appear in one update.
        if row["best_bid"] >= ref["best_bid"] and b >= 1.1 * ref["top5_bid"]:
            wall_held = (row["bid_wall_price"] >= ref["bid_wall_price"]
                         and row["bid_wall_size"] >= ref["bid_wall_size"])
            persistence += duration * (1.0 if wall_held else 0.5)
        imbalance += duration * _unit((b / (b + a) - 0.45) / 0.30)

    # Falling displayed size alone could be a cancellation. Only credit the
    # portion supported by aggressive prints, and distinguish a refilling ask.
    size = ref["ask_size"]
    remaining = current["ask_size"] / size
    matched = tape.at_price[ask] if da == 0 else tape.hits
    depletion = 1.0 if da > 0 else _unit(1 - remaining) if da == 0 else 0.0
    consumption = min(depletion, _unit(matched / size))
    absorption = 0.0
    if da == 0 and tape.hit_count[ask] >= 2:
        absorption = _unit(matched / size) * _unit(remaining)

    spread = ref["best_ask"] - ref["best_bid"]
    advance = _unit(min(db, da) / spread)
    buying = _unit((tape.pressure + 20) / 70) if tape.classified else 0.0
    quality = _unit(1 - spread_pct / MAX_SPREAD_PCT)
    score = (30 * buying + 25 * consumption + 15 * persistence
             + 15 * advance + 10 * imbalance + 5 * quality)
    return Window(round(score, 1), persistence, consumption, absorption, db, da)


@dataclass
class Confirmation:
    confirmed: bool = False
    strong: bool = False
    since: Optional[float] = None
    below: Optional[float] = None

    def update(self, now: float, score: float, eligible: bool, invalid: bool) -> str:
        if invalid:
            self.confirmed = False
            self.since = self.below = None
        elif self.confirmed:
            if score < EXIT_SCORE:
                if self.below is None:
                    self.below = now
                if now - self.below >= EXIT_SECONDS:
                    self.confirmed = False
                    self.below = None
            else:
                self.below = None
        elif eligible and score >= ENTER_SCORE:
            if self.since is None:
                self.since = now
            if now - self.since >= ENTER_SECONDS:
                self.confirmed = True
                self.since = None
        else:
            self.since = None
        self.strong = self.confirmed and score >= (85 if self.strong else 90)
        if self.confirmed:
            return "STRONG" if self.strong else "CONFIRMED"
        return "ARMED" if score >= 60 else "BUILDING" if score >= 40 else "WEAK"


class Pressure:
    """One instance per active symbol. Called only under the Level 2 lock."""

    def __init__(self) -> None:
        self.tapes = {seconds: Tape(seconds) for seconds in WEIGHTS}
        self.gate = Confirmation()
        self.pending: Deque[tuple[float, float, int]] = deque()

    def trade(self, now: float, side: str, price: float, size: float, book: dict) -> None:
        ask = book.get("best_ask") or 0
        hit = (side == "buy" and price >= ask > (book.get("best_bid") or 0) > 0
               and 0 <= now - book["received_at"] <= MAX_GAP)
        trade = Print(now, side, size, ask if hit else 0.0)
        for tape in self.tapes.values():
            tape.add(trade)

    def update(self, current: dict, history: list, spread_pct: float) -> dict:
        now = current["ts"]
        for tape in self.tapes.values():
            tape.expire(now)
        windows = {n: measure(tape, history, current, spread_pct) for n, tape in self.tapes.items()}
        fast, primary = windows[5], windows[15]
        ready = windows[30] is not None
        score = round(sum(WEIGHTS[n] * w.score for n, w in windows.items() if w), 1) if ready else 0.0
        tape = self.tapes[5]
        seller = bool(fast and fast.absorption >= 0.70)
        reversal = bool(fast and fast.bid_delta < 0 and tape.pressure <= -30)
        blocked = ""
        if not ready:
            blocked = "Collecting 30 seconds of continuous quotes."
        elif not tape.classified:
            blocked = "No recent directional trades."
        elif spread_pct >= MAX_SPREAD_PCT:
            blocked = "Spread is too wide."
        elif reversal:
            blocked = "Bid falling under selling pressure."
        elif seller:
            blocked = "Possible seller absorption at a stalled ask."
        elif tape.classified < 3 or not tape.hits or tape.pressure <= 0 or self.tapes[15].pressure <= 0:
            blocked = "Waiting for buy-side tape and trades at the ask."
        elif not primary or min(primary.bid_delta, primary.ask_delta) <= 0:
            blocked = "Waiting for both bid and ask to advance over 15s."

        invalid = not ready or not tape.classified or spread_pct >= MAX_SPREAD_PCT or reversal
        was_confirmed = self.gate.confirmed
        label = self.gate.update(now, score, not blocked, invalid)
        if not ready:
            label = "WARMING UP"
        elif not tape.classified:
            label = "NO TAPE"
        elif invalid:
            label = "INVALIDATED" if reversal else "WIDE SPREAD"

        if self.gate.below is not None:
            summary = "Below 55. Confirmation clears after three continuous seconds."
        elif self.gate.confirmed:
            summary = "Pressure confirmed. Check price against resistance."
        elif blocked:
            summary = blocked
        elif self.gate.since is not None:
            summary = "Holding at least 75 with buying and price progress."
        else:
            summary = "Waiting for a blended score of 75 with sustained buying."
        event = ""
        if self.gate.confirmed != was_confirmed:
            event = "confirmed" if self.gate.confirmed else "cleared"
        return {
            "version": 2, "ready": ready, "score": score, "label": label,
            "windows": {str(n): w.score if w else None for n, w in windows.items()},
            "confirmed": self.gate.confirmed, "event": event,
            "qualifying_seconds": int((now - self.gate.since) * 10) / 10 if self.gate.since is not None else None,
            "below_seconds": int((now - self.gate.below) * 10) / 10 if self.gate.below is not None else None,
            "signals": ["Buying at the ask with rising bid and ask"] if not blocked else [],
            "cautions": [blocked] if ready and blocked else [],
            "coach": {"headline": f"L2 Breakout · {label}", "summary": summary, "research_only": True},
            "metrics": {
                "aggressive_buy_volume_5s": round(tape.buy, 2),
                "aggressive_sell_volume_5s": round(tape.sell, 2),
                "trade_pressure_5s": round(tape.pressure, 1),
                "ticker_prints_5s": len(tape.prints),
                "bid_persistence_15s": round(100 * primary.persistence, 1) if primary else None,
                "ask_consumption_5s": round(100 * fast.consumption, 1) if fast else None,
                "ask_absorption_score": round(100 * fast.absorption, 1) if fast else None,
                "seller_absorption": seller,
            },
        }

    def outcomes(self, now: float, mid: float, event: str) -> list:
        """Only attach future midquote changes to later research rows. No lookahead."""
        if event == "confirmed":
            for horizon in (15, 30, 60):
                self.pending.append((now, mid, horizon))
        results = []
        for _ in range(len(self.pending)):
            ts, price, horizon = self.pending.popleft()
            lag = now - ts - horizon
            if lag < 0:
                self.pending.append((ts, price, horizon))
            elif lag <= MAX_GAP:
                results.append({"signal_ts": round(ts, 3), "seconds": horizon,
                                "mid_change_pct": round(100 * (mid / price - 1), 4)})
        return results
