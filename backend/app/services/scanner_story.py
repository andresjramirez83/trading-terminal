"""Rank the watch queue without changing notification or execution eligibility."""
import asyncio
import json
import logging
import sqlite3
import time
from contextlib import closing
from datetime import datetime, timezone

from app.services.csma_alert_gate import MAX_TRADE_AGE, in_range, levels_for

WINDOW = 3600
BURST = 300
LOG = logging.getLogger(__name__)


def connect(directory):
    db = sqlite3.connect(directory / "scanner_story.sqlite3", timeout=2)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS assessments(
            symbol TEXT, tf TEXT, since REAL, observed REAL, payload TEXT, PRIMARY KEY(symbol,tf));
        CREATE TABLE IF NOT EXISTS sources(
            symbol TEXT, scanner TEXT, first REAL, last REAL, PRIMARY KEY(symbol,scanner));
        CREATE TABLE IF NOT EXISTS events(
            symbol TEXT, observed REAL, key TEXT, text TEXT, PRIMARY KEY(symbol,key));
        CREATE INDEX IF NOT EXISTS story_clock ON events(symbol,observed);
    """)
    return db


def event(db, symbol, now, key, text):
    db.execute("INSERT OR IGNORE INTO events VALUES(?,?,?,?)", (symbol, now, key, text))


def scan(directory, scanner, symbols, now):
    with closing(connect(directory)) as db, db:
        for symbol in set(symbols):
            prior = db.execute("SELECT first,last FROM sources WHERE symbol=? AND scanner=?",
                               (symbol, scanner)).fetchone()
            if prior and prior[1] >= now:
                continue
            first = prior[0] if prior and now-prior[1] <= WINDOW else now
            if first == now:
                event(db, symbol, now, f"scan:{scanner}:{now}", scanner.replace("_", " ").title())
            db.execute("INSERT OR REPLACE INTO sources VALUES(?,?,?,?)", (symbol, scanner, first, now))


async def detected(directory, scanner, result, now):
    try:
        symbols = {str(r.get("symbol") or "").strip().upper() for r in result.get("rows") or []
                   if isinstance(r, dict)}
        await asyncio.to_thread(scan, directory, scanner, symbols - {""}, now.timestamp())
        if scanner == "early_volume":
            await asyncio.to_thread(record_expansion, directory, result["rows"], now.timestamp())
    except Exception:
        LOG.exception("Scanner history unavailable for %s", scanner)


def record_expansion(directory, rows, now):
    with closing(connect(directory)) as db, db:
        for row in rows:
            for h in row["signals"]:
                event(db,row["symbol"],now,f"expansion:{h['timeframe']}:{h['closed_at']}",
                      f"{h['timeframe']} · {h['rvol']}× volume · new 20-bar high · close ${h['price']:g}")


def recent(directory, now):
    result = {}
    with closing(connect(directory)) as db:
        for symbol, scanner, first, last in db.execute(
                "SELECT * FROM sources WHERE last BETWEEN ? AND ? ORDER BY first,scanner",
                (now-WINDOW, now)):
            result.setdefault(symbol, []).append((scanner, first, last))
    return result


def rank(hits, trade, pair, now):
    price, stamp = trade or (0, 0)
    count = len(hits)
    if not pair or not 0 <= now-stamp <= MAX_TRADE_AGE or not price > 0:
        tier, label = 6, "Pending"
    elif min(pair) <= price <= max(pair):
        tier, label = 4-min(3, count or 1), "Inside"
    elif in_range(price, *pair):
        tier, label = 4, "Buffer"
    else:
        tier, label = 5, "Outside"
    burst = sum(now-first <= BURST for _, first, _ in hits)
    return dict(tier=tier, band=label, scanners=[s for s, _, _ in hits],
                burst=burst if burst >= 2 else 0, last=max((t for _, _, t in hits), default=0))


def order(row):
    return (row["tier"], -row["burst"], -len(row["scanners"]), -row["last"])


def capture(directory, tf, data, now):
    period = {"1m":60,"5m":300,"15m":900,"1h":3600}[tf]
    with closing(connect(directory)) as db, db:
        for symbol, result in data.items():
            for z in result.get("zones", []):
                age = now-z["confirmed"]/1000
                if 0 <= age <= period+90:
                    event(db, symbol, now, f"{tf}:zone:{z['id']}",
                          f"{tf} demand confirmed ${z['bottom']:g}–${z['top']:g}")
                touch = z.get("touch")
                if touch and 0 <= now-touch/1000-period <= 90:
                    event(db, symbol, now, f"{tf}:test:{z['id']}:{touch}",
                          f"{tf} demand tested ${z['bottom']:g}–${z['top']:g}")
            for kind, field in (("radar","asOf"), ("change","at"), ("idea","asOf")):
                item = result.get(kind)
                if not item or not 0 <= now-item[field]/1000 <= period+90:
                    continue
                if kind == "radar":
                    text = " · ".join(item.get("reasons", []))
                elif kind == "change":
                    text = f"Bullish {item['label']} above ${item['price']:g}"
                else:
                    text = item.get("stage") if item.get("watch") or item.get("resolved") else None
                if text:
                    event(db, symbol, now, f"{tf}:{kind}:{item[field]}", f"{tf} {text}")


def timeline(directory, symbol, now):
    with closing(connect(directory)) as db:
        rows = db.execute("SELECT observed,text FROM events WHERE symbol=? AND observed<=? "
                          "ORDER BY observed DESC,rowid DESC LIMIT 100", (symbol, now))
        return [dict(at=int(t*1000), text=text) for t, text in rows][::-1]


def save(directory, ranks, now):
    previous = read(directory, now)
    with closing(connect(directory)) as db, db:
        for s, row in ranks.items():
            old = previous.get(s, {})
            if row.get("searchSince"):
                event(db,s,row["searchSince"],f"search:{row['searchSince']}",
                      f"CSMA {row['band']} · queued for trade assessment")
            if (row["tier"], row["scanners"]) != (old.get("tier"), old.get("scanners")):
                priority = "Pending" if row["tier"] == 6 else f"P{row['tier']}"
                event(db, s, now, f"rank:{now}",
                      f"{priority} · CSMA {row['band']} · {len(row['scanners'])} scanners")

    path = directory / "scanner_ranks.json"
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(dict(at=now, ranks=ranks), allow_nan=False))
    tmp.replace(path)


def read(directory, now):
    try:
        data = json.loads((directory / "scanner_ranks.json").read_text())
        return data["ranks"] if 0 <= now-data["at"] <= 60 else {}
    except (OSError, KeyError, ValueError, TypeError):
        return {}


class Queue:
    def __init__(self):
        self.trades = {}
        self.ranks = {}
        self.levels = {}
        self.due = {}
        self.pending = {}
        self.quote_due = 0

    def trade(self, symbol, price, ms):
        if ms/1000 >= self.trades.get(symbol, (0,0))[1]:
            self.trades[symbol] = (price, ms/1000)

    def sorted(self, symbols):
        return sorted(symbols, key=lambda s: order(self.ranks[s]) if s in self.ranks else (6,0,0,0))

    def groups(self, symbols):
        front, rest = [], []
        for s in self.sorted(symbols):
            tier = self.ranks.get(s, {}).get("tier", 6)
            (front if tier <= 2 else rest).append(s)
        return [group for group in (front, rest) if group]

    async def refresh(self, directory, market, symbols, background=False):
        now = time.time()
        hits = await asyncio.to_thread(recent, directory, now)
        symbols = set(symbols)
        # Include short-lived and cross-worker hits outside the live phone watchlist.
        if background:
            extra = [s for s in hits if s not in symbols or s not in self.trades]
            if extra and now >= self.quote_due:
                self.quote_due = now + 15
                try:
                    quotes = await asyncio.wait_for(market.get_bulk_latest_trades(extra), 4)
                    for s, quote in quotes.items():
                        self.trade(s, quote["price"], quote["time"])
                except Exception:
                    LOG.exception("Scanner prices unavailable")
            symbols.update(hits)
        for s in set(self.due)-symbols:
            self.due.pop(s)
            self.levels.pop(s, None)
            self.trades.pop(s, None)
        # Bounded background lookups never stall the live trade loop.
        todo = sorted((s for s in symbols if self.due.get(s, 0) <= now),
                      key=lambda s: (s not in hits, -len(hits.get(s, [])), self.due.get(s, 0), s))
        for s in todo:
            if len(self.pending) < 4 and s not in self.pending:
                self.pending[s] = asyncio.create_task(levels_for(market, s, datetime.now(timezone.utc)))
        if self.pending:
            await asyncio.wait(self.pending.values(), timeout=0.25 if background else None)
        for s, task in list(self.pending.items()):
            if task.done():
                del self.pending[s]
                pair = task.result()
                if s in symbols:
                    self.levels[s] = pair
                    self.due[s] = time.time() + (300 if pair else 30)
        now = time.time()
        previous = self.ranks
        self.ranks = {s:rank(hits.get(s, []), self.trades.get(s), self.levels.get(s) if self.due.get(s,0)>now else None, now)
                      for s in sorted(symbols)}
        from app.services.idea_search import qualify
        qualify(self.ranks, previous, now)
        await asyncio.to_thread(save, directory, self.ranks, now)
        return bool(self.pending) or len(todo) > 4

    async def run(self, directory, market, watched):
        try:
            await self._loop(directory, market, watched)
        finally:
            for task in self.pending.values():
                task.cancel()
            await asyncio.gather(*self.pending.values(), return_exceptions=True)
            self.pending.clear()

    async def _loop(self, directory, market, watched):
        while True:
            try:
                busy = await self.refresh(directory, market(), watched(), background=True)
                await asyncio.sleep(1 if busy else 5)
            except Exception:
                LOG.exception("Priority update unavailable")
                await asyncio.sleep(5)
