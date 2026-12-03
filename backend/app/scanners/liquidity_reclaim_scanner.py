from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

from app.scanners.base import ScannerBase
from app.scanners.scanner_engine import ScannerEngine
from app.services.market_data_provider import MarketDataProvider
from app.services.scanner_cache_service import get_scanner_recent_1m_bars
from app.services.scanner_snapshot_store import ScannerSnapshotStore


def number(value: Any, default: float = 0.0) -> float:
    try:
        return float(value) if value is not None else default
    except (TypeError, ValueError):
        return default


def normalize_bar(raw: Dict[str, Any]) -> Dict[str, float]:
    return {
        "time": number(raw.get("time", raw.get("t"))),
        "open": number(raw.get("open", raw.get("o"))),
        "high": number(raw.get("high", raw.get("h"))),
        "low": number(raw.get("low", raw.get("l"))),
        "close": number(raw.get("close", raw.get("c"))),
        "volume": number(raw.get("volume", raw.get("v"))),
    }


def atr_at(bars: List[Dict[str, float]], end: int, length: int = 14) -> float:
    start = max(1, end - length + 1)
    values: List[float] = []
    for index in range(start, end + 1):
        bar = bars[index]
        previous_close = bars[index - 1]["close"]
        values.append(
            max(
                bar["high"] - bar["low"],
                abs(bar["high"] - previous_close),
                abs(bar["low"] - previous_close),
            )
        )
    return sum(values) / len(values) if values else 0.0


def normalize_completed_sweep_bars(raw, as_of, bar_seconds=60):
    from math import isfinite
    unique = {}
    for item in raw or []:
        bar = normalize_bar(item)
        if not all(isfinite(value) for value in bar.values()):
            continue
        stamp = int(bar["time"] / 1000 if bar["time"] >= 100000000000 else bar["time"])
        if stamp <= 0 or stamp % bar_seconds or stamp + bar_seconds > as_of or bar["volume"] <= 0:
            continue
        if min(bar["open"], bar["high"], bar["low"], bar["close"]) <= 0 or bar["high"] < max(bar["open"], bar["close"], bar["low"]) or bar["low"] > min(bar["open"], bar["close"]):
            continue
        bar["time"] = stamp
        unique[stamp] = bar
    return [unique[t] for t in sorted(unique)]


def aggregate_sweep_bars(bars, bar_seconds, as_of):
    if bar_seconds not in (60, 300, 900):
        raise ValueError("Unsupported sweep timeframe")
    groups = {}
    for bar in sorted(bars, key=lambda b: b["time"]):
        stamp = int(bar["time"]) // bar_seconds * bar_seconds
        if stamp + bar_seconds > as_of:
            continue
        if stamp not in groups:
            groups[stamp] = dict(bar, time=stamp)
        else:
            g = groups[stamp]
            g["high"] = max(g["high"], bar["high"])
            g["low"] = min(g["low"], bar["low"])
            g["close"] = bar["close"]
            g["volume"] += bar["volume"]
    return [groups[t] for t in sorted(groups)]


