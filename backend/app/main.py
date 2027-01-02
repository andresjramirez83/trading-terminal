import asyncio
import copy
import json
import os
import threading
import time
import traceback
import sys
from contextlib import contextmanager
from pathlib import Path
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

import requests
from app.history.history_routes import router as history_router
from app.history.history_singleton import history_engine
from dotenv import load_dotenv
from fastapi import Body, FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

if os.getenv("DEBUG_STARTUP", "false").strip().lower() in {"1", "true", "yes", "on"}:
    print("RUNNING MAIN FROM:", __file__, flush=True)
load_dotenv(override=True)

try:
    import fcntl  # Linux server background-lock guard
except Exception:  # Windows/local dev fallback
    fcntl = None  # type: ignore


try:
    from zoneinfo import ZoneInfo

    try:
        ET = ZoneInfo("America/New_York")
    except Exception:
        ET = timezone(timedelta(hours=-4))
    try:
        PT = ZoneInfo("America/Los_Angeles")
    except Exception:
        PT = timezone(timedelta(hours=-7))
except Exception:
    ET = timezone(timedelta(hours=-4))
    PT = timezone(timedelta(hours=-7))

from app.scanners.registry import ScannerRegistry
from app.services.alpaca_service import AlpacaService
from app.services.alpaca_market_service import AlpacaMarketService
from app.services.market_data_provider import get_market_data_provider
from app.services.moomoo_level2_service import moomoo_level2_service
from app.services.alpaca_ws import AlpacaWSManager, alpaca_ws_manager
from app.services.scanner_snapshot_store import ScannerSnapshotStore
from app.services.daily_watchlist_store import DailyWatchlistStore
from app.services.demand_relay import DemandRelay
from app.services import demand_ideas, scanner_story, idea_search, daily_reversal
from app.scanners import early_volume
from app.services.demand_watch import (
    FRAMES as DEMAND_FRAMES, build_watch, candidates_for_frame, phone_title, sent as demand_sent,
)
from app.services.signal_engine import (
    SignalEngineConfig,
    evaluate_symbol_signal,
    signal_state_from_dict,
    signal_state_to_dict,
)
from app.routes.auto_trade import router as professional_auto_trade_router
from app.routes.vwap3_coach import router as vwap3_coach_router
from app.routes.symbol_intelligence import router as symbol_intelligence_router
from app.routes.ai_analysis import router as ai_analysis_router
from app.routes.level2 import router as level2_router
from app.backtests.routes import router as backtest_router

DEBUG_BARS = os.getenv("DEBUG_BARS", "false").strip().lower() in {"1", "true", "yes", "on"}
DEBUG_BACKGROUND = os.getenv("DEBUG_BACKGROUND", "false").strip().lower() in {"1", "true", "yes", "on"}
USE_HISTORY_ENGINE = os.getenv("USE_HISTORY_ENGINE", "false").strip().lower() in {"1", "true", "yes", "on"}
registry = ScannerRegistry()
snapshot_store = ScannerSnapshotStore()
daily_watchlist_store = DailyWatchlistStore()

# Small in-memory cache so multiple chart panels do not hammer Alpaca on every mount.
BARS_CACHE: Dict[str, Dict[str, Any]] = {}
BARS_CACHE_TTL_SECONDS = 45
MAX_BARS_DEFAULT = 650
IN_FLIGHT_BARS_REQUESTS: Dict[str, asyncio.Task] = {}
ALPACA_MARKET_SERVICE: Optional[AlpacaMarketService] = None


def get_alpaca_market_service() -> AlpacaMarketService:
    """Return the shared Alpaca SIP historical/latest-data client."""
    global ALPACA_MARKET_SERVICE
    if ALPACA_MARKET_SERVICE is None:
        ALPACA_MARKET_SERVICE = AlpacaMarketService()
    return ALPACA_MARKET_SERVICE

app = FastAPI(title="Trading Terminal Backend")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Professional auto-trade API: shared SQLite state + dedicated worker execution.
# Registered before legacy in-main endpoints so web workers never own trade state.
from app.routes.paper_bot_dashboard import router as paper_bot_dashboard_router
app.include_router(paper_bot_dashboard_router)
from app.routes.market_research import router as market_research_router
app.include_router(market_research_router)
app.include_router(professional_auto_trade_router)
app.include_router(vwap3_coach_router)
app.include_router(symbol_intelligence_router)
app.include_router(ai_analysis_router)
app.include_router(level2_router)
app.include_router(backtest_router)
app.include_router(history_router)

@app.get("/fib-hl-signals")
def read_fib_hl_signals():
    """Recent Fibonacci HL scanner signals; no market-data requests."""
    path = Path(__file__).resolve().parent / "data" / "app_state" / "fib_hl_scanner_signals.json"
    try:
        rows = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"signals": []}
    if not isinstance(rows, list):
        return {"signals": []}
    return {"signals": [row for row in rows if isinstance(row, dict)][:250]}


class Candle(BaseModel):
    time: int
    open: float
    high: float
    low: float
    close: float
    volume: float


class BarsResponse(BaseModel):
    symbol: str
    timeframe: str
    bars: List[Candle]
    trading_date: str


class LastTradeResponse(BaseModel):
    symbol: str
    price: Optional[float]


class AlpacaTakeProfitRequest(BaseModel):
    limit_price: Optional[float] = None


class AlpacaStopLossRequest(BaseModel):
    stop_price: Optional[float] = None
    limit_price: Optional[float] = None


class AlpacaOrderRequest(BaseModel):
    mode: str = "paper"
    symbol: str
    side: str
    qty: Optional[float] = None
    notional: Optional[float] = None
    type: str = "market"
    time_in_force: str = "day"
    limit_price: Optional[float] = None
    extended_hours: bool = False
    order_class: Optional[str] = None
    take_profit: Optional[AlpacaTakeProfitRequest] = None
    stop_loss: Optional[AlpacaStopLossRequest] = None


class AlertPayload(BaseModel):
    message: str
    title: Optional[str] = "Trading Alert"
    priority: int = 1


class SharedAlpacaStatePayload(BaseModel):
    selectedSymbol: Optional[str] = None
    timeframe: Optional[str] = None
    activeChart: Optional[str] = None
    watchlist: List[str] = []
    manualWatchlist: List[str] = []
    studyVisibility: Optional[Dict[str, Any]] = None
    chartRanges: Dict[str, Dict[str, float]] = {}
    updatedAt: Optional[float] = None


class ManualWatchlistPayload(BaseModel):
    symbols: List[str] = []


class UserWatchlistPayload(BaseModel):
    name: Optional[str] = None
    description: Optional[str] = None
    symbols: Optional[List[str]] = None


class ChartPreferencesPayload(BaseModel):
    preferences: Dict[str, Any] = {}


APP_STATE_DIR = Path(__file__).resolve().parent / "data" / "app_state"
APP_STATE_DIR.mkdir(parents=True, exist_ok=True)
ALPACA_APP_STATE_FILE = APP_STATE_DIR / "alpaca_state.json"
ALPACA_APP_STATE_LOCK_FILE = APP_STATE_DIR / "alpaca_state.lock"
LOCAL_APP_STATE_LOCK = threading.RLock()

# Gunicorn can run multiple workers. Without a process lock, each worker starts
# its own scanner + backend-alert loop. This lock lets only one worker run
# background loops while every worker can still serve API/chart/websocket traffic.
BACKGROUND_LOCK_FILE = APP_STATE_DIR / "background_worker.lock"
BACKGROUND_LOCK_HANDLE: Optional[Any] = None
BACKGROUND_LOCK_HELD = False
BACKGROUND_EVENT_LOOP: Optional[asyncio.AbstractEventLoop] = None


