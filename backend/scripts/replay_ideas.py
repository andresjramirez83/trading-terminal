"""Read-only CPOP check. No journal writes, notifications or orders."""
import asyncio
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from scripts.replay_demand import snapshots

PT = ZoneInfo("America/Los_Angeles")


async def main():
    from app.services.alpaca_market_service import AlpacaMarketService
    from app.services.csma_alert_gate import calculate_levels, in_range
    from app.services.tape_history import _download

    market = AlpacaMarketService()
    start = datetime(2026, 12, 30, 1, tzinfo=PT)
    end = datetime(2026, 12, 31, 17, tzinfo=PT)
    if datetime.now(PT) < end:
        raise RuntimeError("Session incomplete")

    async def bars(tf, days):
        combined = {}
        for feed in ("boats", "sip"):
            batch = await market._historical_bars(symbol="CPOP", timeframe=tf, feed=feed,
                start=(start-timedelta(days=days)).astimezone(timezone.utc), end=end.astimezone(timezone.utc))
            combined.update({b["time"]: b for b in batch})
        return [combined[t] for t in sorted(combined)]

    rows = await bars("5Min", 14)
    daily = market._filter_session(await bars("1Day", 850), market._session_name("extended"))
    first = int(start.timestamp()*1000)
    stop = int(end.timestamp()*1000)
    print("CPOP 5m PT | assumes scanner membership | bar close +10s | no rank competition", flush=True)
    history = dict(snapshots(rows, "5m", first, stop+11000, True))
    marks = []
    for day in (start, start+timedelta(days=1)):
        a = int(day.timestamp())
        try:
            signals = await asyncio.to_thread(_download, "CPOP", a, a+16*3600)
            marks.extend(signals)
            print(day.date(),len(signals),"historical tape warnings",flush=True)
        except Exception as exc:
            print(day.date(),"tape unavailable",type(exc).__name__)
    seen = set()
    previous = None
    for b in rows:
        t = b["time"] + 300000
        if not first < t <= stop:
            continue
        dt = datetime.fromtimestamp(t/1000, PT)
        label = dt.strftime("%m-%d %H:%M")
        pair = calculate_levels(daily, dt)
        recent = [m["level"] for m in marks if 0 <= t/1000-m["end"] < 300]
        if pair and dt.date() not in seen and in_range(b["close"], *pair):
            seen.add(dt.date())
            print(label,"first CSMA range close", b["close"],pair,recent)
        if pair and b["low"]<=pair[0]<=b["high"]:
            print(label,"50 SMA test",round(pair[0],4),"close",b["close"],recent)
        idea = history.get(t+10000,{}).get("idea")
        if not idea or not idea["watch"]:
            previous = None
            continue
        key = (idea["origin"],idea["stage"],idea["buyerTrap"],idea["defended"],
               [(x["level"],x["swept"]) for x in idea["equal"]],[(x["high"],bool(x["hit"])) for x in idea["targets"]])
        if key != previous:
            print(label,idea["bottom"],idea["top"],idea["stage"],"close",idea["price"],
                  "trap? / defended / equal highs / targets swept?",*key[2:],"tape",recent,flush=True)
        previous = key
    print("Replay complete. Missing tape warnings do not rule out absorption.")


if __name__ == "__main__":
    asyncio.run(main())
