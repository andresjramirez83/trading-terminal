"""Independent whole-universe discovery using completed native bars."""
import asyncio
import time
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

ET = ZoneInfo("America/New_York")


def signal(rows, end, period):
    # Input times in milliseconds. end is the first instant after the signal bar.
    bars = {int(b["time"]): b for b in rows if 0 < b["time"] <= end-period}
    keys = sorted(bars)[-21:]
    if len(keys) < 21 or keys[-1] != end-period:
        return None
    b = bars[keys[-1]]
    prior = [bars[k] for k in keys[:-1]]
    baseline = sum(x["volume"] for x in prior)/20
    high = max(x["high"] for x in prior)
    if not (b["close"] > b["open"] > 0 and b["high"] > high and
            baseline > 0 and b["volume"] > 3*baseline):
        return None
    return dict(timeframe=f"{period//60000}m", price=b["close"], volume=b["volume"],
                rvol=round(b["volume"]/baseline, 3), previous_high=high,
                high=b["high"], closed_at=end)


def session(end):
    dt = datetime.fromtimestamp(end-1, ET)
    return dt.weekday() < 5 and 4 <= dt.hour < 20


class EarlyVolume:
    id = "early_volume"
    name = "Early Volume Expansion"
    description = "Bullish 1m or 5m bar with a new 20-bar high and volume above 3× average."

    def __init__(self):
        self.cache = {}
        self.lock = asyncio.Lock()

    async def frame(self, market, symbols, end, seconds):
        native = f"{seconds//60}Min"
        period = seconds*1000
        close = end*1000
        cache = self.cache.setdefault(seconds, {})
        for s in [s for s,(stamp,_) in cache.items() if stamp < close-period]:
            del cache[s]
        async def fetch(names, start):
            return await market.get_bulk_bars(names, timeframe=native,
                start=datetime.fromtimestamp(start, timezone.utc),
                end=datetime.fromtimestamp(end-0.001, timezone.utc),
                feed=market.feed, chunk_size=250, concurrency=3)

        # Only request deeper history for traded bullish candidates.
        current = await fetch(symbols, end-seconds)
        pending, found = {}, []
        for s, rows in current.items():
            last = next((b for b in rows if b["time"] == close-period), None)
            if not last:
                continue
            stamp, old = cache.get(s, (0, []))
            bars = (old if stamp == close-period else []) + [last]
            cache[s] = (close, bars[-21:])
            if last["close"] > last["open"] and last["volume"] > 0:
                pending[s] = bars
        def evaluate():
            for s, bars in list(pending.items()):
                last = bars[-1]
                # Incomplete history can still rule out a high or volume breakout.
                if len(bars) < 21 and all(b["high"] < last["high"] for b in bars[:-1]) and (
                        sum(b["volume"] for b in bars[:-1])*3 < last["volume"]*20):
                    continue
                hit = signal(bars, close, period)
                if hit:
                    found.append((s,hit))
                del pending[s]
        evaluate()
        for span in (seconds*24, seconds*150, 5*86400):
            if not pending:
                break
            # Bound the size of paginated responses for thinly traded names.
            names = list(pending)
            for i in range(0, len(names), 500):
                subset = names[i:i+500]
                extra = await fetch(subset, end-span)
                for s in subset:
                    dedup = {b["time"]:b for b in extra.get(s,[]) + pending[s]
                             if b["time"] <= close-period}
                    pending[s] = [dedup[k] for k in sorted(dedup)[-21:]]
                    cache[s] = (close, pending[s])
            evaluate()
        return found, len(pending)

    async def run(self, market, snapshot_store, **kwargs):
        async with self.lock:
            end = int(kwargs.get("end") or time.time())//60*60
            symbols = sorted({str(r["symbol"]).strip().upper() for r in
                              await market.get_ticker_universe(limit=20000) if r.get("symbol")})
            if not symbols:
                raise RuntimeError("Empty tradable universe")
            by_symbol, insufficient = {}, 0
            frames = kwargs.get("frames", (60,300))
            for seconds in frames:
                hits, short = await self.frame(market, symbols, end//seconds*seconds, seconds)
                insufficient += short
                for s, hit in hits:
                    by_symbol.setdefault(s, []).append(hit)
            rows = []
            for s, hits in by_symbol.items():
                main = max(hits, key=lambda h:h["closed_at"])
                rows.append(dict(main, symbol=s, scanner_id=self.id, scanner_name=self.name,
                                 source=self.id, signals=hits, score=main["rvol"],
                                 notes=[f"{h['timeframe']} · {h['rvol']}× volume · 20-bar high" for h in hits]))
            rows.sort(key=lambda r:-r["rvol"])
            return dict(scanner_id=self.id, scanner_name=self.name, description=self.description,
                        workflow=self.id, timeframe="multi", rows=rows, count=len(rows),
                        meta=dict(checked=len(symbols), passed=len(rows), insufficient=insufficient,
                                  close_ms=end*1000, frames=list(frames)))
