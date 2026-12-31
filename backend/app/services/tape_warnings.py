"""Read-only SIP buying-pressure alerts for live charts. No broker or order imports."""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from datetime import datetime
from functools import lru_cache
from math import isfinite
from zoneinfo import ZoneInfo

NS = 1_000_000_000
STEP = 15
GRACE = 0.75  # allow out-of-order messages before finalizing the interval
MAX_EVENTS = 50_000
COOLDOWN = 300
ET = ZoneInfo("America/New_York")
NORMAL = frozenset(("@", " ", "", "F", "I", "T", "Y", "E"))


@lru_cache(maxsize=128)
def _second(stamp: str) -> int:
    return int(datetime.fromisoformat(stamp + "+00:00").timestamp())


def timestamp_ns(stamp: str) -> int:
    """Alpaca UTC timestamps. Do not truncate the order of sub-microsecond events."""
    if not isinstance(stamp, str) or not stamp.endswith("Z"):
        raise ValueError("Expected UTC timestamp")
    base, _, fraction = stamp[:-1].partition(".")
    return _second(base) * NS + int((fraction + "000000000")[:9])


def _session(start: int):
    local = datetime.fromtimestamp(start, ET)
    mins = local.hour * 60 + local.minute
    return local.date(), sum(mins >= edge for edge in (240, 570, 960, 1200))


@dataclass
class Interval:
    start: int
    volume: int = 0
    prints: int = 0
    ask: int = 0
    bid: int = 0
    largest_ask: int = 0
    first: float = 0
    high: float = 0
    close: float = 0

    def trade(self, ts, price, size, quote):
        if not self.prints:
            self.first = price
        self.high = max(self.high, price)
        self.close = price
        self.volume += size
        self.prints += 1
        if quote is None:
            return
        qt, bid, ask = quote
        if not (0 < ts - qt <= NS and 0 < bid < ask):
            return
        if price == ask:
            self.ask += size
            self.largest_ask = max(self.largest_ask, size)
        elif price == bid:
            self.bid += size


class TapeGate:
    """Compare each finished interval only with the preceding four complete intervals."""
    def __init__(self):
        self.history = deque(maxlen=4)
        self.next_early = self.next_strong = 0

    def finish(self, b: Interval) -> dict:
        prev = self.history
        if prev and (prev[-1].start + STEP != b.start or _session(prev[-1].start) != _session(b.start)):
            prev.clear()
            self.next_early = self.next_strong = 0
        ready = len(prev) == 4 and all(p.volume > 0 for p in prev)
        baseline = sum(p.volume for p in prev) / 4 if ready else 0
        ratio = b.volume / baseline if baseline else 0
        matched = b.ask + b.bid
        coverage = matched / b.volume if b.volume else 0
        fraction = b.ask / matched if matched else 0
        delta = b.ask - b.bid
        end = b.start + STEP
        state = "watching"
        warning = None
        if len(prev) < 4:
            state = "warming"
        elif not ready or not b.volume:
            state = "quiet"
        elif coverage < .60:
            state = "thin"
        elif (b.prints >= 40 and fraction >= .90 and delta >= 20_000
              and ratio >= 3 and b.close >= b.first * 1.005
              and b.close > max(p.high for p in prev)):
            strong = ratio >= 8 and delta >= 50_000 and b.largest_ask >= 10_000
            # Strong may fire directly or upgrade an early alert during cooldown.
            if strong and end >= self.next_strong:
                warning = "strong"
                self.next_strong = end + COOLDOWN
            elif not strong and end >= self.next_early:
                warning = "early"
            if warning:
                self.next_early = end + COOLDOWN
        prev.append(b)
        return dict(end=end, state=state, warning=warning, close=b.close, ask=b.ask, bid=b.bid,
                    volume=b.volume, largestAsk=b.largest_ask, multiple=round(ratio, 2))


class TapeStream:
    """One short-lived buffer per subscribed symbol, shared across chart intervals."""
    def __init__(self, joined: float):
        # Ignore the partial interval at subscription and after any reconnect.
        self.start = (int(joined) // STEP + 1) * STEP
        self.pending = {}
        self.quote = None
        self.gate = TapeGate()

    def push(self, event: dict):
        try:
            ts = timestamp_ns(event.get("t"))
            start = ts // (NS * STEP) * STEP
            if start < self.start - STEP or start > self.start + STEP:
                return
            kind = event["T"]
            if kind == "q":
                bp, ap = float(event.get("bp") or 0), float(event.get("ap") or 0)
                # Last quote of the partial bucket is still useful at the boundary.
                if start < self.start:
                    if ts >= self.start*NS - NS and (not self.quote or ts > self.quote[0]):
                        self.quote = ts, bp, ap
                    return
                row = (ts, 1, bp, ap, None)
            elif kind == "t" and start >= self.start:
                if not NORMAL.issuperset(event.get("c") or ()):
                    return
                price, size = float(event["p"]), int(event["s"])
                if not isfinite(price) or price <= 0 or size <= 0:
                    return
                identity = (ts, event.get("x"), event["i"]) if event.get("i") is not None else None
                row = (ts, 0, price, size, identity)
            else:
                return
        except (ValueError, TypeError, OverflowError, KeyError):
            return
        bucket = self.pending.setdefault(start, [])
        if len(bucket) <= MAX_EVENTS:
            bucket.append(row)

    def finish(self, now: float) -> dict | None:
        if now < self.start + STEP + GRACE:
            return None
        start = self.start
        self.start += STEP
        events = self.pending.pop(start, [])
        if len(events) > MAX_EVENTS or now - self.start > 5:
            # Never alert from a truncated interval or replay stale alerts after a stall.
            self.__init__(now)
            return None
        b = Interval(start)
        seen = set()
        # Trades sort before quotes at identical timestamps. The last strictly
        # earlier quote wins even when messages cross on their way to the server.
        events.sort(key=lambda row: row[:2])
        for ts, is_quote, x, y, key in events:
            if is_quote:
                self.quote = ts, x, y
            elif key is None or key not in seen:
                if key is not None:
                    seen.add(key)
                b.trade(ts, x, y, self.quote)
        return self.gate.finish(b)
