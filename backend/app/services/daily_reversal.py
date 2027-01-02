"""Independent closed-session watch. No price, CSMA or phone gates on recording."""
import asyncio
import json
import logging
import os
import subprocess
import time
import sqlite3
from contextlib import closing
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


def evaluate(market, data, end, averages=None):
    batch = {}
    for symbol, hourly in data.items():
        daily = market._aggregate_daily([b for b in hourly if b["time"] < end.timestamp()*1000], "extended")
        if len(daily) < 7 or local(daily[-1]).date() != end.date():
            continue
        if averages is not None and len(daily)>=50:
            averages[symbol] = round(sum(b["close"] for b in daily[-50:])/50, 6)
        batch[symbol] = [{k: b[k] for k in ("time","open","high","low","close","volume")} for b in daily]
    return calculate(batch) if batch else {}


TERMINAL = {"Invalidated", "Completed"}


def watching(p):
    return p.get("state") != "Invalidated" and any(
        not z.get("crossed") and not z.get("expired") for z in p.get("squeeze", []))


def finished(p):
    return p.get("state") in TERMINAL and not watching(p)


def progress(idea, bars):
    """Advance in bar order. An ambiguous stop/target bar invalidates first."""
    if not bars or finished(idea):
        return {}
    sign = 1 if idea["side"] == "Long" else -1
    squeeze = [dict(z) for z in idea.get("squeeze", [])]
    targets = idea["targets"]
    marks = [dict(m) for m in idea.get("marks", [{} for _ in targets])]
    reached = list(idea.get("reached", [False]*len(targets)))
    state = idea.get("state","Body held")
    confirmed = idea.get("confirmed")
    trigger = next((t["price"] for t in targets if t["id"]==2), None)
    checked = idea.get("checked",0)
    for bar in sorted(bars,key=lambda b:b.get("time",0)):
        at = bar.get("time",0) + 300000
        if at <= checked:
            continue
        checked = at
        bad, good = (bar["low"],bar["high"]) if sign>0 else (bar["high"],bar["low"])
        if sign*(bad-idea["extreme"]) < 0:
            if state != "Completed":
                state = "Invalidated"
            for z in squeeze:
                if not z.get("crossed"):
                    z["expired"] = at
            break
        for z in squeeze:
            if z.get("crossed") or z.get("expired"):
                continue
            if bar["high"] >= z["bottom"] and bar["low"] <= z["top"]:
                z.setdefault("entered",at)
            if bar["high"] > z["top"]:
                z["crossed"] = at
                z["reaction"] = ("Closed above" if bar["close"]>z["top"] else
                                 "Rejected below" if bar["close"]<z["top"] else "Closed at high level")
        if state=="Completed":
            if all(z.get("crossed") for z in squeeze):
                break
            continue
        if sign*(bad-idea["swing"]) < 0:
            state = "Swing breached"
        elif sign*(bad-idea["entry"]) < 0 and state != "Swing breached":
            state = "Body breached"
        close = bar.get("close")
        if close is not None and trigger and sign*(close-trigger)>0 and state=="Body held":
            confirmed = confirmed or at
        for i,t in enumerate(targets):
            delta = sign*(good-t["price"])
            if delta < 0:
                continue
            marks[i].setdefault("tap",at)
            if delta > 0:
                marks[i].setdefault("sweep",at)
            if close is not None and sign*(close-t["price"])<0:
                marks[i].setdefault("rejection",at)
            if delta>0 or not t.get("strict"):
                reached[i] = True
        if targets and all(reached):
            state = "Completed"
            if all(z.get("crossed") for z in squeeze):
                break
    return dict(state=state, squeeze=squeeze, confirmed=confirmed, reached=reached, marks=marks, checked=checked)


