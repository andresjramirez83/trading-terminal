"""Read-only demand replay. Run from backend with python -m scripts.replay_demand SYMBOL YYYY-MM-DD."""
import argparse
import asyncio
import bisect
from collections import defaultdict
from datetime import datetime, timedelta, timezone
import json
import os
import re
import subprocess
from zoneinfo import ZoneInfo

from app.services.demand_watch import FRAMES, SCRIPT, candidates_for_frame, sent

PT = ZoneInfo("America/Los_Angeles")
UTC = timezone.utc


def clock(ms):
    return datetime.fromtimestamp(ms / 1000, PT).strftime("%H:%M:%S")


def snapshots(rows, tf, first, end, signals=False):
    """Use completed prefixes only, starting with the latest pre-open snapshot."""
    _, seconds, days, _ = FRAMES[tf]
    step = seconds * 1000
    start = (first - 10000) // step * step
    js = """
      import {readFileSync} from 'node:fs';
      const {demandSnapshot}=await import(process.argv[1]);
      const {rows,tf,step,start,end,days,limit}=JSON.parse(readFileSync(0,'utf8'));
      const result=[];
      let i=0,j=0;
      for(let t=start;t<end;t+=step){
        while(j<rows.length && rows[j].time+step<=t)j++;
        while(i<j && rows[i].time<t+10000-days*86400000)i++;
        result.push([t+10000,demandSnapshot(rows.slice(Math.max(i,j-limit),j),tf)]);
      }
      process.stdout.write(JSON.stringify(result));
    """
    batch = dict(rows=rows, tf=tf, step=step, start=start, end=end, days=days,
                 limit=max(120, min(1499, int(os.getenv("DEMAND_ZONE_ALERT_MAX_BARS") or 1499))))
    proc = subprocess.run([os.getenv("DEMAND_NODE_BINARY", "/opt/adaline-sweeps/node"),
                           "--experimental-strip-types", "--input-type=module", "-e", js, SCRIPT.as_uri()],
                          text=True, input=json.dumps(batch, allow_nan=False), capture_output=True,
                          timeout=300, env={"PATH": os.environ["PATH"], "TZ": "UTC"})
    if proc.returncode:
        raise RuntimeError(proc.stderr[-750:])
    result = json.loads(proc.stdout)
    return result if signals else [[t,d["zones"]] for t,d in result]


async def tape(market, symbol, start, end, live_ticks=None):
    from app.services.trade_flags import minute_trade_update_flags
    # Approximate the latest-trade feed, keeping eligible prints for touch timing.
    params = dict(start=start.isoformat(), end=end.isoformat(), feed="sip", limit=10000, sort="asc")
    ticks = []
    while True:
        data = await market._get(f"/v2/stocks/{symbol}/trades", params=params)
        for row in data.get("trades") or []:
            if "I" in (row.get("c") or []) or float(row["p"]) <= 0:
                continue
            stamp = datetime.fromisoformat(row["t"].replace("Z", "+00:00"))
            ticks.append((int(stamp.timestamp()*1000), float(row["p"])))
            if live_ticks is not None and minute_trade_update_flags(row)[0]:
                live_ticks.append(ticks[-1])
        token = data.get("next_page_token")
        if not token:
            break
        params["page_token"] = token
    ticks.sort(key=lambda r: r[0])
    if not ticks:
        raise RuntimeError("No eligible historical SIP prints. Cannot estimate alert times.")
    return ticks