def build_session_sweep_levels(bars, bar_seconds, as_of):
    from datetime import datetime
    from zoneinfo import ZoneInfo
    et = ZoneInfo("America/New_York")
    configs = [("PM", 240, 570, "PMH", "PML", "PMO"), ("RTH", 570, 960, "RTH H", "RTH L", "RTH O"), ("AH", 960, 1200, "AH H", "AH L", "AHO"), ("6/7", 360, 480, "6/7 H", "6/7 L", None)]
    groups, levels = {}, []
    def make(key, label, price, available, side=None, expires=None):
        level = dict(id=key, label=label, price=price, availableAt=available, side=side, source="session-high-low" if side else "session-open")
        if expires is not None:
            level["expiresAt"] = expires
        return level
    for bar in sorted(bars, key=lambda b: b["time"]):
        stamp = int(bar["time"])
        if stamp + bar_seconds > as_of or bar["volume"] <= 0:
            continue
        dt = datetime.fromtimestamp(stamp, et)
        minute = dt.hour * 60 + dt.minute
        for key, start, end, high_label, low_label, open_label in configs:
            if minute < start or minute + bar_seconds / 60 > end or (minute - start) * 60 % bar_seconds:
                continue
            group_id = f"{dt.date()}:{key}"
            if group_id not in groups:
                groups[group_id] = dict(first=minute, last=minute, start=start, end=end, end_time=stamp+(end-minute)*60, high=bar["high"], low=bar["low"], high_label=high_label, low_label=low_label, developing_high=None, developing_low=None)
                if open_label and minute == start:
                    levels.append(make(group_id+":open", open_label, bar["open"], stamp+bar_seconds))
            g = groups[group_id]
            g["last"] = minute
            g["high"] = max(g["high"], bar["high"])
            g["low"] = min(g["low"], bar["low"])
            if key == "PM":
                for field, label, price, side in [("developing_high", high_label, bar["high"], "buy-side"), ("developing_low", low_label, bar["low"], "sell-side")]:
                    previous = g[field]
                    changed = previous is None or (price > previous["price"] if side == "buy-side" else price < previous["price"])
                    if changed:
                        if previous is not None:
                            previous["expiresAt"] = stamp+bar_seconds
                        level = make(f"developing-{group_id}:{field}:{stamp}", label, price, stamp+bar_seconds, side, g["end_time"])
                        g[field] = level
                        levels.append(level)
    for group_id, g in groups.items():
        if g["first"] != g["start"] or g["last"]+bar_seconds/60 != g["end"] or g["end_time"] > as_of:
            continue
        levels.append(make(group_id+":high", g["high_label"], g["high"], g["end_time"], "buy-side"))
        levels.append(make(group_id+":low", g["low_label"], g["low"], g["end_time"], "sell-side"))
    return sorted((v for v in levels if v.get("expiresAt", float("inf")) > v["availableAt"]), key=lambda v: v["availableAt"])


def external_sweep_atr(bars, end, length=14):
    if not bars or end < 0:
        return 0.0
    end = min(end, len(bars)-1)
    values = []
    for i in range(max(0, end-length+1), end+1):
        b = bars[i]
        prev = bars[i-1]["close"] if i else b["close"]
        values.append(max(b["high"]-b["low"], abs(b["high"]-prev), abs(b["low"]-prev)))
    return sum(values)/len(values) if values else 0.0


def aggregate_higher_sweep_history(hourly, timeframe, as_of):
    from datetime import datetime
    from zoneinfo import ZoneInfo
    et = ZoneInfo("America/New_York")
    durations = {"4h":14400, "1d":57600, "1w":403200}
    if timeframe not in durations:
        raise ValueError("Unsupported higher timeframe")
    bars = sorted((b for b in hourly if b["volume"] > 0 and b["time"]+3600 <= as_of), key=lambda b:b["time"])
    if not bars:
        return []
    covered_through = bars[-1]["time"]+3600
    groups = {}
    for b in bars:
        stamp = int(b["time"])
        dt = datetime.fromtimestamp(stamp, et)
        if dt.weekday() >= 5 or not 4 <= dt.hour < 20 or dt.minute or dt.second:
            continue
        day_start = stamp-(dt.hour-4)*3600
        start = stamp-(dt.hour%4)*3600 if timeframe == "4h" else day_start if timeframe == "1d" else day_start-dt.weekday()*86400
        end = start+durations[timeframe]
        if end > as_of or end > covered_through or stamp+3600 > end:
            continue
        if start not in groups:
            groups[start] = dict(bar=dict(b,time=start), closedAt=end)
        else:
            g = groups[start]["bar"]
            g["high"] = max(g["high"],b["high"])
            g["low"] = min(g["low"],b["low"])
            g["close"] = b["close"]
            g["volume"] += b["volume"]
    return [groups[t] for t in sorted(groups)][1:]


def build_period_sweep_levels(hourly, as_of):
    levels = []
    for timeframe, high_label, low_label, source in [("1d","PDH","PDL","previous-day"),("1w","PWH","PWL","previous-week")]:
        for item in aggregate_higher_sweep_history(hourly,timeframe,as_of):
            b = item["bar"]
            key = timeframe+":"+str(b["time"])
            levels.append(dict(id=key+":period-high",label=high_label,price=b["high"],availableAt=item["closedAt"],side="buy-side",source=source))
            levels.append(dict(id=key+":period-low",label=low_label,price=b["low"],availableAt=item["closedAt"],side="sell-side",source=source))
    return sorted(levels,key=lambda v:v["availableAt"])


