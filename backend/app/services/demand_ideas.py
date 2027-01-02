"""Share the demand worker's read-only shortlists across API processes."""
import json
import os
import time
from contextlib import closing
from datetime import datetime
import sqlite3
from app.services import scanner_story


def queue_key(row, ranks):
    info = ranks.get(row["symbol"])
    return scanner_story.order(info)[:3] if info else (6, 0, 0)


def publish(directory, tf, data, now, levels=None):
    ranks = scanner_story.read(directory, now)
    rows, resolved = [], []
    for symbol, result in data.items():
        idea = result.get("idea")
        if idea and idea.get("resolved") and idea["tf"] == tf:
            resolved.append(dict(idea, symbol=symbol, observed=int(now*1000)))
        if idea and idea["watch"] and idea["tf"] == tf:
            row = dict(idea, symbol=symbol, observed=int(now*1000))
            pair = (levels or {}).get(symbol)
            if pair:
                from app.services.csma_alert_gate import in_range
                row["csma"] = ("Inside" if in_range(row["price"], *pair) else "Outside") + f" 50/200 range ({pair[0]:.4f}, {pair[1]:.4f})"
            rows.append(row)
    rows.sort(key=lambda r: (queue_key(r, ranks), -r["priority"], r["distance"], r["symbol"]))
    news = context(rows[:5], now)
    radar = []
    if tf == "5m":
        for symbol, result in data.items():
            scan = result.get("radar")
            if not scan or not 0 <= now-scan["asOf"]/1000 <= 390:
                continue
            reasons = list(scan["reasons"])
            item = news.get(symbol)
            if item and datetime.fromisoformat(item["detected_at"]).timestamp() <= now:
                reasons.append(item["headline"] or "Recent news")
            pair = (levels or {}).get(symbol)
            if pair:
                from app.services.csma_alert_gate import in_range
                if in_range(scan["price"], *pair):
                    reasons.append("Inside CSMA range")
            if reasons:
                radar.append(dict(scan, symbol=symbol, reasons=reasons))
        radar.sort(key=lambda r: (queue_key(r, ranks), -len(r["reasons"]),r["symbol"]))
    path = directory / f"demand_ideas_{tf}.json"
    tmp = path.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps({"at": now, "ideas": rows, "radar": radar}, allow_nan=False))
    tmp.replace(path)
    record(directory, tf, rows + resolved, now)


def shortlist(directory, frames, now=None):
    now = time.time() if now is None else now
    ranks = scanner_story.read(directory, now)
    rows, ready, radar = [], [], []
    for tf, (_, period, *_) in frames.items():
        try:
            snapshot = json.loads((directory / f"demand_ideas_{tf}.json").read_text())
            if not 0 <= now - snapshot["at"] <= period + 90:
                continue
            ready.append(tf)
            radar.extend(x for x in snapshot.get("radar", []) if 0 <= now-x["asOf"]/1000 <= 390)
            rows.extend(row for row in snapshot["ideas"]
                        if 0 <= now - row["asOf"] / 1000 <= period + 90)
        except (OSError, ValueError, KeyError, TypeError):
            continue
    rows.sort(key=lambda r: (queue_key(r, ranks), -r["priority"], r["distance"], -r["asOf"], r["symbol"]))
    unique = {}
    for row in rows:
        rank = ranks.get(row["symbol"], {})
        if rank.get("scanners") and rank.get("tier", 6) > 4:
            continue
        unique.setdefault(row["symbol"], row)
    radar.sort(key=lambda r: (queue_key(r, ranks), -len(r["reasons"])))
    queue = [dict(info, symbol=s) for s, info in ranks.items()]
    queue.sort(key=scanner_story.order)
    return {"ready": ready, "queue": queue, "ideas": list(unique.values())[:5],
            "radar": [x for x in radar if x["symbol"] not in unique][:5]}

# Preserve the first observed version of each closed-bar idea. Workers
# can refresh the same candle repeatedly when scanner membership changes.



def journal(directory):
    db = sqlite3.connect(directory / "idea_history.sqlite3", timeout=2)
    db.execute("""CREATE TABLE IF NOT EXISTS ideas(
        symbol TEXT, tf TEXT, candle INTEGER, observed INTEGER, payload TEXT,
        PRIMARY KEY(symbol,tf,candle))""")
    return db


def history(directory, symbol):
    with closing(journal(directory)) as db:
        rows = db.execute("SELECT payload FROM ideas WHERE symbol=? ORDER BY candle DESC LIMIT 250",
                          (symbol.upper().strip(),))
        return [json.loads(row[0]) for row in rows]


def record(directory, tf, rows, now):
    with closing(journal(directory)) as db, db:
        for row in rows:
            if not 0 <= now-row["asOf"]/1000 <= {"1m":150,"5m":390,"15m":990,"1h":3690}[tf]:
                continue
            db.execute("INSERT OR IGNORE INTO ideas VALUES(?,?,?,?,?)",
                       (row["symbol"], tf, row["asOf"], row["observed"], json.dumps(row, allow_nan=False)))


def context(rows, now):
    # Only use the existing wire and tape caches. No per-stock news requests.
    try:
        from app.services.symbol_intelligence_service import get_scanner_catalysts
        news = get_scanner_catalysts()["items"]
    except Exception:
        news = {}
    for row in rows:
        symbol = row["symbol"]
        item = news.get(symbol)
        if item and datetime.fromisoformat(item["detected_at"]).timestamp() <= now:
            row["headline"] = item["headline"]
        try:
            from app.services.tape_history import tape_history
            marks = [m for d in tape_history(symbol)["days"] for m in d["marks"]
                     if 0 <= row["asOf"]/1000-m["end"] < 300]
            if marks:
                row["tape"] = "BUYERS+" if any(m["level"]=="strong" for m in marks) else "BUYERS"
        except Exception:
            pass
    return news
