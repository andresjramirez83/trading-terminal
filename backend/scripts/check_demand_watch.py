"""Check the lock-holding worker after a backend restart, without sending a push."""
import json
import time
from urllib.request import urlopen

deadline = time.monotonic() + 240
reason = "No demand worker responded"
while time.monotonic() < deadline:
    try:
        with urlopen("http://127.0.0.1:8000/health", timeout=4) as response:
            health = json.load(response)
    except OSError as exc:
        reason = str(exc)
    else:
        watch = health.get("demand_zone_watch") or {}
        if watch.get("background_worker_lock_held"):
            reason = watch.get("last_error") or "Waiting for the first scan"
            frames = watch.get("frames", {})
            ready = [tf for tf, info in frames.items() if info.get("last_refresh")
                     and not info.get("last_error") and info.get("symbols") == watch.get("watched_count")]
            if set(ready) != {"1m", "5m", "15m", "1h"}:
                reason = f"Waiting for all four demand intervals. {frames}"
            elif watch.get("last_check") and not watch.get("last_error"):
                watch.pop("watched_symbols", None)
                print(json.dumps(watch, indent=2))
                if (watch.get("engine") == "vela-multi" and watch.get("enabled") and
                        watch.get("running") and watch.get("notify_phone") and
                        health.get("pushover_configured") and watch.get("watched_count")):
                    print("All four demand intervals refreshed. Pushover configured.")
                    break
                raise SystemExit("Check worker, watchlists and phone settings")
    time.sleep(2)
else:
    raise SystemExit(reason)