async def build_canonical_sweep_levels_batch(histories, as_of, scan_frames=None):
    import asyncio
    import json
    from pathlib import Path
    if not histories:
        return {}
    root = Path(__file__).resolve().parents[3]
    javascript = """
const fs=require("fs");
const path=require("path");
const Module=require("module");
const root=process.argv[1];
const esbuild=require(path.join(root,"frontend","node_modules","esbuild"));
const entry=path.join(root,"frontend","src","components","chart","analysis","LiquiditySweepEngine.ts");
const built=esbuild.buildSync({entryPoints:[entry],bundle:true,platform:"node",format:"cjs",target:"node18",write:false,logLevel:"silent"});
const mod=new Module(entry,module);
mod.filename=entry;
mod._compile(built.outputFiles[0].text,entry);
const engine=mod.exports;
const input=JSON.parse(fs.readFileSync(0,"utf8"));
const output=Object.fromEntries(Object.entries(input.histories).map(([symbol,frames])=>[symbol,Object.entries(frames).flatMap(([tf,bars])=>engine.buildHigherTimeframeLiquidityLevels(bars,tf,input.asOf).filter(level=>level.source==="htf-swing"))]));
for(const [symbol,frames] of Object.entries(input.scanFrames||{})){
  const target=output[symbol]||(output[symbol]=[]);
  for(const [tf,bars] of Object.entries(frames)){
    const clean=bars.filter((b,i)=>i===bars.length-1||b.volume>0);
    for(const level of engine.buildScannerMajorStructureLiquidityLevels(clean)){
      if(level.availableAt<=input.asOf) target.push({...level,id:tf+":"+level.id,timeframe:tf,structureLayer:"major"});
    }
  }
}
process.stdout.write(JSON.stringify(output));
"""
    payload = json.dumps(dict(histories=histories,asOf=as_of,scanFrames=scan_frames or {}),allow_nan=False).encode("utf-8")
    process = await asyncio.create_subprocess_exec("node","-e",javascript,str(root),stdin=asyncio.subprocess.PIPE,stdout=asyncio.subprocess.PIPE,stderr=asyncio.subprocess.PIPE,cwd=str(root))
    try:
        stdout, stderr = await asyncio.wait_for(process.communicate(payload),timeout=45)
    except (asyncio.TimeoutError, asyncio.CancelledError):
        if process.returncode is None:
            process.kill()
            await process.wait()
        raise
    if process.returncode != 0:
        raise RuntimeError("Canonical liquidity engine failed: "+stderr.decode("utf-8",errors="replace")[-2000:])
    return json.loads(stdout)


def prepare_unified_sweep_context(raw_minutes, raw_fifteen, raw_hourly, as_of):
    minutes = normalize_completed_sweep_bars(raw_minutes,as_of,60)
    fifteen = normalize_completed_sweep_bars(raw_fifteen,as_of,900)
    def closed_history(raw,seconds):
        rows = normalize_completed_sweep_bars(raw,float("inf"),seconds)[:-1]
        return [b for b in rows if b["time"]+seconds<=as_of]
    context_fifteen = closed_history(raw_fifteen,900)
    hourly = closed_history(raw_hourly,3600)
    histories = {"15m":[dict(bar=b,closedAt=b["time"]+900) for b in context_fifteen],"1h":[dict(bar=b,closedAt=b["time"]+3600) for b in hourly]}
    for tf in ("4h","1d","1w"):
        histories[tf] = aggregate_higher_sweep_history(hourly,tf,as_of)
    five = aggregate_sweep_bars(minutes,300,as_of)
    recent_fifteen = aggregate_sweep_bars(minutes,900,as_of)
    if minutes:
        five = [b for b in five if b["time"]>=minutes[0]["time"]]
        recent_fifteen = [b for b in recent_fifteen if b["time"]>=minutes[0]["time"]]
    merged = {b["time"]:b for b in fifteen}
    merged.update({b["time"]:b for b in recent_fifteen})
    frames = {"1m":minutes,"5m":five,"15m":[merged[t] for t in sorted(merged)]}
    historical_sessions = [v for v in build_session_sweep_levels(context_fifteen,900,as_of) if not v["id"].startswith("developing-")]
    period_levels = build_period_sweep_levels(hourly,as_of)
    levels = {}
    for tf,seconds in (("1m",60),("5m",300),("15m",900)):
        combined = {v["id"]:v for v in historical_sessions+period_levels}
        combined.update({v["id"]:v for v in build_session_sweep_levels(frames[tf],seconds,as_of)})
        levels[tf] = sorted(combined.values(),key=lambda v:v["availableAt"])
    return dict(frames=frames,histories=histories,levels=levels)


