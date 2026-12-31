"""On-demand SIP replay. Store warning times and levels only, never send live events."""
from __future__ import annotations

import json
import logging
import re
import sqlite3
import time
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from heapq import merge
from pathlib import Path

import httpx
from fastapi import APIRouter, BackgroundTasks, HTTPException

from .alpaca_market_service import AlpacaMarketService
from .tape_warnings import ET, GRACE, NS, STEP, TapeStream, timestamp_ns

router = APIRouter()
DB = Path(__file__).resolve().parents[1] / "data" / "app_state" / "tape_history.sqlite3"
LEASE = 1800
logger = logging.getLogger(__name__)


def _symbol(raw: str) -> str:
    symbol = raw.strip().upper()
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9.-]{0,14}", symbol):
        raise HTTPException(400, "Invalid tape symbol")
    return symbol


def _bounds(day: date | None, now: int):
    local = datetime.fromtimestamp(now, ET)
    if day is None:
        day = (local - timedelta(hours=4)).date()
        while day.weekday() >= 5:
            day -= timedelta(days=1)
    start = int(datetime(day.year, day.month, day.day, 4, tzinfo=ET).timestamp())
    stop = min(start + 16 * 3600, (now - 5) // STEP * STEP)
    if stop <= start or day.weekday() >= 5:
        raise HTTPException(400, "Choose a completed SIP trading session")
    return day.isoformat(), start, stop


def _iso(stamp):
    return datetime.fromtimestamp(stamp, timezone.utc).isoformat().replace("+00:00", "Z")


def _events(client, symbol, kind, start, stop, pace):
    # Each stream keeps at most one page. Never silently publish a truncated day.
    start -= int(kind == "quotes")
    params = dict(start=_iso(start), end=_iso(stop), feed="sip", sort="asc", limit=10000)
    tokens = set()
    last = -1
    while True:
        pace()
        res = client.get(f"/v2/stocks/{symbol}/{kind}", params=params)
        res.raise_for_status()
        page = res.json()
        if page.get("symbol", symbol) != symbol or kind not in page:
            raise ValueError("Unexpected history response")
        for row in page[kind] or []:
            ts = timestamp_ns(row["t"])
            if ts < last:
                raise ValueError("Unsorted history")
            last = ts
            if start * NS <= ts < stop * NS:
                yield ts, dict(row, T=kind[0])
        token = page.get("next_page_token")
        if not token:
            return
        if token in tokens:
            raise ValueError("Repeated history page")
        tokens.add(token)
        params["page_token"] = token


def _replay(trades, quotes, start, stop):
    # Use the live classifier, its deduplication, and the same session resets,
    # 15s boundaries and cooldown. Advance the clock through quiet periods too.
    stream = TapeStream(start - 1)
    marks = []

    def finish():
        result = stream.finish(stream.start + STEP + GRACE)
        if result is None:
            raise ValueError("Incomplete tape interval")
        if result["warning"]:
            marks.append({"end": result["end"], "level": result["warning"]})

    for ts, event in merge(trades, quotes, key=lambda pair: pair[0]):
        if ts >= stop * NS:
            break
        while ts >= (stream.start + STEP) * NS:
            finish()
        stream.push(event)
    while stream.start < stop:
        finish()
    return marks


def _download(symbol, start, stop):
    service = AlpacaMarketService()
    deadline = time.monotonic() + 1500
    last = 0.

    def pace():
        nonlocal last
        if time.monotonic() > deadline:
            raise RuntimeError("Tape replay limit")
        time.sleep(max(0, last + .36 - time.monotonic()))
        last = time.monotonic()

    with httpx.Client(base_url=service.base_url, headers=service.headers, timeout=service.timeout) as client:
        trades = _events(client, symbol, "trades", start, stop, pace)
        quotes = _events(client, symbol, "quotes", start, stop, pace)
        return _replay(trades, quotes, start, stop)


def _open():
    DB.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DB, timeout=3)
    db.execute("""CREATE TABLE IF NOT EXISTS tape_days(
        symbol TEXT, day TEXT, updated INTEGER, state TEXT, through INTEGER DEFAULT 0,
        marks TEXT DEFAULT '[]', PRIMARY KEY(symbol, day))""")
    return db


def _state(db, symbol, now, day=None):
    sql = "SELECT day, updated, state, through, marks FROM tape_days WHERE symbol=?"
    args = (symbol,)
    if day is not None:
        sql += " AND day=?"
        args += (day,)
    rows = db.execute(sql + " ORDER BY day DESC", args).fetchall()
    days = []
    for day, updated, state, through, packed in rows:
        if state == "loading" and updated <= now - LEASE:
            state = "failed"
        days.append(dict(day=day, state=state, through=through, marks=json.loads(packed)))
    return dict(symbol=symbol, days=days)


def _run(symbol, day, start, stop, job):
    # A synchronous FastAPI background task runs in the thread pool. A failed
    # refresh leaves previously verified labels intact, even across workers.
    try:
        packed = json.dumps(_download(symbol, start, stop), separators=(",", ":"))
    except Exception as exc:
        # Never expose API credentials or upstream response bodies.
        logger.warning("Tape replay failed for %s %s: %s", symbol, day, type(exc).__name__)
        packed = None
    with closing(_open()) as db, db:
        db.execute("""UPDATE tape_days SET state=?, updated=?,
            through=CASE WHEN ? IS NULL THEN through ELSE ? END,
            marks=coalesce(?, marks) WHERE symbol=? AND day=? AND updated=? AND state='loading'""",
            ("ready" if packed is not None else "failed", int(time.time()),
             packed, stop, packed, symbol, day, job))


@router.get("/tape-history")
def tape_history(symbol: str, day: date | None = None):
    symbol = _symbol(symbol)
    if not DB.exists():
        return dict(symbol=symbol, days=[])
    with closing(_open()) as db:
        return _state(db, symbol, int(time.time()), day.isoformat() if day else None)


@router.post("/tape-history")
def load_tape_history(symbol: str, background: BackgroundTasks, day: date | None = None):
    symbol = _symbol(symbol)
    now = int(time.time())
    key, start, stop = _bounds(day, now)
    with closing(_open()) as db, db:
        # Serialize requests across Gunicorn workers. A normal page load always
        # reads the cache and never starts an upstream market-data request.
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT state,updated,through FROM tape_days WHERE symbol=? AND day=?",
                         (symbol, key)).fetchone()
        if row and ((row[0] == "ready" and row[2] >= stop) or
                    (row[0] == "loading" and row[1] > now - LEASE) or now - row[1] < 15):
            return _state(db, symbol, now, key)
        if db.execute("SELECT 1 FROM tape_days WHERE state='loading' AND updated>?", (now-LEASE,)).fetchone():
            raise HTTPException(429, "Another tape history is loading")
        db.execute("DELETE FROM tape_days WHERE updated<?", (now - 31 * 86400,))
        db.execute("""INSERT INTO tape_days(symbol,day,updated,state) VALUES(?,?,?,'loading')
                ON CONFLICT(symbol,day) DO UPDATE SET updated=excluded.updated,state='loading'""",
                (symbol, key, now))
        result = _state(db, symbol, now, key)
    background.add_task(_run, symbol, key, start, stop, now)
    return result