def simulate(symbol, tf, history, ticks, first, end, allowed, near=1.0, cooldown=600, trace=None):
    states = [{} for _ in range(15)]
    results = defaultdict(dict)
    blocked = {}
    touches = {}
    zones = []
    index = 0
    times = [r[0] for r in ticks]
    for now in range(first, end, 1000):
        while index < len(history) and history[index][0] <= now:
            start, zones = history[index]
            index += 1
            active = {symbol+"::"+z["id"] for z in zones}
            for state in states:
                for key in set(state) - active:
                    del state[key]
            if tf == "15m":
                stop = min(end, history[index][0] if index < len(history) else end)
                for z in zones:
                    if z["id"] in touches:
                        continue
                    for k in range(bisect.bisect_left(times, max(first,start)),bisect.bisect_left(times,stop)):
                        if z["bottom"] <= ticks[k][1] <= z["top"]:
                            touches[z["id"]] = ticks[k]
                            break
        pos = bisect.bisect_right(times, now) - 1
        if pos < 0 or now-times[pos] > 240000:
            continue
        stamp, price = ticks[pos]
        phase = (now-first)//1000 % 15
        items, _ = candidates_for_frame(zones, price, stamp, now, near, cooldown, states[phase], symbol)
        for kind, _, zone, entry, matches in items:
            change = zone["change"] if kind == "break" else None
            label = change["label"] if change else kind.upper()
            key = (zone["id"], label)
            eligible = allowed(price)
            if trace is not None:
                trace.append((now,phase,zone,label,price,bool(eligible)))
            if not eligible:
                blocked.setdefault(key, (now,price,zone))
                continue
            for match in matches:
                sent(match, kind)
            results[key].setdefault(phase, (now,price,zone))
    return results, blocked, touches


def report(tf, results, blocked, touches):
    print(f"\n{tf} | first eligible alert per zone/stage, Pacific | poll offsets out of 15")
    if not results and not blocked:
        print("No qualifying events")
    for (zid, label), hits in sorted(results.items(), key=lambda pair:min(v[0] for v in pair[1].values())):
        lo, price, z = min(hits.values(), key=lambda v:v[0])
        hi = max(v[0] for v in hits.values())
        extra = ""
        if label == "NEAR" and zid in touches:
            leads = [(touches[zid][0]-v[0])/1000 for v in hits.values() if v[0]<touches[zid][0]]
            extra = f" before first touch {len(leads)}/15"
            if leads:
                extra += f" lead {min(leads):.1f}-{max(leads):.1f}s"
        elif label not in ("NEAR","INSIDE"):
            ch = z["change"]
            extra = f" close {clock(ch['at'])} {ch['close']:.4f} > {ch['price']:.4f}"
        print(f"{z['bottom']:.4f}-{z['top']:.4f} {label} {clock(lo)}..{clock(hi)} "
              f"{len(hits)}/15 first price {price:.4f}{extra}")
    for (zid,label),(when,price,z) in blocked.items():
        print(f"50/200 blocked first {label} {z['bottom']:.4f}-{z['top']:.4f} at {clock(when)} price {price:.4f}")
    for zid,(when,price) in touches.items():
        print(f"15m first observed touch {'-'.join(zid.split(':')[-2:])} {clock(when)} price {price:.4f}")


def visit_report(bounds, history, ticks, first, end, trace, stream=False):
    """Report actual touch clusters separately from the simulated notification clock."""
    zones = {z["id"]:z for _, rows in history for z in rows
             if (z["bottom"], z["top"]) == tuple(bounds)}
    if not zones:
        print("No active 15m zone matched those bounds")
    times = [t for t,_ in ticks]
    for zid,z in zones.items():
        print("15m",zid,"PT | stream" if stream else "PT | all alerts, grouped by trigger time | offsets out of 15")
        visits = []
        for i,(at,rows) in enumerate(history):
            if not any(r["id"] == zid for r in rows):
                continue
            stop = history[i+1][0] if i+1<len(history) else end
            for j in range(bisect.bisect_left(times,max(first,at)),bisect.bisect_left(times,stop)):
                t,p = ticks[j]
                if z["bottom"] <= p <= z["top"]:
                    if not visits or t-visits[-1][1] >= 600000:
                        visits.append([t,t,p])
                    visits[-1][1] = t
                    visits[-1][2] = min(p,visits[-1][2])
        alerts = [r for r in trace if r[2]["id"] == zid]
        previous = first-1
        for t,last,low in visits:
            leads = [(t-r[0])/1000 for r in alerts if r[5] and r[3]=="NEAR" and previous<r[0]<t]
            offsets = {r[1] for r in alerts if r[5] and r[3]=="NEAR" and previous<r[0]<t}
            print(f"TOUCH {clock(t)} through {clock(last)} low {low:.4f} prior NEAR {len(offsets)}/{1 if stream else 15}",
                  f"lead {min(leads):.1f}-{max(leads):.1f}s" if leads else "")
            previous = last
        if not visits:
            print("No eligible in-zone prints")
        groups = defaultdict(list)
        for at,phase,zone,label,price,ok in alerts:
            bucket = groups[(label,ok)]
            if stream or not bucket or at-bucket[-1][1]>30000:
                bucket.append([at,at,set(),price,zone.get("change")])
            bucket[-1][1] = at
            bucket[-1][2].add(phase)
        lines = []
        for (label,ok),batch in groups.items():
            for at,last,phases,price,ch in batch:
                detail = ""
                if label not in ("NEAR","INSIDE"):
                    detail = f" closed {clock(ch['at'])} {ch['close']:.4f} > {ch['price']:.4f}"
                lines.append((at,f"{clock(at)}..{clock(last)} {label} {len(phases)}/{1 if stream else 15} first {price:.4f}"
                              + detail + ("" if ok else " BLOCKED 50/200")))
        for _,line in sorted(lines):
            print(line)
        if not lines:
            print("No alert candidates")