async def load_unified_sweep_context(market,symbol,as_of,hours_back=96):
    raw_minutes = await get_scanner_recent_1m_bars(market,symbol,hours_back=max(96,min(168,int(hours_back))))
    raw_fifteen = await market.get_bars(symbol,"15m",session="extended",lookback="10d",limit=1200)
    raw_hourly = await market.get_bars(symbol,"1h",session="extended",lookback="60d",limit=1200)
    return prepare_unified_sweep_context(raw_minutes,raw_fifteen,raw_hourly,as_of)


def analyze_external_sweep_events(bars, levels):
    """Analyze completed positive-volume bars and qualified levels using epoch seconds."""
    from math import isfinite
    if not bars:
        return []
    levels = sorted((level for level in levels if isfinite(level["price"]) and level["price"] > 0 and bars[0]["time"] <= level["availableAt"]), key=lambda level: (level["availableAt"], level["id"]))
    active, records, seen = [], [], set()
    cursor = 0
    for t, bar in enumerate(bars):
        atr = external_sweep_atr(bars, t - 1) if t else 0.0
        while cursor < len(levels) and levels[cursor]["availableAt"] <= bar["time"]:
            level = levels[cursor]
            cursor += 1
            if level["id"] in seen:
                continue
            seen.add(level["id"])
            r = dict(level=level, side=level.get("side"), status="untouched", tolerance=max(.0001, level["price"] * .00035, atr * .07), breach=None, reclaim=None, confirmation=None, acceptance=0)
            records.append(r)
            active.append(r)
        for r in active[:]:
            level, tol = r["level"], r["tolerance"]
            price = level["price"]
            if r["status"] == "untouched" and level.get("expiresAt") is not None and bar["time"] >= level["expiresAt"]:
                active.remove(r)
                continue
            side = r["side"]
            if not side:
                if not t or bars[t-1]["time"] < level["availableAt"]:
                    continue
                previous = bars[t-1]["close"]
                side = "sell-side" if previous > price + tol else "buy-side" if previous < price - tol else None
                if not side:
                    continue
            sign = 1 if side == "buy-side" else -1
            penetration = bar["high"] - price if sign == 1 else price - bar["low"]
            distance = sign * (bar["close"] - price)
            if r["status"] == "untouched":
                if penetration <= tol:
                    continue
                r.update(status="taken", side=side, breach=t)
            r["acceptance"] = r["acceptance"] + 1 if distance > tol else 0
            if r["acceptance"] >= 2:
                r.update(status="broken", confirmation=t)
                active.remove(r)
                continue
            if r["reclaim"] is not None and t == r["reclaim"] + 1:
                if distance <= 0:
                    r.update(status="swept", confirmation=t)
                    active.remove(r)
                    continue
                r["reclaim"] = None
            if distance < -tol * .25 and r["reclaim"] is None and t - r["breach"] <= 2:
                r["reclaim"] = t
            if t - r["breach"] >= 3:
                active.remove(r)
    groups = {}
    for r in records:
        confirmed = r["status"] == "swept"
        pending = r["status"] == "taken" and r["reclaim"] == len(bars) - 1
        if not confirmed and not pending:
            continue
        timestamp = int(bars[r["breach"]]["time"])
        key = (r["side"], timestamp)
        event = groups.setdefault(key, dict(event_id=f"{key[0]}:{timestamp}", sweep_time=timestamp, direction="bullish" if key[0] == "sell-side" else "bearish", signal="pLS", swept_levels=[], potential_levels=[], level_details=[], confirmation_time=None))
        label = r["level"]["label"]
        labels = event["swept_levels"] if confirmed else event["potential_levels"]
        if label not in labels:
            labels.append(label)
        event["level_details"].append(dict(id=r["level"]["id"], label=label, price=r["level"]["price"], source=r["level"].get("source"), status="LS" if confirmed else "pLS"))
        if confirmed:
            event["signal"] = "LS"
            event["confirmation_time"] = max(event["confirmation_time"] or 0, int(bars[r["confirmation"]]["time"]))
    return sorted(groups.values(), key=lambda event: event["sweep_time"], reverse=True)