def acquire_background_worker_lock() -> bool:
    global BACKGROUND_LOCK_HANDLE, BACKGROUND_LOCK_HELD

    if BACKGROUND_LOCK_HELD:
        return True

    if fcntl is None:
        # Local Windows/dev fallback: do not block startup. On production Linux,
        # fcntl is available and prevents duplicate scanner/alert loops.
        BACKGROUND_LOCK_HELD = True
        return True

    try:
        BACKGROUND_LOCK_HANDLE = BACKGROUND_LOCK_FILE.open("w")
        fcntl.flock(BACKGROUND_LOCK_HANDLE.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        BACKGROUND_LOCK_HANDLE.write(f"pid={os.getpid()} started={datetime.now(timezone.utc).isoformat()}\n")
        BACKGROUND_LOCK_HANDLE.flush()
        BACKGROUND_LOCK_HELD = True
        if DEBUG_BACKGROUND:
            print(f"[background-lock] acquired by pid={os.getpid()}", flush=True)
        return True
    except BlockingIOError:
        BACKGROUND_LOCK_HELD = False
        if DEBUG_BACKGROUND:
            print(f"[background-lock] another worker owns scanner/alerts; pid={os.getpid()} serving API only", flush=True)
        return False
    except Exception as exc:
        BACKGROUND_LOCK_HELD = False
        print(f"[background-lock] failed to acquire: {exc}", flush=True)
        return False


def release_background_worker_lock() -> None:
    global BACKGROUND_LOCK_HANDLE, BACKGROUND_LOCK_HELD
    if BACKGROUND_LOCK_HANDLE is None:
        BACKGROUND_LOCK_HELD = False
        return
    try:
        if fcntl is not None:
            fcntl.flock(BACKGROUND_LOCK_HANDLE.fileno(), fcntl.LOCK_UN)
        BACKGROUND_LOCK_HANDLE.close()
    except Exception:
        pass
    finally:
        BACKGROUND_LOCK_HANDLE = None
        BACKGROUND_LOCK_HELD = False


def _normalize_symbol_list(items: List[str]) -> List[str]:
    seen = set()
    out: List[str] = []
    for item in items or []:
        symbol = "".join(ch for ch in str(item).upper().strip() if ch.isalpha() or ch == ".")
        if not symbol or symbol in seen:
            continue
        seen.add(symbol)
        out.append(symbol)
    return out


def _normalize_user_watchlist_id(value: Any) -> str:
    raw = str(value or "").strip().lower()
    out: List[str] = []
    previous_underscore = False
    for ch in raw:
        if ch.isalnum():
            out.append(ch)
            previous_underscore = False
        elif not previous_underscore:
            out.append("_")
            previous_underscore = True
    normalized = "".join(out).strip("_")
    return normalized[:100]


def _normalize_user_watchlists(items: Any) -> List[Dict[str, Any]]:
    if not isinstance(items, list):
        return []

    seen = set()
    out: List[Dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue

        watchlist_id = _normalize_user_watchlist_id(item.get("id"))
        if not watchlist_id or watchlist_id in {"manual", "scanner"} or watchlist_id in seen:
            continue

        name = str(item.get("name") or "").strip()[:80]
        if not name:
            name = watchlist_id.replace("_", " ").title()

        description = str(item.get("description") or "").strip()[:240]
        symbols = _normalize_symbol_list(item.get("symbols") or [])

        seen.add(watchlist_id)
        out.append({
            "id": watchlist_id,
            "name": name,
            "description": description,
            "symbols": symbols,
        })

    return out


def _user_watchlist_response(state: Dict[str, Any]) -> Dict[str, Any]:
    watchlists = _normalize_user_watchlists(state.get("userWatchlists") or [])
    return {
        "watchlists": watchlists,
        "count": len(watchlists),
        "revision": max(0, int(state.get("userWatchlistsRevision") or 0)),
        "updatedAt": state.get("userWatchlistsUpdatedAt"),
    }


@contextmanager
def _locked_alpaca_state():
    """Serialize app-state access across threads and Gunicorn workers."""
    with LOCAL_APP_STATE_LOCK:
        lock_handle = ALPACA_APP_STATE_LOCK_FILE.open("a+")
        try:
            if fcntl is not None:
                fcntl.flock(lock_handle.fileno(), fcntl.LOCK_EX)
            yield
        finally:
            if fcntl is not None:
                try:
                    fcntl.flock(lock_handle.fileno(), fcntl.LOCK_UN)
                except Exception:
                    pass
            lock_handle.close()


def _empty_alpaca_state() -> Dict[str, Any]:
    return {
        "selectedSymbol": None,
        "timeframe": None,
        "activeChart": None,
        "watchlist": [],
        "manualWatchlist": [],
        "manualWatchlistUpdatedAt": None,
        "userWatchlists": [],
        "userWatchlistsRevision": 0,
        "userWatchlistsUpdatedAt": None,
        "studyVisibility": {},
        "chartPreferences": {},
        "chartPreferencesRevision": 0,
        "chartPreferencesUpdatedAt": None,
        "chartRanges": {},
        "updatedAt": None,
    }


def _read_alpaca_state_unlocked() -> Dict[str, Any]:
    if not ALPACA_APP_STATE_FILE.exists():
        return _empty_alpaca_state()

    try:
        data = json.loads(ALPACA_APP_STATE_FILE.read_text(encoding="utf-8"))
    except Exception as exc:
        print("[app-state/alpaca] read error:", exc, flush=True)
        return _empty_alpaca_state()

    if not isinstance(data, dict):
        return _empty_alpaca_state()

    return {
        "selectedSymbol": data.get("selectedSymbol"),
        "timeframe": data.get("timeframe"),
        "activeChart": data.get("activeChart"),
        "watchlist": data.get("watchlist") if isinstance(data.get("watchlist"), list) else [],
        "manualWatchlist": data.get("manualWatchlist") if isinstance(data.get("manualWatchlist"), list) else [],
        "manualWatchlistUpdatedAt": data.get("manualWatchlistUpdatedAt"),
        "userWatchlists": _normalize_user_watchlists(data.get("userWatchlists") or []),
        "userWatchlistsRevision": max(0, int(data.get("userWatchlistsRevision") or 0)),
        "userWatchlistsUpdatedAt": data.get("userWatchlistsUpdatedAt"),
        "studyVisibility": data.get("studyVisibility") if isinstance(data.get("studyVisibility"), dict) else {},
        "chartPreferences": data.get("chartPreferences") if isinstance(data.get("chartPreferences"), dict) else {},
        "chartPreferencesRevision": max(0, int(data.get("chartPreferencesRevision") or 0)),
        "chartPreferencesUpdatedAt": data.get("chartPreferencesUpdatedAt"),
        "chartRanges": data.get("chartRanges") if isinstance(data.get("chartRanges"), dict) else {},
        "updatedAt": data.get("updatedAt"),
    }


def _write_alpaca_state_unlocked(state: Dict[str, Any]) -> None:
    # Unique temp name prevents concurrent workers from replacing each other's temp file.
    tmp_file = ALPACA_APP_STATE_FILE.with_name(
        f"{ALPACA_APP_STATE_FILE.name}.{os.getpid()}.{threading.get_ident()}.tmp"
    )
    tmp_file.write_text(json.dumps(state, indent=2), encoding="utf-8")
    tmp_file.replace(ALPACA_APP_STATE_FILE)


def _clean_alpaca_state(payload: SharedAlpacaStatePayload) -> Dict[str, Any]:
    watchlist = _normalize_symbol_list(payload.watchlist)
    manual = _normalize_symbol_list(payload.manualWatchlist)
    selected = "".join(ch for ch in str(payload.selectedSymbol or "").upper().strip() if ch.isalpha() or ch == ".")
    timeframe = str(payload.timeframe or "1m").lower().strip()
    if timeframe not in {"1m", "5m", "15m", "30m", "1h", "1d", "day"}:
        timeframe = "1m"

    active_chart = str(payload.activeChart or "").lower().strip()
    if active_chart not in {"1m", "5m", "15m"}:
        active_chart = timeframe if timeframe in {"1m", "5m", "15m"} else ""

    chart_ranges: Dict[str, Dict[str, float]] = {}
    if isinstance(payload.chartRanges, dict):
        for raw_key, raw_range in payload.chartRanges.items():
            if not isinstance(raw_range, dict):
                continue
            try:
                from_value = float(raw_range.get("from"))
                to_value = float(raw_range.get("to"))
            except Exception:
                continue
            if to_value <= from_value:
                continue
            clean_key = str(raw_key).upper().strip()[:80]
            if clean_key:
                chart_ranges[clean_key] = {"from": from_value, "to": to_value}

    study_visibility = payload.studyVisibility if isinstance(payload.studyVisibility, dict) else {}

    return {
        "selectedSymbol": selected or None,
        "timeframe": timeframe,
        "activeChart": active_chart or None,
        "watchlist": watchlist,
        "manualWatchlist": manual,
        "studyVisibility": study_visibility,
        "chartRanges": chart_ranges,
        "updatedAt": payload.updatedAt or datetime.now(timezone.utc).timestamp() * 1000,
    }


class BackendAlertLoopConfig(BaseModel):
    enabled: bool = False
    symbols: List[str] = []
    # Multi-timeframe alert engine. Keep timeframe for backward compatibility.
    timeframe: str = "1m"
    timeframes: List[str] = ["1m"]
    confluence_mode: str = "any"  # "any" or "all"
    alert_setups: List[str] = [
        "compression_abs_breakout",
        "failed_breakdown_reclaim",
        "aggressive_buyers_reclaim",
        "bullish_structure_shift",
    ]
    poll_seconds: int = 5
    cooldown_seconds: int = 300
    lookback_bars: int = 8
    webhook_url: Optional[str] = None
    notify_phone: bool = True
    notify_webhook: bool = False
    alert_on_prealert: bool = False
    min_score_confirmed: float = 72.0
    min_score_prealert: float = 58.0
    min_rvol: float = 1.35
    require_vwap_reclaim: bool = False
    breakout_buffer_pct: float = 0.0005
    structure_window: int = 12
    # Smart alert scaling keeps alerts fast during active sessions and light overnight.
    smart_scaling_enabled: bool = True
    use_scanner_symbols_when_empty: bool = True
    max_dynamic_symbols: int = 8
    min_poll_seconds: int = 10
    max_poll_seconds: int = 45


class BackendAlertLoopUpdate(BaseModel):
    enabled: Optional[bool] = None
    symbols: Optional[List[str]] = None
    # Accept both old single-timeframe payloads and new multi-timeframe payloads.
    timeframe: Optional[str] = None
    timeframes: Optional[List[str]] = None
    confluence_mode: Optional[str] = None
    alert_setups: Optional[List[str]] = None
    poll_seconds: Optional[int] = None
    cooldown_seconds: Optional[int] = None
    lookback_bars: Optional[int] = None
    webhook_url: Optional[str] = None
    notify_phone: Optional[bool] = None
    notify_webhook: Optional[bool] = None
    alert_on_prealert: Optional[bool] = None
    min_score_confirmed: Optional[float] = None
    min_score_prealert: Optional[float] = None
    min_rvol: Optional[float] = None
    require_vwap_reclaim: Optional[bool] = None
    breakout_buffer_pct: Optional[float] = None
    structure_window: Optional[int] = None
    smart_scaling_enabled: Optional[bool] = None
    use_scanner_symbols_when_empty: Optional[bool] = None
    max_dynamic_symbols: Optional[int] = None
    min_poll_seconds: Optional[int] = None
    max_poll_seconds: Optional[int] = None


class InstantChartAlertPayload(BaseModel):
    symbol: str
    timeframe: str = "1m"
    setup: str
    phase: str = "confirmed"
    score: float = 80.0
    message: str
    reason: Optional[str] = None
    features: Dict[str, Any] = {}
    source: str = "frontend"
    debounce_key: Optional[str] = None


class ChartObjectAlertCreatePayload(BaseModel):
    symbol: str
    timeframe: str = "15m"
    source_timeframe: Optional[str] = None
    source_type: str
    source_id: Optional[str] = None
    source_label: Optional[str] = None
    condition: str = "touches"
    recurrence: str = "once"
    notify_phone: bool = True
    price: Optional[float] = None
    study: Optional[str] = None
    fib_mode: Optional[str] = None
    fib_level_ratio: Optional[float] = None
    fib_zone_ratio_a: Optional[float] = None
    fib_zone_ratio_b: Optional[float] = None


class ChartObjectAlertUpdatePayload(BaseModel):
    active: Optional[bool] = None
    condition: Optional[str] = None
    recurrence: Optional[str] = None
    notify_phone: Optional[bool] = None



SUPPORTED_ALERT_TIMEFRAMES = {"1m", "5m", "15m", "30m", "1h"}
SUPPORTED_ALERT_SETUPS = {
    "compression_abs_breakout",
    "failed_breakdown_reclaim",
    "aggressive_buyers_reclaim",
    "bullish_structure_shift",
    "ifvg_retest",
    "ifvg_bounce_confirmed",
    "ifvg_failure",
    # Chart/drawing alert setups
    "trendline_close_cross",
    "trendline_near",
    "projection_touch_cross",
    "vwap_reclaim",
    "pmh_break",
    "rth_high_break",
    "ah_high_break",
}


def normalize_alert_timeframes(values: Optional[List[str]], fallback: str = "1m") -> List[str]:
    out: List[str] = []
    for raw in values or []:
        tf = str(raw or "").lower().strip()
        if tf in SUPPORTED_ALERT_TIMEFRAMES and tf not in out:
            out.append(tf)
    if not out:
        fb = str(fallback or "1m").lower().strip()
        out = [fb if fb in SUPPORTED_ALERT_TIMEFRAMES else "1m"]
    return out


def normalize_alert_setups(values: Optional[List[str]]) -> List[str]:
    out: List[str] = []
    for raw in values or []:
        setup = str(raw or "").strip()
        if setup in SUPPORTED_ALERT_SETUPS and setup not in out:
            out.append(setup)
    return out or sorted(SUPPORTED_ALERT_SETUPS)


# No default symbols. The alert list should be controlled only from the UI.
# This prevents AAPL/NVDA/TSLA/AMD or env defaults from reappearing on fresh starts.
DEFAULT_ALERT_SYMBOLS: List[str] = []
ALERT_SYMBOLS_FILE = APP_STATE_DIR / "backend_alert_selected_symbols.json"


def load_persisted_alert_symbols() -> List[str]:
    try:
        if not ALERT_SYMBOLS_FILE.exists():
            return []
        data = json.loads(ALERT_SYMBOLS_FILE.read_text(encoding="utf-8"))
        raw = data.get("symbols") if isinstance(data, dict) else data
        return _normalize_symbol_list(list(raw or []))
    except Exception as exc:
        print(f"[backend-alerts] failed to load selected symbols: {exc}", flush=True)
        return []


def save_persisted_alert_symbols(symbols: List[str]) -> None:
    clean = _normalize_symbol_list(symbols)
    payload = {
        "symbols": clean,
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "source": "app_selected",
    }
    tmp_file = ALERT_SYMBOLS_FILE.with_suffix(".tmp")
    tmp_file.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    tmp_file.replace(ALERT_SYMBOLS_FILE)


backend_alert_config = BackendAlertLoopConfig(
    enabled=os.getenv("BACKEND_ALERTS_ENABLED", "false").strip().lower() in {"1", "true", "yes", "on"},
    symbols=load_persisted_alert_symbols() or DEFAULT_ALERT_SYMBOLS,
    timeframe=os.getenv("BACKEND_ALERTS_TIMEFRAME", "1m").strip().lower() or "1m",
    timeframes=normalize_alert_timeframes(
        os.getenv("BACKEND_ALERTS_TIMEFRAMES", os.getenv("BACKEND_ALERTS_TIMEFRAME", "1m")).split(",")
    ),
    confluence_mode=(os.getenv("BACKEND_ALERTS_CONFLUENCE_MODE", "any").strip().lower() if os.getenv("BACKEND_ALERTS_CONFLUENCE_MODE", "any").strip().lower() in {"any", "all"} else "any"),
    alert_setups=normalize_alert_setups(os.getenv("BACKEND_ALERTS_ALERT_SETUPS", "").split(",")),
    poll_seconds=max(5, int(os.getenv("BACKEND_ALERTS_POLL_SECONDS", "5") or "5")),
    cooldown_seconds=max(30, int(os.getenv("BACKEND_ALERTS_COOLDOWN_SECONDS", "300") or "300")),
    lookback_bars=max(5, int(os.getenv("BACKEND_ALERTS_LOOKBACK_BARS", "8") or "8")),
    webhook_url=os.getenv("BACKEND_ALERTS_WEBHOOK_URL", "").strip() or None,
    notify_phone=os.getenv("BACKEND_ALERTS_NOTIFY_PHONE", "true").strip().lower() in {"1", "true", "yes", "on"},
    notify_webhook=os.getenv("BACKEND_ALERTS_NOTIFY_WEBHOOK", "false").strip().lower() in {"1", "true", "yes", "on"},
    alert_on_prealert=os.getenv("BACKEND_ALERTS_ALERT_ON_PREALERT", "false").strip().lower() in {"1", "true", "yes", "on"},
    min_score_confirmed=float(os.getenv("BACKEND_ALERTS_MIN_SCORE_CONFIRMED", "72") or "72"),
    min_score_prealert=float(os.getenv("BACKEND_ALERTS_MIN_SCORE_PREALERT", "58") or "58"),
    min_rvol=float(os.getenv("BACKEND_ALERTS_MIN_RVOL", "1.35") or "1.35"),
    require_vwap_reclaim=os.getenv("BACKEND_ALERTS_REQUIRE_VWAP_RECLAIM", "false").strip().lower() in {"1", "true", "yes", "on"},
    breakout_buffer_pct=float(os.getenv("BACKEND_ALERTS_BREAKOUT_BUFFER_PCT", "0.0005") or "0.0005"),
    structure_window=max(8, int(os.getenv("BACKEND_ALERTS_STRUCTURE_WINDOW", "12") or "12")),
    smart_scaling_enabled=os.getenv("BACKEND_ALERTS_SMART_SCALING_ENABLED", "true").strip().lower() in {"1", "true", "yes", "on"},
    use_scanner_symbols_when_empty=os.getenv("BACKEND_ALERTS_USE_SCANNER_SYMBOLS_WHEN_EMPTY", "false").strip().lower() in {"1", "true", "yes", "on"},
    max_dynamic_symbols=max(1, int(os.getenv("BACKEND_ALERTS_MAX_DYNAMIC_SYMBOLS", "8") or "8")),
    min_poll_seconds=max(10, int(os.getenv("BACKEND_ALERTS_MIN_POLL_SECONDS", "10") or "10")),
    max_poll_seconds=max(10, int(os.getenv("BACKEND_ALERTS_MAX_POLL_SECONDS", "45") or "45")),
)

backend_alert_task: Optional[asyncio.Task] = None
backend_alert_last_sent: Dict[str, datetime] = {}
backend_alert_last_check: Optional[datetime] = None
backend_alert_last_error: Optional[str] = None
backend_alert_last_results: List[Dict[str, Any]] = []
backend_alert_signal_state: Dict[str, Dict[str, Any]] = {}
backend_alert_last_alert: Optional[Dict[str, Any]] = None

# === USER-CREATED CHART OBJECT / STUDY ALERTS ===
# These alerts are deliberately independent of scanner/backend setup alerts.
# Right-clicking a horizontal line, trendline, rectangle zone, Fibonacci retracement, or
# supported study creates a persistent rule here. The background worker resolves
# moved drawings on every poll, so an alert follows the drawing if the user drags
# it later. Fibonacci level/zone prices are recalculated from the saved anchors.
CHART_OBJECT_ALERTS_FILE = APP_STATE_DIR / "chart_object_alerts.json"
CHART_OBJECT_ALERTS_LOCK_FILE = APP_STATE_DIR / "chart_object_alerts.lock"
CHART_OBJECT_ALERTS_LOCAL_LOCK = threading.RLock()
CHART_OBJECT_ALERT_POLL_SECONDS = max(10, int(os.getenv("CHART_OBJECT_ALERT_POLL_SECONDS", "15") or "15"))
# A drawing save is asynchronous in the browser.  Do not permanently disable a
# freshly-created alert just because the alert worker wins that race and checks
# before the drawing upsert reaches the backend.
CHART_OBJECT_ALERT_SOURCE_SYNC_GRACE_SECONDS = max(30, int(os.getenv("CHART_OBJECT_ALERT_SOURCE_SYNC_GRACE_SECONDS", "120") or "120"))
CHART_OBJECT_ALERT_SOURCE_SYNC_RETRIES = max(2, int(os.getenv("CHART_OBJECT_ALERT_SOURCE_SYNC_RETRIES", "8") or "8"))
CHART_OBJECT_ALERT_TIMEFRAMES = {"1m", "5m", "15m", "30m", "1h", "4h", "1d"}
CHART_OBJECT_ALERT_CONDITIONS = {
    "touches", "crosses_above", "crosses_below", "closes_above", "closes_below",
    "enters_zone", "exits_zone", "closes_inside_zone", "reclaims_above_zone",
}
CHART_OBJECT_ALERT_RECURRENCES = {"once", "once_per_bar"}
CHART_OBJECT_ALERT_STUDIES = {"vwap", "ema9", "ema20", "ema50"}
CHART_OBJECT_ALERT_FIB_MODES = {"level", "zone", "reclaim"}
CHART_OBJECT_ALERT_FIB_LEVEL_CONDITIONS = {"touches", "crosses_above", "crosses_below", "closes_above", "closes_below"}
CHART_OBJECT_ALERT_FIB_ZONE_CONDITIONS = {"enters_zone", "exits_zone", "closes_inside_zone"}
chart_object_alert_task: Optional[asyncio.Task] = None
chart_object_alert_last_check: Optional[datetime] = None
chart_object_alert_last_error: Optional[str] = None
chart_object_alert_last_alert: Optional[Dict[str, Any]] = None
CHART_OBJECT_ALERT_PHONE_TEST_COOLDOWN_SECONDS = 30.0
chart_object_alert_phone_test_lock = threading.Lock()
chart_object_alert_phone_test_last_sent_monotonic = 0.0

# === DEMAND-ZONE WATCHLIST PUSH ALERTS ===
# This path is intentionally independent from the manually armed generic alert
# symbols. The user explicitly wants every Manual Watchlist + Scanner Watchlist
# symbol watched for automatic multi-timeframe demand alerts.
DEMAND_ZONE_ALERT_ENABLED = os.getenv("DEMAND_ZONE_ALERT_ENABLED", "true").strip().lower() in {"1", "true", "yes", "on"}
DEMAND_ZONE_ALERT_NEAR_PCT = max(0.05, float(os.getenv("DEMAND_ZONE_APPROACH_PCT", "10.0") or "10.0"))
DEMAND_ZONE_ALERT_POLL_SECONDS = max(10, int(os.getenv("DEMAND_ZONE_ALERT_POLL_SECONDS", "15") or "15"))
DEMAND_ZONE_ALERT_MAX_BARS = max(120, min(1499, int(os.getenv("DEMAND_ZONE_ALERT_MAX_BARS", "1499") or "1499")))
DEMAND_ZONE_ALERT_INSIDE_COOLDOWN_SECONDS = max(300, int(os.getenv("DEMAND_ZONE_ALERT_INSIDE_COOLDOWN_SECONDS", "600") or "600"))
DEMAND_ZONE_ALERT_STATE_FILE = APP_STATE_DIR / "demand_zone_alert_state.json"

demand_zone_alert_task: Optional[asyncio.Task] = None
demand_stream = {"feed": None, "subscribed": 0, "last_trade_ms": None, "dropped": 0, "error": None}
demand_frames = {tf: {"zones": {}, "changes": {}, "refresh": None, "symbols": (), "error": None}
                 for tf in DEMAND_FRAMES}
demand_zone_alert_runtime_state: Dict[str, Dict[str, Any]] = {}
demand_zone_alert_last_check: Optional[datetime] = None
demand_zone_alert_last_zone_refresh: Optional[datetime] = None
demand_zone_alert_gate_counts = {"allowed": 0, "blocked": 0}
demand_zone_alert_last_error: Optional[str] = None
demand_zone_alert_last_alert: Optional[Dict[str, Any]] = None
demand_zone_alert_last_symbols: List[str] = []
demand_zone_alert_last_sources: Dict[str, List[str]] = {}


def _chart_object_alert_phone_configured() -> bool:
    return bool(
        os.getenv("PUSHOVER_USER_KEY", "").strip()
        and os.getenv("PUSHOVER_APP_TOKEN", "").strip()
    )


@contextmanager
def _locked_chart_object_alerts():
    with CHART_OBJECT_ALERTS_LOCAL_LOCK:
        lock_handle = CHART_OBJECT_ALERTS_LOCK_FILE.open("a+")
        try:
            if fcntl is not None:
                fcntl.flock(lock_handle.fileno(), fcntl.LOCK_EX)
            yield
        finally:
            if fcntl is not None:
                try:
                    fcntl.flock(lock_handle.fileno(), fcntl.LOCK_UN)
                except Exception:
                    pass
            lock_handle.close()


def _read_chart_object_alerts_unlocked() -> List[Dict[str, Any]]:
    if not CHART_OBJECT_ALERTS_FILE.exists():
        return []
    try:
        payload = json.loads(CHART_OBJECT_ALERTS_FILE.read_text(encoding="utf-8"))
        rows = payload.get("alerts") if isinstance(payload, dict) else payload
        return [row for row in (rows or []) if isinstance(row, dict)]
    except Exception as exc:
        print(f"[chart-object-alert] state load failed: {exc}", flush=True)
        return []


def _write_chart_object_alerts_unlocked(alerts: List[Dict[str, Any]]) -> None:
    payload = {
        "alerts": alerts,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    tmp = CHART_OBJECT_ALERTS_FILE.with_name(
        f"{CHART_OBJECT_ALERTS_FILE.name}.{os.getpid()}.{threading.get_ident()}.tmp"
    )
    tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    tmp.replace(CHART_OBJECT_ALERTS_FILE)


def load_chart_object_alerts() -> List[Dict[str, Any]]:
    with _locked_chart_object_alerts():
        return _read_chart_object_alerts_unlocked()


def save_chart_object_alerts(alerts: List[Dict[str, Any]]) -> None:
    with _locked_chart_object_alerts():
        _write_chart_object_alerts_unlocked(alerts)


def _clean_chart_object_alert_payload(payload: ChartObjectAlertCreatePayload) -> Dict[str, Any]:
    symbol = "".join(ch for ch in str(payload.symbol or "").upper().strip() if ch.isalpha() or ch == ".")
    timeframe = str(payload.timeframe or "15m").lower().strip()
    source_timeframe = str(payload.source_timeframe or timeframe).lower().strip() or timeframe
    source_type = str(payload.source_type or "").lower().strip()
    condition = str(payload.condition or "touches").lower().strip()
    recurrence = str(payload.recurrence or "once").lower().strip()
    source_id = str(payload.source_id or "").strip() or None
    study = str(payload.study or "").lower().strip() or None
    fib_mode = str(payload.fib_mode or "").lower().strip() or None

    if not symbol:
        raise HTTPException(status_code=400, detail="symbol is required")
    if timeframe not in CHART_OBJECT_ALERT_TIMEFRAMES:
        raise HTTPException(status_code=400, detail=f"Unsupported timeframe: {timeframe}")
    if source_type not in {"horizontal", "trendline", "rectangle", "fibonacci", "study"}:
        raise HTTPException(status_code=400, detail="source_type must be horizontal, trendline, rectangle, fibonacci, or study")
    if condition not in CHART_OBJECT_ALERT_CONDITIONS:
        raise HTTPException(status_code=400, detail=f"Unsupported condition: {condition}")
    if recurrence not in CHART_OBJECT_ALERT_RECURRENCES:
        raise HTTPException(status_code=400, detail=f"Unsupported recurrence: {recurrence}")
    if source_type in {"horizontal", "trendline", "rectangle", "fibonacci"} and not source_id:
        raise HTTPException(status_code=400, detail="source_id is required for drawing alerts")
    if source_type == "study" and study not in CHART_OBJECT_ALERT_STUDIES:
        raise HTTPException(status_code=400, detail=f"Unsupported study: {study}")

    fib_level_ratio = None
    fib_zone_ratio_a = None
    fib_zone_ratio_b = None
    if source_type == "fibonacci":
        if fib_mode not in CHART_OBJECT_ALERT_FIB_MODES:
            raise HTTPException(status_code=400, detail=f"Unsupported Fibonacci alert mode: {fib_mode}")
        try:
            if payload.fib_level_ratio is not None:
                fib_level_ratio = float(payload.fib_level_ratio)
            if payload.fib_zone_ratio_a is not None:
                fib_zone_ratio_a = float(payload.fib_zone_ratio_a)
            if payload.fib_zone_ratio_b is not None:
                fib_zone_ratio_b = float(payload.fib_zone_ratio_b)
        except Exception:
            raise HTTPException(status_code=400, detail="Invalid Fibonacci ratio")

        if fib_mode == "level":
            if fib_level_ratio is None or not (0.0 <= fib_level_ratio <= 1.0):
                raise HTTPException(status_code=400, detail="fib_level_ratio must be between 0 and 1")
            if condition not in CHART_OBJECT_ALERT_FIB_LEVEL_CONDITIONS:
                raise HTTPException(status_code=400, detail=f"Unsupported Fibonacci level condition: {condition}")
        else:
            if (
                fib_zone_ratio_a is None
                or fib_zone_ratio_b is None
                or not (0.0 <= fib_zone_ratio_a <= 1.0)
                or not (0.0 <= fib_zone_ratio_b <= 1.0)
                or abs(fib_zone_ratio_a - fib_zone_ratio_b) < 1e-9
            ):
                raise HTTPException(status_code=400, detail="Fibonacci zone requires two different ratios between 0 and 1")
            if fib_mode == "zone" and condition not in CHART_OBJECT_ALERT_FIB_ZONE_CONDITIONS:
                raise HTTPException(status_code=400, detail=f"Unsupported Fibonacci zone condition: {condition}")
            if fib_mode == "reclaim" and condition != "reclaims_above_zone":
                raise HTTPException(status_code=400, detail="Fibonacci reclaim alerts require reclaims_above_zone")

    price = None
    if payload.price is not None:
        try:
            price = float(payload.price)
        except Exception:
            price = None
        if price is not None and (price <= 0 or price >= 1_000_000):
            price = None

    now = datetime.now(timezone.utc).isoformat()
    alert_id = f"chart_alert_{int(time.time() * 1000)}_{os.getpid()}_{threading.get_ident()}"
    return {
        "id": alert_id,
        "symbol": symbol,
        "timeframe": timeframe,
        "source_timeframe": source_timeframe,
        "source_type": source_type,
        "source_id": source_id,
        "source_label": str(payload.source_label or source_type).strip()[:100],
        "study": study,
        "price": price,
        "fib_mode": fib_mode,
        "fib_level_ratio": fib_level_ratio,
        "fib_zone_ratio_a": fib_zone_ratio_a,
        "fib_zone_ratio_b": fib_zone_ratio_b,
        "condition": condition,
        "recurrence": recurrence,
        "notify_phone": bool(payload.notify_phone),
        "active": True,
        "status": "armed",
        "created_at": now,
        "updated_at": now,
        "last_triggered_at": None,
        "last_trigger_bar_time": None,
        "trigger_count": 0,
        "last_error": None,
        "source_missing_count": 0,
        "source_missing_since": None,
        "resolved_level": price,
        "resolved_zone_low": None,
        "resolved_zone_high": None,
    }


def _chart_object_alert_drawings(symbol: str, timeframe: str) -> List[Dict[str, Any]]:
    by_id: Dict[str, Dict[str, Any]] = {}
    for scope in ("shared", timeframe, "vela-alerts"):
        try:
            rows = _read_chart_document_cached(symbol, scope, "drawings").get("items") or []
        except Exception:
            rows = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            drawing_id = str(row.get("id") or "")
            if drawing_id:
                by_id[drawing_id] = row
    return list(by_id.values())


def _current_drawing_for_chart_alert(alert: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    source_id = str(alert.get("source_id") or "")
    if not source_id:
        return None
    source_timeframe = str(alert.get("source_timeframe") or alert.get("timeframe") or "15m")
    for drawing in _chart_object_alert_drawings(str(alert.get("symbol") or ""), source_timeframe):
        if str(drawing.get("id") or "") == source_id:
            return drawing
    return None


def _drawing_level_at_time(drawing: Dict[str, Any], chart_time_s: int) -> Optional[float]:
    drawing_type = str(drawing.get("type") or "")
    if drawing_type == "horizontal":
        return _safe_price(drawing.get("price")) or None
    if drawing_type != "trendline":
        return None

    p1 = drawing.get("p1") if isinstance(drawing.get("p1"), dict) else {}
    p2 = drawing.get("p2") if isinstance(drawing.get("p2"), dict) else {}
    try:
        t1 = float(p1.get("time"))
        t2 = float(p2.get("time"))
        price1 = float(p1.get("price"))
        price2 = float(p2.get("price"))
    except Exception:
        return None
    if not all(value == value for value in (t1, t2, price1, price2)) or price1 <= 0 or price2 <= 0:
        return None
    if t1 > 10_000_000_000:
        t1 /= 1000.0
    if t2 > 10_000_000_000:
        t2 /= 1000.0
    if t1 == t2:
        return price2
    start_time = min(t1, t2)
    end_time = max(t1, t2)
    style = drawing.get("style") if isinstance(drawing.get("style"), dict) else {}
    if float(chart_time_s) < start_time and not bool(style.get("extendLeft", False)):
        return None
    if float(chart_time_s) > end_time and not bool(style.get("extendRight", True)):
        return None
    return price1 + (price2 - price1) * ((float(chart_time_s) - t1) / (t2 - t1))


def _rectangle_zone_prices(
    drawing: Dict[str, Any],
    chart_time_s: Optional[int] = None,
) -> tuple[Optional[float], Optional[float]]:
    if str(drawing.get("type") or "") != "rectangle":
        return None, None

    p1 = drawing.get("p1") if isinstance(drawing.get("p1"), dict) else {}
    p2 = drawing.get("p2") if isinstance(drawing.get("p2"), dict) else {}
    try:
        price1 = float(p1.get("price"))
        price2 = float(p2.get("price"))
        time1 = float(p1.get("time"))
        time2 = float(p2.get("time"))
    except Exception:
        return None, None

    if (
        price1 <= 0
        or price2 <= 0
        or not all(value == value for value in (price1, price2, time1, time2))
    ):
        return None, None

    if time1 > 10_000_000_000:
        time1 /= 1000.0
    if time2 > 10_000_000_000:
        time2 /= 1000.0

    if chart_time_s is not None:
        start_time = min(time1, time2)
        end_time = max(time1, time2)
        style = drawing.get("style") if isinstance(drawing.get("style"), dict) else {}
        if float(chart_time_s) < start_time and not bool(style.get("extendLeft", False)):
            return None, None
        if float(chart_time_s) > end_time and not bool(style.get("extendRight", True)):
            return None, None

    return min(price1, price2), max(price1, price2)


def _chart_alert_timeframe_seconds(timeframe: str) -> int:
    return {
        "1m": 60,
        "5m": 5 * 60,
        "15m": 15 * 60,
        "30m": 30 * 60,
        "1h": 60 * 60,
        "4h": 4 * 60 * 60,
        "1d": 24 * 60 * 60,
    }.get(str(timeframe or "").lower().strip(), 60)


def _completed_chart_alert_bars(
    bars: List[Dict[str, Any]],
    timeframe: str,
) -> List[Dict[str, Any]]:
    if not bars:
        return bars

    last_time = _bar_time_seconds(bars[-1])
    if last_time <= 0:
        return bars

    duration = _chart_alert_timeframe_seconds(timeframe)
    now_s = time.time()
    # Give the feed a small grace period after the theoretical candle close.
    if now_s < last_time + duration + 2:
        return bars[:-1]
    return bars


def _fibonacci_level_price(drawing: Dict[str, Any], ratio: float) -> Optional[float]:
    if str(drawing.get("type") or "") != "fibonacci":
        return None
    p1 = drawing.get("p1") if isinstance(drawing.get("p1"), dict) else {}
    p2 = drawing.get("p2") if isinstance(drawing.get("p2"), dict) else {}
    try:
        start_price = float(p1.get("price"))
        end_price = float(p2.get("price"))
        ratio = float(ratio)
    except Exception:
        return None
    if start_price <= 0 or end_price <= 0 or not (0.0 <= ratio <= 1.0):
        return None
    # Match DrawingRenderer: ratio 0 is p2 and ratio 1 is p1.
    price = end_price - (end_price - start_price) * ratio
    return price if price > 0 and price == price else None


def _fibonacci_zone_prices(
    drawing: Dict[str, Any],
    ratio_a: float,
    ratio_b: float,
) -> tuple[Optional[float], Optional[float]]:
    price_a = _fibonacci_level_price(drawing, ratio_a)
    price_b = _fibonacci_level_price(drawing, ratio_b)
    if price_a is None or price_b is None:
        return None, None
    return min(price_a, price_b), max(price_a, price_b)


def _study_levels_for_chart_alert(study: str, bars: List[Dict[str, Any]]) -> tuple[Optional[float], Optional[float]]:
    if len(bars) < 2:
        return None, None
    study = str(study or "").lower().strip()

    if study.startswith("ema"):
        try:
            period = int(study[3:])
        except Exception:
            return None, None
        if period <= 0:
            return None, None
        multiplier = 2.0 / (period + 1.0)
        ema: Optional[float] = None
        values: List[float] = []
        for bar in bars:
            close = _safe_price(bar.get("close"))
            if close <= 0:
                continue
            ema = close if ema is None else close * multiplier + ema * (1.0 - multiplier)
            values.append(ema)
        if len(values) < 2:
            return None, None
        return values[-2], values[-1]

    if study == "vwap":
        pv = 0.0
        volume = 0.0
        values: List[float] = []
        for bar in bars:
            high = _safe_price(bar.get("high"))
            low = _safe_price(bar.get("low"))
            close = _safe_price(bar.get("close"))
            try:
                vol = max(0.0, float(bar.get("volume") or 0.0))
            except Exception:
                vol = 0.0
            if high <= 0 or low <= 0 or close <= 0 or vol <= 0:
                continue
            pv += ((high + low + close) / 3.0) * vol
            volume += vol
            values.append(pv / volume)
        if len(values) < 2:
            return None, None
        return values[-2], values[-1]

    return None, None


def _fetch_chart_object_alert_bars(symbol: str, timeframe: str) -> List[Dict[str, Any]]:
    timeframe = str(timeframe or "15m").lower().strip()
    if timeframe == "1d":
        lookback = "2y"
    elif timeframe == "4h":
        lookback = "180d"
    elif timeframe in {"1h", "30m"}:
        lookback = "60d"
    else:
        lookback = "20d"

    bars, _ = fetch_bars_range(symbol, timeframe, lookback=lookback, limit_bars=650, session="extended")
    return [
        {
            "time": bar.time,
            "open": bar.open,
            "high": bar.high,
            "low": bar.low,
            "close": bar.close,
            "volume": bar.volume,
        }
        for bar in bars
    ]


def _evaluate_chart_object_alert(alert: Dict[str, Any], bars: List[Dict[str, Any]]) -> Dict[str, Any]:
    condition = str(alert.get("condition") or "touches")
    requires_closed_bar = condition in {
        "closes_above",
        "closes_below",
        "closes_inside_zone",
        "exits_zone",
        "reclaims_above_zone",
    }
    evaluation_bars = (
        _completed_chart_alert_bars(bars, str(alert.get("timeframe") or "1m"))
        if requires_closed_bar
        else bars
    )

    if len(evaluation_bars) < 2:
        return {"triggered": False, "error": "not enough completed bars" if requires_closed_bar else "not enough bars"}

    prev = evaluation_bars[-2]
    last = evaluation_bars[-1]
    prev_close = _safe_price(prev.get("close"))
    prev_high = _safe_price(prev.get("high"))
    prev_low = _safe_price(prev.get("low"))
    close = _safe_price(last.get("close"))
    high = _safe_price(last.get("high"))
    low = _safe_price(last.get("low"))
    prev_time = _bar_time_seconds(prev)
    last_time = _bar_time_seconds(last)
    if min(prev_close, prev_high, prev_low, close, high, low) <= 0 or last_time <= 0:
        return {"triggered": False, "error": "invalid latest bar"}

    source_type = str(alert.get("source_type") or "")
    prev_level: Optional[float] = None
    curr_level: Optional[float] = None
    zone_low: Optional[float] = None
    zone_high: Optional[float] = None
    prev_zone_low: Optional[float] = None
    prev_zone_high: Optional[float] = None
    source_missing = False

    if source_type in {"horizontal", "trendline", "rectangle", "fibonacci"}:
        drawing = _current_drawing_for_chart_alert(alert)
        if drawing is None:
            source_missing = True
        elif source_type == "rectangle":
            prev_zone_low, prev_zone_high = _rectangle_zone_prices(drawing, prev_time)
            zone_low, zone_high = _rectangle_zone_prices(drawing, last_time)
            if zone_low is not None and zone_high is not None:
                curr_level = zone_high
            if prev_zone_low is not None and prev_zone_high is not None:
                prev_level = prev_zone_high
        elif source_type == "fibonacci":
            fib_mode = str(alert.get("fib_mode") or "level").lower().strip()
            if fib_mode == "level":
                ratio = alert.get("fib_level_ratio")
                try:
                    ratio_value = float(ratio)
                except Exception:
                    ratio_value = -1.0
                curr_level = _fibonacci_level_price(drawing, ratio_value)
                prev_level = curr_level
            else:
                try:
                    ratio_a = float(alert.get("fib_zone_ratio_a"))
                    ratio_b = float(alert.get("fib_zone_ratio_b"))
                except Exception:
                    ratio_a = -1.0
                    ratio_b = -1.0
                zone_low, zone_high = _fibonacci_zone_prices(drawing, ratio_a, ratio_b)
                prev_zone_low, prev_zone_high = zone_low, zone_high
                if zone_low is not None and zone_high is not None:
                    curr_level = zone_high
                    prev_level = zone_high
        else:
            prev_level = _drawing_level_at_time(drawing, prev_time)
            curr_level = _drawing_level_at_time(drawing, last_time)
    elif source_type == "study":
        prev_level, curr_level = _study_levels_for_chart_alert(str(alert.get("study") or ""), bars)

    if source_missing:
        return {"triggered": False, "source_missing": True, "bar_time": last_time}

    zone_condition = (
        source_type == "rectangle"
        or condition in {"enters_zone", "exits_zone", "closes_inside_zone", "reclaims_above_zone"}
    )

    if zone_condition:
        if zone_low is None or zone_high is None or zone_low <= 0 or zone_high <= 0:
            return {"triggered": False, "error": "zone unavailable", "bar_time": last_time}

        effective_prev_low = prev_zone_low if prev_zone_low is not None else zone_low
        effective_prev_high = prev_zone_high if prev_zone_high is not None else zone_high
        prev_overlaps = prev_low <= effective_prev_high and prev_high >= effective_prev_low
        curr_overlaps = low <= zone_high and high >= zone_low
        prev_inside = effective_prev_low <= prev_close <= effective_prev_high
        curr_inside = zone_low <= close <= zone_high

        if condition == "enters_zone":
            triggered = (not prev_overlaps) and curr_overlaps
        elif condition == "exits_zone":
            triggered = prev_inside and not curr_inside
        elif condition == "closes_inside_zone":
            triggered = curr_inside
        elif condition == "crosses_above":
            # Crossing is intrabar: the candle trades through the box's upper edge.
            triggered = prev_close <= effective_prev_high and high > zone_high
        elif condition == "crosses_below":
            # Crossing is intrabar: the candle trades through the box's lower edge.
            triggered = prev_close >= effective_prev_low and low < zone_low
        elif condition == "closes_above":
            triggered = close > zone_high
        elif condition == "closes_below":
            triggered = close < zone_low
        elif condition == "reclaims_above_zone":
            # Bullish reclaim: either this candle trades into the zone and closes
            # back above it, or price was inside/below the zone on the prior bar
            # and the current candle closes back above the upper boundary.
            same_bar_reclaim = curr_overlaps and close > zone_high
            later_reclaim = prev_close <= effective_prev_high and close > zone_high
            triggered = same_bar_reclaim or later_reclaim
        else:
            triggered = False

        return {
            "triggered": bool(triggered),
            "bar_time": last_time,
            "prev_level": zone_high,
            "level": zone_high,
            "zone_low": zone_low,
            "zone_high": zone_high,
            "prev_close": prev_close,
            "close": close,
            "high": high,
            "low": low,
        }

    if prev_level is None or curr_level is None or prev_level <= 0 or curr_level <= 0:
        return {"triggered": False, "error": "alert level unavailable", "bar_time": last_time}

    if condition == "touches":
        triggered = low <= curr_level <= high
    elif condition == "crosses_above":
        triggered = prev_close <= prev_level and close > curr_level
    elif condition == "crosses_below":
        triggered = prev_close >= prev_level and close < curr_level
    elif condition == "closes_above":
        triggered = close > curr_level
    elif condition == "closes_below":
        triggered = close < curr_level
    else:
        triggered = False

    return {
        "triggered": bool(triggered),
        "bar_time": last_time,
        "prev_level": prev_level,
        "level": curr_level,
        "zone_low": None,
        "zone_high": None,
        "prev_close": prev_close,
        "close": close,
        "high": high,
        "low": low,
    }


def _chart_object_alert_condition_label(condition: str) -> str:
    return {
        "touches": "touched",
        "crosses_above": "crossed above",
        "crosses_below": "crossed below",
        "closes_above": "closed above",
        "closes_below": "closed below",
        "enters_zone": "entered",
        "exits_zone": "exited",
        "closes_inside_zone": "closed inside",
        "reclaims_above_zone": "reclaimed above",
    }.get(condition, condition.replace("_", " "))


async def run_chart_object_alert_loop() -> None:
    global chart_object_alert_last_check, chart_object_alert_last_error, chart_object_alert_last_alert
    print("[chart-object-alert] started", flush=True)

    while True:
        try:
            alerts = load_chart_object_alerts()
            active = [row for row in alerts if bool(row.get("active", True))]
            if not active:
                chart_object_alert_last_check = datetime.now(timezone.utc)
                chart_object_alert_last_error = None
                await asyncio.sleep(CHART_OBJECT_ALERT_POLL_SECONDS)
                continue

            grouped: Dict[str, List[Dict[str, Any]]] = {}
            for row in active:
                key = f"{str(row.get('symbol') or '').upper()}::{str(row.get('timeframe') or '15m').lower()}"
                grouped.setdefault(key, []).append(row)

            changed = False
            by_id = {str(row.get("id") or ""): row for row in alerts}

            for rows in grouped.values():
                sample = rows[0]
                symbol = str(sample.get("symbol") or "").upper()
                timeframe = str(sample.get("timeframe") or "15m").lower()
                try:
                    bars = await asyncio.to_thread(_fetch_chart_object_alert_bars, symbol, timeframe)
                except Exception as exc:
                    for row in rows:
                        target = by_id.get(str(row.get("id") or ""))
                        if target is not None:
                            target["last_error"] = str(exc)
                            target["status"] = "data_error"
                            target["updated_at"] = datetime.now(timezone.utc).isoformat()
                            changed = True
                    continue

                for row in rows:
                    target = by_id.get(str(row.get("id") or ""))
                    if target is None or not bool(target.get("active", True)):
                        continue
                    result = _evaluate_chart_object_alert(target, bars)
                    bar_time = int(result.get("bar_time") or 0)

                    if result.get("source_missing"):
                        # The frontend saves drawings asynchronously (normally ~120 ms).
                        # A chart-alert POST can arrive first, especially when Gunicorn
                        # routes the two requests to different workers.  The old behavior
                        # permanently disabled the alert on the very first miss.  Give
                        # cloud drawing sync a grace window before deciding the source was
                        # truly deleted.
                        now_dt = datetime.now(timezone.utc)
                        now_iso = now_dt.isoformat()
                        misses = int(target.get("source_missing_count") or 0) + 1
                        target["source_missing_count"] = misses
                        if not target.get("source_missing_since"):
                            target["source_missing_since"] = now_iso

                        created_age_seconds = 0.0
                        try:
                            created_at = datetime.fromisoformat(str(target.get("created_at") or "").replace("Z", "+00:00"))
                            if created_at.tzinfo is None:
                                created_at = created_at.replace(tzinfo=timezone.utc)
                            created_age_seconds = max(0.0, (now_dt - created_at).total_seconds())
                        except Exception:
                            created_age_seconds = 0.0

                        still_syncing = (
                            misses < CHART_OBJECT_ALERT_SOURCE_SYNC_RETRIES
                            or created_age_seconds < CHART_OBJECT_ALERT_SOURCE_SYNC_GRACE_SECONDS
                        )
                        if still_syncing:
                            target["status"] = "waiting_source_sync"
                            target["last_error"] = (
                                f"Waiting for drawing sync ({misses}/{CHART_OBJECT_ALERT_SOURCE_SYNC_RETRIES})."
                            )
                        else:
                            target["active"] = False
                            target["status"] = "source_deleted"
                            target["last_error"] = "The drawing attached to this alert could not be found after the sync grace period."
                        target["updated_at"] = now_iso
                        changed = True
                        continue

                    if target.get("source_missing_count") or target.get("source_missing_since"):
                        target["source_missing_count"] = 0
                        target["source_missing_since"] = None
                        changed = True

                    if result.get("error"):
                        target["status"] = "waiting"
                        target["last_error"] = str(result.get("error"))
                        target["updated_at"] = datetime.now(timezone.utc).isoformat()
                        changed = True
                        continue

                    resolved_level = result.get("level")
                    resolved_zone_low = result.get("zone_low")
                    resolved_zone_high = result.get("zone_high")
                    if (
                        target.get("resolved_level") != resolved_level
                        or target.get("resolved_zone_low") != resolved_zone_low
                        or target.get("resolved_zone_high") != resolved_zone_high
                    ):
                        target["resolved_level"] = resolved_level
                        target["resolved_zone_low"] = resolved_zone_low
                        target["resolved_zone_high"] = resolved_zone_high
                        target["updated_at"] = datetime.now(timezone.utc).isoformat()
                        changed = True
                    target["last_error"] = None
                    target["status"] = "armed"

                    if not bool(result.get("triggered")):
                        continue
                    if bar_time and int(target.get("last_trigger_bar_time") or 0) == bar_time:
                        continue

                    level = float(result.get("level") or 0.0)
                    close = float(result.get("close") or 0.0)
                    label = str(target.get("source_label") or target.get("source_type") or "Chart alert")
                    condition = str(target.get("condition") or "touches")
                    source_timeframe = str(target.get("source_timeframe") or timeframe)
                    title = f"{symbol} Chart Alert · {timeframe}"
                    timeframe_context = (
                        f"{timeframe} trigger (drawn {source_timeframe})"
                        if source_timeframe != timeframe
                        else timeframe
                    )
                    zone_low = result.get("zone_low")
                    zone_high = result.get("zone_high")
                    if zone_low is not None and zone_high is not None:
                        message = (
                            f"{symbol} {_chart_object_alert_condition_label(condition)} {label} "
                            f"${float(zone_low):.4f}-${float(zone_high):.4f} on {timeframe_context} | last {close:.4f}"
                        )
                    else:
                        message = (
                            f"{symbol} {_chart_object_alert_condition_label(condition)} {label} "
                            f"at {level:.4f} on {timeframe_context} | last {close:.4f}"
                        )

                    if bool(target.get("notify_phone", True)):
                        try:
                            await asyncio.to_thread(send_pushover_alert, title, message, 1)
                        except Exception as exc:
                            target["status"] = "delivery_error"
                            target["last_error"] = str(exc)
                            target["updated_at"] = datetime.now(timezone.utc).isoformat()
                            changed = True
                            continue

                    now_iso = datetime.now(timezone.utc).isoformat()
                    target["last_triggered_at"] = now_iso
                    target["last_trigger_bar_time"] = bar_time
                    target["trigger_count"] = int(target.get("trigger_count") or 0) + 1
                    target["status"] = "triggered"
                    target["updated_at"] = now_iso
                    if str(target.get("recurrence") or "once") == "once":
                        target["active"] = False
                    changed = True
                    chart_object_alert_last_alert = {
                        "id": target.get("id"),
                        "symbol": symbol,
                        "timeframe": timeframe,
                        "source_timeframe": source_timeframe,
                        "source_label": label,
                        "condition": condition,
                        "level": level,
                        "zone_low": result.get("zone_low"),
                        "zone_high": result.get("zone_high"),
                        "close": close,
                        "sent_at": now_iso,
                    }
                    print(
                        f"[chart-object-alert] sent symbol={symbol} timeframe={timeframe} "
                        f"condition={condition} level={level:.4f}",
                        flush=True,
                    )

            if changed:
                save_chart_object_alerts(list(by_id.values()))
            chart_object_alert_last_check = datetime.now(timezone.utc)
            chart_object_alert_last_error = None
        except asyncio.CancelledError:
            print("[chart-object-alert] cancelled", flush=True)
            raise
        except Exception as exc:
            chart_object_alert_last_error = str(exc)
            print(f"[chart-object-alert] error: {exc}", flush=True)
            traceback.print_exc()

        await asyncio.sleep(CHART_OBJECT_ALERT_POLL_SECONDS)


def start_chart_object_alert_task_if_needed() -> None:
    global chart_object_alert_task
    if chart_object_alert_task and not chart_object_alert_task.done():
        return

    # On production Linux/Gunicorn only the process holding the background
    # worker lock should run polling loops.  Previously any API worker that
    # handled POST /chart-alerts could start its own duplicate loop, which also
    # made the drawing-save race above much more likely.
    if fcntl is not None and not BACKGROUND_LOCK_HELD:
        return

    try:
        loop = asyncio.get_running_loop()
        chart_object_alert_task = loop.create_task(run_chart_object_alert_loop())
        return
    except RuntimeError:
        pass

    loop = BACKGROUND_EVENT_LOOP
    if loop is not None and loop.is_running():
        def _start_on_loop() -> None:
            global chart_object_alert_task
            if chart_object_alert_task and not chart_object_alert_task.done():
                return
            chart_object_alert_task = loop.create_task(run_chart_object_alert_loop())
        loop.call_soon_threadsafe(_start_on_loop)


async def stop_chart_object_alert_task() -> None:
    global chart_object_alert_task
    task = chart_object_alert_task
    chart_object_alert_task = None
    if task and not task.done():
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


# === BACKGROUND SCANNER CACHE STATE ===
# Runs scanner in the backend so pages can read cached results without hammering Alpaca.
scanner_task: Optional[asyncio.Task] = None
scanner_cache: Optional[Dict[str, Any]] = None
scanner_caches: Dict[str, Dict[str, Any]] = {}
scanner_cache_errors: Dict[str, str] = {}
scanner_cache_last_runs: Dict[str, datetime] = {}
scanner_last_run: Optional[datetime] = None
scanner_last_error: Optional[str] = None
scanner_last_status: str = "stopped"
scanner_run_count: int = 0
scanner_last_auto_ah_save_date: Optional[str] = None


# === AUTO TRADE STATE (paper-first guarded execution) ===
class AutoTradeConfig(BaseModel):
    enabled: bool = False
    mode: str = "paper"  # hard-guarded to paper unless allow_live=True
    allow_live: bool = False
    source: str = "manual"  # manual | scanner | both
    strategy: str = "six_seven"  # six_seven | five_am_sweep
    timeframe: str = "1m"
    sizing_mode: str = "dollars"  # dollars | shares
    trade_amount: float = 500.0
    fixed_shares: int = 100
    max_active_trades: int = 1
    min_profit_range: float = 0.15
    sweep_buffer_pct: float = 0.001
    stop_buffer_pct: float = 0.002
    target_r: float = 2.0
    entry_timeout_minutes: int = 12
    poll_seconds: int = 10
    extended_hours: bool = False
    max_symbols: int = 12
    require_flat_account: bool = True
    max_signal_age_bars: int = 3
    runner_mode: str = "off"  # off | scale_trail
    scale_out_pct: float = 0.50
    trail_lookback_bars: int = 2
    trail_buffer_pct: float = 0.002


class AutoTradeConfigUpdate(BaseModel):
    enabled: Optional[bool] = None
    mode: Optional[str] = None
    allow_live: Optional[bool] = None
    source: Optional[str] = None
    strategy: Optional[str] = None
    timeframe: Optional[str] = None
    sizing_mode: Optional[str] = None
    trade_amount: Optional[float] = None
    fixed_shares: Optional[int] = None
    max_active_trades: Optional[int] = None
    min_profit_range: Optional[float] = None
    sweep_buffer_pct: Optional[float] = None
    stop_buffer_pct: Optional[float] = None
    target_r: Optional[float] = None
    entry_timeout_minutes: Optional[int] = None
    poll_seconds: Optional[int] = None
    extended_hours: Optional[bool] = None
    max_symbols: Optional[int] = None
    require_flat_account: Optional[bool] = None
    max_signal_age_bars: Optional[int] = None
    runner_mode: Optional[str] = None
    scale_out_pct: Optional[float] = None
    trail_lookback_bars: Optional[int] = None
    trail_buffer_pct: Optional[float] = None


auto_trade_config = AutoTradeConfig()
auto_trade_task: Optional[asyncio.Task] = None
auto_trade_last_check: Optional[datetime] = None
auto_trade_last_error: Optional[str] = None
auto_trade_last_status: str = "stopped"
auto_trade_last_skip: Optional[Dict[str, Any]] = None
auto_trade_last_signal: Optional[Dict[str, Any]] = None
auto_trade_last_order: Optional[Dict[str, Any]] = None
auto_trade_history: List[Dict[str, Any]] = []
auto_trade_fired_signal_ids: Dict[str, str] = {}
auto_trade_runner_states: Dict[str, Dict[str, Any]] = {}


def _auto_trade_log(event: Dict[str, Any]) -> None:
    event = {**event, "ts": datetime.now(timezone.utc).isoformat()}
    auto_trade_history.append(event)
    if len(auto_trade_history) > 100:
        del auto_trade_history[:-100]


def _auto_trade_status_payload() -> Dict[str, Any]:
    return {
        "config": auto_trade_config.dict(),
        "running": bool(auto_trade_task and not auto_trade_task.done()),
        "status": auto_trade_last_status,
        "last_check": auto_trade_last_check.isoformat() if auto_trade_last_check else None,
        "last_error": auto_trade_last_error,
        "last_skip": auto_trade_last_skip,
        "last_signal": auto_trade_last_signal,
        "last_order": auto_trade_last_order,
        "runner_states": auto_trade_runner_states,
        "history": auto_trade_history[-30:],
    }


def _apply_auto_trade_update(update: AutoTradeConfigUpdate) -> None:
    data = update.dict(exclude_unset=True)
    for key, value in data.items():
        if key == "mode":
            value = str(value or "paper").lower().strip()
            if value not in {"paper", "live"}:
                raise HTTPException(status_code=400, detail="mode must be paper or live")
        if key == "source":
            value = str(value or "manual").lower().strip()
            if value not in {"manual", "scanner", "both"}:
                raise HTTPException(status_code=400, detail="source must be manual, scanner, or both")
        if key == "strategy":
            value = str(value or "six_seven").lower().strip()
            if value not in {"six_seven", "five_am_sweep"}:
                raise HTTPException(status_code=400, detail="strategy must be six_seven or five_am_sweep")
        if key == "timeframe":
            value = str(value or "1m").lower().strip()
            if value not in {"1m", "5m", "15m"}:
                raise HTTPException(status_code=400, detail="timeframe must be 1m, 5m, or 15m")
        if key == "sizing_mode":
            value = str(value or "dollars").lower().strip()
            if value not in {"dollars", "shares"}:
                raise HTTPException(status_code=400, detail="sizing_mode must be dollars or shares")
        if key == "runner_mode":
            value = str(value or "off").lower().strip()
            if value not in {"off", "scale_trail"}:
                raise HTTPException(status_code=400, detail="runner_mode must be off or scale_trail")
        if key in {"trade_amount", "min_profit_range", "sweep_buffer_pct", "stop_buffer_pct", "trail_buffer_pct", "target_r"}:
            value = max(0.0, float(value))
        if key == "entry_timeout_minutes":
            value = max(1, int(value))
        if key == "scale_out_pct":
            value = max(0.1, min(0.9, float(value)))
        if key in {"fixed_shares", "max_active_trades", "poll_seconds", "max_symbols", "max_signal_age_bars", "trail_lookback_bars"}:
            value = max(1, int(value))
        setattr(auto_trade_config, key, value)

    # hard safety: live cannot be enabled by accident from the simple UI
    if auto_trade_config.mode == "live" and not auto_trade_config.allow_live:
        auto_trade_config.enabled = False
        raise HTTPException(status_code=400, detail="Auto trade live mode is locked. Keep mode paper or explicitly allow_live first.")


def _load_auto_trade_manual_symbols() -> List[str]:
    try:
        if not ALPACA_APP_STATE_FILE.exists():
            return []
        data = json.loads(ALPACA_APP_STATE_FILE.read_text(encoding="utf-8"))
        manual = data.get("manualWatchlist") if isinstance(data, dict) else []
        selected = data.get("selectedSymbol") if isinstance(data, dict) else None
        return _normalize_symbol_list([*(manual or []), selected or ""])
    except Exception:
        return []


def _load_auto_trade_scanner_symbols() -> List[str]:
    rows = (scanner_cache or {}).get("rows") if isinstance(scanner_cache, dict) else []
    symbols = [str(row.get("symbol") or "") for row in rows or [] if isinstance(row, dict)]
    return _normalize_symbol_list(symbols)


def _auto_trade_symbols() -> List[str]:
    source = auto_trade_config.source
    symbols: List[str] = []
    if source in {"manual", "both"}:
        symbols.extend(_load_auto_trade_manual_symbols())
    if source in {"scanner", "both"}:
        symbols.extend(_load_auto_trade_scanner_symbols())
    return _normalize_symbol_list(symbols)[: max(1, int(auto_trade_config.max_symbols))]


def _bar_et_datetime(row: Dict[str, Any]) -> datetime:
    raw = int(float(row.get("time", row.get("t", 0)) or 0))
    if raw < 10_000_000_000:
        raw *= 1000
    return datetime.fromtimestamp(raw / 1000, ET)


def _find_bullish_six_seven_signal(symbol: str, timeframe: str) -> Optional[Dict[str, Any]]:
    bars = fetch_signal_bars(symbol, timeframe)
    if len(bars) < 20:
        return None

    latest_day = _bar_et_datetime(bars[-1]).date()
    day_bars = [b for b in bars if _bar_et_datetime(b).date() == latest_day]
    range_bars = []
    after_bars = []
    for bar in day_bars:
        dt = _bar_et_datetime(bar)
        hhmm = dt.hour * 100 + dt.minute
        if 900 <= hhmm < 1000:
            range_bars.append(bar)
        elif hhmm >= 1000:
            after_bars.append(bar)

    if not range_bars or not after_bars:
        return None

    range_low = min(_safe_price(b.get("low")) for b in range_bars)
    range_close = _safe_price(range_bars[-1].get("close"))
    if range_low <= 0 or range_close <= 0 or range_close <= range_low:
        return None

    min_range = float(auto_trade_config.min_profit_range)
    profit_range = range_close - range_low
    if profit_range < min_range:
        return {
            "symbol": symbol.upper(),
            "tradable": False,
            "skip_reason": f"range too small: ${profit_range:.2f} < ${min_range:.2f}",
            "entry_price": round(range_low, 4),
            "target_price": round(range_close, 4),
            "profit_range": round(profit_range, 4),
        }

    threshold = range_low * (1.0 - float(auto_trade_config.sweep_buffer_pct))
    sweep_low: Optional[float] = None
    signal_bar_index: Optional[int] = None
    signal_bar: Optional[Dict[str, Any]] = None

    for idx, bar in enumerate(after_bars):
        low = _safe_price(bar.get("low"))
        close = _safe_price(bar.get("close"))
        if low < threshold:
            sweep_low = low if sweep_low is None else min(sweep_low, low)
        if sweep_low is not None and close > range_low:
            signal_bar_index = idx
            signal_bar = bar

    if signal_bar is None or signal_bar_index is None or sweep_low is None:
        return None

    bars_since = len(after_bars) - 1 - signal_bar_index
    if bars_since > max(1, int(auto_trade_config.max_signal_age_bars)):
        return None

    signal_dt = _bar_et_datetime(signal_bar)
    signal_id = f"six_seven_bull::{symbol.upper()}::{latest_day.isoformat()}::{int(float(signal_bar.get('time', signal_bar.get('t', 0)) or 0))}"
    entry_price = round(range_low, 4)
    target_price = round(range_close, 4)
    stop_price = round(float(sweep_low) * (1.0 - float(auto_trade_config.stop_buffer_pct)), 4)

    return {
        "symbol": symbol.upper(),
        "tradable": True,
        "signal_id": signal_id,
        "setup": "bullish_6_7_low_sweep_retest",
        "timeframe": timeframe,
        "signal_time": signal_dt.isoformat(),
        "entry_price": entry_price,
        "target_price": target_price,
        "stop_price": stop_price,
        "range_low": round(range_low, 4),
        "range_close": target_price,
        "sweep_low": round(float(sweep_low), 4),
        "profit_range": round(target_price - entry_price, 4),
        "bars_since_signal": bars_since,
    }



def _find_bullish_five_am_sweep_signal(symbol: str, timeframe: str) -> Optional[Dict[str, Any]]:
    """Find 5AM Pacific low sweep reclaim.

    Long-only first version:
    - 5:00-6:00 AM Pacific range = 8:00-9:00 AM Eastern.
    - Price sweeps below the 5AM low.
    - Candle closes back above the 5AM low.
    - Entry = reclaim candle close.
    - Stop = sweep candle low minus buffer.
    - Target = entry + target_r * risk.
    """
    normalized_tf = str(timeframe or "15m").lower().strip()
    if normalized_tf not in {"1m", "5m", "15m"}:
        normalized_tf = "15m"

    bars = fetch_signal_bars(symbol, normalized_tf)
    if len(bars) < 20:
        return None

    latest_day = _bar_et_datetime(bars[-1]).date()
    day_bars = [b for b in bars if _bar_et_datetime(b).date() == latest_day]
    if not day_bars:
        return None

    range_bars = []
    after_bars = []
    for bar in day_bars:
        dt = _bar_et_datetime(bar)
        hhmm = dt.hour * 100 + dt.minute
        if 800 <= hhmm < 900:
            range_bars.append(bar)
        elif hhmm >= 900:
            after_bars.append(bar)

    if not range_bars or not after_bars:
        return None

    range_low = min(_safe_price(b.get("low")) for b in range_bars)
    range_high = max(_safe_price(b.get("high")) for b in range_bars)
    if range_low <= 0 or range_high <= 0 or range_high <= range_low:
        return None

    threshold = range_low * (1.0 - float(auto_trade_config.sweep_buffer_pct))
    sweep_low: Optional[float] = None
    signal_bar_index: Optional[int] = None
    signal_bar: Optional[Dict[str, Any]] = None

    for idx, bar in enumerate(after_bars):
        low = _safe_price(bar.get("low"))
        close = _safe_price(bar.get("close"))
        if low < threshold:
            sweep_low = low if sweep_low is None else min(sweep_low, low)
        if sweep_low is not None and close > range_low:
            signal_bar_index = idx
            signal_bar = bar
            break

    if signal_bar is None or signal_bar_index is None or sweep_low is None:
        return None

    bars_since = len(after_bars) - 1 - signal_bar_index
    if bars_since > max(1, int(auto_trade_config.max_signal_age_bars)):
        return None

    entry_price = _safe_price(signal_bar.get("close"))
    stop_price = round(float(sweep_low) * (1.0 - float(auto_trade_config.stop_buffer_pct)), 4)
    risk = entry_price - stop_price
    if risk <= 0:
        return None

    if risk < float(auto_trade_config.min_profit_range):
        return {
            "symbol": symbol.upper(),
            "tradable": False,
            "skip_reason": f"risk too small: ${risk:.2f} < ${float(auto_trade_config.min_profit_range):.2f}",
            "entry_price": round(entry_price, 4),
            "stop_price": stop_price,
            "risk": round(risk, 4),
        }

    target_price = round(entry_price + risk * float(auto_trade_config.target_r), 4)
    signal_dt = _bar_et_datetime(signal_bar)
    raw_time = int(float(signal_bar.get("time", signal_bar.get("t", 0)) or 0))
    signal_id = f"five_am_low_sweep::{symbol.upper()}::{latest_day.isoformat()}::{raw_time}"

    return {
        "symbol": symbol.upper(),
        "tradable": True,
        "signal_id": signal_id,
        "setup": "bullish_5am_low_sweep_reclaim",
        "strategy": "five_am_sweep",
        "timeframe": normalized_tf,
        "signal_time": signal_dt.isoformat(),
        "entry_price": round(entry_price, 4),
        "target_price": target_price,
        "stop_price": stop_price,
        "range_low": round(range_low, 4),
        "range_high": round(range_high, 4),
        "sweep_low": round(float(sweep_low), 4),
        "risk": round(risk, 4),
        "target_r": float(auto_trade_config.target_r),
        "bars_since_signal": bars_since,
        "synthetic_bracket": True,
        "extended_hours": True,
    }


def _auto_trade_active_count(positions: List[Dict[str, Any]], orders: List[Dict[str, Any]]) -> int:
    open_orders = [o for o in orders or [] if str(o.get("status") or "").lower() not in {"filled", "canceled", "expired", "rejected"}]
    open_positions = []
    for p in positions or []:
        try:
            qty = abs(float(p.get("qty") or 0))
        except Exception:
            qty = 0.0
        if qty > 0:
            open_positions.append(p)
    if auto_trade_config.require_flat_account:
        return len(open_orders) + len(open_positions)
    auto_orders = [o for o in open_orders if str(o.get("client_order_id") or "").startswith("autotrade_")]
    return len(auto_orders)


def _auto_trade_required_qty(entry_price: float, buying_power: float) -> int:
    if auto_trade_config.sizing_mode == "shares":
        qty = int(auto_trade_config.fixed_shares)
        required = qty * entry_price
        if required > buying_power:
            return 0
        return max(0, qty)
    dollars = min(float(auto_trade_config.trade_amount), buying_power)
    return max(0, int(dollars // entry_price))


def _auto_trade_try_execute(symbol: str) -> Dict[str, Any]:
    strategy = str(auto_trade_config.strategy or "six_seven").lower().strip()

    if strategy == "five_am_sweep":
        if auto_trade_config.mode != "paper":
            return {"symbol": symbol.upper(), "action": "skip", "reason": "5AM sweep strategy is paper-only for now"}
        signal = _find_bullish_five_am_sweep_signal(symbol, "15m")
        no_signal_reason = "no fresh bullish 5AM low sweep reclaim"
    else:
        signal = _find_bullish_six_seven_signal(symbol, auto_trade_config.timeframe)
        no_signal_reason = "no fresh bullish 6-7 sweep"

    if not signal:
        return {"symbol": symbol.upper(), "action": "none", "reason": no_signal_reason}
    if not signal.get("tradable"):
        return {"symbol": symbol.upper(), "action": "skip", "reason": signal.get("skip_reason"), "signal": signal}

    signal_id = str(signal.get("signal_id"))
    if auto_trade_fired_signal_ids.get(symbol.upper()) == signal_id:
        return {"symbol": symbol.upper(), "action": "skip", "reason": "signal already handled", "signal": signal}

    mode = auto_trade_config.mode
    if mode == "live" and not auto_trade_config.allow_live:
        return {"symbol": symbol.upper(), "action": "skip", "reason": "live mode locked", "signal": signal}

    service = get_alpaca_service(mode)
    account = service.get_account()
    positions = service.get_positions()
    orders = service.get_orders(status="open", limit=100, nested=True)

    active_count = _auto_trade_active_count(positions, orders)
    if active_count >= int(auto_trade_config.max_active_trades):
        return {"symbol": symbol.upper(), "action": "skip", "reason": "active trade/order lockout", "active_count": active_count, "signal": signal}

    buying_power = _safe_price(account.get("buying_power"), default=_safe_price(account.get("cash")))
    entry_price = float(signal["entry_price"])
    qty = _auto_trade_required_qty(entry_price, buying_power)
    if qty <= 0:
        return {"symbol": symbol.upper(), "action": "skip", "reason": "insufficient buying power", "buying_power": buying_power, "signal": signal}

    client_order_id = f"autotrade_{strategy}_{symbol.upper()}_{int(datetime.now(timezone.utc).timestamp())}"

    if strategy == "five_am_sweep":
        order = service.place_order(
            symbol=symbol,
            side="buy",
            order_type="limit",
            time_in_force="day",
            qty=qty,
            limit_price=entry_price,
            extended_hours=True,
            client_order_id=client_order_id,
        )
        auto_trade_runner_states[symbol.upper()] = {
            "phase": "five_am_entry_submitted",
            "strategy": "five_am_sweep",
            "symbol": symbol.upper(),
            "signal_id": signal_id,
            "entry_order_id": order.get("id"),
            "entry_price": entry_price,
            "target_price": float(signal["target_price"]),
            "stop_price": float(signal["stop_price"]),
            "qty": qty,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "expires_at": (datetime.now(timezone.utc) + timedelta(minutes=max(1, int(auto_trade_config.entry_timeout_minutes)))).isoformat(),
            "extended_hours": True,
            "signal": signal,
        }
        auto_trade_fired_signal_ids[symbol.upper()] = signal_id
        return {
            "symbol": symbol.upper(),
            "action": "ordered",
            "qty": qty,
            "order": order,
            "signal": signal,
            "strategy": strategy,
            "synthetic_bracket": True,
        }

    if auto_trade_config.runner_mode == "scale_trail" and qty >= 2:
        # Runner mode: place the entry only. Once it fills, the loop submits
        # a 50% OCO target/stop and a separate dynamic runner stop for the rest.
        order = service.place_order(
            symbol=symbol,
            side="buy",
            order_type="limit",
            time_in_force="day",
            qty=qty,
            limit_price=entry_price,
            extended_hours=bool(auto_trade_config.extended_hours),
            client_order_id=client_order_id,
        )
        auto_trade_runner_states[symbol.upper()] = {
            "phase": "entry_submitted",
            "symbol": symbol.upper(),
            "signal_id": signal_id,
            "entry_order_id": order.get("id"),
            "entry_price": entry_price,
            "target_price": float(signal["target_price"]),
            "stop_price": float(signal["stop_price"]),
            "qty": qty,
            "scale_qty": max(1, int(qty * float(auto_trade_config.scale_out_pct))),
            "runner_qty": max(1, qty - max(1, int(qty * float(auto_trade_config.scale_out_pct)))),
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
    else:
        order = service.place_order(
            symbol=symbol,
            side="buy",
            order_type="limit",
            time_in_force="day",
            qty=qty,
            limit_price=entry_price,
            extended_hours=bool(auto_trade_config.extended_hours),
            client_order_id=client_order_id,
            order_class="bracket",
            take_profit={"limit_price": float(signal["target_price"])},
            stop_loss={"stop_price": float(signal["stop_price"])},
        )

    auto_trade_fired_signal_ids[symbol.upper()] = signal_id
    return {"symbol": symbol.upper(), "action": "ordered", "qty": qty, "order": order, "signal": signal, "runner_mode": auto_trade_config.runner_mode}


def _auto_trade_latest_trail_stop(symbol: str, current_stop: float) -> Optional[float]:
    """Raise-only trailing stop under the last N completed candle lows."""
    try:
        bars = fetch_signal_bars(symbol, auto_trade_config.timeframe)
    except Exception:
        return None
    lookback = max(1, int(auto_trade_config.trail_lookback_bars))
    closed = bars[:-1] if len(bars) > lookback + 1 else bars
    recent = closed[-lookback:]
    lows = [_safe_price(b.get("low")) for b in recent]
    lows = [x for x in lows if x > 0]
    if not lows:
        return None
    candidate = round(min(lows) * (1.0 - float(auto_trade_config.trail_buffer_pct)), 4)
    if candidate > float(current_stop):
        return candidate
    return None


def _auto_trade_position_qty(positions: List[Dict[str, Any]], symbol: str) -> float:
    symbol_u = symbol.upper()
    for pos in positions or []:
        if str(pos.get("symbol") or "").upper() != symbol_u:
            continue
        try:
            return abs(float(pos.get("qty") or 0))
        except Exception:
            return 0.0
    return 0.0



def _auto_trade_latest_price(symbol: str, service: AlpacaService) -> float:
    try:
        price = _safe_price(service.get_last_trade(symbol))
        if price > 0:
            return price
    except Exception:
        pass
    try:
        last = fetch_signal_bars(symbol, "1m")[-1]
        return _safe_price(last.get("close"))
    except Exception:
        return 0.0


def _auto_trade_place_extended_exit(
    service: AlpacaService,
    *,
    symbol: str,
    qty: int,
    side: str,
    limit_price: float,
    reason: str,
) -> Dict[str, Any]:
    return service.place_order(
        symbol=symbol,
        side=side,
        order_type="limit",
        time_in_force="day",
        qty=qty,
        limit_price=round(float(limit_price), 4),
        extended_hours=True,
        client_order_id=f"autotrade_{reason}_{symbol}_{int(datetime.now(timezone.utc).timestamp())}",
    )


def _auto_trade_manage_five_am_state(service: AlpacaService, symbol: str, state: Dict[str, Any], positions: List[Dict[str, Any]]) -> bool:
    phase = str(state.get("phase") or "")
    if not phase.startswith("five_am_"):
        return False

    now = datetime.now(timezone.utc)

    if phase == "five_am_entry_submitted":
        order_id = str(state.get("entry_order_id") or "")
        if not order_id:
            state["phase"] = "error"
            state["error"] = "missing entry order id"
            return True

        try:
            order = service.get_order(order_id, nested=True)
        except Exception as exc:
            state["last_order_check_error"] = str(exc)
            return True

        status = str(order.get("status") or "").lower()
        if status in {"canceled", "expired", "rejected"}:
            state["phase"] = status
            state["closed_at"] = now.isoformat()
            _auto_trade_log({"event": "five_am_entry_not_filled", "symbol": symbol, "status": status, "state": dict(state)})
            return True

        expires_at_raw = str(state.get("expires_at") or "")
        try:
            expires_at = datetime.fromisoformat(expires_at_raw.replace("Z", "+00:00"))
        except Exception:
            expires_at = now + timedelta(minutes=1)

        if status != "filled" and now >= expires_at:
            try:
                service.cancel_order(order_id)
            except Exception as exc:
                state["cancel_error"] = str(exc)
            state["phase"] = "entry_timeout_cancelled"
            state["closed_at"] = now.isoformat()
            _auto_trade_log({"event": "five_am_entry_timeout_cancelled", "symbol": symbol, "state": dict(state)})
            return True

        filled_qty = int(float(order.get("filled_qty") or 0))
        if status == "filled" or filled_qty > 0:
            qty = max(1, filled_qty or int(float(state.get("qty") or 0)))
            state["phase"] = "five_am_synthetic_active"
            state["filled_qty"] = qty
            state["filled_at"] = now.isoformat()
            _auto_trade_log({"event": "five_am_entry_filled", "symbol": symbol, "state": dict(state)})
        return True

    if phase == "five_am_synthetic_active":
        qty = int(float(state.get("filled_qty") or state.get("qty") or 0))
        if qty <= 0:
            state["phase"] = "error"
            state["error"] = "missing filled qty"
            return True

        pos_qty = _auto_trade_position_qty(positions, symbol)
        if pos_qty <= 0:
            state["phase"] = "closed"
            state["closed_at"] = now.isoformat()
            _auto_trade_log({"event": "five_am_position_closed_external", "symbol": symbol, "state": dict(state)})
            return True

        current = _auto_trade_latest_price(symbol, service)
        target = float(state.get("target_price") or 0)
        stop = float(state.get("stop_price") or 0)
        if current <= 0 or target <= 0 or stop <= 0:
            return True

        if current >= target:
            order = _auto_trade_place_extended_exit(
                service,
                symbol=symbol,
                qty=min(qty, int(pos_qty)),
                side="sell",
                limit_price=target,
                reason="five_am_target",
            )
            state["phase"] = "five_am_exit_submitted"
            state["exit_reason"] = "target"
            state["exit_order_id"] = order.get("id")
            state["exit_price"] = target
            state["exit_submitted_at"] = now.isoformat()
            _auto_trade_log({"event": "five_am_target_exit_submitted", "symbol": symbol, "order": order, "state": dict(state)})
            return True

        if current <= stop:
            aggressive_limit = max(0.01, current * 0.995)
            order = _auto_trade_place_extended_exit(
                service,
                symbol=symbol,
                qty=min(qty, int(pos_qty)),
                side="sell",
                limit_price=aggressive_limit,
                reason="five_am_stop",
            )
            state["phase"] = "five_am_exit_submitted"
            state["exit_reason"] = "stop"
            state["exit_order_id"] = order.get("id")
            state["exit_price"] = aggressive_limit
            state["exit_submitted_at"] = now.isoformat()
            _auto_trade_log({"event": "five_am_stop_exit_submitted", "symbol": symbol, "order": order, "state": dict(state)})
            return True

        state["last_price"] = current
        state["last_checked_at"] = now.isoformat()
        return True

    if phase == "five_am_exit_submitted":
        order_id = str(state.get("exit_order_id") or "")
        if not order_id:
            return True
        try:
            order = service.get_order(order_id, nested=True)
            status = str(order.get("status") or "").lower()
            state["last_exit_status"] = status
            if status == "filled":
                state["phase"] = "closed"
                state["closed_at"] = now.isoformat()
                _auto_trade_log({"event": "five_am_exit_filled", "symbol": symbol, "order": order, "state": dict(state)})
        except Exception as exc:
            state["last_exit_check_error"] = str(exc)
        return True

    return True


def _auto_trade_manage_runner_states() -> None:
    """Manage filled runner-mode entries and raise runner stops.

    This is deliberately conservative and paper-first:
    - entry order is placed first
    - after fill, half gets OCO target/stop
    - remaining shares get a stop that only moves upward
    """
    if not auto_trade_runner_states:
        return
    mode = auto_trade_config.mode
    service = get_alpaca_service(mode)
    positions = service.get_positions()

    for symbol, state in list(auto_trade_runner_states.items()):
        phase = str(state.get("phase") or "")
        try:
            if _auto_trade_manage_five_am_state(service, symbol, state, positions):
                continue

            if phase == "entry_submitted":
                order_id = str(state.get("entry_order_id") or "")
                if not order_id:
                    state["phase"] = "error"
                    state["error"] = "missing entry order id"
                    continue
                order = service.get_order(order_id, nested=True)
                status = str(order.get("status") or "").lower()
                if status in {"canceled", "expired", "rejected"}:
                    state["phase"] = status
                    continue
                filled_qty = int(float(order.get("filled_qty") or 0))
                if status != "filled" and filled_qty <= 0:
                    continue

                qty = max(1, int(float(order.get("filled_qty") or state.get("qty") or 0)))
                scale_qty = max(1, min(qty - 1, int(qty * float(auto_trade_config.scale_out_pct)))) if qty >= 2 else qty
                runner_qty = max(0, qty - scale_qty)
                target = float(state.get("target_price") or 0)
                stop = float(state.get("stop_price") or 0)

                scale_order = None
                runner_stop = None
                if scale_qty > 0 and target > 0 and stop > 0:
                    scale_order = service.place_order(
                        symbol=symbol,
                        side="sell",
                        order_type="limit",
                        time_in_force="day",
                        qty=scale_qty,
                        limit_price=target,
                        extended_hours=bool(auto_trade_config.extended_hours),
                        client_order_id=f"autotrade_scale_{symbol}_{int(datetime.now(timezone.utc).timestamp())}",
                        order_class="oco",
                        take_profit={"limit_price": target},
                        stop_loss={"stop_price": stop},
                    )
                if runner_qty > 0 and stop > 0:
                    runner_stop = service.place_order(
                        symbol=symbol,
                        side="sell",
                        order_type="stop",
                        time_in_force="day",
                        qty=runner_qty,
                        stop_price=stop,
                        extended_hours=bool(auto_trade_config.extended_hours),
                        client_order_id=f"autotrade_runner_stop_{symbol}_{int(datetime.now(timezone.utc).timestamp())}",
                    )

                state.update({
                    "phase": "exits_submitted",
                    "filled_qty": qty,
                    "scale_qty": scale_qty,
                    "runner_qty": runner_qty,
                    "scale_order_id": (scale_order or {}).get("id"),
                    "runner_stop_id": (runner_stop or {}).get("id"),
                    "runner_stop_price": stop,
                    "filled_at": datetime.now(timezone.utc).isoformat(),
                })
                _auto_trade_log({"event": "runner_exits_submitted", "symbol": symbol, "state": dict(state)})
                continue

            if phase == "exits_submitted":
                pos_qty = _auto_trade_position_qty(positions, symbol)
                if pos_qty <= 0:
                    state["phase"] = "closed"
                    state["closed_at"] = datetime.now(timezone.utc).isoformat()
                    _auto_trade_log({"event": "runner_closed", "symbol": symbol, "state": dict(state)})
                    continue

                runner_stop_id = str(state.get("runner_stop_id") or "")
                current_stop = float(state.get("runner_stop_price") or state.get("stop_price") or 0)
                if not runner_stop_id or current_stop <= 0:
                    continue

                next_stop = _auto_trade_latest_trail_stop(symbol, current_stop)
                if next_stop is None:
                    continue

                try:
                    updated = service.update_order(runner_stop_id, stop_price=next_stop)
                    state["runner_stop_price"] = next_stop
                    state["last_trail_update"] = datetime.now(timezone.utc).isoformat()
                    state["last_trail_order"] = updated
                    _auto_trade_log({"event": "runner_stop_raised", "symbol": symbol, "stop_price": next_stop})
                except Exception as exc:
                    # Do not kill the whole auto-trade loop if Alpaca rejects a replace while filling.
                    state["last_trail_error"] = str(exc)

        except Exception as exc:
            state["phase"] = "error"
            state["error"] = str(exc)
            _auto_trade_log({"event": "runner_error", "symbol": symbol, "error": str(exc)})


async def run_auto_trade_loop() -> None:
    global auto_trade_last_check, auto_trade_last_error, auto_trade_last_status, auto_trade_last_skip, auto_trade_last_signal, auto_trade_last_order
    print("[auto-trade-loop] started", flush=True)
    while True:
        try:
            if not auto_trade_config.enabled:
                auto_trade_last_status = "disabled"
                await asyncio.sleep(1)
                continue

            await asyncio.to_thread(_auto_trade_manage_runner_states)

            auto_trade_last_status = "scanning"
            symbols = _auto_trade_symbols()
            auto_trade_last_check = datetime.now(timezone.utc)
            if not symbols:
                auto_trade_last_skip = {"reason": "no symbols selected", "source": auto_trade_config.source}
                auto_trade_last_status = "idle"
                await asyncio.sleep(max(3, int(auto_trade_config.poll_seconds)))
                continue

            for symbol in symbols:
                result = await asyncio.to_thread(_auto_trade_try_execute, symbol)
                action = result.get("action")
                if action == "ordered":
                    auto_trade_last_order = result
                    auto_trade_last_signal = result.get("signal")
                    auto_trade_last_skip = None
                    auto_trade_last_status = "ordered"
                    _auto_trade_log({"event": "ordered", **result})
                    break
                if action == "skip":
                    auto_trade_last_skip = result
                    _auto_trade_log({"event": "skip", **result})
            else:
                auto_trade_last_status = "watching"

            auto_trade_last_error = None
        except asyncio.CancelledError:
            auto_trade_last_status = "cancelled"
            print("[auto-trade-loop] cancelled", flush=True)
            raise
        except Exception as exc:
            auto_trade_last_error = str(exc)
            auto_trade_last_status = "error"
            print(f"[auto-trade-loop] error: {exc}", flush=True)
            traceback.print_exc()

        await asyncio.sleep(max(3, int(auto_trade_config.poll_seconds)))


LEGACY_AUTO_TRADE_ENABLED = os.getenv("LEGACY_AUTO_TRADE_ENABLED", "false").strip().lower() in {"1", "true", "yes", "on"}

def start_auto_trade_task_if_needed() -> None:
    global auto_trade_task
    if not LEGACY_AUTO_TRADE_ENABLED:
        # Professional auto-trade is owned by app.routes.auto_trade + dedicated worker.
        # Keep legacy endpoints readable, but do not start the old in-Gunicorn loop unless explicitly enabled.
        return
    if auto_trade_task and not auto_trade_task.done():
        return
    try:
        loop = asyncio.get_running_loop()
        auto_trade_task = loop.create_task(run_auto_trade_loop())
        return
    except RuntimeError:
        pass
    loop = BACKGROUND_EVENT_LOOP
    if loop is not None and loop.is_running():
        def _start_on_loop() -> None:
            global auto_trade_task
            if auto_trade_task and not auto_trade_task.done():
                return
            auto_trade_task = loop.create_task(run_auto_trade_loop())
        loop.call_soon_threadsafe(_start_on_loop)


async def stop_auto_trade_task() -> None:
    global auto_trade_task
    task = auto_trade_task
    auto_trade_task = None
    if task and not task.done():
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

SCANNER_BACKGROUND_ENABLED = os.getenv("SCANNER_BACKGROUND_ENABLED", "true").strip().lower() in {"1", "true", "yes", "on"}
SCANNER_INTERVAL_SECONDS = max(30, int(os.getenv("SCANNER_INTERVAL_SECONDS", "45") or "45"))
SCANNER_MAX_SYMBOLS = max(1, int(os.getenv("SCANNER_MAX_SYMBOLS", "25") or "25"))
SCANNER_MIN_PRICE = float(os.getenv("SCANNER_MIN_PRICE", "0.5") or "0.5")
SCANNER_MAX_PRICE = float(os.getenv("SCANNER_MAX_PRICE", "20.0") or "20.0")
SCANNER_MIN_VOLUME = max(0, int(os.getenv("SCANNER_MIN_VOLUME", "500000") or "500000"))
SCANNER_MIN_CHANGE_PCT = float(os.getenv("SCANNER_MIN_CHANGE_PCT", "3.0") or "3.0")
# Additional scanners are opt-in. Keep VWAP +3 as the default so existing
# deployments do not suddenly multiply their market-data/API workload.
SCANNER_ID = "vwap3_target"
SCANNER_BACKGROUND_IDS = tuple(dict.fromkeys(
    [SCANNER_ID, "early_volume", "momentum_volume_runner", "historical_range_rebound"] + [
        value.strip() for value in os.getenv("SCANNER_BACKGROUND_IDS", "").split(",")
        if value.strip() and value.strip() != SCANNER_ID
    ]
))
# Seconds between runs for each *secondary* scanner. The primary VWAP scanner
# continues on SCANNER_INTERVAL_SECONDS. At most one secondary is due per cycle.
SCANNER_SECONDARY_INTERVALS = {
    "overnight_runner": 300,
    "ifvg_htf": 300,
    "gap_atr_runner": 900,
    "hourly_sweep_runner": 300,
    "liquidity_reclaim": 300,
    "momentum_volume_runner": 120,
    "historical_range_rebound": 90,
}
SCANNER_SECONDARY_INTERVALS = {
    scanner_id: max(
        SCANNER_INTERVAL_SECONDS,
        int(os.getenv(f"SCANNER_INTERVAL_{scanner_id.upper()}", str(seconds)) or seconds),
    )
    for scanner_id, seconds in SCANNER_SECONDARY_INTERVALS.items()
}
scanner_next_run_monotonic: Dict[str, float] = {}
SCANNER_WORKFLOW = os.getenv("BACKGROUND_SCANNER_WORKFLOW", "auto").strip().lower() or "auto"
SCANNER_MIN_PM_RANGE_PCT = float(os.getenv("BACKGROUND_SCANNER_MIN_PM_RANGE_PCT", "4.5") or "4.5")
SCANNER_MIN_PM_DOLLAR_VOLUME = float(os.getenv("BACKGROUND_SCANNER_MIN_PM_DOLLAR_VOLUME", "500000") or "500000")
SCANNER_MIN_COMPRESSION_SCORE = float(os.getenv("BACKGROUND_SCANNER_MIN_COMPRESSION_SCORE", "0") or "0")
SCANNER_MIN_BREAKOUT_SCORE = float(os.getenv("BACKGROUND_SCANNER_MIN_BREAKOUT_SCORE", "0") or "0")
SCANNER_HOURS_BACK = max(24, int(os.getenv("BACKGROUND_SCANNER_HOURS_BACK", "96") or "96"))


def previous_trading_day(ref: Optional[date] = None) -> date:
    d = ref or datetime.now(ET).date()
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d


def parse_requested_date(date_str: Optional[str]) -> date:
    if not date_str:
        return previous_trading_day()

    try:
        d = datetime.strptime(date_str, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid date format. Use YYYY-MM-DD")

    return previous_trading_day(d)



def normalize_workflow(workflow: str) -> str:
    value = (workflow or "").strip().lower()

    if value in {"auto", "combined", "combo"}:
        return "combined"
    if value in {"live", "pm", "premarket"}:
        return "live"

    raise HTTPException(
        status_code=400,
        detail=f"Unsupported workflow '{workflow}'. Use 'combined' or 'live'.",
    )


DEFAULT_LOOKBACK_BY_TIMEFRAME = {
    "1m": "1d",
    "5m": "2d",
    "15m": "5d",
    "30m": "10d",
    "1h": "20d",
    "1d": "6m",
    "day": "6m",
}


def resolve_lookback_days(lookback: Optional[str], timeframe: str) -> int:
    value = (lookback or DEFAULT_LOOKBACK_BY_TIMEFRAME.get(timeframe.lower().strip(), "5d")).strip().lower()

    if value.endswith("y"):
        amount = int(value[:-1] or "1")
        return max(1, amount * 365)

    if value.endswith("m"):
        amount = int(value[:-1] or "1")
        return max(1, amount * 30)

    if value.endswith("w"):
        amount = int(value[:-1] or "1")
        return max(1, amount * 7)

    if value.endswith("d"):
        amount = int(value[:-1] or "1")
        return max(1, amount)

    raise HTTPException(
        status_code=400,
        detail="Invalid lookback format. Use values like 2d, 5d, 1m, 3m, or 1y.",
    )


def is_intraday_timeframe(timeframe: str) -> bool:
    return timeframe.lower().strip() in {"1m", "5m", "15m", "30m", "1h"}


def is_daily_timeframe(timeframe: str) -> bool:
    return timeframe.lower().strip() in {"1d", "day", "daily", "d"}


def normalize_daily_session(session: Optional[str]) -> str:
    value = str(session or "regular").lower().strip()
    if value in {"regular", "rth", "market", "reg", "normal"}:
        return "regular"
    if value in {"extended", "ext", "full", "full_session", "all", "ah", "afterhours", "premarket"}:
        return "extended"
    raise HTTPException(status_code=400, detail="session must be 'regular'/'rth' or 'extended'/'ext'")


def bar_is_in_daily_session(ms: int, session: str) -> bool:
    dt = datetime.fromtimestamp(ms / 1000, ET)
    hhmm = dt.hour * 100 + dt.minute
    if session == "extended":
        return 400 <= hhmm < 2000
    return 930 <= hhmm < 1600


def aggregate_intraday_to_daily_bars(
    intraday_bars: List[Candle],
    *,
    session: str,
    limit_bars: Optional[int] = MAX_BARS_DEFAULT,
) -> List[Candle]:
    """Build live 1D candles from intraday bars.

    Build the current in-progress daily candle from intraday bars. This function
    creates the current in-progress daily candle from 1m bars so the 1D chart
    updates during the active session.
    """
    grouped: Dict[date, Dict[str, Any]] = {}

    for bar in sorted(intraday_bars, key=lambda item: int(item.time)):
        if not bar_is_in_daily_session(int(bar.time), session):
            continue

        dt = datetime.fromtimestamp(int(bar.time) / 1000, ET)
        day = dt.date()
        bucket = grouped.get(day)

        if bucket is None:
            open_dt = datetime(day.year, day.month, day.day, 9, 30 if session == "regular" else 0, tzinfo=ET)
            if session == "extended":
                open_dt = datetime(day.year, day.month, day.day, 4, 0, tzinfo=ET)
            bucket = {
                "time": int(open_dt.timestamp() * 1000),
                "open": float(bar.open),
                "high": float(bar.high),
                "low": float(bar.low),
                "close": float(bar.close),
                "volume": float(bar.volume),
                "last_time": int(bar.time),
            }
            grouped[day] = bucket
            continue

        bucket["high"] = max(float(bucket["high"]), float(bar.high))
        bucket["low"] = min(float(bucket["low"]), float(bar.low))
        bucket["close"] = float(bar.close)
        bucket["volume"] = float(bucket["volume"]) + float(bar.volume)
        bucket["last_time"] = int(bar.time)

    daily = [
        Candle(
            time=int(row["time"]),
            open=float(row["open"]),
            high=float(row["high"]),
            low=float(row["low"]),
            close=float(row["close"]),
            volume=float(row["volume"]),
        )
        for _, row in sorted(grouped.items(), key=lambda item: item[0])
    ]

    if limit_bars is not None and limit_bars > 0 and len(daily) > limit_bars:
        daily = daily[-limit_bars:]

    return daily


def daily_session_trading_date(bars: List[Candle]) -> date:
    if bars:
        return datetime.fromtimestamp(int(bars[-1].time) / 1000, ET).date()
    return previous_trading_day()


def extended_session_window_ms(
    *,
    timeframe: str,
    lookback: Optional[str] = None,
    end_day: Optional[date] = None,
) -> tuple[int, int, date]:
    """Return the requested Alpaca chart window.

    Intraday charts are anchored to the full extended-hours equity session in ET:
    04:00 through 20:00. This prevents charts from being cut at the regular
    close / partial date boundary and lets prior days show AH candles through 20:00
    when Alpaca has trades for those bars. Daily charts keep the old full-day
    behavior.
    """
    now_et = datetime.now(ET)
    requested_today = end_day is None
    final_day = previous_trading_day(end_day or now_et.date())
    lookback_days = resolve_lookback_days(lookback, timeframe)
    start_day = final_day - timedelta(days=lookback_days)

    if is_intraday_timeframe(timeframe):
        start_dt = datetime(start_day.year, start_day.month, start_day.day, 4, 0, tzinfo=ET)
        full_ah_end = datetime(final_day.year, final_day.month, final_day.day, 20, 0, tzinfo=ET)

        # For live/current-day charts, keep requesting through NOW.
        # This matches TOS-style live extended/overnight display instead of
        # cutting the chart at 20:00 ET / 17:00 PT. Historical date requests
        # still end at 20:00 ET to avoid creating a huge empty overnight tail.
        if requested_today and now_et.date() == final_day:
            end_dt = now_et
        else:
            end_dt = full_ah_end
    else:
        start_dt = datetime(start_day.year, start_day.month, start_day.day, 0, 0, tzinfo=ET)
        end_dt = datetime(final_day.year, final_day.month, final_day.day, 23, 59, 59, 999000, tzinfo=ET)

    return int(start_dt.timestamp() * 1000), int(end_dt.timestamp() * 1000), final_day


def _intraday_step_ms(timeframe: str) -> int:
    tf = timeframe.lower().strip()
    if tf in {"1m", "1min", "1"}:
        return 60_000
    if tf in {"5m", "5min", "5"}:
        return 5 * 60_000
    if tf in {"15m", "15min", "15"}:
        return 15 * 60_000
    if tf in {"30m", "30min", "30"}:
        return 30 * 60_000
    if tf in {"1h", "60m", "60min", "hour"}:
        return 60 * 60_000
    return 60_000


def _session_tail_end_ms(final_day: date, timeframe: str, end_ms: int) -> int:
    """End of the visible extended-hours chart tail.

    For live/current-day data before 20:00 ET, end_ms is already capped at now.
    For completed days, this is 20:00 ET. The returned value is snapped down to
    the chart interval so the final flat bar lands cleanly on the time scale.
    """
    if not is_intraday_timeframe(timeframe):
        return end_ms

    step_ms = _intraday_step_ms(timeframe)
    # Use the actual requested end time. The old version capped this at
    # 20:00 ET / 17:00 PT, which made charts stop while TOS could keep
    # printing later extended/overnight candles. Historical requests still
    # pass 20:00 ET from extended_session_window_ms(), so this is safe.
    target_ms = int(end_ms)
    return (target_ms // step_ms) * step_ms


def fill_intraday_tail_to_extended_close(
    bars: List[Candle],
    *,
    timeframe: str,
    final_day: date,
    end_ms: int,
) -> List[Candle]:
    """Add zero-volume flat bars from the last real trade to the visible AH end.

    Alpaca may omit aggregate bars when no trades occur. If the last after-hours
    trade is at 16:45, Lightweight Charts thinks the time scale ends at 16:45.
    TOS keeps the extended-hours axis open until 20:00. These synthetic tail bars
    only extend the visual timeline; they preserve price by using the last close
    and volume=0.
    """
    if not bars or not is_intraday_timeframe(timeframe):
        return bars

    bars = sorted(bars, key=lambda bar: bar.time)
    last = bars[-1]

    try:
        last_dt = datetime.fromtimestamp(last.time / 1000, ET)
    except Exception:
        return bars

    # Only extend the final loaded trading day. Do not fill old days inside a
    # multi-day lookback because that would add too many artificial candles.
    if last_dt.date() != final_day:
        return bars

    step_ms = _intraday_step_ms(timeframe)
    target_ms = _session_tail_end_ms(final_day, timeframe, end_ms)
    next_ms = ((int(last.time) // step_ms) + 1) * step_ms

    if next_ms > target_ms:
        return bars

    existing = {int(bar.time) for bar in bars}
    close = float(last.close)
    tail: List[Candle] = []

    current_ms = next_ms
    # Hard cap prevents runaway if a bad timeframe/end leaks in.
    max_fill = 1_200
    while current_ms <= target_ms and len(tail) < max_fill:
        if current_ms not in existing:
            tail.append(
                Candle(
                    time=current_ms,
                    open=close,
                    high=close,
                    low=close,
                    close=close,
                    volume=0.0,
                )
            )
        current_ms += step_ms

    # Intentionally do not print every synthetic AH tail fill. This path can run
    # constantly while charts are open and used to flood journald.
    return bars + tail



def _rows_to_candles(rows: List[Dict[str, Any]]) -> List[Candle]:
    candles: List[Candle] = []
    for row in rows or []:
        try:
            candles.append(
                Candle(
                    time=int(row.get("time", row.get("t", 0)) or 0),
                    open=float(row.get("open", row.get("o", 0)) or 0),
                    high=float(row.get("high", row.get("h", 0)) or 0),
                    low=float(row.get("low", row.get("l", 0)) or 0),
                    close=float(row.get("close", row.get("c", 0)) or 0),
                    volume=float(row.get("volume", row.get("v", 0)) or 0),
                )
            )
        except (TypeError, ValueError):
            continue
    return [bar for bar in candles if bar.time > 0 and bar.high > 0 and bar.low > 0]


def _filter_candles_for_window(
    bars: List[Candle],
    *,
    timeframe: str,
    lookback: Optional[str],
    end_day: Optional[date],
) -> tuple[List[Candle], date]:
    now_et = datetime.now(ET)
    final_day = previous_trading_day(end_day or now_et.date())
    lookback_days = resolve_lookback_days(lookback, timeframe)
    start_day = final_day - timedelta(days=lookback_days)

    filtered: List[Candle] = []
    for bar in bars:
        try:
            bar_day = datetime.fromtimestamp(int(bar.time) / 1000, ET).date()
        except Exception:
            continue
        if start_day <= bar_day <= final_day:
            filtered.append(bar)

    return filtered, final_day


async def fetch_bars_range_async(
    symbol: str,
    timeframe: str,
    lookback: Optional[str] = None,
    end_day: Optional[date] = None,
    limit_bars: Optional[int] = MAX_BARS_DEFAULT,
    session: str = "extended",
) -> tuple[List[Candle], date]:
    """Fetch normalized chart bars from Alpaca and apply the requested window."""

    try:
        rows = await get_alpaca_market_service().get_bars(
            symbol=symbol.upper().strip(),
            timeframe=timeframe,
            session=session,
            date=end_day.isoformat() if end_day is not None else None,
            lookback=lookback,
            limit=limit_bars if limit_bars is not None else 5000,
        )
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Alpaca market-data request failed: {exc}",
        ) from exc

    bars, final_day = _filter_candles_for_window(
        _rows_to_candles(rows),
        timeframe=timeframe,
        lookback=lookback,
        end_day=end_day,
    )

    if limit_bars is not None and limit_bars > 0 and len(bars) > limit_bars:
        bars = bars[-limit_bars:]

    return bars, final_day


async def fetch_bars_for_day_async(
    symbol: str,
    timeframe: str,
    trading_day: date,
    limit_bars: Optional[int] = MAX_BARS_DEFAULT,
    session: str = "regular",
) -> List[Candle]:
    if is_daily_timeframe(timeframe):
        intraday_bars, _ = await fetch_bars_range_async(
            symbol,
            "1m",
            "1d",
            trading_day,
            limit_bars=None,
            session=session,
        )
        daily = aggregate_intraday_to_daily_bars(
            intraday_bars,
            session=session,
            limit_bars=limit_bars,
        )
        return [
            bar
            for bar in daily
            if datetime.fromtimestamp(bar.time / 1000, ET).date() == trading_day
        ]

    bars, _ = await fetch_bars_range_async(
        symbol,
        timeframe,
        "1d",
        trading_day,
        limit_bars=limit_bars,
        session=session,
    )
    return [
        bar
        for bar in bars
        if datetime.fromtimestamp(bar.time / 1000, ET).date() == trading_day
    ]


def _run_market_bars_sync(awaitable: Any) -> Any:
    """Close the temporary loop's Alpaca HTTP client before asyncio.run exits."""
    async def _execute() -> Any:
        try:
            return await awaitable
        finally:
            await AlpacaMarketService.close_shared_client()

    return asyncio.run(_execute())


def fetch_bars_range(
    symbol: str,
    timeframe: str,
    lookback: Optional[str] = None,
    end_day: Optional[date] = None,
    limit_bars: Optional[int] = MAX_BARS_DEFAULT,
    session: str = "extended",
) -> tuple[List[Candle], date]:
    """Synchronous Alpaca wrapper for legacy worker-thread alert paths."""

    return _run_market_bars_sync(
        fetch_bars_range_async(
            symbol,
            timeframe,
            lookback=lookback,
            end_day=end_day,
            limit_bars=limit_bars,
            session=session,
        )
    )


def fetch_bars_for_day(
    symbol: str,
    timeframe: str,
    trading_day: date,
    limit_bars: Optional[int] = MAX_BARS_DEFAULT,
    session: str = "regular",
) -> List[Candle]:
    return _run_market_bars_sync(
        fetch_bars_for_day_async(
            symbol,
            timeframe,
            trading_day,
            limit_bars=limit_bars,
            session=session,
        )
    )


def get_alpaca_service(mode: str) -> AlpacaService:
    normalized = (mode or "paper").strip().lower()
    print("GET ALPACA SERVICE MODE:", normalized, flush=True)

    if normalized not in {"paper", "live"}:
        raise HTTPException(status_code=400, detail="mode must be 'paper' or 'live'")

    try:
        service = AlpacaService(mode=normalized)
        print("GET ALPACA SERVICE CREATED", flush=True)
        return service
    except RuntimeError as exc:
        print("GET ALPACA SERVICE RUNTIME ERROR:", repr(exc), flush=True)
        raise HTTPException(status_code=500, detail=str(exc))
    except Exception as exc:
        print("GET ALPACA SERVICE UNEXPECTED ERROR:", repr(exc), flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(exc))


def send_pushover_alert(title: str, message: str, priority: int = 1) -> dict:
    user_key = os.getenv("PUSHOVER_USER_KEY", "").strip()
    app_token = os.getenv("PUSHOVER_APP_TOKEN", "").strip()

    if not user_key or not app_token:
        raise HTTPException(
            status_code=500,
            detail="Pushover is not configured. Set PUSHOVER_USER_KEY and PUSHOVER_APP_TOKEN in backend .env",
        )

    try:
        response = requests.post(
            "https://api.pushover.net/1/messages.json",
            data={
                "token": app_token,
                "user": user_key,
                "title": title,
                "message": message,
                "priority": priority,
            },
            timeout=10,
        )
        response.raise_for_status()
        return response.json()
    except requests.RequestException as exc:
        raise HTTPException(status_code=502, detail=f"Pushover request failed: {exc}")


def post_json_webhook(url: str, payload: dict) -> dict:
    try:
        response = requests.post(url, json=payload, timeout=10)
        response.raise_for_status()
        content_type = response.headers.get("content-type", "")
        if "application/json" in content_type.lower():
            return response.json()
        return {"status_code": response.status_code, "text": response.text[:500]}
    except requests.RequestException as exc:
        raise HTTPException(status_code=502, detail=f"Webhook request failed: {exc}")


def build_signal_engine_config() -> SignalEngineConfig:
    return SignalEngineConfig(
        lookback_bars=max(5, int(backend_alert_config.lookback_bars)),
        min_score_confirmed=float(backend_alert_config.min_score_confirmed),
        min_score_prealert=float(backend_alert_config.min_score_prealert),
        min_rvol=float(backend_alert_config.min_rvol),
        require_vwap_reclaim=bool(backend_alert_config.require_vwap_reclaim),
        breakout_buffer_pct=float(backend_alert_config.breakout_buffer_pct),
        structure_window=max(8, int(backend_alert_config.structure_window)),
    )


def signal_state_key(symbol: str, timeframe: str) -> str:
    return f"{symbol.upper()}::{timeframe}"


def fetch_signal_bars(symbol: str, timeframe: str) -> List[Dict[str, Any]]:
    """Fetch alert bars through the same bounded in-memory cache used by charts.

    The old alert loop could refetch market-data bars for every symbol/timeframe on
    every cycle. This keeps alerts responsive while preventing the alert engine
    from competing with the chart UI for network and CPU.
    """
    normalized_symbol = symbol.upper().strip()
    normalized_timeframe = timeframe.lower().strip()
    lookback = "2d"
    limit = min(MAX_BARS_DEFAULT, 650)
    cache_key = f"SIGNAL::{normalized_symbol}::{normalized_timeframe}::{lookback}::{limit}"
    now = datetime.now(timezone.utc)

    cached = BARS_CACHE.get(cache_key)
    if cached is not None:
        age = (now - cached["stored_at"]).total_seconds()
        if age <= min(BARS_CACHE_TTL_SECONDS, 30):
            response = cached.get("response")
            cached_bars = getattr(response, "bars", None)
            if cached_bars is not None:
                return [
                    {
                        "time": bar.time,
                        "open": bar.open,
                        "high": bar.high,
                        "low": bar.low,
                        "close": bar.close,
                        "volume": bar.volume,
                    }
                    for bar in cached_bars
                ]

    bars, used_day = fetch_bars_range(normalized_symbol, normalized_timeframe, lookback=lookback, limit_bars=limit)
    response = BarsResponse(
        symbol=normalized_symbol,
        timeframe=normalized_timeframe,
        bars=bars,
        trading_date=used_day.strftime("%Y-%m-%d"),
    )
    BARS_CACHE[cache_key] = {"stored_at": datetime.now(timezone.utc), "response": response}

    if len(BARS_CACHE) > 250:
        oldest_key = min(BARS_CACHE, key=lambda key: BARS_CACHE[key]["stored_at"])
        BARS_CACHE.pop(oldest_key, None)

    return [
        {
            "time": bar.time,
            "open": bar.open,
            "high": bar.high,
            "low": bar.low,
            "close": bar.close,
            "volume": bar.volume,
        }
        for bar in bars
    ]


def evaluate_backend_signal(symbol: str, timeframe: str) -> Dict[str, Any]:
    key = signal_state_key(symbol, timeframe)
    previous_state = signal_state_from_dict(backend_alert_signal_state.get(key))
    signal = evaluate_symbol_signal(
        symbol=symbol,
        timeframe=timeframe,
        raw_bars=fetch_signal_bars(symbol, timeframe),
        previous_state=previous_state,
        config=build_signal_engine_config(),
    )
    state = signal.get("state")
    if state is not None:
        backend_alert_signal_state[key] = signal_state_to_dict(state)
    return signal




def setup_allowed(signal: Dict[str, Any]) -> bool:
    setup = signal.get("setup")
    if not setup:
        return True
    allowed = normalize_alert_setups(backend_alert_config.alert_setups)
    return str(setup) in set(allowed)


def signal_is_deliverable(signal: Dict[str, Any]) -> bool:
    if not signal.get("triggered"):
        return False
    if not setup_allowed(signal):
        return False
    phase = str(signal.get("phase") or "none")
    return phase == "confirmed" or (phase == "prealert" and backend_alert_config.alert_on_prealert)


def pick_best_signal(signals: List[Dict[str, Any]]) -> Dict[str, Any]:
    if not signals:
        return {}
    return max(signals, key=lambda s: float(s.get("score") or 0.0))


# -----------------------------
# Chart/drawing alert helpers
# -----------------------------

def _bar_time_seconds(bar: Dict[str, Any]) -> int:
    raw = bar.get("time", bar.get("t", 0))
    try:
        value = int(float(raw))
    except Exception:
        return 0
    return value // 1000 if value > 10_000_000_000 else value


def _safe_price(value: Any, default: float = 0.0) -> float:
    try:
        price = float(value)
        return price if price > 0 and price < 1_000_000 else default
    except Exception:
        return default


def _build_chart_alert_signal(
    *,
    symbol: str,
    timeframe: str,
    setup: str,
    phase: str,
    score: float,
    message: str,
    reason: str,
    features: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    return {
        "symbol": symbol.upper(),
        "timeframe": timeframe,
        "triggered": phase in {"confirmed", "prealert"},
        "phase": phase,
        "setup": setup,
        "score": round(float(score), 2),
        "became_new": True,
        "reason": reason,
        "features": features or {},
        "message": message,
    }


def _line_price_at_time(line: Dict[str, Any], chart_time: int) -> Optional[float]:
    try:
        slope = float(line.get("slope"))
    except Exception:
        slope = float("nan")
    try:
        intercept = float(line.get("intercept"))
    except Exception:
        intercept = float("nan")

    if slope == slope and intercept == intercept:  # not NaN
        price = slope * chart_time + intercept
        if price > 0 and price < 1_000_000:
            return price

    t1 = _safe_price(line.get("t1"))
    t2 = _safe_price(line.get("t2"))
    p1 = _safe_price(line.get("p1"))
    p2 = _safe_price(line.get("p2"))
    if not t1 or not t2 or not p1 or not p2:
        return None
    if t1 == t2:
        return p2
    return p1 + (p2 - p1) * ((chart_time - t1) / (t2 - t1))


def _get_saved_trendlines_for_alerts(symbol: str, timeframe: str) -> List[Dict[str, Any]]:
    shared = _read_chart_items(symbol, "shared", "trendlines")
    local = _read_chart_items(symbol, timeframe, "trendlines")
    by_id: Dict[str, Dict[str, Any]] = {}
    for item in [*shared, *local]:
        if not isinstance(item, dict):
            continue
        line_id = str(item.get("id") or "")
        if not line_id:
            continue
        by_id[line_id] = item
    return list(by_id.values())


def _get_saved_projections_for_alerts(symbol: str) -> List[Dict[str, Any]]:
    rows = _read_chart_items(symbol, "shared", "projections")
    return [row for row in rows if isinstance(row, dict)]


def _near_pct(price: float, level: float) -> float:
    if level <= 0:
        return 999.0
    return abs(price - level) / level


def _crossed_level(prev_close: float, close: float, level: float) -> Optional[str]:
    if prev_close <= level < close:
        return "above"
    if prev_close >= level > close:
        return "below"
    return None


def _session_kind_for_bar_ms(ms: int) -> str:
    try:
        dt = datetime.fromtimestamp(ms / 1000, ET)
    except Exception:
        return "unknown"
    hhmm = dt.hour * 100 + dt.minute
    if 400 <= hhmm < 930:
        return "premarket"
    if 930 <= hhmm < 1600:
        return "regular"
    if 1600 <= hhmm < 2000:
        return "afterhours"
    return "overnight"


def _same_et_date_ms(a_ms: int, b_ms: int) -> bool:
    try:
        return datetime.fromtimestamp(a_ms / 1000, ET).date() == datetime.fromtimestamp(b_ms / 1000, ET).date()
    except Exception:
        return False


def _rolling_vwap_from_bars(bars: List[Dict[str, Any]], window: int = 40) -> float:
    recent = bars[-window:] if len(bars) > window else bars
    pv = 0.0
    vol = 0.0
    for bar in recent:
        h = _safe_price(bar.get("high"))
        l = _safe_price(bar.get("low"))
        c = _safe_price(bar.get("close"))
        v = _safe_price(bar.get("volume"), default=0.0)
        if h > 0 and l > 0 and c > 0 and v > 0:
            pv += ((h + l + c) / 3.0) * v
            vol += v
    return pv / vol if vol > 0 else 0.0


def evaluate_chart_study_alerts(symbol: str, timeframe: str, raw_bars: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    if len(raw_bars) < 2:
        return []

    bars = raw_bars
    prev = bars[-2]
    last = bars[-1]
    prev_close = _safe_price(prev.get("close"))
    close = _safe_price(last.get("close"))
    high = _safe_price(last.get("high"))
    low = _safe_price(last.get("low"))
    last_time_s = _bar_time_seconds(last)
    prev_time_s = _bar_time_seconds(prev)
    symbol_u = symbol.upper()
    out: List[Dict[str, Any]] = []
    near_threshold = 0.0025  # 0.25% near-line/level warning

    # Manual/saved trendlines
    for line in _get_saved_trendlines_for_alerts(symbol_u, timeframe):
        curr_line = _line_price_at_time(line, last_time_s)
        prev_line = _line_price_at_time(line, prev_time_s)
        if curr_line is None or prev_line is None or close <= 0 or prev_close <= 0:
            continue
        line_label = str(line.get("label") or line.get("id") or "trendline")[:40]
        direction = None
        if prev_close <= prev_line < close:
            direction = "above"
        elif prev_close >= prev_line > close:
            direction = "below"
        if direction:
            out.append(_build_chart_alert_signal(
                symbol=symbol_u,
                timeframe=timeframe,
                setup="trendline_close_cross",
                phase="confirmed",
                score=92.0,
                message=f"{symbol_u} closed {direction} trendline on {timeframe} | close {close:.4f} | line {curr_line:.4f}",
                reason=f"Trendline close cross | line={line_label} | close={close:.4f} | line_price={curr_line:.4f}",
                features={"trendline_id": line.get("id"), "line_price": curr_line, "direction": direction},
            ))
            continue
        dist = _near_pct(close, curr_line)
        if dist <= near_threshold:
            out.append(_build_chart_alert_signal(
                symbol=symbol_u,
                timeframe=timeframe,
                setup="trendline_near",
                phase="prealert",
                score=max(55.0, 78.0 - dist * 6000.0),
                message=f"{symbol_u} is near trendline on {timeframe} | close {close:.4f} | line {curr_line:.4f}",
                reason=f"Near trendline | distance={dist * 100:.2f}% | line={line_label}",
                features={"trendline_id": line.get("id"), "line_price": curr_line, "distance_pct": dist * 100.0},
            ))

    # Saved projection/support/resistance levels
    for proj in _get_saved_projections_for_alerts(symbol_u):
        level = _safe_price(proj.get("price"))
        if level <= 0:
            continue
        title = str(proj.get("title") or "saved projection")[:60]
        cross = _crossed_level(prev_close, close, level)
        touched = low <= level <= high if high > 0 and low > 0 else False
        if cross or touched:
            phase = "confirmed" if cross else "prealert"
            action = f"crossed {cross}" if cross else "touched"
            out.append(_build_chart_alert_signal(
                symbol=symbol_u,
                timeframe=timeframe,
                setup="projection_touch_cross",
                phase=phase,
                score=88.0 if cross else 68.0,
                message=f"{symbol_u} {action} saved projection on {timeframe} | level {level:.4f} | close {close:.4f}",
                reason=f"Saved projection {action} | {title} | level={level:.4f}",
                features={"projection_id": proj.get("id"), "level": level, "action": action},
            ))
            continue
        dist = _near_pct(close, level)
        if dist <= near_threshold:
            out.append(_build_chart_alert_signal(
                symbol=symbol_u,
                timeframe=timeframe,
                setup="projection_touch_cross",
                phase="prealert",
                score=max(54.0, 72.0 - dist * 5000.0),
                message=f"{symbol_u} is near saved projection on {timeframe} | level {level:.4f} | close {close:.4f}",
                reason=f"Near saved projection | distance={dist * 100:.2f}% | {title}",
                features={"projection_id": proj.get("id"), "level": level, "distance_pct": dist * 100.0},
            ))

    # VWAP reclaim from recent bars
    vwap = _rolling_vwap_from_bars(bars, window=max(backend_alert_config.lookback_bars * 3, 20))
    if vwap > 0 and prev_close > 0 and close > 0:
        if prev_close <= vwap < close:
            out.append(_build_chart_alert_signal(
                symbol=symbol_u,
                timeframe=timeframe,
                setup="vwap_reclaim",
                phase="confirmed",
                score=86.0,
                message=f"{symbol_u} reclaimed VWAP on {timeframe} | close {close:.4f} | VWAP {vwap:.4f}",
                reason=f"VWAP reclaim | prev_close={prev_close:.4f} | close={close:.4f} | vwap={vwap:.4f}",
                features={"vwap": vwap},
            ))
        elif _near_pct(close, vwap) <= near_threshold:
            out.append(_build_chart_alert_signal(
                symbol=symbol_u,
                timeframe=timeframe,
                setup="vwap_reclaim",
                phase="prealert",
                score=62.0,
                message=f"{symbol_u} is near VWAP on {timeframe} | close {close:.4f} | VWAP {vwap:.4f}",
                reason=f"Near VWAP | distance={_near_pct(close, vwap) * 100:.2f}%",
                features={"vwap": vwap},
            ))

    # Session reference levels from the latest ET date in loaded bars
    latest_ms = int(float(last.get("time", last.get("t", 0)) or 0))
    same_day_bars = [b for b in bars if _same_et_date_ms(int(float(b.get("time", b.get("t", 0)) or 0)), latest_ms)]
    levels: Dict[str, float] = {}
    for session, setup in [("premarket", "pmh_break"), ("regular", "rth_high_break"), ("afterhours", "ah_high_break")]:
        session_bars = [b for b in same_day_bars[:-1] if _session_kind_for_bar_ms(int(float(b.get("time", b.get("t", 0)) or 0))) == session]
        highs = [_safe_price(b.get("high")) for b in session_bars]
        highs = [x for x in highs if x > 0]
        if highs:
            levels[setup] = max(highs)

    for setup, level in levels.items():
        cross = _crossed_level(prev_close, close, level)
        if cross == "above":
            pretty = {"pmh_break": "PMH", "rth_high_break": "RTH high", "ah_high_break": "AH high"}.get(setup, setup)
            out.append(_build_chart_alert_signal(
                symbol=symbol_u,
                timeframe=timeframe,
                setup=setup,
                phase="confirmed",
                score=84.0,
                message=f"{symbol_u} broke {pretty} on {timeframe} | close {close:.4f} | level {level:.4f}",
                reason=f"{pretty} break | close={close:.4f} | level={level:.4f}",
                features={"level": level, "reference": pretty},
            ))

    return out

def alert_cooldown_key(signal: dict) -> str:
    setup = str(signal.get("setup") or "generic")
    phase = str(signal.get("phase") or "none")
    return f"{signal['symbol']}::{signal['timeframe']}::{setup}::{phase}"


def can_send_backend_alert(signal: dict, cooldown_seconds: int) -> bool:
    key = alert_cooldown_key(signal)
    last_sent = backend_alert_last_sent.get(key)
    if last_sent is None:
        return True
    return (datetime.now(timezone.utc) - last_sent).total_seconds() >= cooldown_seconds


def mark_backend_alert_sent(signal: dict) -> None:
    backend_alert_last_sent[alert_cooldown_key(signal)] = datetime.now(timezone.utc)



def _load_demand_zone_alert_state() -> Dict[str, Dict[str, Any]]:
    try:
        if not DEMAND_ZONE_ALERT_STATE_FILE.exists():
            return {}
        payload = json.loads(DEMAND_ZONE_ALERT_STATE_FILE.read_text(encoding="utf-8"))
        states = payload.get("states") if isinstance(payload, dict) else None
        return states if isinstance(states, dict) else {}
    except Exception as exc:
        print(f"[demand-zone-alert] state load failed: {exc}", flush=True)
        return {}


def _save_demand_zone_alert_state() -> None:
    try:
        payload = {
            "saved_at": datetime.now(timezone.utc).isoformat(),
            "states": demand_zone_alert_runtime_state,
        }
        tmp_file = DEMAND_ZONE_ALERT_STATE_FILE.with_suffix(".tmp")
        tmp_file.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        tmp_file.replace(DEMAND_ZONE_ALERT_STATE_FILE)
    except Exception as exc:
        print(f"[demand-zone-alert] state save failed: {exc}", flush=True)


def _scanner_watchlist_symbols() -> List[str]:
    symbols: List[str] = []
    for scanner_id, payload in scanner_caches.items():
        if scanner_id in ("early_volume", "historical_range_rebound"):
            continue
        if not isinstance(payload, dict):
            continue
        rows = payload.get("rows") or []
        for row in rows:
            if isinstance(row, dict):
                symbols.append(str(row.get("symbol") or ""))
    return _normalize_symbol_list(symbols)


def get_demand_zone_watch_symbols() -> tuple[List[str], Dict[str, List[str]]]:
    """Union the cloud manual watchlist and current scanner watchlist."""
    try:
        with _locked_alpaca_state():
            state = _read_alpaca_state_unlocked()
        manual = _normalize_symbol_list(state.get("manualWatchlist") or [])
    except Exception:
        manual = []

    scanner = _scanner_watchlist_symbols()
    # Keep qualified expansion discoveries subscribed beyond the one-minute result.
    scanner.extend(s for s,r in _priority.ranks.items()
                   if "early_volume" in r["scanners"] and r.get("searchSince") and _normalize_symbol_list([s]) == [s])
    sources: Dict[str, List[str]] = {}
    for symbol in manual:
        sources.setdefault(symbol, []).append("Manual")
    for symbol in scanner:
        if "Scanner" not in sources.setdefault(symbol, []):
            sources[symbol].append("Scanner")
    return _normalize_symbol_list([*manual, *scanner]), sources


def _merge_bulk_bar_maps(*maps: Dict[str, List[Dict[str, Any]]]) -> Dict[str, List[Dict[str, Any]]]:
    merged: Dict[str, Dict[int, Dict[str, Any]]] = {}
    for mapping in maps:
        for raw_symbol, rows in (mapping or {}).items():
            symbol = str(raw_symbol or "").upper().strip()
            if not symbol:
                continue
            bucket = merged.setdefault(symbol, {})
            for row in rows or []:
                if not isinstance(row, dict):
                    continue
                try:
                    ts = int(float(row.get("time", row.get("t", 0)) or 0))
                except Exception:
                    continue
                if ts <= 0:
                    continue
                if ts < 10_000_000_000:
                    ts *= 1000
                bucket[ts] = dict(row)
    return {
        symbol: [rows[key] for key in sorted(rows)]
        for symbol, rows in merged.items()
    }


_priority = scanner_story.Queue()
_reviewed = {tf:{} for tf in DEMAND_FRAMES}


async def _demand_batch(symbols, tf, now):
    native, seconds, days, _ = DEMAND_FRAMES[tf]
    market = get_alpaca_market_service()
    start = now - timedelta(days=days)
    sip_rows = await market.get_bulk_bars(
        symbols,
        timeframe=native,
        start=start,
        end=now,
        feed=market.feed,
        chunk_size=25,
        concurrency=3,
    )

    overnight_rows: Dict[str, List[Dict[str, Any]]] = {}
    if market.include_overnight and market.overnight_feed and market.overnight_feed != market.feed:
        try:
            overnight_rows = await market.get_bulk_bars(
                symbols,
                timeframe=native,
                start=start,
                end=now,
                feed=market.overnight_feed,
                chunk_size=25,
                concurrency=3,
            )
        except Exception as exc:
            print(f"[demand-zone-alert] BOATS zone history unavailable: {exc}", flush=True)

    merged = _merge_bulk_bar_maps(overnight_rows, sip_rows)
    data = await asyncio.to_thread(
        build_watch, merged, symbols, DEMAND_ZONE_ALERT_MAX_BARS, int(now.timestamp() * 1000), tf, True
    )
    try:
        reviewed = await asyncio.to_thread(idea_search.store, APP_STATE_DIR, tf, data,
                                           _priority.ranks, now.timestamp(), time.time())
        _reviewed[tf].update(dict.fromkeys(reviewed, now.timestamp()))
        await asyncio.to_thread(scanner_story.capture, APP_STATE_DIR, tf, data, time.time())
    except Exception as exc:
        print(f"[scanner-story] {tf} history unavailable: {exc}", flush=True)
    return data


async def _refresh_demand_zone_cache(symbols, tf):
    market = get_alpaca_market_service()
    now = datetime.now(timezone.utc)
    data = {}
    for group in _priority.groups(symbols):
        data.update(await _demand_batch(group, tf, now))
    zones = {symbol: snapshot["zones"] for symbol, snapshot in data.items()}
    changes = {symbol: snapshot["change"] for symbol, snapshot in data.items() if snapshot["change"]}
    # Publish the entire interval together. A failed calculation cannot erase another frame.
    demand_frames[tf].update(zones=zones, changes=changes, refresh=now, symbols=tuple(symbols), error=None)
    try:
        from app.services.csma_alert_gate import levels_for
        selected = sorted((s for s, d in data.items() if (d.get("idea") or {}).get("watch")),
                          key=lambda s: (-data[s]["idea"]["priority"], data[s]["idea"]["distance"], s))[:5]
        if tf == "5m":
            selected += sorted((s for s,d in data.items() if d.get("radar") and s not in selected),
                               key=lambda s: -len(data[s]["radar"]["reasons"]))[:5]
        levels = {s: _priority.levels[s] for s in symbols if _priority.levels.get(s)}
        selected = [s for s in selected if s not in levels]
        if selected:
            try:
                values = await asyncio.wait_for(asyncio.gather(*(levels_for(market, s, now) for s in selected)), 3)
                levels.update(zip(selected, values))
            except asyncio.TimeoutError:
                pass
        await asyncio.to_thread(demand_ideas.publish, APP_STATE_DIR, tf, data, time.time(), levels)
    except Exception as exc:
        print(f"[demand-ideas] {tf} unavailable: {type(exc).__name__}")
    print(f"[demand-zone-alert] {tf} refreshed symbols={len(symbols)} "
          f"active_zones={sum(map(len, zones.values()))}", flush=True)


async def _search_scanner_ideas(slot):
    # Independent of alert watchlist membership and shortlist cutoffs.
    # Share the history semaphore and reuse normal demand reviews when fresh.
    while True:
        try:
            for tf in ("5m", "1m", "15m", "1h"):
                if not idea_search.needed(_priority.ranks, _reviewed[tf], time.time(), tf):
                    continue
                async with slot:
                    now = datetime.now(timezone.utc)
                    names = idea_search.needed(_priority.ranks, _reviewed[tf], now.timestamp(), tf)
                    if names:
                        await _demand_batch(names[:25], tf, now)
        except Exception as exc:
            print(f"[idea-search] {tf} failed: {exc}", flush=True)
            await asyncio.sleep(10)
        await asyncio.sleep(1)


async def _demand_refresh_loop(tf, slot):
    global demand_zone_alert_last_zone_refresh
    frame = demand_frames[tf]
    seconds = DEMAND_FRAMES[tf][1]
    while True:
        try:
            symbols = tuple(demand_zone_alert_last_symbols)
            now = time.time()
            last = frame["refresh"]
            due = not last or int(now - 10) // seconds > int(last.timestamp()) // seconds
            if DEMAND_ZONE_ALERT_ENABLED and symbols and (due or frame["symbols"] != symbols or frame["error"]):
                async with slot:
                    await _refresh_demand_zone_cache(list(symbols), tf)
                    demand_zone_alert_last_zone_refresh = frame["refresh"]
        except Exception as exc:
            frame["error"] = str(exc) or type(exc).__name__
            print(f"[demand-zone-alert] {tf} refresh failed: {exc}", flush=True)
            await asyncio.sleep(15)
        await asyncio.sleep(2)


def _demand_frame_health():
    return {tf: {"active_zones": sum(map(len, frame["zones"].values())),
                 "symbols": len(frame["symbols"]),
                 "last_refresh": frame["refresh"].isoformat() if frame["refresh"] else None,
                 "last_error": frame["error"],
                 "refresh_seconds": DEMAND_FRAMES[tf][1]}
            for tf, frame in demand_frames.items()}


def _parse_iso_utc(value: Any) -> Optional[datetime]:
    raw = str(value or "").strip()
    if not raw:
        return None
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    except Exception:
        return None


def _format_demand_zone_price(value: float) -> str:
    number = float(value)
    return f"{number:.4f}" if number < 1 else f"{number:.2f}"


async def _send_demand_zone_push(
    symbol: str,
    zone: Dict[str, Any],
    price: float,
    event: str,
    distance_pct: float,
    sources: List[str],
) -> None:
    source_label = " + ".join(sources) if sources else "Watchlist"
    bottom = float(zone.get("bottom") or 0.0)
    top = float(zone.get("top") or 0.0)
    interval = DEMAND_FRAMES[zone["tf"]][3]
    title = phone_title(zone["tf"], symbol, event, zone.get("change"))
    if event == "break":
        change = zone["change"]
        message = (
            f"{symbol} entered {interval} demand {_format_demand_zone_price(bottom)}-"
            f"{_format_demand_zone_price(top)} then closed at {change['close']:.4f} "
            f"above {change['price']:.4f} | {source_label} Watchlist"
        )
        priority = 1
    elif event == "inside":
        message = (
            f"{symbol} entered {interval} demand {_format_demand_zone_price(bottom)}-"
            f"{_format_demand_zone_price(top)} | price {_format_demand_zone_price(price)} "
            f"| {source_label} Watchlist"
        )
        priority = 1
    else:
        message = (
            f"{symbol} is {distance_pct:.2f}% above {interval} demand "
            f"{_format_demand_zone_price(bottom)}-{_format_demand_zone_price(top)} "
            f"| price {_format_demand_zone_price(price)} | {source_label} Watchlist"
        )
        priority = 0

    result = await asyncio.to_thread(send_pushover_alert, title, message, priority)
    if result.get("status") != 1:
        raise RuntimeError("Demand notification rejected by Pushover")


demand_relay = DemandRelay(APP_STATE_DIR / "demand.sock")


async def _stream_demand_trades(queue):
    overnight = None
    current = None
    def on_trade(symbol, price, stamp):
        if queue.full():
            demand_stream["dropped"] += 1
            return
        queue.put_nowait((symbol, price, stamp))
        demand_stream["last_trade_ms"] = stamp

    try:
        try:
            await demand_relay.listen(on_trade)
        except OSError as exc:
            print(f"[demand-zone-alert] relay unavailable: {exc}", flush=True)
        while True:
            try:
                feed = get_alpaca_market_service()._latest_stock_feed()
                if feed == "boats" and overnight is None:
                    overnight = AlpacaWSManager()
                    overnight.feed = "boats"
                    overnight.ws_url = "wss://stream.data.alpaca.markets/v1beta1/boats"
                manager = overnight if feed == "boats" else alpaca_ws_manager
                if feed != manager.feed or (feed == "sip" and demand_relay.peers and not manager._desired_symbols):
                    manager = None
                if current is not manager and current:
                    await current.watch_trades([], None)
                current = manager
                symbols = set(demand_zone_alert_last_symbols)
                if manager and symbols:
                    await manager.watch_trades(symbols, on_trade)
                elif manager:
                    await manager.watch_trades([], None)
                relayed = demand_relay.publish(symbols if feed == "sip" and manager is None else set())
                count = len(manager.watch_ack & symbols) if manager else relayed
                demand_stream.update(feed=feed, subscribed=count, relayed=bool(relayed),
                                     error=None if count == len(symbols) else "Partial stream coverage, polling enabled")
                await asyncio.sleep(.25)
            except Exception as exc:
                demand_stream.update(subscribed=0, error=type(exc).__name__)
                await asyncio.sleep(5)
    finally:
        await demand_relay.stop()
        if current:
            await current.watch_trades([], None)
        if overnight:
            await overnight.close()


async def run_demand_zone_alert_loop() -> None:
    # Serialize history jobs to bound server memory while live trade polling continues.
    slot = asyncio.Semaphore(1)
    jobs = [asyncio.create_task(_demand_refresh_loop(tf, slot)) for tf in DEMAND_FRAMES]
    queue = asyncio.Queue(maxsize=25000)
    if DEMAND_ZONE_ALERT_ENABLED:
        jobs.append(asyncio.create_task(_stream_demand_trades(queue)))
        jobs.append(asyncio.create_task(_search_scanner_ideas(slot)))
        jobs.append(asyncio.create_task(_priority.run(
            APP_STATE_DIR, get_alpaca_market_service, lambda: demand_zone_alert_last_symbols)))
    try:
        await _poll_demand_zones(queue)
    finally:
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)


async def _poll_demand_zones(queue) -> None:
    global demand_zone_alert_runtime_state
    global demand_zone_alert_last_check, demand_zone_alert_last_error
    global demand_zone_alert_last_alert, demand_zone_alert_last_symbols
    global demand_zone_alert_last_sources

    print("[demand-zone-alert] started", flush=True)
    demand_zone_alert_runtime_state = _load_demand_zone_alert_state()

    next_poll = 0.0
    last_stamp = {}
    last_gate = {}
    state_changed = False
    while True:
        try:
            if not DEMAND_ZONE_ALERT_ENABLED:
                await asyncio.sleep(DEMAND_ZONE_ALERT_POLL_SECONDS)
                continue
            poll = time.monotonic() >= next_poll
            if poll:
                next_poll = time.monotonic() + DEMAND_ZONE_ALERT_POLL_SECONDS
                symbols, source_map = get_demand_zone_watch_symbols()
                demand_zone_alert_last_symbols = list(symbols)
                demand_zone_alert_last_sources = dict(source_map)
                # Polling covers quiet periods, disconnected feeds and delayed confirmations.
                try:
                    latest = await get_alpaca_market_service().get_bulk_latest_trades(symbols) if symbols else {}
                    demand_stream["poll_error"] = None
                except Exception as exc:
                    demand_stream["poll_error"] = type(exc).__name__
                    latest = {}
                batch = [(sym, float(row.get("price") or 0), int(row.get("time") or 0))
                         for sym, row in latest.items() if row]
                while not queue.empty():
                    batch.append(queue.get_nowait())
                batch.sort(key=lambda x:x[2])
            else:
                try:
                    batch = [await asyncio.wait_for(queue.get(), max(.001,next_poll-time.monotonic()))]
                except asyncio.TimeoutError:
                    continue
                while not queue.empty() and len(batch) < 300:
                    batch.append(queue.get_nowait())
            now_ms = int(time.time() * 1000)
            from app.services.csma_alert_gate import allow_market_alert, MAX_TRADE_AGE
            for symbol, price, trade_ms in batch:
                if symbol not in source_map or trade_ms < last_stamp.get(symbol, 0):
                    continue
                if price <= 0 or not 0 <= now_ms - trade_ms <= MAX_TRADE_AGE * 1000:
                    continue
                last_stamp[symbol] = trade_ms
                _priority.trade(symbol, price, trade_ms)
                lower = {tf: demand_frames[tf]["changes"].get(symbol) for tf in ("1m","5m")
                         if not demand_frames[tf]["error"]}
                candidates = []
                for tf, frame in demand_frames.items():
                    refreshed = frame["refresh"]
                    if frame["error"] or not refreshed:
                        continue
                    if now_ms / 1000 - refreshed.timestamp() > DEMAND_FRAMES[tf][1] + 60:
                        continue
                    items, changed = candidates_for_frame(
                        frame["zones"].get(symbol, []), price, trade_ms, now_ms,
                        DEMAND_ZONE_ALERT_NEAR_PCT, DEMAND_ZONE_ALERT_INSIDE_COOLDOWN_SECONDS,
                        demand_zone_alert_runtime_state, symbol, lower,
                    )
                    candidates.extend(items)
                    state_changed |= changed
                if not candidates or not backend_alert_config.notify_phone:
                    continue
                gate_key = (symbol, tuple((c[0], c[2]["id"]) for c in candidates))
                if time.monotonic() < last_gate.get(gate_key, 0):
                    continue
                if not await allow_market_alert(symbol, signal_price=price):
                    last_gate[gate_key] = time.monotonic() + 2
                    demand_zone_alert_gate_counts["blocked"] += 1
                    continue
                demand_zone_alert_gate_counts["allowed"] += 1
                for event, distance, zone, entry, matches in candidates:
                    await _send_demand_zone_push(symbol, zone, price, event, distance, source_map.get(symbol, []))
                    for match in matches:
                        demand_sent(match, event)
                    sent_at = datetime.now(timezone.utc).isoformat()
                    entry["updated_at"] = sent_at
                    demand_zone_alert_last_alert = {
                        "symbol": symbol, "timeframe": zone["tf"], "event": event, "price": price,
                        "zone_bottom": zone["bottom"], "zone_top": zone["top"],
                        "distance_pct": distance, "sources": source_map.get(symbol, []),
                        "sent_at": sent_at, "change": zone.get("change") if event == "break" else None,
                    }
                    _save_demand_zone_alert_state()
                    print(f"[demand-zone-alert] sent symbol={symbol} tf={zone['tf']} event={event} price={price:.4f}", flush=True)

            if not poll:
                await asyncio.sleep(0)
                continue
            last_gate = {k:v for k,v in last_gate.items() if v > time.monotonic()}
            # Retire state only after the corresponding frame has refreshed.
            for tf, frame in demand_frames.items():
                if not frame["refresh"] or frame["error"]:
                    continue
                prefix = "::vela" + str(DEMAND_FRAMES[tf][1] // 60) + ":"
                active = {symbol + "::" + z["id"] for symbol, rows in frame["zones"].items() for z in rows}
                for key in list(demand_zone_alert_runtime_state):
                    if prefix in key and key not in active:
                        del demand_zone_alert_runtime_state[key]
                        state_changed = True

            if state_changed:
                _save_demand_zone_alert_state()
                state_changed = False

            demand_zone_alert_last_check = datetime.now(timezone.utc)
            demand_zone_alert_last_error = None
        except asyncio.CancelledError:
            print("[demand-zone-alert] cancelled", flush=True)
            raise
        except Exception as exc:
            demand_zone_alert_last_error = str(exc)
            print(f"[demand-zone-alert] error: {exc}", flush=True)
            traceback.print_exc()
            await asyncio.sleep(1)


def start_demand_zone_alert_task_if_needed() -> None:
    global demand_zone_alert_task
    if demand_zone_alert_task and not demand_zone_alert_task.done():
        return
    try:
        loop = asyncio.get_running_loop()
        demand_zone_alert_task = loop.create_task(run_demand_zone_alert_loop())
        return
    except RuntimeError:
        pass

    loop = BACKGROUND_EVENT_LOOP
    if loop is not None and loop.is_running():
        def _start_on_loop() -> None:
            global demand_zone_alert_task
            if demand_zone_alert_task and not demand_zone_alert_task.done():
                return
            demand_zone_alert_task = loop.create_task(run_demand_zone_alert_loop())
        loop.call_soon_threadsafe(_start_on_loop)


async def stop_demand_zone_alert_task() -> None:
    global demand_zone_alert_task
    task = demand_zone_alert_task
    demand_zone_alert_task = None
    if task and not task.done():
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


def _current_et_session_label() -> str:
    now_et = datetime.now(ET)
    hhmm = now_et.hour * 100 + now_et.minute
    if 400 <= hhmm < 930:
        return "premarket"
    if 930 <= hhmm < 1600:
        return "regular"
    if 1600 <= hhmm < 2000:
        return "afterhours"
    return "closed"


def get_dynamic_alert_symbols() -> List[str]:
    """Return app-selected symbols for backend alerts.

    Pro mode rule: alerts never auto-arm every scanner symbol. The scanner can
    discover candidates, but the UI must explicitly arm each symbol. This keeps
    the backend fast and stops phone/webhook spam when the scanner list changes.
    """
    selected = _normalize_symbol_list(backend_alert_config.symbols)
    return selected[: max(1, int(backend_alert_config.max_dynamic_symbols))]


def selected_symbol_is_armed(symbol: str) -> bool:
    clean = _normalize_symbol_list([symbol])
    if not clean:
        return False
    return clean[0] in set(get_dynamic_alert_symbols())

def get_effective_alert_poll_seconds(symbol_count: int) -> int:
    """Smart scaling: fast when it matters, slower when the market is quiet."""
    base = max(5, int(backend_alert_config.poll_seconds))
    if not backend_alert_config.smart_scaling_enabled:
        return base

    session = _current_et_session_label()
    if session == "regular":
        target = max(10, min(base, 15))
    elif session in {"premarket", "afterhours"}:
        target = max(12, min(base, 20))
    else:
        target = max(base, 30)

    # Keep the backend smooth if the scanner returns a large active list.
    if symbol_count >= 12:
        target = max(target, 20)
    elif symbol_count >= 8:
        target = max(target, 15)

    low = max(5, int(backend_alert_config.min_poll_seconds))
    high = max(low, int(backend_alert_config.max_poll_seconds))
    return max(low, min(high, int(target)))

async def run_backend_alerts_loop() -> None:
    global backend_alert_last_check, backend_alert_last_error, backend_alert_last_results, backend_alert_last_alert

    print("[backend-alert-loop] started", flush=True)

    while True:
        try:
            if not backend_alert_config.enabled:
                await asyncio.sleep(1)
                continue

            active_alert_symbols = get_dynamic_alert_symbols()
            effective_poll_seconds = get_effective_alert_poll_seconds(len(active_alert_symbols))

            if not active_alert_symbols:
                backend_alert_last_results = []
                backend_alert_last_check = datetime.now(timezone.utc)
                backend_alert_last_error = None
                await asyncio.sleep(effective_poll_seconds)
                continue

            cycle_results: List[Dict[str, Any]] = []

            for raw_symbol in active_alert_symbols:
                symbol = raw_symbol.strip().upper()
                if not symbol:
                    continue

                try:
                    timeframes = normalize_alert_timeframes(
                        backend_alert_config.timeframes,
                        fallback=backend_alert_config.timeframe,
                    )
                    tf_results: List[Dict[str, Any]] = []

                    for tf in timeframes:
                        bars_for_tf = await asyncio.to_thread(fetch_signal_bars, symbol, tf)
                        signal = await asyncio.to_thread(
                            evaluate_symbol_signal,
                            symbol,
                            tf,
                            bars_for_tf,
                            signal_state_from_dict(backend_alert_signal_state.get(signal_state_key(symbol, tf))),
                            build_signal_engine_config(),
                        )
                        state = signal.get("state")
                        if state is not None:
                            backend_alert_signal_state[signal_state_key(symbol, tf)] = signal_state_to_dict(state)

                        tf_signals = [signal]
                        tf_signals.extend(evaluate_chart_study_alerts(symbol, tf, bars_for_tf))

                        for candidate in tf_signals:
                            tf_results.append(candidate)
                            cycle_results.append({
                                "symbol": symbol,
                                "timeframe": tf,
                                "triggered": bool(candidate.get("triggered")) and setup_allowed(candidate),
                                "phase": candidate.get("phase"),
                                "setup": candidate.get("setup"),
                                "score": candidate.get("score"),
                                "message": candidate.get("message"),
                                "reason": candidate.get("reason"),
                                "became_new": bool(candidate.get("became_new")),
                                "features": candidate.get("features"),
                            })

                    deliverable = [sig for sig in tf_results if signal_is_deliverable(sig)]

                    if backend_alert_config.confluence_mode == "all":
                        deliverable_timeframes = {str(sig.get("timeframe")) for sig in deliverable if sig.get("timeframe")}
                        if not set(timeframes).issubset(deliverable_timeframes):
                            continue
                        signal = pick_best_signal(deliverable)
                    else:
                        if not deliverable:
                            continue
                        signal = pick_best_signal(deliverable)

                    if not signal:
                        continue
                    if not can_send_backend_alert(signal, backend_alert_config.cooldown_seconds):
                        continue

                    from app.services.csma_alert_gate import allow_market_alert
                    if not await allow_market_alert(signal.get("symbol")):
                        continue

                    phase = str(signal.get("phase") or "none")
                    triggered_timeframes = [str(sig.get("timeframe")) for sig in deliverable if sig.get("timeframe")]
                    title = f"{phase.title()} · {signal['symbol']} ({signal.get('timeframe')})"
                    if backend_alert_config.confluence_mode == "all" and len(triggered_timeframes) > 1:
                        title = f"Confluence {phase.title()} · {signal['symbol']} ({'/'.join(triggered_timeframes)})"

                    message = str(signal.get("message") or "")
                    if triggered_timeframes:
                        message = f"{message} | TFs: {', '.join(triggered_timeframes)}"

                    if backend_alert_config.notify_phone:
                        await asyncio.to_thread(
                            send_pushover_alert,
                            title,
                            message,
                            1 if phase == "confirmed" else 0,
                        )

                    if backend_alert_config.notify_webhook and backend_alert_config.webhook_url:
                        await asyncio.to_thread(
                            post_json_webhook,
                            backend_alert_config.webhook_url,
                            {
                                "title": title,
                                "message": message,
                                "signal": signal,
                                "timeframes": triggered_timeframes,
                                "confluence_mode": backend_alert_config.confluence_mode,
                            },
                        )

                    mark_backend_alert_sent(signal)
                    backend_alert_last_alert = {
                        "symbol": signal.get("symbol"),
                        "timeframe": signal.get("timeframe"),
                        "timeframes": triggered_timeframes,
                        "confluence_mode": backend_alert_config.confluence_mode,
                        "setup": signal.get("setup"),
                        "phase": signal.get("phase"),
                        "score": signal.get("score"),
                        "message": message,
                        "sent_at": datetime.now(timezone.utc).isoformat(),
                    }
                except Exception as symbol_exc:
                    cycle_results.append({"symbol": symbol, "triggered": False, "error": str(symbol_exc)})

            backend_alert_last_results = cycle_results[-100:]
            backend_alert_last_check = datetime.now(timezone.utc)
            backend_alert_last_error = None
        except asyncio.CancelledError:
            print("[backend-alert-loop] cancelled", flush=True)
            raise
        except Exception as exc:
            backend_alert_last_error = str(exc)
            print(f"[backend-alert-loop] error: {exc}", flush=True)
            traceback.print_exc()

        await asyncio.sleep(get_effective_alert_poll_seconds(len(get_dynamic_alert_symbols())))


def start_backend_alert_task_if_needed() -> None:
    """Start the backend alert loop only from an active asyncio event loop.

    Gunicorn/FastAPI can execute normal def routes inside a worker thread. Those
    threads do not have a running event loop, so calling asyncio.create_task()
    from a bell-toggle route can raise: RuntimeError: no running event loop.

    We capture the startup event loop in BACKGROUND_EVENT_LOOP and schedule the
    task thread-safely when this function is called from a sync route.
    """
    global backend_alert_task

    if backend_alert_task and not backend_alert_task.done():
        return

    try:
        loop = asyncio.get_running_loop()
        backend_alert_task = loop.create_task(run_backend_alerts_loop())
        return
    except RuntimeError:
        pass

    loop = BACKGROUND_EVENT_LOOP
    if loop is not None and loop.is_running():
        def _start_on_loop() -> None:
            global backend_alert_task
            if backend_alert_task and not backend_alert_task.done():
                return
            backend_alert_task = loop.create_task(run_backend_alerts_loop())

        loop.call_soon_threadsafe(_start_on_loop)
        return

    # No running loop is available in this process/thread. This can happen if a
    # non-background Gunicorn worker receives the API request. The locked
    # background worker will start/continue the loop from startup.
    print("[backend-alert-loop] start skipped: no running event loop in this worker", flush=True)


async def stop_backend_alert_task() -> None:
    global backend_alert_task

    task = backend_alert_task
    backend_alert_task = None

    if task and not task.done():
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


async def maybe_auto_save_afterhours_snapshot() -> None:
    global scanner_last_auto_ah_save_date

    now_et = datetime.now(ET)
    hhmm = now_et.hour * 100 + now_et.minute
    trade_date = now_et.strftime("%Y-%m-%d")

    # Save once per ET trade date after the official AH window is complete enough.
    if hhmm < 2000 or scanner_last_auto_ah_save_date == trade_date:
        return

    scanner = registry.get("overnight_runner")
    if scanner is None:
        return

    try:
        market = get_market_data_provider()
        result = await scanner.save_afterhours_snapshot(
            market,
            snapshot_store,
            max_symbols=max(SCANNER_MAX_SYMBOLS, 60),
            min_price=SCANNER_MIN_PRICE,
            max_price=SCANNER_MAX_PRICE,
            min_volume=min(SCANNER_MIN_VOLUME, 100_000),
            min_gap_pct=0.0,
            min_dollar_volume=min(SCANNER_MIN_PM_DOLLAR_VOLUME, 100_000.0),
            hours_back=SCANNER_HOURS_BACK,
        )
        scanner_last_auto_ah_save_date = trade_date
        print(
            f"[scanner-loop] auto AH save saved={result.get('saved')} "
            f"date={result.get('trade_date') or trade_date} count={result.get('count')}",
            flush=True,
        )
    except Exception as exc:
        print(f"[scanner-loop] auto AH save failed: {exc}", flush=True)


async def _expansion_loop():
    # Run independently of the slower rotating secondary scanners.
    name = "early_volume"
    last = 0
    while True:
        end = int(time.time()-8)//60*60
        if last and 60 < end-last <= 300:
            end = last+60
        if SCANNER_BACKGROUND_ENABLED and last != end and early_volume.session(end):
            try:
                frames = (60,300) if end//300 != last//300 and early_volume.session(end//300*300) else (60,)
                result = await registry.get(name).run(get_alpaca_market_service(), snapshot_store,
                                                      end=end, frames=frames)
                completed = datetime.now(timezone.utc)
                scanner_caches[name] = result
                scanner_cache_last_runs[name] = completed
                scanner_cache_errors.pop(name, None)
                await scanner_story.detected(APP_STATE_DIR, name, result, completed)
                print(f"[early-volume] {result['meta']} hits={result['count']}", flush=True)
                last = end
            except Exception as exc:
                scanner_cache_errors[name] = str(exc)
                print(f"[early-volume] failed: {exc}", flush=True)
                await asyncio.sleep(10)
        await asyncio.sleep(max(1, min(5, end+68-time.time())))


async def run_background_scanner_loop() -> None:
    early = asyncio.create_task(_expansion_loop())
    daily = (asyncio.create_task(daily_reversal.loop(APP_STATE_DIR, get_alpaca_market_service))
             if BACKGROUND_LOCK_HELD and SCANNER_BACKGROUND_ENABLED else None)
    try:
        await _registered_scanners()
    finally:
        early.cancel()
        if daily:
            daily.cancel()
        await asyncio.gather(*([early,daily] if daily else [early]), return_exceptions=True)


async def _registered_scanners() -> None:
    global scanner_cache, scanner_last_run, scanner_last_error, scanner_last_status, scanner_run_count

    print("[scanner-loop] started", flush=True)
    scanner_last_status = "running"

    while True:
        try:
            if not SCANNER_BACKGROUND_ENABLED:
                scanner_last_status = "disabled"
                await asyncio.sleep(1)
                continue

            scanner_last_status = "scanning"
            if "overnight_runner" in SCANNER_BACKGROUND_IDS:
                await maybe_auto_save_afterhours_snapshot()
            market = get_market_data_provider()
            async def run_registered_scanner(definition: Dict[str, Any]):
                scanner_id = str(definition.get("id") or "")
                scanner = registry.get(scanner_id)
                if scanner is None:
                    return scanner_id, None, f"Unknown scanner_id: {scanner_id}"
                try:
                    result = await scanner.run(
                        market,
                        snapshot_store,
                        workflow=SCANNER_WORKFLOW,
                        max_symbols=SCANNER_MAX_SYMBOLS,
                        min_price=SCANNER_MIN_PRICE,
                        max_price=SCANNER_MAX_PRICE,
                        min_volume=SCANNER_MIN_VOLUME,
                        min_gap_pct=SCANNER_MIN_CHANGE_PCT,
                        min_pm_range_pct=SCANNER_MIN_PM_RANGE_PCT,
                        min_pm_dollar_volume=SCANNER_MIN_PM_DOLLAR_VOLUME,
                        min_compression_score=SCANNER_MIN_COMPRESSION_SCORE,
                        min_breakout_score=SCANNER_MIN_BREAKOUT_SCORE,
                        hours_back=SCANNER_HOURS_BACK,
                    )
                    return scanner_id, result, None
                except Exception as exc:
                    return scanner_id, None, str(exc)

            # Always run the existing primary VWAP scanner. Schedule one slower
            # secondary per cycle to avoid firing all API-heavy scans together.
            definitions_by_id = {
                str(item.get("id") or ""): item for item in registry.list()
            }
            background_definitions = [definitions_by_id[SCANNER_ID]]
            now_monotonic = time.monotonic()
            hr_now = datetime.now(ET)
            hr_last = scanner_cache_last_runs.get("historical_range_rebound")
            hr_due = hr_now.weekday() < 5 and (4 <= hr_now.hour < 20 or (hr_now.hour >= 20 and (hr_last is None or hr_last.astimezone(ET).date() != hr_now.date() or hr_last.astimezone(ET).hour < 20)))
            due_secondary = [
                scanner_id for scanner_id in SCANNER_BACKGROUND_IDS
                if scanner_id != SCANNER_ID
                and (scanner_id != "historical_range_rebound" or hr_due)
                and scanner_id in SCANNER_SECONDARY_INTERVALS
                and scanner_id in definitions_by_id
                and scanner_next_run_monotonic.get(scanner_id, 0) <= now_monotonic
            ]
            if due_secondary:
                selected_secondary = min(
                    due_secondary,
                    key=lambda scanner_id: scanner_next_run_monotonic.get(scanner_id, 0),
                )
                background_definitions.append(definitions_by_id[selected_secondary])
                scanner_next_run_monotonic[selected_secondary] = (
                    now_monotonic + SCANNER_SECONDARY_INTERVALS[selected_secondary]
                )
            completed = await asyncio.gather(
                *(run_registered_scanner(item) for item in background_definitions)
            )
            completed_at = datetime.now(timezone.utc)
            cycle_errors: List[str] = []
            for scanner_id, result, error in completed:
                if result is not None:
                    scanner_caches[scanner_id] = result
                    scanner_cache_last_runs[scanner_id] = completed_at
                    await scanner_story.detected(APP_STATE_DIR, scanner_id, result, completed_at)
                    scanner_cache_errors.pop(scanner_id, None)
                    if scanner_id == "momentum_volume_runner":
                        try:
                            from app.services.mvr_alerts import dispatch_mvr_alerts
                            info = await asyncio.to_thread(dispatch_mvr_alerts, result)
                            if info.get("sent") or info.get("warning"):
                                print(f"[mvr-alert] {info}", flush=True)
                        except Exception as exc:
                            print(f"[mvr-alert] error: {exc}", flush=True)
                elif error:
                    scanner_cache_errors[scanner_id] = error
                    cycle_errors.append(f"{scanner_id}: {error}")

            scanner_cache = scanner_caches.get(SCANNER_ID)
            scanner_last_run = datetime.now(timezone.utc)
            scanner_last_error = "; ".join(cycle_errors) if cycle_errors else None
            scanner_last_status = "running"
            scanner_run_count += 1

            try:
                with _locked_alpaca_state():
                    current_state = _read_alpaca_state_unlocked()
                daily_watchlist_store.save_scanner_cycle(
                    scanner_caches,
                    manual_symbols=current_state.get("manualWatchlist") or [],
                )
            except Exception as archive_exc:
                print(f"[scanner-loop] daily watchlist archive failed: {archive_exc}", flush=True)

            print(
                f"[scanner-loop] updated scanners={len(scanner_caches)} "
                f"errors={len(cycle_errors)} run={scanner_run_count}",
                flush=True,
            )

        except asyncio.CancelledError:
            scanner_last_status = "cancelled"
            print("[scanner-loop] cancelled", flush=True)
            raise
        except Exception as exc:
            scanner_last_error = str(exc)
            scanner_last_status = "error"
            print("[scanner-loop] error:", exc, flush=True)
            traceback.print_exc()

        await asyncio.sleep(SCANNER_INTERVAL_SECONDS)


def start_scanner_task_if_needed() -> None:
    """Start the scanner loop only from an active asyncio event loop."""
    global scanner_task

    if scanner_task and not scanner_task.done():
        return

    try:
        loop = asyncio.get_running_loop()
        scanner_task = loop.create_task(run_background_scanner_loop())
        return
    except RuntimeError:
        pass

    loop = BACKGROUND_EVENT_LOOP
    if loop is not None and loop.is_running():
        def _start_on_loop() -> None:
            global scanner_task
            if scanner_task and not scanner_task.done():
                return
            scanner_task = loop.create_task(run_background_scanner_loop())

        loop.call_soon_threadsafe(_start_on_loop)
        return

    print("[scanner-loop] start skipped: no running event loop in this worker", flush=True)


async def stop_scanner_task() -> None:
    global scanner_task

    task = scanner_task
    scanner_task = None

    if task and not task.done():
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


def scanner_cache_status(scanner_id: Optional[str] = None) -> Dict[str, Any]:
    selected_id = (scanner_id or SCANNER_ID).strip() or SCANNER_ID
    selected_data = scanner_caches.get(selected_id)
    if selected_data is None and selected_id == SCANNER_ID:
        selected_data = scanner_cache
    selected_error = scanner_cache_errors.get(selected_id)
    selected_last_run = scanner_cache_last_runs.get(selected_id)
    return {
        "ok": selected_error is None,
        "enabled": SCANNER_BACKGROUND_ENABLED and selected_id in SCANNER_BACKGROUND_IDS,
        "running": bool(scanner_task and not scanner_task.done()) and selected_id in SCANNER_BACKGROUND_IDS,
        "scheduled_interval_seconds": (
            SCANNER_INTERVAL_SECONDS if selected_id == SCANNER_ID
            else 60 if selected_id == "early_volume" else SCANNER_SECONDARY_INTERVALS.get(selected_id)
        ),
        "status": scanner_last_status,
        "last_run": selected_last_run.isoformat() if selected_last_run else None,
        "last_error": selected_error,
        "run_count": scanner_run_count,
        "interval_seconds": SCANNER_INTERVAL_SECONDS,
        "market_data_provider": os.getenv(
            "MARKET_DATA_PROVIDER",
            "alpaca",
        ),
        "filters": {
            "scanner_id": selected_id,
            "workflow": SCANNER_WORKFLOW,
            "max_symbols": SCANNER_MAX_SYMBOLS,
            "min_price": SCANNER_MIN_PRICE,
            "max_price": SCANNER_MAX_PRICE,
            "min_volume": SCANNER_MIN_VOLUME,
            "min_gap_pct": SCANNER_MIN_CHANGE_PCT,
            "min_pm_range_pct": SCANNER_MIN_PM_RANGE_PCT,
            "min_pm_dollar_volume": SCANNER_MIN_PM_DOLLAR_VOLUME,
            "min_compression_score": SCANNER_MIN_COMPRESSION_SCORE,
            "min_breakout_score": SCANNER_MIN_BREAKOUT_SCORE,
            "hours_back": SCANNER_HOURS_BACK,
        },
        "data": selected_data,
        "all_data": scanner_caches,
        "scanner_errors": scanner_cache_errors,
    }


@app.on_event("startup")
async def on_startup() -> None:
    from app.services.symbol_intelligence_service import start_wire_news_collector
    start_wire_news_collector()
    global BACKGROUND_EVENT_LOOP

    BACKGROUND_EVENT_LOOP = asyncio.get_running_loop()
    if acquire_background_worker_lock():
        try:
            with _locked_alpaca_state():
                current_state = _read_alpaca_state_unlocked()
            daily_watchlist_store.save_manual(current_state.get("manualWatchlist") or [])
        except Exception as archive_exc:
            print(f"[startup] daily manual watchlist archive failed: {archive_exc}", flush=True)
        start_backend_alert_task_if_needed()
        start_chart_object_alert_task_if_needed()
        start_scanner_task_if_needed()
        start_demand_zone_alert_task_if_needed()
        start_alpaca_snapshot_task_if_needed()
        # Auto-trade execution moved to dedicated trading-autotrade.service.
        # Do not start an in-Gunicorn auto-trade loop here.


@app.on_event("shutdown")
async def on_shutdown() -> None:
    from app.services.symbol_intelligence_service import stop_wire_news_collector
    stop_wire_news_collector()
    if BACKGROUND_LOCK_HELD:
        await stop_backend_alert_task()
        await stop_chart_object_alert_task()
        await stop_scanner_task()
        await stop_demand_zone_alert_task()
        await stop_alpaca_snapshot_task()
        # Dedicated auto-trade worker is stopped by systemd, not the web backend.
        release_background_worker_lock()
    try:
        await alpaca_ws_manager.close()
    except Exception as exc:
        print(f"[alpaca_ws] shutdown error: {exc}", flush=True)

    try:
        await AlpacaMarketService.close_shared_client()
    except Exception as exc:
        print(f"[alpaca_market] shutdown error: {exc}", flush=True)

    try:
        await asyncio.to_thread(moomoo_level2_service.close)
    except Exception as exc:
        print(f"[moomoo_level2] shutdown error: {exc}", flush=True)



@app.get("/app-state/alpaca")
def get_shared_alpaca_state():
    with _locked_alpaca_state():
        return _read_alpaca_state_unlocked()


@app.put("/app-state/alpaca")
def put_shared_alpaca_state(payload: SharedAlpacaStatePayload):
    clean = _clean_alpaca_state(payload)

    with _locked_alpaca_state():
        existing = _read_alpaca_state_unlocked()

        # Once the dedicated manual-watchlist API has been used, the manual list
        # is authoritative and cannot be overwritten by stale full-state saves
        # from another browser/computer.
        if existing.get("manualWatchlistUpdatedAt") is not None:
            clean["manualWatchlist"] = _normalize_symbol_list(
                existing.get("manualWatchlist") or []
            )
            clean["manualWatchlistUpdatedAt"] = existing.get(
                "manualWatchlistUpdatedAt"
            )
        else:
            clean["manualWatchlistUpdatedAt"] = None

        # Custom user watchlists have their own atomic endpoints. Preserve them
        # when an older browser saves the legacy full Alpaca state document.
        clean["userWatchlists"] = _normalize_user_watchlists(
            existing.get("userWatchlists") or []
        )
        clean["userWatchlistsRevision"] = max(
            0, int(existing.get("userWatchlistsRevision") or 0)
        )
        clean["userWatchlistsUpdatedAt"] = existing.get(
            "userWatchlistsUpdatedAt"
        )

        # Chart preferences have their own atomic endpoint. Preserve them when
        # an older browser saves the legacy full Alpaca state document.
        clean["chartPreferences"] = existing.get("chartPreferences") or {}
        clean["chartPreferencesRevision"] = max(
            0, int(existing.get("chartPreferencesRevision") or 0)
        )
        clean["chartPreferencesUpdatedAt"] = existing.get(
            "chartPreferencesUpdatedAt"
        )

        _write_alpaca_state_unlocked(clean)
        return clean


@app.get("/app-state/alpaca/chart-preferences")
def get_chart_preferences():
    with _locked_alpaca_state():
        state = _read_alpaca_state_unlocked()
        preferences = state.get("chartPreferences")
        if not isinstance(preferences, dict):
            preferences = {}

        return {
            "preferences": preferences,
            "exists": bool(preferences),
            "revision": max(
                0, int(state.get("chartPreferencesRevision") or 0)
            ),
            "updatedAt": state.get("chartPreferencesUpdatedAt"),
        }


@app.put("/app-state/alpaca/chart-preferences")
def put_chart_preferences(payload: ChartPreferencesPayload):
    preferences = (
        payload.preferences if isinstance(payload.preferences, dict) else {}
    )
    updated_at = datetime.now(timezone.utc).timestamp() * 1000

    with _locked_alpaca_state():
        state = _read_alpaca_state_unlocked()
        revision = max(
            0, int(state.get("chartPreferencesRevision") or 0)
        ) + 1
        state["chartPreferences"] = preferences
        state["chartPreferencesRevision"] = revision
        state["chartPreferencesUpdatedAt"] = updated_at
        state["updatedAt"] = updated_at
        _write_alpaca_state_unlocked(state)

    return {
        "preferences": preferences,
        "exists": True,
        "revision": revision,
        "updatedAt": updated_at,
    }


@app.get("/app-state/alpaca/manual-watchlist")
def get_manual_watchlist():
    with _locked_alpaca_state():
        state = _read_alpaca_state_unlocked()
        symbols = _normalize_symbol_list(state.get("manualWatchlist") or [])
        return {
            "symbols": symbols,
            "count": len(symbols),
            "updatedAt": state.get("manualWatchlistUpdatedAt"),
        }


@app.put("/app-state/alpaca/manual-watchlist")
def put_manual_watchlist(payload: ManualWatchlistPayload):
    symbols = _normalize_symbol_list(payload.symbols)
    updated_at = datetime.now(timezone.utc).timestamp() * 1000

    with _locked_alpaca_state():
        state = _read_alpaca_state_unlocked()
        state["manualWatchlist"] = symbols
        state["manualWatchlistUpdatedAt"] = updated_at
        state["updatedAt"] = updated_at
        _write_alpaca_state_unlocked(state)

    try:
        daily_watchlist_store.save_manual(symbols)
    except Exception as archive_exc:
        print(f"[manual-watchlist] daily archive failed: {archive_exc}", flush=True)

    return {
        "symbols": symbols,
        "count": len(symbols),
        "updatedAt": updated_at,
    }


@app.post("/app-state/alpaca/manual-watchlist/toggle")
def toggle_manual_watchlist_symbol(payload: dict = Body(default={})):
    symbol = _normalize_symbol_list([str(payload.get("symbol") or "")])
    if not symbol:
        raise HTTPException(status_code=400, detail="A valid symbol is required")

    normalized_symbol = symbol[0]
    requested_enabled = payload.get("enabled")
    updated_at = datetime.now(timezone.utc).timestamp() * 1000

    with _locked_alpaca_state():
        state = _read_alpaca_state_unlocked()
        current = _normalize_symbol_list(state.get("manualWatchlist") or [])
        is_present = normalized_symbol in current
        enabled = (not is_present) if requested_enabled is None else bool(requested_enabled)

        if enabled and not is_present:
            current.append(normalized_symbol)
        elif not enabled and is_present:
            current = [item for item in current if item != normalized_symbol]

        state["manualWatchlist"] = current
        state["manualWatchlistUpdatedAt"] = updated_at
        state["updatedAt"] = updated_at
        _write_alpaca_state_unlocked(state)

    try:
        daily_watchlist_store.save_manual(current)
    except Exception as archive_exc:
        print(f"[manual-watchlist/toggle] daily archive failed: {archive_exc}", flush=True)

    return {
        "symbol": normalized_symbol,
        "enabled": enabled,
        "symbols": current,
        "count": len(current),
        "updatedAt": updated_at,
    }


@app.get("/app-state/alpaca/user-watchlists")
def get_user_watchlists():
    with _locked_alpaca_state():
        state = _read_alpaca_state_unlocked()
        return _user_watchlist_response(state)


@app.put("/app-state/alpaca/user-watchlists/{watchlist_id}")
def put_user_watchlist(watchlist_id: str, payload: UserWatchlistPayload):
    normalized_id = _normalize_user_watchlist_id(watchlist_id)
    if not normalized_id or normalized_id in {"manual", "scanner"}:
        raise HTTPException(status_code=400, detail="A valid custom watchlist id is required")

    updated_at = datetime.now(timezone.utc).timestamp() * 1000

    with _locked_alpaca_state():
        state = _read_alpaca_state_unlocked()
        current = _normalize_user_watchlists(state.get("userWatchlists") or [])
        existing = next((item for item in current if item["id"] == normalized_id), None)

        if existing is None:
            name = str(payload.name or "").strip()[:80]
            if not name:
                name = normalized_id.replace("_", " ").title()
            watchlist = {
                "id": normalized_id,
                "name": name,
                "description": str(payload.description or "Custom watchlist ready for symbols.").strip()[:240],
                "symbols": _normalize_symbol_list(payload.symbols or []),
            }
            current.append(watchlist)
        else:
            if payload.name is not None:
                name = str(payload.name).strip()[:80]
                if name:
                    existing["name"] = name
            if payload.description is not None:
                existing["description"] = str(payload.description).strip()[:240]
            if payload.symbols is not None:
                existing["symbols"] = _normalize_symbol_list(payload.symbols)

        state["userWatchlists"] = _normalize_user_watchlists(current)
        state["userWatchlistsRevision"] = max(
            0, int(state.get("userWatchlistsRevision") or 0)
        ) + 1
        state["userWatchlistsUpdatedAt"] = updated_at
        state["updatedAt"] = updated_at
        _write_alpaca_state_unlocked(state)
        return _user_watchlist_response(state)


@app.delete("/app-state/alpaca/user-watchlists/{watchlist_id}")
def delete_user_watchlist(watchlist_id: str):
    normalized_id = _normalize_user_watchlist_id(watchlist_id)
    if not normalized_id or normalized_id in {"manual", "scanner"}:
        raise HTTPException(status_code=400, detail="A valid custom watchlist id is required")

    updated_at = datetime.now(timezone.utc).timestamp() * 1000

    with _locked_alpaca_state():
        state = _read_alpaca_state_unlocked()
        current = _normalize_user_watchlists(state.get("userWatchlists") or [])
        next_lists = [item for item in current if item["id"] != normalized_id]

        if len(next_lists) != len(current):
            state["userWatchlists"] = next_lists
            state["userWatchlistsRevision"] = max(
                0, int(state.get("userWatchlistsRevision") or 0)
            ) + 1
            state["userWatchlistsUpdatedAt"] = updated_at
            state["updatedAt"] = updated_at
            _write_alpaca_state_unlocked(state)

        return _user_watchlist_response(state)


@app.post("/app-state/alpaca/user-watchlists/{watchlist_id}/toggle")
def toggle_user_watchlist_symbol(watchlist_id: str, payload: dict = Body(default={})):
    normalized_id = _normalize_user_watchlist_id(watchlist_id)
    if not normalized_id or normalized_id in {"manual", "scanner"}:
        raise HTTPException(status_code=400, detail="A valid custom watchlist id is required")

    symbol = _normalize_symbol_list([str(payload.get("symbol") or "")])
    if not symbol:
        raise HTTPException(status_code=400, detail="A valid symbol is required")

    normalized_symbol = symbol[0]
    requested_enabled = payload.get("enabled")
    updated_at = datetime.now(timezone.utc).timestamp() * 1000

    with _locked_alpaca_state():
        state = _read_alpaca_state_unlocked()
        current = _normalize_user_watchlists(state.get("userWatchlists") or [])
        target = next((item for item in current if item["id"] == normalized_id), None)
        if target is None:
            raise HTTPException(status_code=404, detail="Custom watchlist not found")

        symbols = _normalize_symbol_list(target.get("symbols") or [])
        is_present = normalized_symbol in symbols
        enabled = (not is_present) if requested_enabled is None else bool(requested_enabled)

        if enabled and not is_present:
            symbols.append(normalized_symbol)
        elif not enabled and is_present:
            symbols = [item for item in symbols if item != normalized_symbol]

        target["symbols"] = symbols
        state["userWatchlists"] = _normalize_user_watchlists(current)
        state["userWatchlistsRevision"] = max(
            0, int(state.get("userWatchlistsRevision") or 0)
        ) + 1
        state["userWatchlistsUpdatedAt"] = updated_at
        state["updatedAt"] = updated_at
        _write_alpaca_state_unlocked(state)
        return _user_watchlist_response(state)


@app.get("/demand-ideas/history")
def demand_idea_history(symbol: str):
    return demand_ideas.history(APP_STATE_DIR, symbol)


@app.get("/demand-ideas/assessment")
def scanner_assessment(symbol: str):
    name = symbol.strip().upper()
    assessment = idea_search.report(APP_STATE_DIR, name, time.time())
    daily = daily_reversal.board(APP_STATE_DIR, name)
    if daily:
        assessment = assessment or dict(symbol=name, status="Daily review", frames=[], scanners=[], band="Pending")
        assessment["daily"] = daily
    return assessment


@app.get("/demand-ideas/story")
def scanner_timeline(symbol: str):
    return scanner_story.timeline(APP_STATE_DIR, symbol.strip().upper(), time.time())


@app.get("/demand-ideas")
def demand_idea_list():
    result = demand_ideas.shortlist(APP_STATE_DIR, DEMAND_FRAMES)
    result["daily"] = daily_reversal.board(APP_STATE_DIR, queue=result["queue"])
    return result


@app.get("/health")
def health():
    return {
        "ok": True,
        "market_data_provider": os.getenv("MARKET_DATA_PROVIDER", "alpaca"),
        "alpaca_sip_configured": bool(
            os.getenv("APCA_API_KEY_ID_LIVE", "").strip()
            and os.getenv("APCA_API_SECRET_KEY_LIVE", "").strip()
        ),
        "scanner_ids": [item["id"] for item in registry.list()],
        "pushover_configured": bool(
            os.getenv("PUSHOVER_USER_KEY", "").strip()
            and os.getenv("PUSHOVER_APP_TOKEN", "").strip()
        ),
        "backend_alert_loop": {
            "background_worker_lock_held": BACKGROUND_LOCK_HELD,
            "enabled": backend_alert_config.enabled,
            "running": bool(backend_alert_task and not backend_alert_task.done()),
            "symbols": backend_alert_config.symbols,
            "effective_symbols": get_dynamic_alert_symbols(),
            "selected_symbols": get_dynamic_alert_symbols(),
            "scanner_auto_arm": False,
            "smart_scaling_enabled": backend_alert_config.smart_scaling_enabled,
            "effective_poll_seconds": get_effective_alert_poll_seconds(len(get_dynamic_alert_symbols())),
            "timeframe": backend_alert_config.timeframe,
            "timeframes": normalize_alert_timeframes(backend_alert_config.timeframes, backend_alert_config.timeframe),
            "confluence_mode": backend_alert_config.confluence_mode,
            "alert_setups": normalize_alert_setups(backend_alert_config.alert_setups),
            "poll_seconds": backend_alert_config.poll_seconds,
            "cooldown_seconds": backend_alert_config.cooldown_seconds,
            "lookback_bars": backend_alert_config.lookback_bars,
            "min_score_confirmed": backend_alert_config.min_score_confirmed,
            "min_score_prealert": backend_alert_config.min_score_prealert,
            "min_rvol": backend_alert_config.min_rvol,
            "require_vwap_reclaim": backend_alert_config.require_vwap_reclaim,
            "alert_on_prealert": backend_alert_config.alert_on_prealert,
            "structure_window": backend_alert_config.structure_window,
            "last_check": backend_alert_last_check.isoformat() if backend_alert_last_check else None,
            "last_error": backend_alert_last_error,
            "last_alert": backend_alert_last_alert,
        },
        "chart_object_alerts": {
            "background_worker_lock_held": BACKGROUND_LOCK_HELD,
            "running": bool(chart_object_alert_task and not chart_object_alert_task.done()),
            "active_count": len([row for row in load_chart_object_alerts() if bool(row.get("active", True))]),
            "phone_configured": _chart_object_alert_phone_configured(),
            "poll_seconds": CHART_OBJECT_ALERT_POLL_SECONDS,
            "last_check": chart_object_alert_last_check.isoformat() if chart_object_alert_last_check else None,
            "last_error": chart_object_alert_last_error,
            "last_alert": chart_object_alert_last_alert,
        },
        "demand_zone_watch": {
            "background_worker_lock_held": BACKGROUND_LOCK_HELD,
            "enabled": DEMAND_ZONE_ALERT_ENABLED,
            "running": bool(demand_zone_alert_task and not demand_zone_alert_task.done()),
            "timeframes": list(DEMAND_FRAMES),
            "frames": _demand_frame_health(),
            "near_pct": DEMAND_ZONE_ALERT_NEAR_PCT,
            "poll_seconds": DEMAND_ZONE_ALERT_POLL_SECONDS,
            "watch_sources": ["manual", "scanner"],
            "csma_checks_since_start": dict(demand_zone_alert_gate_counts),
            "stream": dict(demand_stream),
            "confirm_15m": ["1m", "5m"],
            "engine": "vela-multi", "events": ["near", "inside", "bullish BOS or CHoCH"],
            "notify_phone": backend_alert_config.notify_phone,
            "watched_count": len(demand_zone_alert_last_symbols),
            "watched_symbols": demand_zone_alert_last_symbols,
            "active_zone_count": sum(len(rows) for f in demand_frames.values() for rows in f["zones"].values()),
            "last_check": demand_zone_alert_last_check.isoformat() if demand_zone_alert_last_check else None,
            "last_zone_refresh": demand_zone_alert_last_zone_refresh.isoformat() if demand_zone_alert_last_zone_refresh else None,
            "last_error": demand_zone_alert_last_error,
            "last_alert": demand_zone_alert_last_alert,
        },
        "background_scanner": {
            "background_worker_lock_held": BACKGROUND_LOCK_HELD,
            "enabled": SCANNER_BACKGROUND_ENABLED,
            "running": bool(scanner_task and not scanner_task.done()),
            "status": scanner_last_status,
            "last_run": scanner_last_run.isoformat() if scanner_last_run else None,
            "last_error": scanner_last_error,
            "run_count": scanner_run_count,
            "interval_seconds": SCANNER_INTERVAL_SECONDS,
            "cached_count": (scanner_cache or {}).get("count") if scanner_cache else None,
        },
    }


@app.post("/alerts/push")
def push_alert(payload: AlertPayload):
    if not payload.message.strip():
        raise HTTPException(status_code=400, detail="message is required")

    # Safety gate: generic push alerts are disabled by default. The only
    # production alert path should be /backend-alerts/instant-chart or the
    # backend alert loop, both of which verify that the symbol was armed from
    # the UI. Set ALLOW_GENERIC_PUSH_ALERTS=true only for manual testing.
    allow_generic = os.getenv("ALLOW_GENERIC_PUSH_ALERTS", "false").strip().lower() in {"1", "true", "yes", "on"}
    if not allow_generic:
        return {
            "ok": True,
            "delivered": False,
            "reason": "generic push alerts disabled",
        }

    title = (payload.title or "Trading Alert").strip() or "Trading Alert"
    message = payload.message.strip()
    result = send_pushover_alert(title=title, message=message, priority=payload.priority)

    return {
        "ok": True,
        "delivered": True,
        "provider": "pushover",
        "title": title,
        "message": message,
        "result": result,
    }


@app.get("/backend-alerts/selected-symbols")
def backend_alerts_selected_symbols():
    symbols = get_dynamic_alert_symbols()
    return {
        "ok": True,
        "symbols": symbols,
        "count": len(symbols),
        "source": "app_selected",
        "scanner_auto_arm": False,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }


@app.put("/backend-alerts/selected-symbols")
def backend_alerts_put_selected_symbols(payload: dict = Body(default={})):
    raw_symbols = payload.get("symbols") if isinstance(payload, dict) else []
    symbols = _normalize_symbol_list(list(raw_symbols or []))
    backend_alert_config.symbols = symbols
    backend_alert_config.use_scanner_symbols_when_empty = False
    save_persisted_alert_symbols(symbols)
    start_backend_alert_task_if_needed()
    return {
        "ok": True,
        "symbols": symbols,
        "count": len(symbols),
        "source": "app_selected",
        "scanner_auto_arm": False,
    }


@app.post("/backend-alerts/selected-symbols/toggle")
def backend_alerts_toggle_selected_symbol(payload: dict = Body(default={})):
    symbol = _normalize_symbol_list([payload.get("symbol") if isinstance(payload, dict) else ""])
    if not symbol:
        raise HTTPException(status_code=400, detail="symbol is required")
    target = symbol[0]
    current = _normalize_symbol_list(backend_alert_config.symbols)
    enabled = bool(payload.get("enabled")) if isinstance(payload, dict) and payload.get("enabled") is not None else target not in current
    if enabled and target not in current:
        current.append(target)
    if not enabled:
        current = [item for item in current if item != target]
    backend_alert_config.symbols = current
    backend_alert_config.use_scanner_symbols_when_empty = False
    save_persisted_alert_symbols(current)
    start_backend_alert_task_if_needed()
    return {
        "ok": True,
        "symbol": target,
        "enabled": target in current,
        "symbols": current,
        "count": len(current),
    }


@app.post("/chart-alerts/test-phone")
def test_chart_object_alert_phone():
    global chart_object_alert_phone_test_last_sent_monotonic

    if not _chart_object_alert_phone_configured():
        raise HTTPException(
            status_code=500,
            detail="Pushover is not configured. Set PUSHOVER_USER_KEY and PUSHOVER_APP_TOKEN in the backend service environment.",
        )

    now = time.monotonic()
    with chart_object_alert_phone_test_lock:
        elapsed = now - chart_object_alert_phone_test_last_sent_monotonic
        if chart_object_alert_phone_test_last_sent_monotonic > 0 and elapsed < CHART_OBJECT_ALERT_PHONE_TEST_COOLDOWN_SECONDS:
            remaining = max(1, int(CHART_OBJECT_ALERT_PHONE_TEST_COOLDOWN_SECONDS - elapsed))
            raise HTTPException(
                status_code=429,
                detail=f"Please wait {remaining}s before sending another phone test.",
            )

        result = send_pushover_alert(
            title="Chart Alert Test",
            message="Trading terminal line / Fib / box phone alerts can reach this device.",
            priority=1,
        )
        chart_object_alert_phone_test_last_sent_monotonic = now

    return {
        "ok": True,
        "delivered": True,
        "provider": "pushover",
        "result": result,
    }


@app.get("/chart-alerts")
def get_chart_object_alerts(symbol: Optional[str] = Query(default=None)):
    rows = load_chart_object_alerts()
    if symbol:
        normalized = "".join(ch for ch in str(symbol).upper().strip() if ch.isalpha() or ch == ".")
        rows = [row for row in rows if str(row.get("symbol") or "").upper() == normalized]
    rows.sort(key=lambda row: str(row.get("created_at") or ""), reverse=True)
    return {
        "alerts": rows,
        "count": len(rows),
        "phone_configured": _chart_object_alert_phone_configured(),
        "poll_seconds": CHART_OBJECT_ALERT_POLL_SECONDS,
        "last_check": chart_object_alert_last_check.isoformat() if chart_object_alert_last_check else None,
        "last_error": chart_object_alert_last_error,
        "last_alert": chart_object_alert_last_alert,
    }


@app.post("/chart-alerts")
def create_chart_object_alert(payload: ChartObjectAlertCreatePayload):
    row = _clean_chart_object_alert_payload(payload)
    with _locked_chart_object_alerts():
        rows = _read_chart_object_alerts_unlocked()
        rows.append(row)
        _write_chart_object_alerts_unlocked(rows)
    start_chart_object_alert_task_if_needed()
    return {
        "ok": True,
        "alert": row,
        "phone_configured": _chart_object_alert_phone_configured(),
    }


@app.put("/chart-alerts/{alert_id}")
def update_chart_object_alert(alert_id: str, payload: ChartObjectAlertUpdatePayload):
    alert_id = str(alert_id or "").strip()
    with _locked_chart_object_alerts():
        rows = _read_chart_object_alerts_unlocked()
        target = next((row for row in rows if str(row.get("id") or "") == alert_id), None)
        if target is None:
            raise HTTPException(status_code=404, detail="Chart alert not found")
        if payload.condition is not None:
            condition = str(payload.condition).lower().strip()
            if condition not in CHART_OBJECT_ALERT_CONDITIONS:
                raise HTTPException(status_code=400, detail=f"Unsupported condition: {condition}")
            target["condition"] = condition
        if payload.recurrence is not None:
            recurrence = str(payload.recurrence).lower().strip()
            if recurrence not in CHART_OBJECT_ALERT_RECURRENCES:
                raise HTTPException(status_code=400, detail=f"Unsupported recurrence: {recurrence}")
            target["recurrence"] = recurrence
        if payload.notify_phone is not None:
            target["notify_phone"] = bool(payload.notify_phone)
        if payload.active is not None:
            target["active"] = bool(payload.active)
            target["status"] = "armed" if payload.active else "disabled"
            if payload.active:
                target["last_trigger_bar_time"] = None
        target["updated_at"] = datetime.now(timezone.utc).isoformat()
        _write_chart_object_alerts_unlocked(rows)
    start_chart_object_alert_task_if_needed()
    return {"ok": True, "alert": target, "phone_configured": _chart_object_alert_phone_configured()}


@app.delete("/chart-alerts/{alert_id}")
def delete_chart_object_alert(alert_id: str):
    alert_id = str(alert_id or "").strip()
    with _locked_chart_object_alerts():
        rows = _read_chart_object_alerts_unlocked()
        next_rows = [row for row in rows if str(row.get("id") or "") != alert_id]
        if len(next_rows) == len(rows):
            raise HTTPException(status_code=404, detail="Chart alert not found")
        _write_chart_object_alerts_unlocked(next_rows)
    return {"ok": True, "id": alert_id}


@app.get("/backend-alerts/status")
def backend_alerts_status():
    return {
        "enabled": backend_alert_config.enabled,
        "running": bool(backend_alert_task and not backend_alert_task.done()),
        "symbols": backend_alert_config.symbols,
        "effective_symbols": get_dynamic_alert_symbols(),
        "selected_symbols": get_dynamic_alert_symbols(),
        "scanner_auto_arm": False,
        "smart_scaling_enabled": backend_alert_config.smart_scaling_enabled,
        "effective_poll_seconds": get_effective_alert_poll_seconds(len(get_dynamic_alert_symbols())),
        "timeframe": backend_alert_config.timeframe,
        "timeframes": normalize_alert_timeframes(backend_alert_config.timeframes, backend_alert_config.timeframe),
        "confluence_mode": backend_alert_config.confluence_mode,
        "alert_setups": normalize_alert_setups(backend_alert_config.alert_setups),
        "config": {
            "enabled": backend_alert_config.enabled,
            "symbols": backend_alert_config.symbols,
            "effective_symbols": get_dynamic_alert_symbols(),
            "selected_symbols": get_dynamic_alert_symbols(),
            "scanner_auto_arm": False,
            "smart_scaling_enabled": backend_alert_config.smart_scaling_enabled,
            "use_scanner_symbols_when_empty": backend_alert_config.use_scanner_symbols_when_empty,
            "max_dynamic_symbols": backend_alert_config.max_dynamic_symbols,
            "min_poll_seconds": backend_alert_config.min_poll_seconds,
            "max_poll_seconds": backend_alert_config.max_poll_seconds,
            "effective_poll_seconds": get_effective_alert_poll_seconds(len(get_dynamic_alert_symbols())),
            "timeframe": backend_alert_config.timeframe,
            "timeframes": normalize_alert_timeframes(backend_alert_config.timeframes, backend_alert_config.timeframe),
            "confluence_mode": backend_alert_config.confluence_mode,
            "alert_setups": normalize_alert_setups(backend_alert_config.alert_setups),
            "poll_seconds": backend_alert_config.poll_seconds,
            "cooldown_seconds": backend_alert_config.cooldown_seconds,
            "lookback_bars": backend_alert_config.lookback_bars,
            "notify_phone": backend_alert_config.notify_phone,
            "notify_webhook": backend_alert_config.notify_webhook,
            "webhook_url": backend_alert_config.webhook_url,
            "alert_on_prealert": backend_alert_config.alert_on_prealert,
        },
        "poll_seconds": backend_alert_config.poll_seconds,
        "cooldown_seconds": backend_alert_config.cooldown_seconds,
        "lookback_bars": backend_alert_config.lookback_bars,
        "notify_phone": backend_alert_config.notify_phone,
        "notify_webhook": backend_alert_config.notify_webhook,
        "webhook_url": backend_alert_config.webhook_url,
        "alert_on_prealert": backend_alert_config.alert_on_prealert,
        "min_score_confirmed": backend_alert_config.min_score_confirmed,
        "min_score_prealert": backend_alert_config.min_score_prealert,
        "min_rvol": backend_alert_config.min_rvol,
        "require_vwap_reclaim": backend_alert_config.require_vwap_reclaim,
        "breakout_buffer_pct": backend_alert_config.breakout_buffer_pct,
        "structure_window": backend_alert_config.structure_window,
        "last_check": backend_alert_last_check.isoformat() if backend_alert_last_check else None,
        "last_error": backend_alert_last_error,
        "last_alert": backend_alert_last_alert,
        "recent_results": backend_alert_last_results[-20:],
        "signal_state": {
            key: value for key, value in list(backend_alert_signal_state.items())[-20:]
        },
    }


@app.post("/backend-alerts/instant-chart")
async def backend_alerts_instant_chart(payload: InstantChartAlertPayload):
    """Receive lightweight real-time chart events from the frontend.

    This is the hybrid TradingView-style path: the chart detects active IFVG
    state changes instantly from the live stream, while the backend handles
    cooldown, phone/webhook delivery, and recent-alert logging. The normal
    backend polling loop remains as a backup.
    """
    global backend_alert_last_alert, backend_alert_last_results

    symbol = "".join(ch for ch in str(payload.symbol or "").upper().strip() if ch.isalpha() or ch == ".")
    timeframe = str(payload.timeframe or "1m").lower().strip()
    setup = str(payload.setup or "").strip()
    phase = str(payload.phase or "confirmed").strip().lower()

    if not symbol:
        raise HTTPException(status_code=400, detail="symbol is required")
    if timeframe not in SUPPORTED_ALERT_TIMEFRAMES:
        raise HTTPException(status_code=400, detail=f"Unsupported timeframe: {timeframe}")
    if setup not in SUPPORTED_ALERT_SETUPS:
        raise HTTPException(status_code=400, detail=f"Unsupported setup: {setup}")
    if not str(payload.message or "").strip():
        raise HTTPException(status_code=400, detail="message is required")

    signal = _build_chart_alert_signal(
        symbol=symbol,
        timeframe=timeframe,
        setup=setup,
        phase="confirmed" if phase == "confirmed" else "prealert" if phase == "prealert" else "none",
        score=float(payload.score or 80.0),
        message=str(payload.message).strip(),
        reason=str(payload.reason or payload.message).strip(),
        features={**(payload.features or {}), "source": payload.source or "frontend"},
    )

    result_row = {
        "symbol": symbol,
        "timeframe": timeframe,
        "triggered": bool(signal.get("triggered")) and setup_allowed(signal),
        "phase": signal.get("phase"),
        "setup": signal.get("setup"),
        "score": signal.get("score"),
        "message": signal.get("message"),
        "reason": signal.get("reason"),
        "became_new": True,
        "features": signal.get("features"),
    }

    backend_alert_last_results = (backend_alert_last_results + [result_row])[-100:]

    if not backend_alert_config.enabled:
        return {"ok": True, "delivered": False, "reason": "backend alerts disabled", "signal": result_row}
    if not selected_symbol_is_armed(symbol):
        return {"ok": True, "delivered": False, "reason": "symbol not armed from app", "signal": result_row}
    if not setup_allowed(signal):
        return {"ok": True, "delivered": False, "reason": "setup not enabled", "signal": result_row}
    if not signal_is_deliverable(signal):
        return {"ok": True, "delivered": False, "reason": "phase not deliverable", "signal": result_row}
    if not can_send_backend_alert(signal, backend_alert_config.cooldown_seconds):
        return {"ok": True, "delivered": False, "reason": "cooldown", "signal": result_row}

    from app.services.csma_alert_gate import allow_market_alert
    if not await allow_market_alert(symbol):
        return {"ok": True, "delivered": False, "reason": "CSMA range gate", "signal": result_row}

    title = f"{str(signal.get('phase') or 'Alert').title()} · {symbol} ({timeframe})"
    message = str(signal.get("message") or "")

    if backend_alert_config.notify_phone:
        await asyncio.to_thread(
            send_pushover_alert,
            title,
            message,
            1 if signal.get("phase") == "confirmed" else 0,
        )

    if backend_alert_config.notify_webhook and backend_alert_config.webhook_url:
        await asyncio.to_thread(
            post_json_webhook,
            backend_alert_config.webhook_url,
            {"title": title, "message": message, "signal": signal},
        )

    mark_backend_alert_sent(signal)
    backend_alert_last_alert = {
        "symbol": symbol,
        "timeframe": timeframe,
        "setup": setup,
        "phase": signal.get("phase"),
        "score": signal.get("score"),
        "message": message,
        "sent_at": datetime.now(timezone.utc).isoformat(),
        "source": payload.source or "frontend",
    }

    return {"ok": True, "delivered": True, "signal": result_row}


@app.post("/backend-alerts/config")
async def backend_alerts_config(update: BackendAlertLoopUpdate):
    if update.enabled is not None:
        backend_alert_config.enabled = update.enabled
    if update.symbols is not None:
        backend_alert_config.symbols = _normalize_symbol_list(update.symbols)
        backend_alert_config.use_scanner_symbols_when_empty = False
        save_persisted_alert_symbols(backend_alert_config.symbols)
    if update.timeframe is not None:
        backend_alert_config.timeframe = update.timeframe.strip().lower()
        backend_alert_config.timeframes = normalize_alert_timeframes([backend_alert_config.timeframe], backend_alert_config.timeframe)
    if update.timeframes is not None:
        backend_alert_config.timeframes = normalize_alert_timeframes(update.timeframes, backend_alert_config.timeframe)
        backend_alert_config.timeframe = backend_alert_config.timeframes[0]
    if update.confluence_mode is not None:
        mode = update.confluence_mode.strip().lower()
        backend_alert_config.confluence_mode = mode if mode in {"any", "all"} else "any"
    if update.alert_setups is not None:
        backend_alert_config.alert_setups = normalize_alert_setups(update.alert_setups)
    if update.poll_seconds is not None:
        backend_alert_config.poll_seconds = max(5, int(update.poll_seconds))
    if update.cooldown_seconds is not None:
        backend_alert_config.cooldown_seconds = max(30, int(update.cooldown_seconds))
    if update.lookback_bars is not None:
        backend_alert_config.lookback_bars = max(5, int(update.lookback_bars))
    if update.webhook_url is not None:
        backend_alert_config.webhook_url = update.webhook_url.strip() or None
    if update.notify_phone is not None:
        backend_alert_config.notify_phone = update.notify_phone
    if update.notify_webhook is not None:
        backend_alert_config.notify_webhook = update.notify_webhook
    if update.alert_on_prealert is not None:
        backend_alert_config.alert_on_prealert = update.alert_on_prealert
    if update.min_score_confirmed is not None:
        backend_alert_config.min_score_confirmed = float(update.min_score_confirmed)
    if update.min_score_prealert is not None:
        backend_alert_config.min_score_prealert = float(update.min_score_prealert)
    if update.min_rvol is not None:
        backend_alert_config.min_rvol = float(update.min_rvol)
    if update.require_vwap_reclaim is not None:
        backend_alert_config.require_vwap_reclaim = update.require_vwap_reclaim
    if update.breakout_buffer_pct is not None:
        backend_alert_config.breakout_buffer_pct = float(update.breakout_buffer_pct)
    if update.structure_window is not None:
        backend_alert_config.structure_window = max(8, int(update.structure_window))
    if update.smart_scaling_enabled is not None:
        backend_alert_config.smart_scaling_enabled = bool(update.smart_scaling_enabled)
    if update.use_scanner_symbols_when_empty is not None:
        # Pro alert mode: scanner rows are candidates only, never auto-armed.
        backend_alert_config.use_scanner_symbols_when_empty = False
    if update.max_dynamic_symbols is not None:
        backend_alert_config.max_dynamic_symbols = max(1, min(50, int(update.max_dynamic_symbols)))
    if update.min_poll_seconds is not None:
        backend_alert_config.min_poll_seconds = max(5, int(update.min_poll_seconds))
    if update.max_poll_seconds is not None:
        backend_alert_config.max_poll_seconds = max(backend_alert_config.min_poll_seconds, int(update.max_poll_seconds))

    start_backend_alert_task_if_needed()
    return backend_alerts_status()


@app.post("/backend-alerts/start")
async def backend_alerts_start(payload: Optional[BackendAlertLoopUpdate] = Body(default=None)):
    if payload is not None:
        await backend_alerts_config(payload)
    backend_alert_config.enabled = True
    start_backend_alert_task_if_needed()
    return backend_alerts_status()


@app.post("/backend-alerts/stop")
async def backend_alerts_stop():
    backend_alert_config.enabled = False
    return backend_alerts_status()


async def fetch_chart_bars_async(
    symbol: str,
    timeframe: str,
    *,
    lookback: Optional[str],
    limit_bars: Optional[int],
    session: str,
) -> tuple[List[Candle], date]:
    """Fetch chart bars with a safe previous-session fallback.

    The normal live window can be empty before 04:00 ET, on market holidays,
    or right after a weekend. The provider may be healthy in those cases, but the
    current-day window has no candles yet. If the first request returns no
    bars, walk backward through prior trading days until bars are found.
    """
    if USE_HISTORY_ENGINE:
        try:
            history_bars = await history_engine.get_history(
                symbol=symbol,
                timeframe=timeframe,
                session=session, lookback_days=resolve_lookback_days(lookback, timeframe) if lookback else None)

            bars = [
                Candle(
                    time=bar.time,
                    open=bar.open,
                    high=bar.high,
                    low=bar.low,
                    close=bar.close,
                    volume=bar.volume,
                )
                for bar in history_bars
            ]

            if limit_bars is not None and limit_bars > 0 and len(bars) > limit_bars:
                bars = bars[-limit_bars:]

            return bars, daily_session_trading_date(bars)
        except Exception as exc:
            if DEBUG_BARS:
                print(
                    f"[history-engine] fallback to legacy bars symbol={symbol} timeframe={timeframe}: {exc}",
                    flush=True,
                )

    if is_daily_timeframe(timeframe):
        # Pull 1m data and aggregate it into live 1D candles. This makes the
        # current day form in real time instead of waiting for a completed
        # completed daily aggregate.
        intraday_bars, used_day = await fetch_bars_range_async(
            symbol,
            "1m",
            lookback=lookback or DEFAULT_LOOKBACK_BY_TIMEFRAME.get("1d", "6m"),
            limit_bars=None,
            session=session,
        )

        # Holiday / premarket-before-04:00 fallback for daily aggregation too.
        if not intraday_bars:
            probe = used_day
            for _ in range(7):
                probe = previous_trading_day(probe - timedelta(days=1))
                intraday_bars, used_day = await fetch_bars_range_async(
                    symbol,
                    "1m",
                    lookback=lookback or DEFAULT_LOOKBACK_BY_TIMEFRAME.get("1d", "6m"),
                    end_day=probe,
                    limit_bars=None,
                )
                if intraday_bars:
                    break

        daily_bars = aggregate_intraday_to_daily_bars(intraday_bars, session=session, limit_bars=limit_bars)
        return daily_bars, daily_session_trading_date(daily_bars)

    bars, used_day = await fetch_bars_range_async(
        symbol,
        timeframe,
        lookback=lookback,
        limit_bars=limit_bars,
        session=session,
    )

    # If the current live window has no candles, fall back to the most recent
    # prior trading day. This fixes blank charts before premarket opens and on
    # market holidays without changing frontend behavior.
    if not bars:
        probe = used_day
        for _ in range(7):
            probe = previous_trading_day(probe - timedelta(days=1))
            bars, used_day = await fetch_bars_range_async(
                symbol,
                timeframe,
                lookback=lookback,
                end_day=probe,
                limit_bars=limit_bars,
                session=session,
            )
            if bars:
                break

    return bars, used_day


@app.get("/bars", response_model=BarsResponse)
async def get_bars(
    symbol: str = Query(..., min_length=1),
    timeframe: str = Query("1m"),
    date_str: Optional[str] = Query(None, alias="date"),
    lookback: Optional[str] = Query(None),
    limit: int = Query(MAX_BARS_DEFAULT, ge=50, le=5000),
    session: str = Query("extended"),
):
    normalized_symbol = symbol.upper().strip()
    normalized_timeframe = timeframe.lower().strip()
    normalized_session = normalize_daily_session(session)

    if date_str:
        requested_day = parse_requested_date(date_str)
        bars = await fetch_bars_for_day_async(
            normalized_symbol,
            normalized_timeframe,
            requested_day,
            limit_bars=limit,
            session=normalized_session,
        )
        used_day = requested_day

        if not bars:
            probe = requested_day
            for _ in range(7):
                probe = previous_trading_day(probe - timedelta(days=1))
                bars = await fetch_bars_for_day_async(
                    normalized_symbol,
                    normalized_timeframe,
                    probe,
                    limit_bars=limit,
                    session=normalized_session,
                )
                if bars:
                    used_day = probe
                    break

        return BarsResponse(
            symbol=normalized_symbol,
            timeframe=normalized_timeframe,
            bars=bars,
            trading_date=used_day.strftime("%Y-%m-%d"),
        )

    cache_key = f"{normalized_symbol}::{normalized_timeframe}::{normalized_session}::{lookback or ''}::{limit}"
    now = datetime.now(timezone.utc)
    cached = BARS_CACHE.get(cache_key)
    if cached is not None:
        age = (now - cached["stored_at"]).total_seconds()
        if age <= BARS_CACHE_TTL_SECONDS:
            return cached["response"]

    in_flight = IN_FLIGHT_BARS_REQUESTS.get(cache_key)
    if in_flight is None or in_flight.done():
        in_flight = asyncio.create_task(
            fetch_chart_bars_async(
                normalized_symbol,
                normalized_timeframe,
                lookback=lookback,
                limit_bars=limit,
                session=normalized_session,
            )
        )
        IN_FLIGHT_BARS_REQUESTS[cache_key] = in_flight

    try:
        bars, used_day = await in_flight
    finally:
        if IN_FLIGHT_BARS_REQUESTS.get(cache_key) is in_flight:
            IN_FLIGHT_BARS_REQUESTS.pop(cache_key, None)

    response = BarsResponse(
        symbol=normalized_symbol,
        timeframe=normalized_timeframe,
        bars=bars,
        trading_date=used_day.strftime("%Y-%m-%d"),
    )

    BARS_CACHE[cache_key] = {"stored_at": datetime.now(timezone.utc), "response": response}

    # Keep cache bounded during long sessions.
    if len(BARS_CACHE) > 200:
        oldest_key = min(BARS_CACHE, key=lambda key: BARS_CACHE[key]["stored_at"])
        BARS_CACHE.pop(oldest_key, None)

    return response

@app.get("/last-trade", response_model=LastTradeResponse)
async def get_last_trade(symbol: str = Query(..., min_length=1)):
    """Return the latest consolidated SIP trade from Alpaca."""
    normalized_symbol = symbol.upper().strip()

    try:
        price = await get_alpaca_market_service().get_last_trade(
            normalized_symbol
        )
        return LastTradeResponse(
            symbol=normalized_symbol,
            price=price,
        )
    except Exception as exc:
        print(
            f"[last-trade/alpaca] error for {normalized_symbol}: {exc}",
            flush=True,
        )
        return LastTradeResponse(
            symbol=normalized_symbol,
            price=None,
        )


@app.websocket("/ws/market")
@app.websocket("/ws/chart-bars")
async def market_ws(
    websocket: WebSocket,
    symbol: str = Query(..., min_length=1),
    timeframe: str = Query("1m"),
):
    await websocket.accept()
    print(f"[market_ws/alpaca] accepted for {symbol} {timeframe}", flush=True)

    relay = bool(fcntl and not BACKGROUND_LOCK_HELD and DEMAND_ZONE_ALERT_ENABLED)
    try:
        if relay:
            await demand_relay.join(alpaca_ws_manager)
        await alpaca_ws_manager.subscribe_client(websocket, symbol, timeframe)

        while True:
            message = await websocket.receive_text()
            if str(message).strip().lower() in {"ping", "heartbeat"}:
                # Keep the browser/nginx WebSocket path active during quiet
                # symbols. An empty array is intentionally ignored by both
                # chart WebSocket clients and does not look like a market bar.
                await websocket.send_text("[]")

    except WebSocketDisconnect:
        print(f"[market_ws/alpaca] frontend disconnected for {symbol}", flush=True)
    except Exception as exc:
        print(f"[market_ws/alpaca] error for {symbol}: {exc}", flush=True)
        traceback.print_exc()
        try:
            await websocket.send_text(
                json.dumps(
                    [
                        {
                            "ev": "status",
                            "status": "error",
                            "message": str(exc),
                        }
                    ]
                )
            )
        except Exception:
            pass
    finally:
        print(f"[market_ws/alpaca] closing for {symbol}", flush=True)
        try:
            await alpaca_ws_manager.unsubscribe_client(websocket)
        except Exception:
            pass
        finally:
            if relay:
                await demand_relay.leave()
        try:
            await websocket.close()
        except Exception:
            pass


@app.get("/scanner")
async def scanner_endpoint(
    max_symbols: int = Query(25, ge=1, le=100),
    min_price: float = Query(0.5, ge=0),
    max_price: float = Query(20.0, ge=0),
    min_volume: int = Query(100000, ge=0),
    min_change_pct: float = Query(3.0),
):
    """Backward-compatible scanner endpoint powered by the provider registry."""
    try:
        scanner = registry.get(SCANNER_ID) or registry.get("overnight_runner")
        if scanner is None:
            raise RuntimeError("No scanner implementation is registered")

        market = get_market_data_provider()
        result = await scanner.run(
            market,
            snapshot_store,
            workflow=SCANNER_WORKFLOW,
            max_symbols=max_symbols,
            min_price=min_price,
            max_price=max_price,
            min_volume=min_volume,
            min_gap_pct=min_change_pct,
            min_pm_range_pct=SCANNER_MIN_PM_RANGE_PCT,
            min_pm_dollar_volume=SCANNER_MIN_PM_DOLLAR_VOLUME,
            min_compression_score=SCANNER_MIN_COMPRESSION_SCORE,
            min_breakout_score=SCANNER_MIN_BREAKOUT_SCORE,
            hours_back=SCANNER_HOURS_BACK,
        )
        await scanner_story.detected(APP_STATE_DIR, scanner.id, result, datetime.now(timezone.utc))
        return result
    except Exception as exc:
        print("[scanner] error:", exc, flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(exc))


@app.get("/scanner/cache")
def scanner_cache_endpoint(scanner_id: Optional[str] = Query(None)):
    return scanner_cache_status(scanner_id)


@app.post("/scanner/cache/refresh")
async def scanner_cache_refresh(
    scanner_id: str = Query(SCANNER_ID, min_length=1),
    workflow: str = Query(SCANNER_WORKFLOW),
    ah_date: Optional[str] = Query(None),
    max_symbols: int = Query(SCANNER_MAX_SYMBOLS, ge=1, le=100),
    min_price: float = Query(SCANNER_MIN_PRICE, ge=0),
    max_price: float = Query(SCANNER_MAX_PRICE, ge=0),
    min_volume: int = Query(SCANNER_MIN_VOLUME, ge=0),
    min_change_pct: float = Query(SCANNER_MIN_CHANGE_PCT),
    min_gap_pct: Optional[float] = Query(None),
    min_pm_range_pct: float = Query(SCANNER_MIN_PM_RANGE_PCT),
    min_pm_dollar_volume: float = Query(SCANNER_MIN_PM_DOLLAR_VOLUME, ge=0),
    min_compression_score: float = Query(SCANNER_MIN_COMPRESSION_SCORE),
    min_breakout_score: float = Query(SCANNER_MIN_BREAKOUT_SCORE),
    max_float_shares: Optional[float] = Query(None),
    low_float_only: bool = Query(False),
    min_short_interest_pct: float = Query(0.0),
    min_turnover_pct: float = Query(0.0),
    hours_back: int = Query(SCANNER_HOURS_BACK, ge=24),
    unified_preview: bool = Query(False),
    recent_minutes: int = Query(30, ge=1, le=1440),
    include_potential: bool = Query(True),
    preview_max_candidates: Optional[int] = Query(None, ge=1, le=100),
):
    global scanner_cache, scanner_last_run, scanner_last_error, scanner_last_status, scanner_run_count

    try:
        scanner_last_status = "manual-refresh"
        scanner = registry.get(scanner_id)
        if scanner is None:
            raise HTTPException(status_code=404, detail=f"Unknown scanner_id: {scanner_id}")

        market = get_market_data_provider()
        result = await scanner.run(
            market,
            snapshot_store,
            workflow=workflow,
            ah_date=ah_date,
            max_symbols=max_symbols,
            min_price=min_price,
            max_price=max_price,
            min_volume=min_volume,
            min_gap_pct=min_gap_pct if min_gap_pct is not None else min_change_pct,
            min_pm_range_pct=min_pm_range_pct,
            min_pm_dollar_volume=min_pm_dollar_volume,
            min_compression_score=min_compression_score,
            min_breakout_score=min_breakout_score,
            max_float_shares=max_float_shares,
            low_float_only=low_float_only,
            min_short_interest_pct=min_short_interest_pct,
            min_turnover_pct=min_turnover_pct,
            hours_back=hours_back,
            **({
                "unified_preview": unified_preview,
                "recent_minutes": recent_minutes,
                "include_potential": include_potential,
                "preview_max_candidates": preview_max_candidates or max_symbols,
            } if scanner_id == "liquidity_reclaim" else {}),
        )
        scanner_cache = result
        scanner_caches[scanner_id] = result
        scanner_cache_last_runs[scanner_id] = datetime.now(timezone.utc)
        if not ah_date:
            await scanner_story.detected(APP_STATE_DIR, scanner_id, result, scanner_cache_last_runs[scanner_id])
        scanner_cache_errors.pop(scanner_id, None)
        scanner_last_run = datetime.now(timezone.utc)
        scanner_last_error = None
        scanner_last_status = "running"
        scanner_run_count += 1
        return scanner_cache_status(scanner_id)
    except Exception as exc:
        scanner_cache_errors[scanner_id] = str(exc)
        scanner_last_error = str(exc)
        scanner_last_status = "error"
        print("[scanner/cache/refresh] error:", exc, flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(exc))


VWAP3_TARGET_HIT_ARCHIVE_DIR = (
    Path(__file__).resolve().parent
    / "data"
    / "scanner_history"
    / "vwap3_target_hits"
)

VWAP3_SETUP_ARCHIVE_DIR = (
    Path(__file__).resolve().parent
    / "data"
    / "scanner_history"
    / "vwap3_setups"
)


def _normalize_vwap3_history_date(value: Optional[str]) -> str:
    raw = str(value or "").strip()
    if not raw:
        return datetime.now(PT).date().isoformat()
    try:
        return date.fromisoformat(raw).isoformat()
    except Exception:
        raise HTTPException(
            status_code=400,
            detail="trade_date must be YYYY-MM-DD",
        )


@app.get("/scanner-v2/vwap3/target-hits")
async def scanner_v2_vwap3_target_hits(
    trade_date: Optional[str] = Query(None),
):
    selected_date = _normalize_vwap3_history_date(trade_date)
    path = VWAP3_TARGET_HIT_ARCHIVE_DIR / f"{selected_date}.json"
    rows: List[Dict[str, Any]] = []

    if path.exists():
        try:
            payload = json.loads(path.read_text())
            rows = [
                dict(row)
                for row in (payload.get("rows") or [])
                if isinstance(row, dict)
            ]
        except Exception as exc:
            print(
                f"[vwap3-hit-history] load failed date={selected_date} error={exc}",
                flush=True,
            )
            raise HTTPException(status_code=500, detail=str(exc))

    return {
        "trade_date": selected_date,
        "pacific_today": datetime.now(PT).date().isoformat(),
        "count": len(rows),
        "rows": rows,
    }


@app.get("/scanner-v2/vwap3/setups")
async def scanner_v2_vwap3_setups(
    trade_date: Optional[str] = Query(None),
):
    """Return every archived VWAP3 setup for one Pacific review date.

    Unlike target-hits, this endpoint includes active, invalidated, expired,
    valid target hits, and target hits after invalidation so the scanner UI
    can show a real denominator and failure counts.
    """
    selected_date = _normalize_vwap3_history_date(trade_date)
    selected_pt_date = date.fromisoformat(selected_date)
    rows_by_key: Dict[str, Dict[str, Any]] = {}

    # Archive files are keyed by the scanner's Eastern market date, while this
    # endpoint is user-facing Pacific time. A Pacific calendar date spans the
    # same ET date plus the first three ET hours of the following date, so load
    # both candidate files and filter by the setup's actual freeze timestamp.
    candidate_dates = [selected_pt_date, selected_pt_date + timedelta(days=1)]
    for candidate_date in candidate_dates:
        path = VWAP3_SETUP_ARCHIVE_DIR / f"{candidate_date.isoformat()}.json"
        if not path.exists():
            continue
        try:
            payload = json.loads(path.read_text())
            for raw_row in payload.get("rows") or []:
                if not isinstance(raw_row, dict):
                    continue
                row = dict(raw_row)
                raw_freeze = str(row.get("freeze_time") or row.get("displacement_time") or "").strip()
                try:
                    freeze_pt = datetime.fromisoformat(raw_freeze.replace("Z", "+00:00")).astimezone(PT)
                except Exception:
                    continue
                if freeze_pt.date() != selected_pt_date:
                    continue
                key = str(row.get("setup_key") or "").strip() or f"{row.get('symbol')}|{raw_freeze}"
                rows_by_key[key] = row
        except Exception as exc:
            print(
                f"[vwap3-setup-history] load failed date={candidate_date.isoformat()} error={exc}",
                flush=True,
            )
            raise HTTPException(status_code=500, detail=str(exc))

    rows = sorted(
        rows_by_key.values(),
        key=lambda row: str(row.get("freeze_time") or row.get("displacement_time") or ""),
    )

    counts = {
        "total": len(rows),
        "active": 0,
        "resolved": 0,
        "valid_hits": 0,
        "target_hits_after_invalidation": 0,
        "invalidated": 0,
        "expired": 0,
        "failed": 0,
    }
    for row in rows:
        outcome = str(row.get("outcome") or "active")
        if outcome == "target_hit":
            counts["valid_hits"] += 1
            counts["resolved"] += 1
        elif outcome == "target_hit_after_invalidation":
            counts["target_hits_after_invalidation"] += 1
            counts["resolved"] += 1
            counts["failed"] += 1
        elif outcome == "invalidated":
            counts["invalidated"] += 1
            counts["resolved"] += 1
            counts["failed"] += 1
        elif outcome == "expired":
            counts["expired"] += 1
            counts["resolved"] += 1
            counts["failed"] += 1
        else:
            counts["active"] += 1

    counts["valid_hit_rate_pct"] = round(
        (counts["valid_hits"] / counts["resolved"] * 100.0)
        if counts["resolved"]
        else 0.0,
        2,
    )
    counts["failure_rate_pct"] = round(
        (counts["failed"] / counts["resolved"] * 100.0)
        if counts["resolved"]
        else 0.0,
        2,
    )

    return {
        "trade_date": selected_date,
        "pacific_today": datetime.now(PT).date().isoformat(),
        "count": len(rows),
        "counts": counts,
        "rows": rows,
    }


@app.get("/scanner-v2/list")
async def scanner_v2_list():
    return registry.list()


@app.get("/scanner-v2/overnight/snapshots")
async def scanner_v2_overnight_snapshots(scanner_id: str = Query("overnight_runner")):
    scanner = registry.get(scanner_id)
    if scanner is None:
        raise HTTPException(status_code=404, detail=f"Unknown scanner_id: {scanner_id}")

    dates = scanner.list_saved_snapshot_dates(snapshot_store)
    return {
        "scanner_id": scanner_id,
        "dates": dates,
        "latest": dates[0] if dates else None,
    }


@app.post("/scanner-v2/overnight/save-ah")
async def scanner_v2_save_afterhours(
    scanner_id: str = Query("overnight_runner", min_length=1),
    max_symbols: int = Query(50, ge=1, le=150),
    min_price: float = Query(0.5, ge=0),
    max_price: float = Query(20.0, ge=0),
    min_volume: int = Query(100000, ge=0),
    min_gap_pct: float = Query(0.0),
    min_dollar_volume: float = Query(100000.0, ge=0),
    hours_back: int = Query(96, ge=24),
):
    scanner = registry.get(scanner_id)
    if scanner is None:
        raise HTTPException(status_code=404, detail=f"Unknown scanner_id: {scanner_id}")

    try:
        market = get_market_data_provider()
        result = await scanner.save_afterhours_snapshot(
            market,
            snapshot_store,
            max_symbols=max_symbols,
            min_price=min_price,
            max_price=max_price,
            min_volume=min_volume,
            min_gap_pct=min_gap_pct,
            min_dollar_volume=min_dollar_volume,
            hours_back=hours_back,
        )

        if isinstance(result, dict):
            path = result.get("path") or result.get("saved_path")
            if path:
                print(f"[scanner-v2/save-ah] saved file: {path}", flush=True)

        return result
    except Exception as exc:
        print("[scanner-v2/save-ah] error:", exc, flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(exc))


@app.get("/scanner-v2/run")
async def scanner_v2_run(
    scanner_id: str = Query(..., min_length=1),
    workflow: str = Query("combined"),
    ah_date: Optional[str] = Query(None),
    max_symbols: int = Query(25, ge=1, le=100),
    min_price: float = Query(0.5, ge=0),
    max_price: float = Query(20.0, ge=0),
    min_volume: int = Query(100000, ge=0),
    min_gap_pct: float = Query(3.0),
    min_pm_range_pct: float = Query(4.5),
    min_pm_dollar_volume: float = Query(500000.0, ge=0),
    min_compression_score: float = Query(0.0),
    min_breakout_score: float = Query(0.0),
    max_float_shares: Optional[float] = Query(None),
    low_float_only: bool = Query(False),
    min_short_interest_pct: float = Query(0.0),
    min_turnover_pct: float = Query(0.0),
    hours_back: int = Query(96, ge=24),
    unified_preview: bool = Query(False),
    recent_minutes: int = Query(30, ge=1, le=1440),
    include_potential: bool = Query(True),
    preview_max_candidates: Optional[int] = Query(None, ge=1, le=100),
):
    scanner = registry.get(scanner_id)
    if scanner is None:
        raise HTTPException(status_code=404, detail=f"Unknown scanner_id: {scanner_id}")

    normalized_workflow = normalize_workflow(workflow)

    try:
        market = get_market_data_provider()
        result = await scanner.run(
            market,
            snapshot_store,
            workflow=normalized_workflow,
            ah_date=ah_date,
            max_symbols=max_symbols,
            min_price=min_price,
            max_price=max_price,
            min_volume=min_volume,
            min_gap_pct=min_gap_pct,
            min_pm_range_pct=min_pm_range_pct,
            min_pm_dollar_volume=min_pm_dollar_volume,
            min_compression_score=min_compression_score,
            min_breakout_score=min_breakout_score,
            max_float_shares=max_float_shares,
            low_float_only=low_float_only,
            min_short_interest_pct=min_short_interest_pct,
            min_turnover_pct=min_turnover_pct,
            hours_back=hours_back,
            **({
                "unified_preview": unified_preview,
                "recent_minutes": recent_minutes,
                "include_potential": include_potential,
                "preview_max_candidates": preview_max_candidates or max_symbols,
            } if scanner_id == "liquidity_reclaim" else {}),
        )
        if not ah_date:
            await scanner_story.detected(APP_STATE_DIR, scanner.id, result, datetime.now(timezone.utc))
        return result
    except Exception as exc:
        print("[scanner-v2/run] error:", exc, flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(exc))


# === CLOUD CHART DRAWING STORAGE ===
# Persistent JSON-backed storage for trendlines and projections.
# This removes 404s from /chart/trendlines/* and /chart/projections/*
# and lets drawings persist through page reloads, timeframe changes, and devices
# hitting the same cloud backend.
CHART_STORAGE_DIR = Path(__file__).resolve().parent / "data" / "chart_storage"
CHART_STORAGE_DIR.mkdir(parents=True, exist_ok=True)
CHART_STORAGE_LOCAL_LOCK = threading.RLock()

# Hot-read cache for chart documents. Writes still use the existing file lock and
# atomic replace path; GETs can serve unchanged JSON directly from memory.
CHART_DOCUMENT_CACHE_LOCK = threading.RLock()
CHART_DOCUMENT_CACHE: Dict[str, Dict[str, Any]] = {}
CHART_DOCUMENT_CACHE_MAX_ENTRIES = 512


def _clean_chart_part(value: str) -> str:
    cleaned = "".join(ch for ch in str(value).upper().strip() if ch.isalnum() or ch in {".", "-", "_"})
    return cleaned or "UNKNOWN"


def _chart_storage_file(symbol: str, scope: str, kind: str) -> Path:
    safe_symbol = _clean_chart_part(symbol)
    safe_scope = _clean_chart_part(scope)
    safe_kind = _clean_chart_part(kind).lower()
    return CHART_STORAGE_DIR / f"{safe_symbol}__{safe_scope}__{safe_kind}.json"


def _extract_chart_items(data: Any, kind: str) -> List[Dict[str, Any]]:
    """Accept both legacy list payloads and object payloads like {trendlines: [...]} / {projections: [...]}."""
    if isinstance(data, list):
        return [item for item in data if isinstance(item, dict)]
    if isinstance(data, dict):
        if isinstance(data.get("items"), list):
            return [item for item in data["items"] if isinstance(item, dict)]
        if kind == "trendlines" and isinstance(data.get("trendlines"), list):
            return [item for item in data["trendlines"] if isinstance(item, dict)]
        if kind == "projections" and isinstance(data.get("projections"), list):
            return [item for item in data["projections"] if isinstance(item, dict)]
        if kind == "drawings" and isinstance(data.get("drawings"), list):
            return [item for item in data["drawings"] if isinstance(item, dict)]
    return []


@contextmanager
def _locked_chart_storage(path: Path):
    """Serialize chart document updates across threads and Gunicorn workers."""
    with CHART_STORAGE_LOCAL_LOCK:
        lock_path = path.with_name(f"{path.name}.lock")
        lock_handle = lock_path.open("a+")
        try:
            if fcntl is not None:
                fcntl.flock(lock_handle.fileno(), fcntl.LOCK_EX)
            yield
        finally:
            if fcntl is not None:
                try:
                    fcntl.flock(lock_handle.fileno(), fcntl.LOCK_UN)
                except Exception:
                    pass
            lock_handle.close()


def _read_chart_document_unlocked(
    symbol: str,
    scope: str,
    kind: str,
) -> Dict[str, Any]:
    path = _chart_storage_file(symbol, scope, kind)
    if not path.exists():
        return {
            "items": [],
            "exists": False,
            "revision": 0,
            "updatedAt": None,
        }

    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        revision = int(data.get("revision") or 0) if isinstance(data, dict) else 0
        updated_at = data.get("updatedAt") if isinstance(data, dict) else None
        return {
            "items": _extract_chart_items(data, kind),
            "exists": True,
            "revision": max(0, revision),
            "updatedAt": updated_at,
        }
    except Exception as exc:
        print(f"[chart-storage] read error {path}: {exc}", flush=True)
        return {
            "items": [],
            "exists": True,
            "revision": 0,
            "updatedAt": None,
        }


def _chart_cache_signature(path: Path) -> Optional[tuple[int, int]]:
    try:
        stat = path.stat()
        return (int(stat.st_mtime_ns), int(stat.st_size))
    except FileNotFoundError:
        return None


def _chart_cache_key(path: Path) -> str:
    return str(path.resolve())


def _cache_chart_document(
    path: Path,
    document: Dict[str, Any],
) -> Dict[str, Any]:
    key = _chart_cache_key(path)
    signature = _chart_cache_signature(path)
    cached_document = {
        "items": copy.deepcopy(document.get("items") or []),
        "exists": bool(document.get("exists", False)),
        "revision": max(0, int(document.get("revision") or 0)),
        "updatedAt": document.get("updatedAt"),
    }

    with CHART_DOCUMENT_CACHE_LOCK:
        if len(CHART_DOCUMENT_CACHE) >= CHART_DOCUMENT_CACHE_MAX_ENTRIES:
            # Chart documents are tiny. Clearing occasionally is cheaper and safer
            # than maintaining a complex eviction structure.
            CHART_DOCUMENT_CACHE.clear()

        CHART_DOCUMENT_CACHE[key] = {
            "signature": signature,
            "document": cached_document,
        }

    return copy.deepcopy(cached_document)


def _read_chart_document_cached(
    symbol: str,
    scope: str,
    kind: str,
) -> Dict[str, Any]:
    path = _chart_storage_file(symbol, scope, kind)
    key = _chart_cache_key(path)
    signature = _chart_cache_signature(path)

    with CHART_DOCUMENT_CACHE_LOCK:
        cached = CHART_DOCUMENT_CACHE.get(key)
        if cached is not None and cached.get("signature") == signature:
            return copy.deepcopy(cached["document"])

    # Files are replaced atomically by the writer, so an unlocked read is safe:
    # readers see either the previous complete file or the new complete file.
    document = _read_chart_document_unlocked(symbol, scope, kind)
    return _cache_chart_document(path, document)


def _read_chart_document(
    symbol: str,
    scope: str,
    kind: str,
) -> Dict[str, Any]:
    path = _chart_storage_file(symbol, scope, kind)
    with _locked_chart_storage(path):
        return _read_chart_document_unlocked(symbol, scope, kind)


def _read_chart_items(symbol: str, scope: str, kind: str) -> List[Dict[str, Any]]:
    return _read_chart_document(symbol, scope, kind)["items"]


def _chart_document_payload(
    symbol: str,
    scope: str,
    kind: str,
    items: List[Dict[str, Any]],
    revision: int,
    updated_at: str,
) -> Dict[str, Any]:
    key = {
        "trendlines": "trendlines",
        "projections": "projections",
        "drawings": "drawings",
    }.get(kind, "items")

    return {
        key: items,
        "items": items,
        "exists": True,
        "revision": revision,
        "updatedAt": updated_at,
        "symbol": _clean_chart_part(symbol),
        "scope": _clean_chart_part(scope),
        "kind": kind,
        "count": len(items),
    }


def _write_chart_document_unlocked(
    symbol: str,
    scope: str,
    kind: str,
    items: List[Dict[str, Any]],
    revision: int,
) -> Dict[str, Any]:
    path = _chart_storage_file(symbol, scope, kind)
    updated_at = datetime.now(timezone.utc).isoformat()
    payload = _chart_document_payload(
        symbol,
        scope,
        kind,
        items,
        revision,
        updated_at,
    )
    tmp_file = path.with_name(
        f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp"
    )
    tmp_file.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    tmp_file.replace(path)
    _cache_chart_document(
        path,
        {
            "items": items,
            "exists": True,
            "revision": revision,
            "updatedAt": updated_at,
        },
    )
    return payload


def _write_chart_items(symbol: str, scope: str, kind: str, items: Any) -> Dict[str, Any]:
    path = _chart_storage_file(symbol, scope, kind)
    payload = _extract_chart_items(items, kind)

    with _locked_chart_storage(path):
        current = _read_chart_document_unlocked(symbol, scope, kind)
        revision = max(0, int(current.get("revision") or 0)) + 1
        result = _write_chart_document_unlocked(
            symbol,
            scope,
            kind,
            payload,
            revision,
        )

    return {"ok": True, **result}


def _mutate_chart_item(
    symbol: str,
    scope: str,
    kind: str,
    operation: str,
    payload: Any = None,
) -> Dict[str, Any]:
    path = _chart_storage_file(symbol, scope, kind)

    with _locked_chart_storage(path):
        current = _read_chart_document_unlocked(symbol, scope, kind)
        items = list(current.get("items") or [])

        if operation == "upsert":
            record = payload if isinstance(payload, dict) else {}
            item = record.get("item")
            if not isinstance(item, dict):
                item = record.get("drawing")
            if not isinstance(item, dict) or not str(item.get("id") or "").strip():
                raise HTTPException(
                    status_code=400,
                    detail="A chart item with an id is required",
                )

            item_id = str(item["id"])
            index = next(
                (
                    idx
                    for idx, existing in enumerate(items)
                    if str(existing.get("id") or "") == item_id
                ),
                -1,
            )
            if index >= 0:
                items[index] = item
            else:
                items.append(item)
        elif operation == "remove":
            record = payload if isinstance(payload, dict) else {}
            item_id = str(record.get("id") or "").strip()
            if not item_id:
                raise HTTPException(
                    status_code=400,
                    detail="A chart item id is required",
                )
            items = [
                item
                for item in items
                if str(item.get("id") or "") != item_id
            ]
        elif operation == "clear":
            items = []
        else:
            raise HTTPException(status_code=400, detail="Invalid chart mutation")

        revision = max(0, int(current.get("revision") or 0)) + 1
        result = _write_chart_document_unlocked(
            symbol,
            scope,
            kind,
            items,
            revision,
        )

    return {"ok": True, **result}


def _is_legacy_timeframe_scope(scope: str) -> bool:
    """Return True for persisted drawing scopes such as 15M, 1H, 1D, 1W, 1MO."""
    cleaned = _clean_chart_part(scope)
    if cleaned.endswith("MO"):
        amount = cleaned[:-2]
        unit = "MO"
    else:
        amount = cleaned[:-1]
        unit = cleaned[-1:]
    return bool(amount) and amount.isdigit() and int(amount) > 0 and unit in {
        "M",
        "H",
        "D",
        "W",
        "MO",
    }


def _migrate_legacy_timeframe_drawings_to_shared(symbol: str) -> None:
    """Move old per-timeframe manual drawings into the symbol-wide shared scope.

    Older frontend builds saved rectangles, horizontal lines, fibs, price ranges,
    and long-position drawings under the active timeframe. The current chart
    intentionally treats every manual drawing as symbol-wide, so migrate any
    existing cloud documents the first time that symbol is synchronized.
    """
    safe_symbol = _clean_chart_part(symbol)
    prefix = f"{safe_symbol}__"
    suffix = "__drawings.json"
    scopes: List[str] = []

    for path in CHART_STORAGE_DIR.glob(f"{safe_symbol}__*__drawings.json"):
        name = path.name
        if not name.startswith(prefix) or not name.endswith(suffix):
            continue
        scope = name[len(prefix) : -len(suffix)]
        if scope != "SHARED" and _is_legacy_timeframe_scope(scope):
            scopes.append(scope)

    if not scopes:
        return

    shared_path = _chart_storage_file(symbol, "shared", "drawings")
    with _locked_chart_storage(shared_path):
        shared = _read_chart_document_unlocked(symbol, "shared", "drawings")
        shared_items = list(shared.get("items") or [])
        by_id: Dict[str, Dict[str, Any]] = {
            str(item.get("id")): item
            for item in shared_items
            if isinstance(item, dict) and str(item.get("id") or "").strip()
        }
        source_documents: List[tuple[str, Path, Dict[str, Any]]] = []
        migrated_source_ids: Dict[str, set[str]] = {}
        changed = False

        for scope in sorted(set(scopes)):
            source_path = _chart_storage_file(symbol, scope, "drawings")
            with _locked_chart_storage(source_path):
                source = _read_chart_document_unlocked(symbol, scope, "drawings")
                source_documents.append((scope, source_path, source))
                for item in list(source.get("items") or []):
                    if not isinstance(item, dict):
                        continue
                    item_id = str(item.get("id") or "").strip()
                    if item_id and item_id not in by_id:
                        by_id[item_id] = item
                        migrated_source_ids.setdefault(scope, set()).add(item_id)
                        changed = True

        # Write shared first so an interruption cannot lose a legacy drawing.
        if changed:
            shared_revision = max(0, int(shared.get("revision") or 0)) + 1
            _write_chart_document_unlocked(
                symbol,
                "shared",
                "drawings",
                list(by_id.values()),
                shared_revision,
            )

        # Once copied, clear the old timeframe documents. Keeping the files with
        # a bumped revision makes connected clients converge cleanly.
        for scope, source_path, source in source_documents:
            if not list(source.get("items") or []):
                continue
            with _locked_chart_storage(source_path):
                latest = _read_chart_document_unlocked(symbol, scope, "drawings")
                latest_items = list(latest.get("items") or [])
                if not latest_items:
                    continue

                # If another client wrote while migration was in progress, merge
                # those newest records into shared before clearing the source.
                additional = False
                for item in latest_items:
                    if not isinstance(item, dict):
                        continue
                    item_id = str(item.get("id") or "").strip()
                    if not item_id:
                        continue
                    source_owns_id = item_id in migrated_source_ids.get(scope, set())
                    if item_id not in by_id or source_owns_id:
                        if by_id.get(item_id) != item:
                            additional = True
                        by_id[item_id] = item
                if additional:
                    current_shared = _read_chart_document_unlocked(
                        symbol, "shared", "drawings"
                    )
                    shared_revision = max(
                        0, int(current_shared.get("revision") or 0)
                    ) + 1
                    _write_chart_document_unlocked(
                        symbol,
                        "shared",
                        "drawings",
                        list(by_id.values()),
                        shared_revision,
                    )

                source_revision = max(0, int(latest.get("revision") or 0)) + 1
                _write_chart_document_unlocked(
                    symbol,
                    scope,
                    "drawings",
                    [],
                    source_revision,
                )


@app.get("/chart/trendlines/{symbol}/{scope}")
def get_chart_trendlines(symbol: str, scope: str):
    document = _read_chart_document_cached(symbol, scope, "trendlines")
    rows = document["items"]
    return {"trendlines": rows, **document}


@app.put("/chart/trendlines/{symbol}/{scope}")
def put_chart_trendlines(symbol: str, scope: str, items: Any = Body(default=[])):
    return _write_chart_items(symbol, scope, "trendlines", items)


@app.get("/chart/projections/{symbol}/{scope}")
def get_chart_projections(symbol: str, scope: str):
    document = _read_chart_document_cached(symbol, scope, "projections")
    rows = document["items"]
    return {"projections": rows, **document}


@app.put("/chart/projections/{symbol}/{scope}")
def put_chart_projections(symbol: str, scope: str, items: Any = Body(default=[])):
    return _write_chart_items(symbol, scope, "projections", items)


@app.post("/chart/projections/{symbol}/{scope}/upsert")
def upsert_chart_projection(symbol: str, scope: str, payload: dict = Body(default={})):
    return _mutate_chart_item(symbol, scope, "projections", "upsert", payload)


@app.post("/chart/projections/{symbol}/{scope}/remove")
def remove_chart_projection(symbol: str, scope: str, payload: dict = Body(default={})):
    return _mutate_chart_item(symbol, scope, "projections", "remove", payload)


@app.post("/chart/projections/{symbol}/{scope}/clear")
def clear_chart_projections(symbol: str, scope: str):
    return _mutate_chart_item(symbol, scope, "projections", "clear")


@app.get("/chart/drawings/{symbol}/{scope}")
def get_chart_drawings(symbol: str, scope: str):
    document = _read_chart_document_cached(symbol, scope, "drawings")
    rows = document["items"]
    return {"drawings": rows, **document}


@app.put("/chart/drawings/{symbol}/{scope}")
def put_chart_drawings(symbol: str, scope: str, items: Any = Body(default=[])):
    return _write_chart_items(symbol, scope, "drawings", items)


@app.post("/chart/drawings/{symbol}/{scope}/upsert")
def upsert_chart_drawing(symbol: str, scope: str, payload: dict = Body(default={})):
    return _mutate_chart_item(symbol, scope, "drawings", "upsert", payload)


@app.post("/chart/drawings/{symbol}/{scope}/remove")
def remove_chart_drawing(symbol: str, scope: str, payload: dict = Body(default={})):
    return _mutate_chart_item(symbol, scope, "drawings", "remove", payload)


@app.post("/chart/drawings/{symbol}/{scope}/clear")
def clear_chart_drawings(symbol: str, scope: str):
    return _mutate_chart_item(symbol, scope, "drawings", "clear")



@app.get("/chart/sync/{symbol}/{timeframe}")
def get_chart_workspace_sync(symbol: str, timeframe: str):
    """Return all read-only chart persistence state needed by one workspace.

    DrawingStore and AnalysisStore used to make three separate requests every
    poll: timeframe drawings, shared market-structure drawings, and analysis
    projections. This endpoint serves all three from the hot document cache in
    one round trip. Existing write endpoints remain unchanged.
    """
    _migrate_legacy_timeframe_drawings_to_shared(symbol)

    timeframe_drawings = _read_chart_document_cached(
        symbol, timeframe, "drawings"
    )
    shared_drawings = _read_chart_document_cached(
        symbol, "shared", "drawings"
    )
    projections = _read_chart_document_cached(
        symbol, "analysis", "projections"
    )

    return {
        "symbol": _clean_chart_part(symbol),
        "timeframe": _clean_chart_part(timeframe),
        "drawings": {
            "timeframe": {
                "drawings": timeframe_drawings["items"],
                **timeframe_drawings,
            },
            "shared": {
                "drawings": shared_drawings["items"],
                **shared_drawings,
            },
        },
        "projections": {
            "projections": projections["items"],
            **projections,
        },
    }


@app.get("/auto-trade/status")
def auto_trade_status():
    return _auto_trade_status_payload()


@app.post("/auto-trade/config")
def auto_trade_config_update(update: AutoTradeConfigUpdate):
    _apply_auto_trade_update(update)
    if auto_trade_config.enabled:
        start_auto_trade_task_if_needed()
    return _auto_trade_status_payload()


@app.post("/auto-trade/start")
def auto_trade_start(update: Optional[AutoTradeConfigUpdate] = Body(default=None)):
    if update is not None:
        _apply_auto_trade_update(update)
    auto_trade_config.enabled = True
    if auto_trade_config.mode == "live" and not auto_trade_config.allow_live:
        auto_trade_config.enabled = False
        raise HTTPException(status_code=400, detail="Auto trade live mode is locked. Use paper mode.")
    start_auto_trade_task_if_needed()
    return _auto_trade_status_payload()


@app.post("/auto-trade/stop")
def auto_trade_stop():
    auto_trade_config.enabled = False
    return _auto_trade_status_payload()


@app.post("/auto-trade/check-once")
async def auto_trade_check_once():
    await asyncio.to_thread(_auto_trade_manage_runner_states)
    symbols = _auto_trade_symbols()
    results = []
    for symbol in symbols:
        results.append(await asyncio.to_thread(_auto_trade_try_execute, symbol))
    return {"symbols": symbols, "results": results, "status": _auto_trade_status_payload()}

# Fast broker-snapshot cache. The browser reads account/positions/orders from
# memory while one backend task keeps the active trading mode warm. Forced
# refreshes are still available for manual refreshes and post-order actions.
ALPACA_SNAPSHOT_CACHE_TTL_SECONDS = 10.0
ALPACA_SNAPSHOT_BACKGROUND_INTERVAL_SECONDS = 5.0
ALPACA_SNAPSHOT_ACTIVE_MODE_SECONDS = 180.0
ALPACA_SNAPSHOT_CANONICAL_STATUS = "all"
ALPACA_SNAPSHOT_CANONICAL_LIMIT = 500
ALPACA_SNAPSHOT_CANONICAL_NESTED = True
ALPACA_SNAPSHOT_CACHE: Dict[str, Dict[str, Any]] = {}
ALPACA_SNAPSHOT_IN_FLIGHT: Dict[str, Dict[str, Any]] = {}
ALPACA_SNAPSHOT_GENERATION: Dict[str, int] = {"paper": 0, "live": 0}
ALPACA_SNAPSHOT_ACTIVE_MODES: Dict[str, float] = {"paper": time.monotonic()}
alpaca_snapshot_task: Optional[asyncio.Task] = None
alpaca_snapshot_last_error: Optional[str] = None
alpaca_snapshot_last_refresh: Dict[str, datetime] = {}


def _normalize_alpaca_mode(mode: str) -> str:
    normalized = (mode or "paper").strip().lower()
    return "live" if normalized == "live" else "paper"


def _alpaca_snapshot_cache_key(
    mode: str,
    status: str,
    limit: int,
    nested: bool,
) -> str:
    return f"{_normalize_alpaca_mode(mode)}:{status}:{limit}:{int(bool(nested))}"


def _mark_alpaca_snapshot_mode_active(mode: str) -> str:
    normalized = _normalize_alpaca_mode(mode)
    ALPACA_SNAPSHOT_ACTIVE_MODES[normalized] = time.monotonic()
    return normalized


def _invalidate_alpaca_snapshot_cache(mode: str) -> None:
    """Invalidate only one broker mode after an order mutation.

    A generation counter prevents an older in-flight broker response from
    repopulating the cache after a place/cancel/replace action.
    """
    normalized = _mark_alpaca_snapshot_mode_active(mode)
    ALPACA_SNAPSHOT_GENERATION[normalized] = (
        ALPACA_SNAPSHOT_GENERATION.get(normalized, 0) + 1
    )
    prefix = f"{normalized}:"
    for key in list(ALPACA_SNAPSHOT_CACHE):
        if key.startswith(prefix):
            ALPACA_SNAPSHOT_CACHE.pop(key, None)


async def _fetch_alpaca_snapshot_from_broker(
    mode: str,
    status: str,
    limit: int,
    nested: bool,
) -> Dict[str, Any]:
    account_service = get_alpaca_service(mode)
    positions_service = get_alpaca_service(mode)
    orders_service = get_alpaca_service(mode)

    account_task = asyncio.to_thread(account_service.get_account)
    positions_task = asyncio.to_thread(positions_service.get_positions)
    orders_task = asyncio.to_thread(
        orders_service.get_orders,
        status=status,
        limit=limit,
        nested=nested,
    )

    account, positions, orders = await asyncio.gather(
        account_task,
        positions_task,
        orders_task,
    )

    return {
        "mode": _normalize_alpaca_mode(mode),
        "account": account,
        "positions": positions if isinstance(positions, list) else [],
        "orders": orders if isinstance(orders, list) else [],
        "fetched_at": datetime.now(timezone.utc).isoformat(),
    }


async def _refresh_alpaca_snapshot_cache(
    mode: str,
    status: str = ALPACA_SNAPSHOT_CANONICAL_STATUS,
    limit: int = ALPACA_SNAPSHOT_CANONICAL_LIMIT,
    nested: bool = ALPACA_SNAPSHOT_CANONICAL_NESTED,
) -> Dict[str, Any]:
    normalized_mode = _normalize_alpaca_mode(mode)
    cache_key = _alpaca_snapshot_cache_key(
        normalized_mode,
        status,
        limit,
        nested,
    )
    generation = ALPACA_SNAPSHOT_GENERATION.get(normalized_mode, 0)

    in_flight = ALPACA_SNAPSHOT_IN_FLIGHT.get(cache_key)
    task: Optional[asyncio.Task] = None
    if (
        in_flight is not None
        and int(in_flight.get("generation", -1)) == generation
    ):
        existing_task = in_flight.get("task")
        if isinstance(existing_task, asyncio.Task) and not existing_task.done():
            task = existing_task

    if task is None:
        task = asyncio.create_task(
            _fetch_alpaca_snapshot_from_broker(
                normalized_mode,
                status,
                limit,
                nested,
            )
        )
        ALPACA_SNAPSHOT_IN_FLIGHT[cache_key] = {
            "generation": generation,
            "task": task,
        }

    # Shield the shared task: one browser timeout must not cancel a broker
    # refresh that other callers or the background loop are awaiting.
    # A timed-out task remains registered so new polls do not spawn an
    # unlimited number of broker threads while the original request is stuck.
    def _release_finished_snapshot_task(done_task: asyncio.Task) -> None:
        current = ALPACA_SNAPSHOT_IN_FLIGHT.get(cache_key)
        if current is not None and current.get("task") is done_task:
            ALPACA_SNAPSHOT_IN_FLIGHT.pop(cache_key, None)
        # Observe errors even if every HTTP waiter has already timed out.
        if not done_task.cancelled():
            try:
                done_task.exception()
            except Exception:
                pass

    if not getattr(task, "_snapshot_cleanup_registered", False):
        task.add_done_callback(_release_finished_snapshot_task)
        task._snapshot_cleanup_registered = True

    try:
        payload = await asyncio.wait_for(asyncio.shield(task), timeout=12.0)
        if ALPACA_SNAPSHOT_GENERATION.get(normalized_mode, 0) == generation:
            ALPACA_SNAPSHOT_CACHE[cache_key] = {
                "stored_at": time.monotonic(),
                "payload": copy.deepcopy(payload),
            }
            alpaca_snapshot_last_refresh[normalized_mode] = datetime.now(timezone.utc)
        return payload
    except asyncio.TimeoutError as exc:
        # Do not return an old position/order snapshot as if it were fresh.
        raise HTTPException(
            status_code=503,
            detail="Live broker snapshot is still pending; account and order data could not be verified as current.",
        ) from exc
    finally:
        # A still-running task is deliberately kept in IN_FLIGHT. The done
        # callback releases it once it actually completes.
        if task.done():
            current = ALPACA_SNAPSHOT_IN_FLIGHT.get(cache_key)
            if current is not None and current.get("task") is task:
                ALPACA_SNAPSHOT_IN_FLIGHT.pop(cache_key, None)


async def run_alpaca_snapshot_loop() -> None:
    """Keep recently-used broker modes warm for near-instant UI snapshots."""
    global alpaca_snapshot_last_error

    print("[alpaca-snapshot-loop] started", flush=True)

    while True:
        try:
            now = time.monotonic()
            active_modes = [
                mode
                for mode, last_seen in ALPACA_SNAPSHOT_ACTIVE_MODES.items()
                if now - last_seen <= ALPACA_SNAPSHOT_ACTIVE_MODE_SECONDS
            ]

            # Paper is the safe default and keeps the initial Trading page warm.
            if not active_modes:
                active_modes = ["paper"]

            for mode in active_modes:
                try:
                    await _refresh_alpaca_snapshot_cache(mode)
                    alpaca_snapshot_last_error = None
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    alpaca_snapshot_last_error = str(exc)
                    if DEBUG_BACKGROUND:
                        print(
                            f"[alpaca-snapshot-loop] {mode} refresh failed: {exc}",
                            flush=True,
                        )

            await asyncio.sleep(ALPACA_SNAPSHOT_BACKGROUND_INTERVAL_SECONDS)
        except asyncio.CancelledError:
            print("[alpaca-snapshot-loop] cancelled", flush=True)
            raise
        except Exception as exc:
            alpaca_snapshot_last_error = str(exc)
            print(f"[alpaca-snapshot-loop] error: {exc}", flush=True)
            await asyncio.sleep(ALPACA_SNAPSHOT_BACKGROUND_INTERVAL_SECONDS)


def start_alpaca_snapshot_task_if_needed() -> None:
    global alpaca_snapshot_task

    if alpaca_snapshot_task and not alpaca_snapshot_task.done():
        return

    try:
        loop = asyncio.get_running_loop()
        alpaca_snapshot_task = loop.create_task(run_alpaca_snapshot_loop())
    except RuntimeError:
        if BACKGROUND_EVENT_LOOP is None:
            return

        def _start() -> None:
            global alpaca_snapshot_task
            if alpaca_snapshot_task and not alpaca_snapshot_task.done():
                return
            alpaca_snapshot_task = BACKGROUND_EVENT_LOOP.create_task(
                run_alpaca_snapshot_loop()
            )

        BACKGROUND_EVENT_LOOP.call_soon_threadsafe(_start)


async def stop_alpaca_snapshot_task() -> None:
    global alpaca_snapshot_task

    task = alpaca_snapshot_task
    alpaca_snapshot_task = None
    if task is None or task.done():
        return

    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass


@app.get("/alpaca/snapshot")
async def alpaca_snapshot(
    mode: str = Query("paper"),
    status: str = Query("all"),
    limit: int = Query(500, ge=1, le=500),
    nested: bool = Query(True),
    force_refresh: bool = Query(False),
):
    """Return a warm account/positions/orders snapshot.

    Normal UI polls return from memory when the background snapshot is fresh.
    Manual refreshes and post-order reconciliation can set force_refresh=true
    to await a broker-fresh snapshot.
    """
    normalized_mode = _mark_alpaca_snapshot_mode_active(mode)
    cache_key = _alpaca_snapshot_cache_key(
        normalized_mode,
        status,
        limit,
        nested,
    )
    now = time.monotonic()

    if not force_refresh:
        cached = ALPACA_SNAPSHOT_CACHE.get(cache_key)
        if cached is not None:
            age = now - float(cached.get("stored_at") or 0.0)
            if age <= ALPACA_SNAPSHOT_CACHE_TTL_SECONDS:
                payload = copy.deepcopy(cached["payload"])
                payload["cache_hit"] = True
                payload["cache_age_ms"] = round(age * 1000)
                return payload

    try:
        payload = await _refresh_alpaca_snapshot_cache(
            normalized_mode,
            status,
            limit,
            nested,
        )
        result = copy.deepcopy(payload)
        result["cache_hit"] = False
        result["cache_age_ms"] = 0
        return result
    except HTTPException:
        raise
    except Exception as exc:
        print("ALPACA SNAPSHOT ERROR:", repr(exc), flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=502, detail=str(exc))


@app.get("/alpaca/account")
def alpaca_account(mode: str = Query("paper")):
    print("ALPACA ACCOUNT ROUTE HIT:", mode, flush=True)
    try:
        service = get_alpaca_service(mode)
        result = service.get_account()
        print("ALPACA ACCOUNT SUCCESS", flush=True)
        return result
    except Exception as exc:
        print("ALPACA ACCOUNT ERROR:", repr(exc), flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=502, detail=str(exc))


@app.get("/alpaca/positions")
def alpaca_positions(mode: str = Query("paper")):
    print("ALPACA POSITIONS ROUTE HIT:", mode, flush=True)
    try:
        service = get_alpaca_service(mode)
        result = service.get_positions()
        print("ALPACA POSITIONS SUCCESS", flush=True)
        return result
    except Exception as exc:
        print("ALPACA POSITIONS ERROR:", repr(exc), flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=502, detail=str(exc))


@app.delete("/alpaca/position/{symbol}")
def close_alpaca_position(
    symbol: str,
    mode: str = Query("paper"),
    qty: Optional[float] = Query(None, gt=0),
    percentage: Optional[float] = Query(None, gt=0, le=100),
    cancel_orders: bool = Query(True),
    preserve_protection: bool = Query(False),
):
    if qty is not None and percentage is not None:
        raise HTTPException(
            status_code=400,
            detail="qty and percentage are mutually exclusive",
        )

    try:
        service = get_alpaca_service(mode)
        result = service.close_position(
            symbol,
            qty=qty,
            percentage=percentage,
            cancel_orders=cancel_orders,
            preserve_protection=preserve_protection,
        )
        _invalidate_alpaca_snapshot_cache(mode)
        return result
    except Exception as exc:
        print("ALPACA CLOSE POSITION ERROR:", repr(exc), flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=502, detail=str(exc))


@app.delete("/alpaca/positions")
def close_all_alpaca_positions(
    mode: str = Query("paper"),
    cancel_orders: bool = Query(True),
):
    try:
        service = get_alpaca_service(mode)
        result = service.close_all_positions(cancel_orders=cancel_orders)
        _invalidate_alpaca_snapshot_cache(mode)
        return result
    except Exception as exc:
        print("ALPACA CLOSE ALL POSITIONS ERROR:", repr(exc), flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=502, detail=str(exc))


@app.delete("/alpaca/order/{order_id}")
def cancel_alpaca_order(order_id: str, mode: str = Query("paper")):
    try:
        service = get_alpaca_service(mode)
        service.cancel_order(order_id)
        _invalidate_alpaca_snapshot_cache(mode)
        return {"ok": True, "order_id": order_id}
    except Exception as exc:
        print("ALPACA CANCEL ORDER ERROR:", repr(exc), flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=502, detail=str(exc))


@app.get("/alpaca/orders")
def alpaca_orders(
    mode: str = Query("paper"),
    status: str = Query("open"),
    limit: int = Query(100, ge=1, le=500),
    nested: bool = Query(True),
):
    print("ALPACA ORDERS ROUTE HIT:", mode, status, limit, "nested=", nested, flush=True)
    try:
        service = get_alpaca_service(mode)
        # Always prefer nested bracket data for chart rendering so the UI can draw
        # entry, take-profit, and stop-loss lines from one broker snapshot.
        result = service.get_orders(status=status, limit=limit, nested=nested)
        print("ALPACA ORDERS SUCCESS", flush=True)
        return result
    except Exception as exc:
        print("ALPACA ORDERS ERROR:", repr(exc), flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=502, detail=str(exc))


@app.patch("/alpaca/order/{order_id}")
def update_order(order_id: str, request: dict, mode: str = Query("paper")):
    try:
        service = get_alpaca_service(mode)

        updated = service.update_order(
            order_id=order_id,
            qty=request.get("qty"),
            limit_price=request.get("limit_price"),
            stop_price=request.get("stop_price"),
            time_in_force=request.get("time_in_force"),
        )
        _invalidate_alpaca_snapshot_cache(mode)

        return updated

    except Exception as exc:
        print("ALPACA UPDATE ORDER ERROR:", repr(exc), flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/alpaca/order")
def alpaca_order(request: AlpacaOrderRequest):
    print(
        "ALPACA ORDER ROUTE HIT:",
        request.mode,
        request.symbol,
        request.side,
        request.type,
        flush=True,
    )

    if not request.symbol.strip():
        raise HTTPException(status_code=400, detail="symbol is required")

    if request.qty is None and request.notional is None:
        raise HTTPException(status_code=400, detail="qty or notional is required")

    if request.qty is not None and request.qty <= 0:
        raise HTTPException(status_code=400, detail="qty must be greater than 0")

    if request.notional is not None and request.notional <= 0:
        raise HTTPException(status_code=400, detail="notional must be greater than 0")

    if request.type == "limit" and (request.limit_price is None or request.limit_price <= 0):
        raise HTTPException(status_code=400, detail="limit_price must be provided for limit orders")

    order_class = (request.order_class or "").strip().lower() or None
    if order_class and order_class not in {"bracket", "oco", "oto"}:
        raise HTTPException(status_code=400, detail="order_class must be bracket, oco, or oto")

    take_profit = request.take_profit.dict(exclude_none=True) if request.take_profit else None
    stop_loss = request.stop_loss.dict(exclude_none=True) if request.stop_loss else None

    if order_class in {"bracket", "oco", "oto"} and not take_profit and not stop_loss:
        raise HTTPException(status_code=400, detail="attached order requires take_profit or stop_loss")

    if take_profit and float(take_profit.get("limit_price") or 0) <= 0:
        raise HTTPException(status_code=400, detail="take_profit.limit_price must be greater than 0")

    if stop_loss and float(stop_loss.get("stop_price") or 0) <= 0:
        raise HTTPException(status_code=400, detail="stop_loss.stop_price must be greater than 0")

    try:
        service = get_alpaca_service(request.mode)
        order = service.place_order(
            symbol=request.symbol,
            side=request.side,
            order_type=request.type,
            time_in_force=request.time_in_force,
            qty=request.qty,
            notional=request.notional,
            limit_price=request.limit_price,
            extended_hours=request.extended_hours,
            order_class=order_class,
            take_profit=take_profit,
            stop_loss=stop_loss,
        )
        _invalidate_alpaca_snapshot_cache(request.mode)
        print("ALPACA ORDER SUCCESS", flush=True)
        return order
    except Exception as exc:
        print("ALPACA ORDER ERROR:", repr(exc), flush=True)
        traceback.print_exc()
        raise HTTPException(status_code=502, detail=str(exc))

# ADALINE_REVERSAL_PROJECTION_BETA
from app.services.reversal_flow_service import router as reversal_flow_router
app.include_router(reversal_flow_router)

from app.services.tape_history import router as tape_history_router
app.include_router(tape_history_router)
