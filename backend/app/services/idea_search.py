"""The scanner-to-Adaline handoff. Uses the existing closed-bar review only."""
import json
from contextlib import closing

from app.services import scanner_story

PERIODS = {"1m":60, "5m":300, "15m":900, "1h":3600}


def qualify(ranks, previous, now):
    for symbol, row in ranks.items():
        if row["scanners"] and row["tier"] <= 4:
            row["searchSince"] = previous.get(symbol, {}).get("searchSince") or now


def needed(ranks, completed, now, tf):
    seconds = PERIODS[tf]
    cutoff = (now-10)//seconds*seconds
    return sorted((s for s, r in ranks.items() if r.get("searchSince") and
                   completed.get(s, 0) < max(cutoff, r["searchSince"])),
                  key=lambda s: (completed.get(s,0) >= ranks[s]["searchSince"], scanner_story.order(ranks[s])))


def store(directory, tf, data, ranks, started, now):
    rows = [(s, r) for s, r in data.items()
            if 0 < ranks.get(s, {}).get("searchSince", 0) <= started]
    if not rows:
        return []
    with closing(scanner_story.connect(directory)) as db, db:
        for symbol, result in rows:
            since = ranks[symbol]["searchSince"]
            stamp = result.get("closedAt", 0)/1000
            fresh = stamp >= since-PERIODS[tf]-90 and 0 <= now-stamp <= PERIODS[tf]+90
            idea = result.get("idea") or {}
            valid = fresh and not result.get("reviewError")
            row = dict(tf=tf, at=int(stamp*1000), available=valid)
            if valid:
                row.update(stage=idea.get("stage", "Watching"), guide=idea.get("guide") or
                           "Waiting for confirmed demand and a qualifying setup.",
                           watch=bool(idea.get("watch")), priority=idea.get("priority", 0),
                           bottom=idea.get("bottom"), top=idea.get("top"))
            db.execute("INSERT OR REPLACE INTO assessments VALUES(?,?,?,?,?)",
                       (symbol,tf,since,now,json.dumps(row,allow_nan=False)))
            if valid:
                scanner_story.event(db,symbol,now,f"assessment:{since}",
                                    f"First assessment · {tf} · {row['stage']}")
                if row["watch"]:
                    scanner_story.event(db,symbol,now,f"idea:{since}",
                                        f"First watch setup · {tf} · {row['stage']}")
    return [s for s,_ in rows]


def report(directory, symbol, now):
    rank = scanner_story.read(directory, now).get(symbol)
    if not rank or not rank["scanners"]:
        return None
    since = rank.get("searchSince")
    base = dict(symbol=symbol, scanners=rank["scanners"], band=rank["band"], frames=[])
    if not since:
        return dict(base, status="Waiting for CSMA eligibility")
    with closing(scanner_story.connect(directory)) as db:
        rows = [json.loads(r[0]) for r in db.execute(
            "SELECT payload FROM assessments WHERE symbol=? AND since=?", (symbol,since))]
    fresh = [r for r in rows if r["available"] and 0 <= now-r["at"]/1000 <= PERIODS[r["tf"]]+90]
    best = max(fresh, key=lambda r:(r["watch"],r["priority"],r["at"]), default=None)
    status = ("Setup on watch" if best and best["watch"] else "Watching" if best else
              "Waiting for fresh bars" if len(rows)==4 else "Analyzing")
    return dict(base, status=status, since=int(since*1000), best=best,
                frames=[tf for tf in PERIODS if any(r["tf"]==tf for r in fresh)])
