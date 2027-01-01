"""Check the lock-holding worker after a backend restart, without sending a push."""
import json
import time
from urllib.request import urlopen

deadline = time.monotonic() + 120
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
            if watch.get("last_check") and not watch.get("last_error"):
                watch.pop("watched_symbols", None)
                print(json.dumps(watch, indent=2))
                if (watch.get("engine") == "vela-5m" and watch.get("enabled") and
                        watch.get("running") and watch.get("notify_phone") and
                        health.get("pushover_configured") and watch.get("watched_count")):
                    print("Demand worker ready. Pushover configured.")
                    break
                raise SystemExit("Check worker, watchlists and phone settings")
    time.sleep(2)
else:
    raise SystemExit(reason)
