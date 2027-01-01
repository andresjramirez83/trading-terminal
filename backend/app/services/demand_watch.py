"""Bridge completed Alpaca bars to the Vela engine and track visits per zone."""
import json
import os
from pathlib import Path
import subprocess

from app.services.demand_zone_alert_service import classify_zone_location, normalize_bars, nearest_relevant_zone

SCRIPT = Path(__file__).resolve().parents[3] / "frontend/scripts/demand-watch.mjs"


# Native Alpaca interval, seconds, history days, phone label.
FRAMES = {
    "1m": ("1Min", 60, 5, "1 min"),
    "5m": ("5Min", 300, 14, "5 min"),
    "15m": ("15Min", 900, 35, "15 min"),
    "1h": ("1Hour", 3600, 100, "1 hr"),
}


def build_watch(merged, symbols, limit, now_ms, tf="5m", signals=False):
    period = FRAMES[tf][1] * 1000
    batch = {s: normalize_bars(merged.get(s, []), now_ms=now_ms, period_ms=period)[-limit:] for s in symbols}
    node = os.getenv("DEMAND_NODE_BINARY", "/opt/adaline-sweeps/node")
    run = subprocess.run(
        [node, "--experimental-strip-types", str(SCRIPT), tf] + (["--signals"] if signals else []), input=json.dumps(batch, allow_nan=False),
        text=True, capture_output=True, timeout=90, check=False,
        env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "TZ": "UTC"},
    )
    if run.returncode:
        raise RuntimeError(f"Vela demand calculation failed ({run.returncode}): {run.stderr[-350:]}")
    return json.loads(run.stdout)


def visit(entry, zone, price, trade_ms, now_ms, near_pct, cooldown):
    """Observe even blocked entries. Only successful pushes consume a notification."""
    period = FRAMES[zone.get("tf", "5m")][1] * 1000
    freshness = min(period, 300_000)
    loc = classify_zone_location(price, zone, near_pct)
    state = loc["state"]
    if trade_ms < zone["confirmed"] or state == "unknown":
        return []
    entry.setdefault("watch_since", now_ms)
    if state == "far":
        entry.setdefault("away_since", trade_ms)
    else:
        if trade_ms - entry.pop("away_since", trade_ms) >= cooldown * 1000:
            entry.clear()
            entry["watch_since"] = now_ms
    entry["state"] = state
    events = []
    touch = zone.get("touch")
    if touch and 0 <= now_ms - (touch + period) < freshness and trade_ms >= touch + period:
        # A completed candle may have visited and left between polls.
        if touch > entry.get("last_touch", 0):
            entry["last_touch"] = touch
            entry.setdefault("entered", touch + period if zone.get("lower_mode") else touch)
            entry["last_inside"] = max(touch, entry.get("last_inside", 0))
    if state == "inside":
        entry.setdefault("entered", trade_ms)
        entry["last_inside"] = trade_ms
    if state == "near" and not entry.get("near_sent") and not entry.get("entered"):
        events.append(("near", loc["distance_pct"]))
    missed_touch = (touch and touch >= entry["watch_since"] and entry.get("last_touch") == touch
                    and 0 <= now_ms - (touch + period) < freshness and price > zone["top"])
    if (state == "inside" or missed_touch) and not entry.get("inside_sent"):
        events.append(("inside", 0.0))
    change = zone.get("change")
    if (change and entry.get("entered") and not entry.get("break_sent") and
            change["at"] > entry["entered"] and
            change["at"] - entry.get("last_inside", entry["entered"]) <= 3600000 and
            0 <= now_ms - change["at"] < freshness and trade_ms >= change["at"] and
            price >= zone["bottom"]):
        events.append(("break", 0.0))
    return events


def sent(entry, event):
    entry["near_sent"] = True
    entry[event + "_sent"] = True

def candidates_for_frame(zones, price, trade_ms, now_ms, near_pct, cooldown, states, symbol, lower_changes=None):
    """Keep proximity selection and break deduplication local to this interval."""
    nearest = nearest_relevant_zone(zones, price)
    candidates, breaks = [], []
    changed = False
    for zone in zones:
        entry = states.setdefault(symbol.upper() + "::" + zone["id"], {})
        if zone.get("tf") == "15m" and lower_changes is not None:
            zone = dict(zone, change=None, lower_mode=True)
        previous = entry.copy()
        events = visit(entry, zone, price, trade_ms, now_ms, near_pct, cooldown)
        if zone.get("tf") == "15m" and lower_changes is not None:
            change = lower_break(entry, zone, lower_changes, price, trade_ms, now_ms)
            if change:
                zone["change"] = change
                events.append(("break", 0.0))
        if entry != previous:
            changed = True
        for event, distance in events:
            item = (event, distance, zone, entry)
            if event == "break":
                breaks.append(item)
            elif nearest and nearest["id"] == zone["id"]:
                candidates.append((*item, [entry]))
    if breaks:
        best = max(breaks, key=lambda c: (c[3]["entered"], c[2]["top"]))
        candidates.append((*best, [c[3] for c in breaks]))
    return candidates, changed


def phone_title(tf, symbol, event, change=None):
    stage = {"near": "NEAR", "inside": "ENTERED"}.get(event)
    if event == "break":
        source = change.get("tf")
        stage = (FRAMES[source][3] + " " if source else "") + "Bullish " + change["label"]
    return f"{FRAMES[tf][3]} Demand Zone · {stage} · {symbol}"


def lower_break(entry, zone, changes, price, trade_ms, now_ms):
    # A touch inferred from a closed 15m bar cannot date an earlier intrabar break.
    entered = entry.get("entered")
    if not entered or entry.get("break_sent") or price < zone["bottom"]:
        return None
    for tf, change in sorted(((tf, changes.get(tf)) for tf in ("1m", "5m") if changes.get(tf)),
                             key=lambda pair: pair[1]["at"]):
        at = change["at"]
        if (max(entered, zone["confirmed"]) < at <= trade_ms and
                0 <= now_ms-at < FRAMES[tf][1]*1000 and
                at-entry.get("last_inside", entered) <= 3600000 and
                change["close"] > change["price"] and change["close"] >= zone["bottom"]):
            return dict(change, tf=tf)
    return None