def pivot_lows(bars: List[Dict[str, float]], start: int, end: int) -> List[Tuple[int, float]]:
    pivots: List[Tuple[int, float]] = []
    for index in range(max(2, start), min(end, len(bars) - 2)):
        low = bars[index]["low"]
        if low <= bars[index - 1]["low"] and low < bars[index + 1]["low"]:
            pivots.append((index, low))
    return pivots


def pivot_highs(bars: List[Dict[str, float]], start: int, end: int) -> List[Tuple[int, float]]:
    pivots: List[Tuple[int, float]] = []
    for index in range(max(2, start), min(end, len(bars) - 2)):
        high = bars[index]["high"]
        if high >= bars[index - 1]["high"] and high > bars[index + 1]["high"]:
            pivots.append((index, high))
    return pivots


def clustered_level(
    pivots: List[Tuple[int, float]],
    tolerance: float,
    minimum_touches: int,
) -> Optional[Tuple[float, List[int]]]:
    best: Optional[Tuple[float, List[int]]] = None
    for seed_index, seed_price in pivots:
        matches = [
            (index, price)
            for index, price in pivots
            if index >= seed_index and abs(price - seed_price) <= tolerance
        ]
        separated: List[Tuple[int, float]] = []
        for match in matches:
            if not separated or match[0] - separated[-1][0] >= 2:
                separated.append(match)
        if len(separated) < minimum_touches:
            continue
        level = sum(price for _, price in separated) / len(separated)
        candidate = (level, [index for index, _ in separated])
        if best is None or len(candidate[1]) > len(best[1]) or candidate[1][-1] > best[1][-1]:
            best = candidate
    return best


def bullish_setup(
    bars: List[Dict[str, float]],
    sweep_index: int,
    lookback: int,
    minimum_touches: int,
) -> Optional[Dict[str, Any]]:
    atr = atr_at(bars, sweep_index)
    price = bars[sweep_index]["close"]
    tolerance = max(price * 0.0008, atr * 0.15, 0.0001)
    penetration = max(atr * 0.06, tolerance * 0.5)
    level_data = clustered_level(
        pivot_lows(bars, max(0, sweep_index - lookback), sweep_index),
        tolerance,
        minimum_touches,
    )
    if not level_data:
        return None
    support, touch_indices = level_data
    sweep = bars[sweep_index]
    if sweep["low"] > support - penetration:
        return None

    body_low = min(sweep["open"], sweep["close"])
    body_high = max(sweep["open"], sweep["close"])
    if sweep["close"] >= support:
        stage = "RECLAIMED"
        reclaim_index = sweep_index
    else:
        if sweep_index + 1 >= len(bars):
            stage = "SWEEPING"
            reclaim_index = -1
        else:
            reclaim = bars[sweep_index + 1]
            if reclaim["close"] <= max(support, body_high):
                return None
            stage = "RECLAIMED"
            reclaim_index = sweep_index + 1

    last_index = len(bars) - 1
    if reclaim_index >= 0 and reclaim_index < last_index:
        hold = bars[reclaim_index + 1]
        if min(hold["open"], hold["close"]) < body_low and hold["close"] < support:
            return None
        if hold["close"] >= support and min(hold["open"], hold["close"]) >= body_low:
            stage = "CONFIRMED"

    consolidation_high = max(bar["high"] for bar in bars[touch_indices[0]:sweep_index + 1])
    confirmation_start = max(reclaim_index + 1, sweep_index + 1)
    if confirmation_start <= last_index and any(
        bar["close"] > consolidation_high for bar in bars[confirmation_start:last_index + 1]
    ):
        stage = "TRIGGERED"

    return {
        "direction": "bullish",
        "stage": stage,
        "level": support,
        "touches": len(touch_indices),
        "sweep_index": sweep_index,
        "sweep_low": sweep["low"],
        "sweep_body_low": body_low,
        "trigger_level": consolidation_high,
        "atr": atr,
    }