def stream_simulation(symbol, histories, ticks, first, end, allowed, near=10, cooldown=600):
    """Ideal eligible trade stream, no network or push latency, same bar refresh lag."""
    trace, states, lower = [], {}, {}
    zones = []
    updates = sorted((at,tf,data) for tf, rows in histories.items() for at,data in rows)
    idx = 0
    for stamp,price in ticks:
        if not first <= stamp < end:
            continue
        while idx < len(updates) and updates[idx][0] <= stamp:
            _,tf,data = updates[idx]
            idx += 1
            if tf == "15m":
                zones = data["zones"]
                active = {symbol+"::"+z["id"] for z in zones}
                for key in set(states)-active:
                    del states[key]
            else:
                lower[tf] = data["change"]
        items,_ = candidates_for_frame(zones,price,stamp,stamp,near,cooldown,states,symbol,lower)
        for kind,_,zone,entry,matches in items:
            if not allowed(price):
                continue
            for match in matches:
                sent(match,kind)
            ch = zone["change"] if kind == "break" else None
            label = ch["tf"]+" "+ch["label"] if ch else kind.upper()
            trace.append((stamp,0,zone,label,price,True))
    return trace


def comparison(symbol, histories, ticks, live_ticks, first, end, allowed, bounds):
    legacy = [(at,d["zones"]) for at,d in histories["15m"]]
    old = []
    cooldown = max(300,int(os.getenv("DEMAND_ZONE_ALERT_INSIDE_COOLDOWN_SECONDS") or 600))
    simulate(symbol,"15m",legacy,ticks,first,end,allowed,1,cooldown,old)
    previous = stream_simulation(symbol,histories,live_ticks,first,end,allowed,3,cooldown)
    new = stream_simulation(symbol,histories,live_ticks,first,end,allowed,10,cooldown)
    print("OLD 1% polling, native 15m confirmation")
    visit_report(bounds,legacy,first=first,end=end,ticks=ticks,trace=old)
    print("PREVIOUS 3% stream, 1m or 5m confirmation")
    visit_report(bounds,legacy,first=first,end=end,ticks=live_ticks,trace=previous,stream=True)
    print("NEW 10% stream, 1m or 5m confirmation (ideal trade timing, no delivery lag)")
    visit_report(bounds,legacy,first=first,end=end,ticks=live_ticks,trace=new,stream=True)
    def counts(trace,phase):
        return [sum(1 for _,p,z,label,_,ok in trace if p==phase and ok and
                    (z["bottom"],z["top"]) == tuple(bounds) and
                    (label if label in ("NEAR","INSIDE") else "BREAK")==kind)
                for kind in ("NEAR","INSIDE","BREAK")]
    before = [counts(old,i) for i in range(15)]
    after = counts(new,0)
    print("Alert counts for selected 15m zone | NEAR, ENTERED, CONFIRMATION")
    print("Old per offset range",[(min(c),max(c)) for c in zip(*before)],
          "total",min(map(sum,before)),"to",max(map(sum,before)))
    print("Previous 3%",counts(previous,0),"total",sum(counts(previous,0)))
    print("New",after,"total",sum(after))


