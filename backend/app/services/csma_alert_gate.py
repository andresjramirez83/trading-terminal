"""Notification-only CSMA50/200 gate; never used for order execution."""
from __future__ import annotations

import asyncio
import logging
import math
import threading
import time
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

ET = ZoneInfo("America/New_York")
LOG = logging.getLogger(__name__)
_CACHE = {}
_LOCK = threading.Lock()
LEVEL_TTL = 300
MAX_TRADE_AGE = 240
ALERT_RANGE_BUFFER = 0.10


def _number(value):
    try:
        v = float(value)
        return v if math.isfinite(v) else 0.0
    except (ValueError, TypeError, OverflowError):
        return 0.0


def _seconds(value):
    t = _number(value)
    return t / 1000 if t > 1e10 else t


def in_range(price, sma50, sma200):
    p, a, b = map(_number, (price, sma50, sma200))
    return (
        min(p, a, b) > 0
        and min(a, b) * (1 - ALERT_RANGE_BUFFER) <= p
        <= max(a, b) * (1 + ALERT_RANGE_BUFFER)
    )


def calculate_levels(rows, now):
    """Same daily-record approach as V12 and the existing extended-session chart.

    Exclude the current ET date, retaining distinct SIP/BOATS timestamps.
    Do not consume an unfinished prior-evening BOATS record before 04:00 ET.
    """
    et = now.astimezone(ET)
    cutoff = et.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    closes = {}
    for row in rows:
        t = _seconds(row.get("time"))
        o, h, l, c = (_number(row.get(k)) for k in ("open", "high", "low", "close"))
        v = _number(row.get("volume", row.get("v", 0)))
        if 0 < t < cutoff and 0 < l <= min(o, c) <= max(o, c) <= h and v >= 0:
            closes[t] = c
    keys = sorted(closes)
    if len(keys) < 200 or cutoff - keys[-1] > 7 * 86400:
        return None
    last = datetime.fromtimestamp(keys[-1], ET)
    if et.hour < 4 and last.date() == (et.date() - timedelta(days=1)) and last.hour >= 20:
        return None
    values = [closes[t] for t in keys[-200:]]
    return math.fsum(values[-50:]) / 50, math.fsum(values) / 200


async def _load_levels(market, symbol, now):
    # Use the chart provider's daily feed, merge and session methods. Unlike
    # get_bars, a BOATS fetch failure must not silently fall back to SIP.
    if not (market.feed == "sip" and market.overnight_feed == "boats" and market.include_overnight):
        return None
    # The general 1d provider config aggregates 1Min bars. Our chart CSMA
    # research uses the native daily SIP and BOATS records, kept separate.
    tf = "1Day"
    default = timedelta(days=850)
    start, end, _ = market._resolve_history_window(
        requested_date=None, requested_lookback="850d", default_lookback=default,
        session=market._session_name("extended"),
    )
    sip, boats = await asyncio.gather(
        market._historical_bars(symbol=symbol, timeframe=tf, start=start, end=end, feed=market.feed),
        market._historical_bars(symbol=symbol, timeframe=tf, start=start, end=end, feed=market.overnight_feed),
    )
    if not sip:
        return None
    rows = market._filter_session(market._merge_rows(boats, sip), market._session_name("extended"))
    return calculate_levels(rows, now)


async def levels_for(market, symbol, now):
    et = now.astimezone(ET)
    key = (symbol, et.date(), et.hour < 4)
    tick = time.monotonic()
    with _LOCK:
        found = _CACHE.get(key)
        if found and tick < found[0]:
            return found[1]
    try:
        levels = await asyncio.wait_for(_load_levels(market, symbol, now), timeout=20)
    except Exception as exc:
        LOG.warning("CSMA history unavailable %s (%s)", symbol, type(exc).__name__)
        levels = None
    with _LOCK:
        if len(_CACHE) >= 2048:
            _CACHE.clear()
        _CACHE[key] = (time.monotonic() + (LEVEL_TTL if levels else 30), levels)
    return levels


async def allow_market_alert(symbol, *, signal_price=None, market=None, now=None):
    """Fail closed on missing levels, stale price, or price outside the buffered range."""
    symbol = str(symbol or "").strip().upper()
    if not symbol:
        return False
    try:
        if market is None:
            from app.services.alpaca_market_service import AlpacaMarketService
            market = AlpacaMarketService()
        current = now or datetime.now(timezone.utc)
        levels = await levels_for(market, symbol, current)
        if levels is None:
            return False
        if signal_price is not None and not in_range(signal_price, *levels):
            return False
        trades = await asyncio.wait_for(market.get_bulk_latest_trades([symbol]), timeout=10)
        row = trades.get(symbol) or {}
        price = _number(row.get("price"))
        stamp = _seconds(row.get("time"))
        current = now or datetime.now(timezone.utc)
        age = current.timestamp() - stamp
        if not 0 <= age <= MAX_TRADE_AGE:
            return False
        allowed = in_range(price, *levels)
        if allowed:
            LOG.info("CSMA alert allowed %s price=%.6f 50=%.6f 200=%.6f", symbol, price, *levels)
        return allowed
    except Exception as exc:
        LOG.warning("CSMA alert blocked %s (%s)", symbol, type(exc).__name__)
        return False


def allow_market_alert_sync(symbol, *, signal_price=None):
    # MVR dispatch is synchronous and called via asyncio.to_thread.
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(allow_market_alert(symbol, signal_price=signal_price))
    return False