def bearish_setup(
    bars: List[Dict[str, float]],
    sweep_index: int,
    lookback: int,
    minimum_touches: int,
) -> Optional[Dict[str, Any]]:
    mirrored = [
        {**bar, "open": -bar["open"], "high": -bar["low"], "low": -bar["high"], "close": -bar["close"]}
        for bar in bars
    ]
    setup = bullish_setup(mirrored, sweep_index, lookback, minimum_touches)
    if not setup:
        return None
    return {
        **setup,
        "direction": "bearish",
        "level": -setup["level"],
        "sweep_low": -setup["sweep_low"],
        "sweep_body_low": -setup["sweep_body_low"],
        "trigger_level": -setup["trigger_level"],
    }



def is_major_scanner_liquidity(level):
    label = str(level.get("label", "")).strip().upper()
    if label in {"PDH", "PDL", "PMH", "PML", "TH", "TL"}:
        return True
    return (
        level.get("source") == "chart-pivot"
        and level.get("structureLayer") == "major"
        and label in {"MH","ML","MHH","MHL","MLH","MLL","H","L","HH","HL","LH","LL"}
    )


def major_scanner_sweep_events(bars, levels):
    if not bars:
        return []

    levels = [
        level for level in levels
        if is_major_scanner_liquidity(level)
        and level["price"] > 0
        and bars[0]["time"] <= level["availableAt"]
    ]

    groups = {
        (event["direction"], event["sweep_time"]): event
        for event in analyze_external_sweep_events(bars, levels)
    }

    reported_ids = {
        detail["id"]
        for event in groups.values()
        for detail in event["level_details"]
    }

    for level in levels:
        if level["id"] in reported_ids:
            continue
        price = level["price"]
        side = level.get("side")

        if side not in {"buy-side", "sell-side"}:
            continue

        tolerance = max(1e-9, price * 1e-9)

        for bar in bars:
            timestamp = int(bar["time"])

            if timestamp < level["availableAt"]:
                continue
            if level.get("expiresAt") is not None and timestamp >= level["expiresAt"]:
                break
            if bar.get("volume", 1) <= 0:
                continue

            penetration = (
                bar["high"] - price if side == "buy-side"
                else price - bar["low"]
            )

            if penetration <= tolerance:
                continue

            direction = "bearish" if side == "buy-side" else "bullish"
            key = (direction, timestamp)

            event = groups.setdefault(key, dict(
                event_id=f"{side}:{timestamp}",
                sweep_time=timestamp,
                direction=direction,
                signal="pLS",
                swept_levels=[],
                potential_levels=[],
                level_details=[],
                confirmation_time=None
            ))

            label = level["label"]

            if label not in event["swept_levels"] and label not in event["potential_levels"]:
                event["potential_levels"].append(label)

            if not any(d["id"] == level["id"] for d in event["level_details"]):
                event["level_details"].append(dict(
                    id=level["id"],
                    label=label,
                    price=price,
                    source=level.get("source"),
                    status="pLS"
                ))

            reported_ids.add(level["id"])
            break

    for event in groups.values():
        event["liquidity_taken"] = True
        event["reversal_confirmed"] = event["signal"] == "LS"

    return sorted(groups.values(), key=lambda e:e["sweep_time"], reverse=True)


def unified_sweep_rows(symbol, snapshot, context, canonical_levels, as_of,
                       recent_minutes=30, include_potential=True):
    rows = []
    seconds_by_frame = {"1m": 60, "5m": 300, "15m": 900}
    cutoff = as_of - recent_minutes * 60

    for tf, seconds in seconds_by_frame.items():
        bars = context["frames"].get(tf, [])
        if not bars:
            continue

        levels = {v["id"]: v for v in canonical_levels if v.get("source") not in {"protected-origin","chart-pivot"} or v.get("timeframe")==tf}
        levels.update({v["id"]: v for v in context["levels"].get(tf, [])})

        levels = {
            key: value for key, value in levels.items()
            if is_major_scanner_liquidity(value)
        }

        for event in major_scanner_sweep_events(bars, list(levels.values())):
            confirmed = event["signal"] == "LS"
            if not confirmed and not include_potential:
                continue

            signal_time = (
                event["confirmation_time"] if confirmed
                else event["sweep_time"]
            ) + seconds

            if not cutoff <= signal_time <= as_of:
                continue

            labels = event["swept_levels"]
            potential = event["potential_levels"]
            direction = event["direction"]
            score = min(100, (80 if confirmed else 50)
                        + min(15, len(labels if confirmed else potential) * 5)
                        + {"1m": 0, "5m": 3, "15m": 5}[tf])

            price = round(context["frames"]["1m"][-1]["close"], 4)
            volume = int(number(snapshot.get("volume", snapshot.get("v"))))

            rows.append({
                **event,
                "symbol": symbol,
                "event_id": f"{symbol}:{tf}:{event['event_id']}",
                "scanner_id": "liquidity_reclaim",
                "scanner_name": "Liquidity Sweep Scanner",
                "source": "liquidity_reclaim",
                "runner_type": f"{direction}_liquidity_sweep",
                "timeframe": tf,
                "setup_stage": event["signal"],
                "signal_time": signal_time,
                "trigger_time": event["sweep_time"],
                "swept_levels_text": ", ".join(
                    labels + [f"{v} (pLS)" for v in potential]
                ),
                "last_price": price,
                "price": price,
                "volume": volume,
                "pm_volume": volume,
                "runner_score": score,
                "score": score,
                "notes": labels + [f"{v} (pLS)" for v in potential],
            })

    return sorted(rows, key=lambda r: (
        r["score"], r["signal_time"]
    ), reverse=True)