async def main(symbol, date, zone15=None, compare=False):
    from app.services.alpaca_market_service import AlpacaMarketService
    from app.services.csma_alert_gate import calculate_levels, in_range
    market = AlpacaMarketService()
    start = date.replace(hour=6, minute=30, tzinfo=PT).astimezone(UTC)
    stop = date.replace(hour=17, tzinfo=PT).astimezone(UTC)
    first, end = int(start.timestamp()*1000), int(stop.timestamp()*1000)
    if stop > datetime.now(UTC):
        raise SystemExit("Choose a completed trading day")
    if not (market.include_overnight and market.feed == "sip" and market.overnight_feed == "boats"):
        raise SystemExit("Live 50/200 gate requires SIP and BOATS")
    async def bars(native, days):
        by_time = {}
        for feed in ("boats", "sip"):
            rows = await market._historical_bars(symbol=symbol, timeframe=native,
                start=start-timedelta(days=days, hours=2), end=stop, feed=feed)
            by_time.update({r["time"]: r for r in rows})
        return [by_time[t] for t in sorted(by_time)]
    daily = market._filter_session(await bars("1Day",850), market._session_name("extended"))
    levels = calculate_levels(daily,start)
    print(symbol, date.date(), "06:30–17:00 PT | simulated, continuous watch, 15s polling, 10s refresh lag")
    print("50/200", levels or "UNAVAILABLE - gate blocks alerts")
    live_ticks = []
    ticks = await tape(market,symbol,start-timedelta(minutes=4),stop,live_ticks if compare else None)
    if compare:
        live_ticks.sort(key=lambda r:r[0])
        histories = {}
        for tf in ("15m","1m","5m"):
            native,_,days,_ = FRAMES[tf]
            rows = await bars(native,days)
            if not rows:
                raise RuntimeError("Missing "+tf+" history")
            print("Replaying",tf,len(rows),"bars")
            histories[tf] = snapshots(rows,tf,first,end,True)
        return comparison(symbol,histories,ticks,live_ticks,first,end,
                          lambda p: levels and in_range(p,*levels),zone15)
    print(len(ticks), "SIP prints excluding odd lots. Times estimate trigger, not delivery.")
    for tf in ("15m","1m","5m","1h"):
        if zone15 and tf != "15m":
            continue
        native, _, days, _ = FRAMES[tf]
        rows = await bars(native,days)
        if not rows:
            print(tf,"No bars")
            continue
        history = snapshots(rows,tf,first,end)
        if tf == "15m":
            seen = {}
            for at, zones in history:
                for zone in zones:
                    seen.setdefault(zone["id"],(max(first,at),zone))
            for at, zone in seen.values():
                threshold = zone["top"]*(1+max(.05,float(os.getenv("DEMAND_ZONE_APPROACH_PCT") or 10))/100)
                print(f"15m active from {clock(at)} range {zone['bottom']:.4f}-{zone['top']:.4f} near up to {threshold:.5f}")
        trace = [] if zone15 else None
        result = simulate(symbol,tf,history,ticks,first,end,lambda p: levels and in_range(p,*levels),
                            max(.05,float(os.getenv("DEMAND_ZONE_APPROACH_PCT") or 10)),
                            max(300,int(os.getenv("DEMAND_ZONE_ALERT_INSIDE_COOLDOWN_SECONDS") or 600)), trace)
        if zone15:
            visit_report(zone15,history,ticks,first,end,trace)
        else:
            report(tf,*result)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("symbol",type=str.upper)
    parser.add_argument("date",type=datetime.fromisoformat)
    parser.add_argument("--zone15",type=float,nargs=2,metavar=("BOTTOM","TOP"))
    parser.add_argument("--compare",action="store_true")
    args = parser.parse_args()
    if args.compare and not args.zone15:
        parser.error("--compare requires --zone15 BOTTOM TOP")
    if not re.fullmatch(r"[A-Z][A-Z0-9.-]{0,14}",args.symbol):
        parser.error("Invalid symbol")
    asyncio.run(main(args.symbol,args.date,args.zone15,args.compare))
