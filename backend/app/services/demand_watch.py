"""Bridge completed Alpaca bars to the Vela engine and track visits per zone."""
import json
import os
from pathlib import Path
import subprocess

from app.services.demand_zone_alert_service import classify_zone_location, normalize_bars

SCRIPT = Path(__file__).resolve().parents[3] / "frontend/scripts/demand-watch.mjs"


def build_watch(merged, symbols, limit, now_ms):
    batch = {s: normalize_bars(merged.get(s, []), now_ms=now_ms)[-limit:] for s in symbols}
    node = os.getenv("DEMAND_NODE_BINARY", "/opt/adaline-sweeps/node")
    run = subprocess.run(
        [node, "--experimental-strip-types", str(SCRIPT)], input=json.dumps(batch, allow_nan=False),
        text=True, capture_output=True, timeout=90, check=False,
        env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "TZ": "UTC"},
    )
    if run.returncode:
        raise RuntimeError(f"Vela demand calculation failed ({run.returncode}): {run.stderr[-350:]}")
    return json.loads(run.stdout)


def visit(entry, zone, price, trade_ms, now_ms, near_pct, cooldown):
    """Observe even blocked entries. Only successful pushes consume a notification."""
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
    if touch and 0 <= now_ms - (touch + 300000) < 300000 and trade_ms >= touch + 300000:
        # A completed candle may have visited and left between polls.
        if touch > entry.get("last_touch", 0):
            entry["last_touch"] = touch
            entry.setdefault("entered", touch)
            entry["last_inside"] = max(touch, entry.get("last_inside", 0))
    if state == "inside":
        entry.setdefault("entered", trade_ms)
        entry["last_inside"] = trade_ms
    if state == "near" and not entry.get("near_sent") and not entry.get("entered"):
        events.append(("near", loc["distance_pct"]))
    missed_touch = (touch and touch >= entry["watch_since"] and entry.get("last_touch") == touch
                    and 0 <= now_ms - (touch + 300000) < 300000 and price > zone["top"])
    if (state == "inside" or missed_touch) and not entry.get("inside_sent"):
        events.append(("inside", 0.0))
    change = zone.get("change")
    if (change and entry.get("entered") and not entry.get("break_sent") and
            change["at"] > entry["entered"] and
            change["at"] - entry.get("last_inside", entry["entered"]) <= 3600000 and
            0 <= now_ms - change["at"] < 300000 and trade_ms >= change["at"] and
            price >= zone["bottom"]):
        events.append(("break", 0.0))
    return events


def sent(entry, event):
    entry["near_sent"] = True
    entry[event + "_sent"] = True
