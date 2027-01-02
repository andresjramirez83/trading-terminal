"""Independent closed-session watch. No price, CSMA or phone gates on recording."""
import asyncio
import json
import logging
import os
import subprocess
import time
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

ET = ZoneInfo("America/New_York")
SCRIPT = Path(__file__).resolve().parents[3] / "frontend/scripts/daily-reversal.mjs"
LOG = logging.getLogger(__name__)


def calculate(batch):
    node = os.getenv("DEMAND_NODE_BINARY", "/opt/adaline-sweeps/node")
    result = subprocess.run([node, "--experimental-strip-types", str(SCRIPT)],
                            input=json.dumps(batch, allow_nan=False), text=True,
                            capture_output=True, timeout=90)
    if result.returncode:
        raise RuntimeError(result.stderr[-500:])
    return json.loads(result.stdout)


def local(bar):
    return datetime.fromtimestamp(bar["time"]/1000, ET)


def cutoff(now):
    now = now.astimezone(ET)
    end = now.replace(hour=20, minute=0, second=0, microsecond=0)
    return end if now >= end + timedelta(minutes=5) else end-timedelta(days=1)


def evaluate(market, data, end):
    batch = {}
    for symbol, hourly in data.items():
        daily = market._aggregate_daily([b for b in hourly if b["time"] < end.timestamp()*1000], "extended")
        if len(daily) < 7 or local(daily[-1]).date() != end.date():
            continue
        batch[symbol] = [{k: b[k] for k in ("time","open","high","low","close","volume")} for b in daily]
    return calculate(batch) if batch else {}


def progress(idea, bars):
    if not bars:
        return {}
    long = idea["side"] == "Long"
    adverse = min(b["low"] for b in bars) if long else max(b["high"] for b in bars)
    favorable = max(b["high"] for b in bars) if long else min(b["low"] for b in bars)
    sign = 1 if long else -1
    lost = lambda level: sign*(adverse-level) < 0
    state = ("Invalidated" if lost(idea["extreme"]) else
             "Swing breached" if lost(idea["swing"]) else
             "Body breached" if lost(idea["entry"]) else "Body held")
    reached = [sign*(favorable-t["price"]) > 0 if t.get("strict") else
               sign*(favorable-t["price"]) >= 0 for t in idea["targets"]]
    return dict(state=state, reached=reached, checked=int(time.time()*1000))


def write(path, obj):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(obj, allow_nan=False))
    tmp.replace(path)


def read(path):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {}


def board(directory, symbol=None, queue=()):
    data = read(directory / "daily_reversals.json")
    rows = data.get("ideas", {})
    if symbol:
        return rows.get(symbol)
    order = {r["symbol"]: i for i,r in enumerate(queue) if r.get("scanners")}
    active = [s for s,r in rows.items() if r.get("state") != "Invalidated"]
    active.sort(key=lambda s: (not rows[s]["targets"], order.get(s,len(queue)),
                               rows[s].get("state","Body held") != "Body held", s))
    return dict(day=data.get("day"), count=len(active), scanned=data.get("scanned"),
                rows=[dict(rows[s], symbol=s) for s in active[:10]])


async def fetch(market, symbols, start, end):
    return await market.get_bulk_bars(symbols, timeframe="1Hour", start=start,
                                      end=end-timedelta(milliseconds=1), feed=market.feed,
                                      chunk_size=80, concurrency=2)


async def refresh(directory, market, now):
    # Use SPY sessions to bridge weekends and holidays. Never consume today's partial candle.
    end = cutoff(now)
    ref = await fetch(market, ["SPY"], end-timedelta(days=10), end)
    days = [local(b).date() for b in ref.get("SPY", []) if 4 <= local(b).hour < 20 and local(b)<end]
    if not days:
        raise RuntimeError("No completed market session available")
    end = datetime.combine(max(days), end.timetz())
    day = end.date().isoformat()
    path = directory / "daily_reversals.json"
    data = read(path)
    if data.get("day") != day:
        symbols = sorted({r["symbol"].upper() for r in await market.get_ticker_universe(limit=20000)
                          if r.get("symbol")})
        if not symbols:
            raise RuntimeError("Empty daily universe")
        archive = directory / "daily_reversal_history"
        archive.mkdir(exist_ok=True)
        checkpoint = archive / (day+".json")
        batch = read(checkpoint)
        ideas = batch.get("ideas", {})
        done = set(batch.get("done", []))
        pending = [s for s in symbols if s not in done]
        for offset in range(0,len(pending),200):
            names = pending[offset:offset+200]
            hourly = await fetch(market, names, end-timedelta(days=120), end)
            results = await asyncio.to_thread(evaluate, market, hourly, end)
            for symbol, idea in results.items():
                ideas[symbol] = dict(idea, observed=int(time.time()*1000))
            done.update(names)
            await asyncio.to_thread(write, checkpoint, dict(day=day, ideas=ideas, done=sorted(done)))
            await asyncio.sleep(.25)
        data = dict(day=day, ideas=ideas, scanned=len(done))
        LOG.info("Daily reversal %s · %s ideas / %s symbols", day, len(ideas), len(done))
    # Independent next-session observations. Keep the original plan frozen in history.
    ideas = data["ideas"]
    if ideas and now > end+timedelta(hours=8) and now.weekday() < 5:
        bars = await fetch(market, list(ideas), end+timedelta(hours=8), now)
        for s, rows in bars.items():
            if s in ideas:
                ideas[s].update(progress(ideas[s], [b for b in rows if 4 <= local(b).hour < 20
                                                    and end < local(b) < now]))
    await asyncio.to_thread(write, path, data)


async def loop(directory, provider):
    while True:
        try:
            await refresh(directory, provider(), datetime.now(ET))
        except Exception:
            LOG.exception("Daily reversal scan unavailable")
        await asyncio.sleep(300)
