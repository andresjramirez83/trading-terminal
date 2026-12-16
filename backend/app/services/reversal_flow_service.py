"""Opt-in read-only SIP minute summaries for the experimental reversal study."""
import asyncio
import math
import re
import time
from collections import OrderedDict, defaultdict
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from fastapi import APIRouter, HTTPException
from .alpaca_market_service import AlpacaMarketService

router = APIRouter()
_cache = OrderedDict()
_lock = asyncio.Lock()
_ET = ZoneInfo("America/New_York")


def _iso(t):
    return datetime.fromtimestamp(t, timezone.utc).isoformat().replace("+00:00", "Z")


def _summarize(trades, start, end, prev, side, minutes):
    for row in trades:
        try:
            t = datetime.fromisoformat(row["t"].replace("Z", "+00:00")).timestamp()
            p, size = float(row["p"]), float(row["s"])
            if not (start-60 <= t < end and math.isfinite(p) and math.isfinite(size) and p > 0 and size > 0):
                continue
            if prev is not None:
                if p > prev: side = 1
                elif p < prev: side = -1
            prev = p
            if t >= start:
                minutes[int(t)//60*60][0 if side > 0 else 1 if side < 0 else 2] += size
        except (TypeError, KeyError, ValueError, OverflowError):
            continue
    return prev, side


@router.get("/reversal-trade-flow")
async def reversal_trade_flow(symbol: str, start: int, end: int):
    symbol = symbol.strip().upper()
    now = int(time.time())
    if (not re.fullmatch(r"[A-Z0-9][A-Z0-9.\-]{0,14}", symbol) or start % 60 or end % 60
            or not 60 <= end-start <= 1800 or end > now-5 or start < now-31*86400):
        raise HTTPException(400, "Invalid completed-minute trade-flow range")
    a, b = datetime.fromtimestamp(start, _ET), datetime.fromtimestamp(end-1, _ET)
    if a.date() != b.date() or not (4 <= a.hour < 20 and 4 <= b.hour < 20):
        raise HTTPException(400, "SIP extended session only")
    key = (symbol,start,end)
    cached = _cache.get(key)
    if cached is not None and now-cached[0]<300:
        return cached[1]
    # Serialize beta requests per worker; don't queue arbitrary numbers of requests.
    if _lock.locked():
        raise HTTPException(429, "Trade-flow study busy; retry shortly")
    async with _lock:
        cached = _cache.get(key)
        if cached is not None and now-cached[0]<300:
            return cached[1]
        try:
            service = AlpacaMarketService()
            params = {"start":_iso(start-60),"end":_iso(end),"feed":"sip","sort":"asc","limit":10000}
            minutes = defaultdict(lambda:[0.,0.,0.]); prev=None; side=0; seen=set()
            # Actual Alpaca trade prints. A prior minute warms the tick rule.
            for _ in range(80):
                data = await service._get(f"/v2/stocks/{symbol}/trades", params=params)
                trades = data.get("trades")
                if not isinstance(trades,list): raise RuntimeError("Invalid trades")
                prev, side = await asyncio.to_thread(_summarize,trades,start,end,prev,side,minutes)
                token = data.get("next_page_token")
                if not token: break
                if token in seen: raise RuntimeError("Repeated page")
                seen.add(token); params["page_token"] = token
            else: raise RuntimeError("Page cap reached")
            result = {"start":start,"end":end,"minutes":[[t,*v] for t,v in sorted(minutes.items())]}
            _cache[key]=(now,result); _cache.move_to_end(key)
            while len(_cache)>96: _cache.popitem(last=False)
            return result
        except Exception:
            # Never disclose broker credentials, request headers or partially downloaded data.
            raise HTTPException(503,"SIP trade-flow unavailable") from None
