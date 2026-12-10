from __future__ import annotations
import asyncio
import json
import time
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo
from app.scanners.base import ScannerBase
from app.scanners.scanner_engine import ScannerEngine
from app.scanners.liquidity_reclaim_scanner import normalize_completed_sweep_bars, number
from app.services.scanner_cache_service import get_scanner_recent_1m_bars

ET = ZoneInfo("America/New_York")

def session_day(stamp):
    return datetime.fromtimestamp(stamp, ET).date().isoformat()

def in_session(stamp, day):
    dt = datetime.fromtimestamp(stamp, ET)
    return dt.date().isoformat() == day and 4 <= dt.hour < 20

def chart_history(raw, seconds, as_of):
    rows = normalize_completed_sweep_bars(raw, float("inf"), seconds)[:-1]
    return [b for b in rows if b["time"] + seconds <= as_of]

def expansion(bars):
    low = float("inf")
    move = 0.0
    for b in bars:
        low = min(low, b["low"])
        move = max(move, 100 * (b["close"] / low - 1))
    return move

async def detect_ranges_batch(histories, as_of):
    if not histories:
        return {}
    root = Path(__file__).resolve().parents[3]
    javascript = """
const fs=require("fs"),path=require("path"),Module=require("module");
const root=process.argv[1];
const esbuild=require(path.join(root,"frontend","node_modules","esbuild"));
const entry=path.join(root,"frontend","src","components","chart","studies","HistoricalRangeStudy.ts");
const built=esbuild.buildSync({entryPoints:[entry],bundle:true,platform:"node",format:"cjs",target:"node18",write:false,logLevel:"silent"});
const mod=new Module(entry,module);mod.filename=entry;mod._compile(built.outputFiles[0].text,entry);
const input=JSON.parse(fs.readFileSync(0,"utf8"));
const output=Object.fromEntries(Object.entries(input.histories).map(([s,h])=>[s,mod.exports.detectHistoricalRanges(h.hourly,h.fifteen,input.asOf)]));
process.stdout.write(JSON.stringify(output));
"""
    payload = json.dumps(dict(histories=histories, asOf=as_of), allow_nan=False).encode("utf-8")
    process = await asyncio.create_subprocess_exec("node", "-e", javascript, str(root), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, cwd=str(root))
    try:
        stdout, stderr = await asyncio.wait_for(process.communicate(payload), timeout=45)
    except (asyncio.TimeoutError, asyncio.CancelledError):
        if process.returncode is None:
            process.kill()
            await process.wait()
        raise
    if process.returncode != 0:
        raise RuntimeError("Historical Range engine failed: " + stderr.decode(errors="replace")[-2000:])
    return json.loads(stdout)