class LiquidityReclaimScanner(ScannerBase):
    id = "liquidity_reclaim"
    name = "Liquidity Sweep Reclaim"
    description = "Finds repeated support/resistance, a wick sweep, body reclaim, hold, and breakout trigger."

    async def run(
        self,
        market: MarketDataProvider,
        snapshot_store: ScannerSnapshotStore,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        max_symbols = max(1, int(kwargs.get("max_symbols", 30)))
        min_price = number(kwargs.get("min_price"), 0.5)
        max_price = number(kwargs.get("max_price"), 20.0)
        minimum_touches = max(2, int(kwargs.get("min_touches", 3)))
        lookback = max(15, int(kwargs.get("touch_lookback", 40)))
        hours_back = max(8, int(kwargs.get("hours_back", 48)))
        concurrency = max(1, int(kwargs.get("concurrency", 20)))
        engine = ScannerEngine(concurrency=concurrency)
        universe = await engine.get_universe(market=market, limit=max(1000, max_symbols * 10), min_limit=1000)
        items = list(universe.items())[: max_symbols * 10]

        if str(kwargs.get("unified_preview", False)).lower() in ("true", "1", "yes"):
            from time import time
            as_of = time()
            recent_minutes = max(1, int(kwargs.get("recent_minutes", 30)))
            include_potential = str(kwargs.get("include_potential", True)).lower() not in ("false", "0", "no")
            candidate_limit = max(1, min(100, int(kwargs.get("preview_max_candidates", max_symbols))))
            min_volume = max(0, int(kwargs.get("min_volume", 0)))
            eligible = [
                (symbol, snapshot)
                for symbol, snapshot in universe.items()
                if number(snapshot.get("volume", snapshot.get("v"))) >= min_volume
            ]
            def snapshot_price_eligible(item):
                for key in ('price','last_price','lastPrice','close','c'):
                    price = number(item[1].get(key), 0.0)
                    if price > 0:
                        return price >= min_price and (max_price <= 0 or price <= max_price)
                return True
            price_eligible = [item for item in eligible if snapshot_price_eligible(item)]
            candidates = price_eligible + [item for item in eligible if not snapshot_price_eligible(item)]

            async def preview_worker(item):
                symbol, snapshot = item
                context = await load_unified_sweep_context(
                    market, symbol, as_of, hours_back=hours_back
                )
                bars = context["frames"]["1m"]
                if not bars:
                    return None
                price = bars[-1]["close"]
                if price < min_price or (max_price > 0 and price > max_price):
                    return None
                return dict(symbol=symbol, snapshot=snapshot, context=context)

            contexts = []
            elapsed_ms = 0.0
            checked = 0
            for offset in range(0, len(candidates), candidate_limit):
                batch = candidates[offset:offset + candidate_limit]
                loaded, duration = await engine.scan(items=batch, worker=preview_worker)
                checked += len(batch)
                elapsed_ms += duration
                contexts.extend(loaded)
                if len(contexts) >= candidate_limit:
                    break
            contexts = contexts[:candidate_limit]

            canonical = await build_canonical_sweep_levels_batch(
                {r["symbol"]: r["context"]["histories"] for r in contexts},
                as_of,
                {r["symbol"]: r["context"]["frames"] for r in contexts}
            )

            rows = []
            for r in contexts:
                events = unified_sweep_rows(
                    r["symbol"], r["snapshot"], r["context"],
                    canonical.get(r["symbol"], []), as_of,
                    recent_minutes, include_potential
                )
                if events:
                    rows.append({**events[0], "sweep_events": events})

            rows.sort(key=lambda r: (r["score"], r["signal_time"]), reverse=True)
            rows = rows[:max_symbols]

            return {
                "scanner_id": self.id,
                "scanner_name": "Liquidity Sweep Scanner",
                "workflow": "unified_liquidity_preview",
                "timeframe": "multi",
                "count": len(rows),
                "rows": rows,
                "meta": {
                    "preview": True,
                    "checked": checked,
                    "universe_size": len(universe),
                    "volume_eligible": len(eligible),
                    "min_volume": min_volume,
                    "candidate_limit": candidate_limit,
                    "contexts_loaded": len(contexts),
                    "passed": len(rows),
                    "elapsed_ms": round(elapsed_ms, 1),
                    "recent_minutes": recent_minutes,
                    "include_potential": include_potential,
                    "timeframes": ["1m", "5m", "15m"],
                },
            }


        async def worker(item: Tuple[str, Dict[str, Any]]) -> Optional[Dict[str, Any]]:
            symbol, snapshot = item
            raw = await get_scanner_recent_1m_bars(market, symbol, hours_back=hours_back)
            bars = [normalize_bar(bar) for bar in raw]
            bars = [bar for bar in bars if bar["time"] > 0 and bar["high"] > 0 and bar["low"] > 0]
            if len(bars) < lookback + 5:
                return None
            last_price = bars[-1]["close"]
            if last_price < min_price or (max_price > 0 and last_price > max_price):
                return None

            best: Optional[Dict[str, Any]] = None
            start = max(lookback, len(bars) - 12)
            for index in range(start, len(bars)):
                for detector in (bullish_setup, bearish_setup):
                    setup = detector(bars, index, lookback, minimum_touches)
                    if setup and (best is None or index > best["sweep_index"]):
                        best = setup
            if not best:
                return None

            stage_points = {"SWEEPING": 45, "RECLAIMED": 65, "CONFIRMED": 82, "TRIGGERED": 95}
            score = min(100, stage_points[best["stage"]] + min(5, best["touches"] - minimum_touches) * 2)
            volume = int(number(snapshot.get("volume", snapshot.get("v"))))
            direction = best["direction"]
            notes = [
                f"{best['touches']} level touches",
                f"{direction} sweep",
                best["stage"].lower(),
                "body hold valid",
            ]
            return {
                "symbol": symbol,
                "runner_type": f"{direction}_liquidity_sweep",
                "source": self.id,
                "scanner_id": self.id,
                "scanner_name": self.name,
                "timeframe": "1m",
                "setup_stage": best["stage"],
                "direction": direction,
                "liquidity_level": round(best["level"], 4),
                "support_level": round(best["level"], 4) if direction == "bullish" else None,
                "resistance_level": round(best["level"], 4) if direction == "bearish" else None,
                "touch_count": best["touches"],
                "sweep_price": round(best["sweep_low"], 4),
                "body_invalidation": round(best["sweep_body_low"], 4),
                "trigger_level": round(best["trigger_level"], 4),
                "trigger_time": int(bars[best["sweep_index"]]["time"]),
                "last_price": round(last_price, 4),
                "price": round(last_price, 4),
                "volume": volume,
                "pm_volume": volume,
                "runner_score": score,
                "score": score,
                "notes": notes,
            }

        rows, elapsed_ms = await engine.scan(items=items, worker=worker)
        rows.sort(key=lambda row: (number(row.get("runner_score")), number(row.get("touch_count"))), reverse=True)
        rows = rows[:max_symbols]
        return {
            "scanner_id": self.id,
            "scanner_name": self.name,
            "description": self.description,
            "workflow": "liquidity_reclaim_1m",
            "timeframe": "1m",
            "count": len(rows),
            "rows": rows,
            "meta": {
                "checked": len(items),
                "passed": len(rows),
                "elapsed_ms": round(elapsed_ms, 1),
                "active_filters": {
                    "min_touches": minimum_touches,
                    "touch_lookback": lookback,
                    "hours_back": hours_back,
                },
            },
        }


__all__ = ["LiquidityReclaimScanner"]