def tape_event(symbol, snapshot):
    """Share observed SIP warnings across workers. Never block chart delivery on errors."""
    try:
        path = Path(__file__).resolve().parents[1]/"data"/"app_state"/"daily_tape.sqlite3"
        with closing(sqlite3.connect(path, timeout=.2)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS signals(symbol TEXT, at INTEGER, warning TEXT, PRIMARY KEY(symbol,at))")
            db.execute("INSERT OR IGNORE INTO signals VALUES(?,?,?)",
                       (symbol,snapshot["end"],snapshot["warning"]))
    except Exception:
        LOG.exception("Could not record daily tape evidence")


def evidence(directory, plans, now):
    start = now.replace(hour=4, minute=0, second=0, microsecond=0)
    if now <= start or not plans:
        return
    lower = start.timestamp()
    upper = min(now.timestamp(),lower+16*3600)
    volume, tape = {}, {}
    for file, query, out in [
        ("scanner_story.sqlite3","SELECT symbol,observed,text FROM events WHERE key LIKE 'expansion:%' AND observed BETWEEN ? AND ? ORDER BY observed",volume),
        ("daily_tape.sqlite3","SELECT symbol,at,warning FROM signals WHERE at BETWEEN ? AND ? ORDER BY at",tape)
    ]:
        path = directory/file
        if path.exists():
            try:
                with closing(sqlite3.connect(path,timeout=.5)) as db:
                    for symbol,stamp,value in db.execute(query,(lower,upper)):
                        out.setdefault(symbol,(stamp,value))
            except sqlite3.Error:
                LOG.exception("Participation evidence unavailable")
    for p in plans.values():
        s = p["symbol"]
        if p["day"] >= start.date().isoformat():
            continue
        for source, observations in (("volume",volume),("tape",tape)):
            if s not in observations:
                continue
            stamp,value = observations[s]
            if finished(p) and stamp*1000 > p["checked"]:
                continue
            if source=="tape":
                value="BUYERS+" if value=="strong" else "BUYERS"
            p[source]=dict(at=int(stamp*1000),text=value)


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
    if data.get("model") != 2:
        if symbol:
            return None
        checkpoints = sorted((directory/"daily_reversal_history").glob("*-v2-squeeze.json"))
        partial = read(checkpoints[-1]) if checkpoints else {}
        return dict(model=2, scanning=True, scanned=len(partial.get("done",[])),
                    count=0, rows=[])
    plans = list(data["plans"].values())
    hits = {r["symbol"]:len(r.get("scanners",[])) for r in queue}
    def key(p):
        fresh = sum(0 <= time.time()-p.get(k,{}).get("at",0)/1000 < 3600 for k in ("volume","tape"))
        return (finished(p), p.get("state") in ("Swing breached","Body breached"),
                not p.get("confirmed"), not watching(p), -hits.get(p["symbol"],0),
                -fresh if p["side"]=="Long" else 0, -p["observed"], p["symbol"])
    if symbol:
        matches = sorted((p for p in plans if p["symbol"]==symbol),key=key)
        return dict(matches[0], other=matches[1:]) if matches else None
    active = {}
    for p in sorted(plans,key=key):
        if not finished(p):
            active.setdefault(p["symbol"],p)
    return dict(model=2,day=data["day"],count=len(active),scanned=data["scanned"],
                rows=list(active.values())[:10])


async def advance(directory, market, data, now):
    plans = data["plans"]
    until = int((now.timestamp()-10)//300)*300
    symbols = {}
    for p in plans.values():
        if finished(p):
            continue
        start = datetime.fromisoformat(p["day"]).replace(tzinfo=ET,hour=20)
        cursor = max(int(start.timestamp()), p.get("checked",0)//1000, data.get("cursor",0)-600)
        if cursor < until and until > data.get("cursor",0):
            symbols.setdefault(p["symbol"],[]).append((p,cursor))
    if symbols:
        first = min(c for group in symbols.values() for _,c in group)
        for a in range(first,until,86400):
            stop = min(until,a+86400)
            names = [s for s,g in symbols.items() if any(c<stop for _,c in g)]
            if not names:
                continue
            bars = await market.get_bulk_bars(names,timeframe="5Min",feed=market.feed,
                start=datetime.fromtimestamp(a,ET),end=datetime.fromtimestamp(stop-.001,ET),
                chunk_size=100,concurrency=2)
            for s in names:
                rows = [b for b in bars.get(s,[]) if 4<=local(b).hour<20 and
                        b["time"]+300000<=stop*1000]
                for p,c in symbols[s]:
                    p.update(progress(p,[b for b in rows if b["time"]>=c*1000]))
        data["cursor"] = until
    await asyncio.to_thread(evidence,directory,plans,now)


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
    if data.get("model") != 2:
        data = dict(plans={})
    if data.get("day") != day or not data.get("squeezeEnabled"):
        if data.get("day"):
            await advance(directory,market,data,now)
            await asyncio.to_thread(write,directory/"daily_reversal_history"/(data["day"]+"-resolved.json"),data)
        symbols = sorted({r["symbol"].upper() for r in await market.get_ticker_universe(limit=20000)
                          if r.get("symbol")})
        if not symbols:
            raise RuntimeError("Empty daily universe")
        archive = directory / "daily_reversal_history"
        archive.mkdir(exist_ok=True)
        checkpoint = archive / (day+"-v2-squeeze.json")
        batch = read(checkpoint)
        averages = batch.get("averages", {})
        ideas = batch.get("ideas", {})
        done = set(batch.get("done", []))
        pending = [s for s in symbols if s not in done]
        for offset in range(0,len(pending),200):
            names = pending[offset:offset+200]
            hourly = await fetch(market, names, end-timedelta(days=120), end)
            results = await asyncio.to_thread(evaluate, market, hourly, end, averages)
            for symbol, idea in results.items():
                ideas[symbol] = dict(idea, observed=int(time.time()*1000))
            done.update(names)
            await asyncio.to_thread(write, checkpoint, dict(day=day, ideas=ideas, done=sorted(done),averages=averages))
            await asyncio.sleep(.25)
        plans = {k:p for k,p in data["plans"].items() if not finished(p) or p.get("day")==day}
        for s,idea in ideas.items():
            key = day+":"+s
            if key in plans:
                # Preserve the frozen plan on a same-session upgrade. Replay only
                # when adding a watch, so an earlier crossing cannot be missed.
                prior = plans[key]
                if not idea.get("squeeze") or prior["side"] != "Long":
                    continue
                plans[key] = {k:v for k,v in prior.items() if k not in
                              ("checked","confirmed","marks","reached","state")}
                plans[key]["squeeze"] = idea["squeeze"]
            else:
                plans[key] = dict(idea,symbol=s)
        for plan in plans.values():
            plan["current50"] = averages.get(plan["symbol"])
        data = dict(model=2,squeezeEnabled=True,day=day,plans=plans,scanned=len(done),cursor=int(end.timestamp()))
        LOG.info("Daily reversal %s · %s ideas / %s symbols", day, len(ideas), len(done))
    await advance(directory,market,data,now)
    await asyncio.to_thread(write, path, data)


async def loop(directory, provider):
    while True:
        try:
            await refresh(directory, provider(), datetime.now(ET))
        except Exception:
            LOG.exception("Daily reversal scan unavailable")
        await asyncio.sleep(60 if 4 <= datetime.now(ET).hour < 20 else 300)