class HistoricalRangeReboundScanner(ScannerBase):
    id = "historical_range_rebound"
    name = "Historical Range Rebound"
    description = "Monitors historical consolidation breakouts and subsequent POC rebound areas."

    def __init__(self):
        self.lock = asyncio.Lock()
        self.day = None
        self.tracked = {}
        self.cursor = 0

    async def run(self, market, snapshot_store, **kwargs):
        async with self.lock:
            return await self.scan_session(market, **kwargs)

    async def scan_session(self, market, **kwargs):
        as_of = int(time.time())
        day = session_day(as_of)
        if self.day != day:
            self.day = day
            self.tracked.clear()
            self.cursor = 0
        engine = ScannerEngine(concurrency=4)
        universe = await engine.get_universe(market=market, limit=1000, min_limit=1000)
        limit = max(5, min(60, int(kwargs.get("max_symbols") or 25)))
        available = sorted((s for s in universe if s not in self.tracked), key=lambda s: number(universe[s].get("todaysChangePerc")), reverse=True)
        core = available[:max(1, limit // 2)]
        tail = available[len(core):]
        rotating = []
        if tail:
            count = min(len(tail), limit - len(core))
            rotating = [tail[(self.cursor + i) % len(tail)] for i in range(count)]
            self.cursor = (self.cursor + count) % len(tail)
        candidates = list(dict.fromkeys(list(self.tracked) + core + rotating))
        histories = {}
        errors = {}
        sem = asyncio.Semaphore(4)

        async def load(symbol):
            async with sem:
                try:
                    raw = await market.get_bars(symbol, "15m", session="extended", lookback="10d", limit=1200)
                    q = chart_history(raw, 900, as_of)
                    today = [b for b in q if in_session(b["time"], day)]
                    if not today or expansion(today) < 30:
                        return
                    raw_h = await market.get_bars(symbol, "1h", session="extended", lookback="60d", limit=1200)
                    h = chart_history(raw_h, 3600, as_of)
                    if h:
                        histories[symbol] = dict(hourly=h, fifteen=q)
                except Exception as exc:
                    errors[symbol] = str(exc)

        await asyncio.gather(*(load(s) for s in candidates))
        detected = await detect_ranges_batch(histories, as_of)

        async def update(symbol, ranges):
            primary = [z for z in ranges if not z.get("reactivated") and session_day(z["breakTime"]) == day]
            if not primary:
                return
            z = primary[-1]
            q = histories[symbol]["fifteen"]
            today = [b for b in q if in_session(b["time"], day)]
            move = expansion(today)
            async with sem:
                try:
                    raw = await get_scanner_recent_1m_bars(market, symbol, hours_back=24)
                    minutes = normalize_completed_sweep_bars(raw, as_of, 60)
                    minutes = [b for b in minutes if in_session(b["time"], day)]
                except Exception as exc:
                    errors[symbol] = str(exc)
                    minutes = []
            last = minutes[-1] if minutes else today[-1]
            price = last["close"]
            poc = z["poc"]
            sep = 100 * abs(poc - z["midpoint"]) / poc
            distance = 100 * (price / poc - 1)
            cutoff = minutes[-1]["time"] + 60 if minutes else None
            recent = [b for b in minutes if cutoff - 600 <= b["time"] < cutoff] if cutoff else []
            breakout = next((b for b in q if b["time"] + 900 == z["breakTime"]), None)
            ratio = sum(b["volume"] for b in recent) / 10 / (breakout["volume"] / 15) if cutoff and cutoff - 600 >= z["breakTime"] and as_of - cutoff <= 180 and len(recent) == 10 and breakout and breakout["volume"] > 0 else None
            if z.get("brokenTime") is not None:
                stage = "HR BROKEN"
            elif abs(distance) <= 1:
                stage = "NEAR POC"
            elif distance < -1:
                stage = "BELOW POC"
            elif distance <= 5:
                stage = "APPROACHING"
            else:
                stage = "WAITING"
            notes = [stage, f"Expansion {move:.1f}%", f"POC {poc:.4f}", f"Mid {z[chr(109)+chr(105)+chr(100)+chr(112)+chr(111)+chr(105)+chr(110)+chr(116)]:.4f}", f"Confluence {sep:.2f}%", f"POC distance {distance:+.2f}%"]
            notes.append(f"Pullback volume {ratio:.2f}x" if ratio is not None else "Pullback volume unavailable")
            self.tracked[symbol] = dict(symbol=symbol, scanner_id=self.id, scanner_name=self.name, source=self.id, runner_type=self.id, timeframe="15m", setup_stage=stage, price=price, last_price=price, expansion_pct=move, major_runner=move>=50, historical_range=z, historical_ranges=[v for v in ranges if session_day(v["breakTime"]) == day], poc=poc, midpoint=z["midpoint"], range_high=z["high"], range_low=z["low"], lower25=z["lower25"], poc_distance_pct=distance, poc_mid_separation_pct=sep, pullback_volume_ratio=ratio, pullback_sample_bars=len(recent), support_level=poc, trigger_time=z["breakTime"], signal_time=z["breakTime"], volume=int(sum(b["volume"] for b in today)), runner_score=50, score=50, notes=notes, updated_at=as_of, stale=not bool(minutes) or as_of - (last["time"] + 60) > 180)

        for row in self.tracked.values():
            row["stale"] = True
        await asyncio.gather(*(update(s, ranges) for s, ranges in detected.items()))
        rows = sorted(self.tracked.values(), key=lambda r: (r["stale"], abs(r["poc_distance_pct"])))
        return dict(scanner_id=self.id, scanner_name=self.name, description=self.description, workflow=self.id, timeframe="15m", count=len(rows), rows=[dict(r) for r in rows], meta=dict(checked=len(candidates), universe_size=len(universe), histories_loaded=len(histories), passed=len(rows), errors=errors, discovery_limit=limit, monitoring_only=True, session_day=day))
