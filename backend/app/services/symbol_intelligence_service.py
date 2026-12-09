from __future__ import annotations

import json
import os
import re
import threading
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

import requests


ALPACA_DATA_BASE_URL = os.getenv("ALPACA_DATA_BASE_URL", "https://data.alpaca.markets").rstrip("/")
NASDAQ_HALTS_URL = os.getenv(
    "NASDAQ_HALTS_URL",
    "https://www.nasdaqtrader.com/rss.aspx?feed=tradehalts",
).strip()
SEC_TICKERS_URL = "https://www.sec.gov/files/company_tickers.json"
SEC_SUBMISSIONS_BASE = "https://data.sec.gov/submissions"
NASDAQ_EARNINGS_URL = "https://api.nasdaq.com/api/calendar/earnings"

HALTS_TTL_SECONDS = 60.0
NEWS_TTL_SECONDS = 20.0
FILINGS_TTL_SECONDS = 300.0
EARNINGS_TTL_SECONDS = 900.0
SEC_TICKERS_TTL_SECONDS = 86400.0


HALT_CODE_LABELS: Dict[str, str] = {
    "T1": "News Pending",
    "T2": "News Released",
    "T3": "News and Resumption Times",
    "T5": "Single Stock Trading Pause",
    "T6": "Extraordinary Market Activity",
    "T7": "Quotation-Only Period",
    "LUDP": "Volatility Trading Pause",
    "LUDS": "Volatility Pause - Straddle Condition",
    "M": "Volatility Trading Pause",
    "M1": "Corporate Action",
    "M2": "Quotation Not Available",
    "O1": "Operations Halt",
    "IPO1": "IPO Issue Not Yet Trading",
    "IPOQ": "IPO Released for Quotation",
    "IPOE": "IPO Positioning Window Extension",
    "R1": "New Issue Available",
    "R2": "Issue Available",
    "R4": "Qualifications Resolved - Resume",
    "R9": "Filing Requirements Resolved - Resume",
    "C3": "Issuer News Not Forthcoming - Resume",
    "C4": "Qualifications Halt Ended - Resume",
    "C9": "Filings Met - Resume",
    "C11": "Regulatory Halt Concluded - Resume",
}

OFFERING_FORMS = {
    "S-1",
    "S-1/A",
    "S-3",
    "S-3/A",
    "F-1",
    "F-1/A",
    "F-3",
    "F-3/A",
    "424B1",
    "424B2",
    "424B3",
    "424B4",
    "424B5",
    "424B7",
    "424B8",
    "EFFECT",
}
EARNINGS_FORMS = {"10-Q", "10-Q/A", "10-K", "10-K/A", "20-F", "20-F/A", "40-F", "40-F/A"}


class _TimedCache:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._values: Dict[str, Tuple[float, Any]] = {}

    def get(self, key: str) -> Any:
        now = time.monotonic()
        with self._lock:
            hit = self._values.get(key)
            if hit is None:
                return None
            expires_at, value = hit
            if expires_at <= now:
                self._values.pop(key, None)
                return None
            return value

    def put(self, key: str, value: Any, ttl_seconds: float) -> Any:
        with self._lock:
            self._values[key] = (time.monotonic() + max(1.0, ttl_seconds), value)
        return value


_cache = _TimedCache()
_session = requests.Session()
_session.headers.update(
    {
        "Accept": "application/json, application/xml, text/xml, */*",
        "Connection": "keep-alive",
        "User-Agent": "TradingTerminal/1.0",
    }
)


def _normalize_symbol(symbol: str) -> str:
    value = re.sub(r"[^A-Z0-9.\-]", "", str(symbol or "").strip().upper())
    if not value:
        raise ValueError("symbol is required")
    return value[:24]


def _alpaca_credentials() -> Tuple[str, str]:
    # Explicit news credentials win, then live, then paper, then common legacy names.
    key = (
        os.getenv("ALPACA_NEWS_KEY_ID", "").strip()
        or os.getenv("APCA_API_KEY_ID_LIVE", "").strip()
        or os.getenv("APCA_API_KEY_ID_PAPER", "").strip()
        or os.getenv("APCA_API_KEY_ID", "").strip()
    )
    secret = (
        os.getenv("ALPACA_NEWS_SECRET_KEY", "").strip()
        or os.getenv("APCA_API_SECRET_KEY_LIVE", "").strip()
        or os.getenv("APCA_API_SECRET_KEY_PAPER", "").strip()
        or os.getenv("APCA_API_SECRET_KEY", "").strip()
    )
    return key, secret


def _keyword_category(headline: str, summary: str = "") -> str:
    text = f"{headline} {summary}".lower()
    if any(
        word in text
        for word in (
            "public offering",
            "registered offering",
            "direct offering",
            "at-the-market",
            "at the market offering",
            "shelf registration",
            "dilution",
            "prices offering",
            "priced offering",
            "424b",
            "convertible note",
            "convertible debt",
            "warrant issuance",
            "private placement",
            "securities purchase agreement",
            "equity line of credit",
        )
    ):
        return "offering"
    if any(
        word in text
        for word in (
            "earnings",
            "financial results",
            "quarter results",
            "quarterly results",
            "reports q1",
            "reports q2",
            "reports q3",
            "reports q4",
            "eps",
            "revenue guidance",
        )
    ):
        return "earnings"
    if any(word in text for word in ("fda", "phase 1", "phase 2", "phase 3", "clinical trial", "patent")):
        return "catalyst"
    if any(word in text for word in ("upgrade", "downgrade", "price target", "initiates coverage", "rating")):
        return "analyst"
    if any(word in text for word in ("merger", "acquisition", "acquire", "strategic agreement", "partnership", "contract award")):
        return "corporate"
    return "company"


def _impact_for_category(category: str) -> str:
    if category in {"halt", "offering"}:
        return "critical"
    if category in {"earnings", "catalyst"}:
        return "high"
    if category in {"corporate", "analyst"}:
        return "medium"
    return "info"


def _fetch_alpaca_news(symbol: str, limit: int = 20) -> Dict[str, Any]:
    cache_key = f"news:{symbol}:{limit}"
    cached = _cache.get(cache_key)
    if cached is not None:
        return cached

    key, secret = _alpaca_credentials()
    if not key or not secret:
        return _cache.put(
            cache_key,
            {
                "ok": False,
                "error": "Alpaca news credentials are not configured",
                "items": [],
            },
            NEWS_TTL_SECONDS,
        )

    start = (datetime.now(timezone.utc) - timedelta(days=7)).isoformat().replace("+00:00", "Z")
    try:
        response = _session.get(
            f"{ALPACA_DATA_BASE_URL}/v1beta1/news",
            headers={
                "APCA-API-KEY-ID": key,
                "APCA-API-SECRET-KEY": secret,
                "Accept": "application/json",
            },
            params={
                "symbols": symbol,
                "limit": max(1, min(50, int(limit))),
                "sort": "desc",
                "start": start,
                "include_content": "false",
            },
            timeout=(4, 10),
        )
        response.raise_for_status()
        payload = response.json()
        raw_items = payload.get("news") if isinstance(payload, dict) else []
        items: List[Dict[str, Any]] = []
        for raw in raw_items or []:
            if not isinstance(raw, dict):
                continue
            headline = str(raw.get("headline") or "").strip()
            summary = str(raw.get("summary") or "").strip()
            category = _keyword_category(headline, summary)
            items.append(
                {
                    "id": str(raw.get("id") or ""),
                    "headline": headline,
                    "summary": summary,
                    "author": raw.get("author"),
                    "source": raw.get("source") or "Alpaca News",
                    "created_at": raw.get("created_at"),
                    "updated_at": raw.get("updated_at"),
                    "url": raw.get("url"),
                    "symbols": raw.get("symbols") if isinstance(raw.get("symbols"), list) else [symbol],
                    "category": category,
                    "impact": _impact_for_category(category),
                }
            )
        return _cache.put(cache_key, {"ok": True, "error": None, "items": items}, NEWS_TTL_SECONDS)
    except Exception as exc:
        return _cache.put(
            cache_key,
            {"ok": False, "error": f"Alpaca news unavailable: {exc}", "items": []},
            NEWS_TTL_SECONDS,
        )


def _xml_local_name(tag: str) -> str:
    if "}" in tag:
        tag = tag.rsplit("}", 1)[-1]
    if ":" in tag:
        tag = tag.rsplit(":", 1)[-1]
    if tag.startswith("ndaq_"):
        tag = tag[5:]
    return tag


def _parse_nasdaq_halts(xml_text: str) -> List[Dict[str, Any]]:
    """Parse Nasdaq RSS with or without correctly declared `ndaq` namespaces.

    Reject HTML / blocked feed responses instead of interpreting them as no halts.
    """
    data = (xml_text or "").lstrip("\ufeff \t\r\n")
    if not data.startswith("<") or data[:150].lower().startswith(("<!doctype html", "<html")):
        raise ValueError("Nasdaq returned non-RSS content (possible block, gateway or HTML)")
    # Namespace handling is normally provided by ElementTree. The source has
    # occasionally emitted a namespace prefix with no declaration.
    try:
        root = ET.fromstring(data)
    except ET.ParseError as exc:
        if "unbound prefix" not in str(exc):
            raise ValueError(f"Nasdaq response is not valid RSS XML: {exc}") from exc
        repaired = data.replace("<ndaq:", "<ndaq_").replace("</ndaq:", "</ndaq_")
        root = ET.fromstring(repaired)
    if _xml_local_name(root.tag).lower() != "rss":
        raise ValueError(f"Expected Nasdaq RSS, received {_xml_local_name(root.tag)[:60]}")
    rows: List[Dict[str, Any]] = []
    for item in root.iter():
        if _xml_local_name(item.tag).lower() != "item":
            continue
        values: Dict[str, str] = {}
        for child in list(item):
            values[_xml_local_name(child.tag)] = (child.text or "").strip()
        symbol = values.get("IssueSymbol", "").strip().upper()
        # Do not treat a headline/title containing a company name as a symbol.
        if not re.fullmatch(r"[A-Z0-9.\-]{1,20}", symbol):
            continue
        reason_code = values.get("ReasonCode", "")
        rows.append({
            "symbol": symbol,
            "company": values.get("IssueName") or None,
            "market": values.get("Market") or None,
            "halt_date": values.get("HaltDate") or None,
            "halt_time": values.get("HaltTime") or None,
            "reason_code": reason_code or None,
            "reason": HALT_CODE_LABELS.get(reason_code, reason_code or "Trading Halt"),
            "pause_threshold_price": values.get("PauseThresholdPrice") or None,
            "resumption_date": values.get("ResumptionDate") or None,
            "resumption_quote_time": values.get("ResumptionQuoteTime") or None,
            "resumption_trade_time": values.get("ResumptionTradeTime") or None,
        })
    return rows


def _fetch_nasdaq_halts() -> Dict[str, Any]:
    cache_key = "nasdaq:halts"
    cached = _cache.get(cache_key)
    if cached is not None:
        return cached

    # NasdaqTrader documents the RSS endpoint; the alternate host can be useful
    # when a CDN/network path returns a non-XML page. Never interpret failure as
    # "no active halts". The client should show status unknown when both fail.
    candidates = list(dict.fromkeys([
        NASDAQ_HALTS_URL,
        "https://nasdaqtrader.com/rss.aspx?feed=tradehalts",
        "https://www.nasdaqtrader.com/rss.aspx?feed=tradehalts",
    ]))
    errors = []
    for url in candidates:
        try:
            response = _session.get(
                url,
                headers={"Accept": "application/rss+xml, application/xml, text/xml, */*",
                         "User-Agent": "Mozilla/5.0 TradingTerminal/1.0"},
                timeout=(4, 10),
            )
            response.raise_for_status()
            rows = _parse_nasdaq_halts(response.content.decode("utf-8-sig"))
            return _cache.put(cache_key, {"ok": True, "error": None, "items": rows,
                                          "feed_url": url, "checked_at": datetime.now(timezone.utc).isoformat()},
                              HALTS_TTL_SECONDS)
        except (requests.RequestException, ValueError, ET.ParseError) as exc:
            errors.append(f"{url}: {str(exc)[:140]}")
    return _cache.put(cache_key,
                      {"ok": False, "error": "Nasdaq halt feed unavailable; status unknown. " + "; ".join(errors),
                       "items": []}, HALTS_TTL_SECONDS)


def _fetch_nasdaq_earnings_today() -> Dict[str, Any]:
    try:
        today_et = datetime.now(ZoneInfo("America/New_York")).date().isoformat()
    except Exception:
        today_et = datetime.now(timezone.utc).date().isoformat()

    cache_key = f"nasdaq:earnings:{today_et}"
    cached = _cache.get(cache_key)
    if cached is not None:
        return cached

    try:
        response = _session.get(
            NASDAQ_EARNINGS_URL,
            headers={
                "Accept": "application/json, text/plain, */*",
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36"
                ),
                "Referer": "https://www.nasdaq.com/market-activity/earnings",
                "Accept-Language": "en-US,en;q=0.9",
            },
            params={"date": today_et},
            timeout=(4, 10),
        )
        response.raise_for_status()
        payload = response.json()
        data = payload.get("data") if isinstance(payload, dict) else None
        rows: List[Dict[str, Any]] = []
        if isinstance(data, dict):
            raw_rows = data.get("rows")
            if not isinstance(raw_rows, list):
                calendar = data.get("calendar")
                raw_rows = calendar.get("rows") if isinstance(calendar, dict) else []
            for raw in raw_rows or []:
                if not isinstance(raw, dict):
                    continue
                symbol = str(raw.get("symbol") or "").strip().upper()
                if not symbol:
                    continue
                rows.append(
                    {
                        "symbol": symbol,
                        "name": raw.get("name"),
                        "date": today_et,
                        "time": raw.get("time"),
                        "eps_forecast": raw.get("epsForecast"),
                        "fiscal_quarter_ending": raw.get("fiscalQuarterEnding"),
                        "estimate_count": raw.get("noOfEsts"),
                        "market_cap": raw.get("marketCap"),
                        "last_year_report_date": raw.get("lastYearRptDt"),
                        "last_year_eps": raw.get("lastYearEPS"),
                    }
                )
        return _cache.put(
            cache_key,
            {"ok": True, "error": None, "date": today_et, "items": rows},
            EARNINGS_TTL_SECONDS,
        )
    except Exception as exc:
        return _cache.put(
            cache_key,
            {
                "ok": False,
                "error": f"Nasdaq earnings calendar unavailable: {exc}",
                "date": today_et,
                "items": [],
            },
            EARNINGS_TTL_SECONDS,
        )

def _sec_user_agent() -> str:
    return os.getenv("SEC_USER_AGENT", "").strip()


def _fetch_sec_ticker_map() -> Dict[str, Dict[str, Any]]:
    cached = _cache.get("sec:ticker-map")
    if cached is not None:
        return cached
    user_agent = _sec_user_agent()
    if not user_agent:
        return {}
    try:
        response = _session.get(
            SEC_TICKERS_URL,
            headers={"User-Agent": user_agent, "Accept": "application/json"},
            timeout=(4, 12),
        )
        response.raise_for_status()
        payload = response.json()
        out: Dict[str, Dict[str, Any]] = {}
        if isinstance(payload, dict):
            for row in payload.values():
                if not isinstance(row, dict):
                    continue
                ticker = str(row.get("ticker") or "").strip().upper()
                cik = row.get("cik_str")
                if ticker and cik is not None:
                    out[ticker] = {
                        "cik": str(int(cik)).zfill(10),
                        "title": row.get("title"),
                    }
        return _cache.put("sec:ticker-map", out, SEC_TICKERS_TTL_SECONDS)
    except requests.RequestException as exc:
        raise RuntimeError(f"SEC ticker lookup unavailable: {exc}") from exc
    except (ValueError, TypeError) as exc:
        raise RuntimeError(f"SEC ticker lookup returned invalid data: {exc}") from exc


def _sec_filing_category(form: str) -> str:
    if form in OFFERING_FORMS or form.startswith("424B"):
        return "offering"
    if form in EARNINGS_FORMS:
        return "earnings"
    if form == "8-K" or form == "6-K":
        return "material_event"
    if form in {"DEF 14A", "PRE 14A"}:
        return "proxy"
    if form in {"3", "4", "5"}:
        return "insider"
    return "filing"


def _fetch_sec_filings(symbol: str, limit: int = 12) -> Dict[str, Any]:
    cache_key = f"sec:filings:{symbol}:{limit}"
    cached = _cache.get(cache_key)
    if cached is not None:
        return cached

    user_agent = _sec_user_agent()
    if not user_agent:
        return _cache.put(
            cache_key,
            {
                "ok": False,
                "error": "Set SEC_USER_AGENT in the backend .env to enable SEC filings",
                "items": [],
            },
            FILINGS_TTL_SECONDS,
        )

    try:
        ticker_map = _fetch_sec_ticker_map()
    except RuntimeError as exc:
        return _cache.put(cache_key, {"ok": False, "error": str(exc), "items": []}, FILINGS_TTL_SECONDS)
    company = ticker_map.get(symbol)
    if not company:
        return _cache.put(
            cache_key,
            {"ok": False, "error": f"No SEC CIK mapping found for {symbol}", "items": []},
            FILINGS_TTL_SECONDS,
        )

    cik = company["cik"]
    try:
        response = _session.get(
            f"{SEC_SUBMISSIONS_BASE}/CIK{cik}.json",
            headers={"User-Agent": user_agent, "Accept": "application/json"},
            timeout=(4, 12),
        )
        response.raise_for_status()
        payload = response.json()
        recent = ((payload.get("filings") or {}).get("recent") or {}) if isinstance(payload, dict) else {}
        forms = recent.get("form") or []
        filing_dates = recent.get("filingDate") or []
        report_dates = recent.get("reportDate") or []
        accessions = recent.get("accessionNumber") or []
        primary_docs = recent.get("primaryDocument") or []
        descriptions = recent.get("primaryDocDescription") or []

        items: List[Dict[str, Any]] = []
        count = min(len(forms), len(filing_dates), len(accessions), max(1, int(limit)))
        cik_unpadded = str(int(cik))
        for index in range(count):
            form = str(forms[index] or "")
            accession = str(accessions[index] or "")
            accession_compact = accession.replace("-", "")
            primary_doc = str(primary_docs[index] or "") if index < len(primary_docs) else ""
            filing_url = None
            if accession_compact and primary_doc:
                filing_url = (
                    f"https://www.sec.gov/Archives/edgar/data/{cik_unpadded}/"
                    f"{accession_compact}/{quote(primary_doc)}"
                )
            category = _sec_filing_category(form)
            items.append(
                {
                    "form": form,
                    "filing_date": filing_dates[index] if index < len(filing_dates) else None,
                    "report_date": report_dates[index] if index < len(report_dates) else None,
                    "accession_number": accession,
                    "description": descriptions[index] if index < len(descriptions) else None,
                    "url": filing_url,
                    "category": category,
                    "impact": "critical" if category == "offering" else "high" if category in {"earnings", "material_event"} else "info",
                }
            )
        return _cache.put(
            cache_key,
            {
                "ok": True,
                "error": None,
                "company": payload.get("name") if isinstance(payload, dict) else company.get("title"),
                "cik": cik,
                "items": items,
            },
            FILINGS_TTL_SECONDS,
        )
    except Exception as exc:
        return _cache.put(
            cache_key,
            {"ok": False, "error": f"SEC filings unavailable: {exc}", "items": []},
            FILINGS_TTL_SECONDS,
        )



# Unified public newswire feeds, shared across all requested symbols.
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
import sqlite3
from email.utils import parsedate_to_datetime
from html import unescape
from hashlib import sha256
from urllib.parse import urlsplit

WIRE_NEWS_TTL_SECONDS = 30.0
_WIRE_FEEDS = {
    "globenewswire": ("GlobeNewswire", "https://www.globenewswire.com/AtomFeed/orgclass/1/feedTitle/GlobeNewswire%20-%20News%20about%20Public%20Companies"),
    "globe_contracts": ("GlobeNewswire", "https://www.globenewswire.com/AtomFeed/subjectcode/7-Business%20Contracts/feedTitle/GlobeNewswire%20-%20Business%20Contracts"),
    "globe_clinical": ("GlobeNewswire", "https://www.globenewswire.com/AtomFeed/subjectcode/90-Clinical%20Study/feedTitle/GlobeNewswire%20-%20Clinical%20Study"),
    "globe_financing": ("GlobeNewswire", "https://www.globenewswire.com/AtomFeed/subjectcode/17-Financing%20Agreements/feedTitle/GlobeNewswire%20-%20Financing%20Agreements"),
    "pr_newswire": ("PR Newswire", "https://www.prnewswire.com/rss/news-releases-list.rss"),
}


def _wire_text(value):
    return " ".join(unescape(re.sub(r"<[^>]*>", " ", unescape(str(value or "")))).split())


def _wire_time(value):
    try:
        stamp = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (ValueError, TypeError):
        try:
            stamp = parsedate_to_datetime(str(value))
        except (ValueError, TypeError, OverflowError):
            return None
    if stamp is None or stamp.tzinfo is None:
        return None
    return stamp.astimezone(timezone.utc)


def _wire_field(node, *names):
    for name in names:
        for child in node:
            if _xml_local_name(child.tag).lower() == name:
                if name == "link" and child.attrib.get("rel", "alternate") != "alternate":
                    continue
                value = child.attrib.get("href") or "".join(child.itertext())
                if value.strip():
                    return value.strip()
    return ""


def _wire_parse(xml, source):
    root = ET.fromstring(xml)
    if _xml_local_name(root.tag).lower() not in {"rss", "feed", "rdf"}:
        raise ValueError("Response is not RSS or Atom")
    items = []
    entry_count = 0
    for node in root.iter():
        if _xml_local_name(node.tag).lower() not in {"item", "entry"}:
            continue
        entry_count += 1
        title = _wire_text(_wire_field(node, "title"))
        summary = _wire_text(_wire_field(node, "description", "summary"))
        content = _wire_text(_wire_field(node, "content", "encoded"))
        stamp = _wire_time(_wire_field(node, "pubdate", "published", "date"))
        link = _wire_field(node, "link")
        if not title or not stamp or urlsplit(link).scheme not in {"https", "http"}:
            continue
        category = _keyword_category(title, summary or content)
        items.append({
            "id": "wire-" + sha256((source + link).encode()).hexdigest()[:24],
            "headline": title, "summary": (summary or content)[:500], "author": None,
            "source": source, "created_at": stamp.isoformat(), "updated_at": None,
            "url": link, "symbols": [], "category": category,
            "impact": _impact_for_category(category),
            "_match_text": (title + " " + summary + " " + content)[:12000],
        })
    if entry_count and not items:
        raise ValueError("Feed contains entries but none have valid publication dates and article links")
    return items


def _wire_sort_key(item):
    stamp = _wire_time(item.get("created_at"))
    return stamp.timestamp() if stamp else 0.0


def _wire_db():
    path = Path(os.getenv("NEWS_WIRE_DB_PATH") or (Path(os.getenv("XDG_STATE_HOME") or (Path.home() / ".local" / "state")) / "trading-terminal" / "news-wire.sqlite3"))
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(str(path), timeout=3)
    db.execute("PRAGMA busy_timeout=3000")
    db.execute("CREATE TABLE IF NOT EXISTS wire_articles (feed TEXT, id TEXT, published REAL, first_seen REAL, payload TEXT, PRIMARY KEY(feed,id))")
    db.execute("CREATE INDEX IF NOT EXISTS wire_article_time ON wire_articles(feed,published)")
    db.execute("CREATE TABLE IF NOT EXISTS wire_state (feed TEXT PRIMARY KEY, next_poll REAL NOT NULL DEFAULT 0, checked REAL, ok INTEGER, error TEXT)")
    db.execute("CREATE TABLE IF NOT EXISTS scanner_sec_assets (symbol TEXT PRIMARY KEY, checked REAL NOT NULL)")
    return db


# V6: independent market-wide collectors; only cached records reach scanner requests.
_SCANNER_EXTRA_FEEDS = ("alpaca_news", "sec_edgar")
_SEC_SCAN_FORMS = ("8-K", "6-K", "S-1", "S-3", "F-1", "F-3", "424B")
_SEC_SCAN_URL = "https://www.sec.gov/cgi-bin/browse-edgar"


def _scanner_provider_keys():
    return tuple(_WIRE_FEEDS) + _SCANNER_EXTRA_FEEDS


def _scanner_valid_symbols(values):
    return sorted({str(v).strip().upper() for v in values if re.fullmatch(r"[A-Z][A-Z0-9]{0,9}(?:[.-][A-Z0-9]{1,4})?", str(v).strip().upper())}) if isinstance(values, (list, tuple, set)) else []


def _scanner_alpaca_rows(payload):
    if not isinstance(payload, dict) or not isinstance(payload.get("news"), list):
        raise ValueError("Unexpected Alpaca response")
    out = []
    for raw in payload["news"]:
        if not isinstance(raw, dict):
            continue
        headline = str(raw.get("headline") or "").strip()
        stamp = _wire_time(raw.get("created_at"))
        symbols = _scanner_valid_symbols(raw.get("symbols"))
        ident = str(raw.get("id") or "")
        if not headline or not stamp or not symbols or not ident:
            continue
        summary = str(raw.get("summary") or "")[:500]
        category = _keyword_category(headline, summary)
        url = str(raw.get("url") or "")
        out.append(dict(id="alpaca-"+ident, headline=headline, summary=summary,
                        source=raw.get("source") or "Alpaca News", provider="alpaca_news",
                        created_at=stamp.isoformat(), updated_at=raw.get("updated_at"),
                        url=url if urlsplit(url).scheme in {"http","https"} else None,
                        symbols=symbols, category=category, impact=_impact_for_category(category)))
    return out


def _scanner_provider_error(exc):
    # Do not log credentials, headers or response bodies.
    status = getattr(getattr(exc, "response", None), "status_code", None)
    return f"HTTP {status}" if status else type(exc).__name__


def _scanner_poll_alpaca(now, previous):
    key, secret = _alpaca_credentials()
    if not key or not secret:
        return [], "Alpaca credentials unavailable", 300
    # The checkpoint is the newest stored publication, not the last HTTP success.
    start = max(now-86400, min(now-3600, previous-1800 if previous else now-86400))
    headers = {"APCA-API-KEY-ID":key,"APCA-API-SECRET-KEY":secret,"Accept":"application/json"}
    base = dict(limit=50, sort="desc", include_content="false")
    rows, tokens = [], set()
    def fetch(params):
        response = requests.get(f"{ALPACA_DATA_BASE_URL}/v1beta1/news", params=params, headers=headers, timeout=(3,6))
        response.raise_for_status()
        payload = response.json()
        parsed = _scanner_alpaca_rows(payload)
        if payload["news"] and not parsed:
            raise ValueError("Alpaca returned news but none passed normalization")
        return payload, parsed
    try:
        # The live diagnostic succeeded without time parameters. Always seed from
        # that endpoint, even when the bounded endpoint returns an empty page.
        _, latest = fetch(base)
        rows.extend(r for r in latest if now-86400 <= _wire_sort_key(r) <= now+300)
        params = dict(base, start=datetime.fromtimestamp(start,timezone.utc).isoformat().replace("+00:00","Z"),
                      end=datetime.fromtimestamp(now,timezone.utc).isoformat().replace("+00:00","Z"))
        for _ in range(10):
            payload, batch = fetch(params)
            rows.extend(batch)
            token = payload.get("next_page_token")
            if not token:
                unique = list({r["id"]:r for r in rows}.values())
                if not batch and not payload["news"] and any(_wire_sort_key(r)>=start for r in latest) and len(tokens)==0:
                    return unique, "Alpaca bounded query empty; latest-page fallback active", 60
                return unique, None, 15
            if token in tokens:
                return rows, "Alpaca repeated pagination token", 60
            tokens.add(token)
            params["page_token"] = token
    except Exception as exc:
        return rows, "Alpaca: "+_scanner_provider_error(exc), 300 if getattr(getattr(exc,"response",None),"status_code",None) in (403,429,503) else 60
    return rows, "Alpaca pagination limit reached; coverage partial", 60


def _scanner_equity_asset_symbols(payload):
    if not isinstance(payload, list):
        raise ValueError("Invalid Alpaca asset response")
    out = set()
    for raw in payload:
        if not isinstance(raw, dict) or raw.get("tradable") is not True or raw.get("status") != "active" or raw.get("class") != "us_equity":
            continue
        name = str(raw.get("name") or "").strip()
        if not name or re.search(r"\b(?:preferred (?:stock|shares?|securities)|preference shares?|depositary shares?|depositary receipts? representing (?:preferred|preference)|warrants?|subscription rights|rights to purchase|units consisting|units each|(?:senior|subordinated|convertible) notes?|debentures?|bonds?)\b|\b(?:units|rights|preferred|preference)\s*$", name, re.I):
            continue
        # Explicit asset metadata, not a blanket ticker length or suffix rule.
        out.update(_scanner_valid_symbols([raw.get("symbol") or ""]))
    if not out:
        raise ValueError("No eligible equity assets")
    return out


def _scanner_sec_asset_snapshot():
    now = time.time()
    with closing(_wire_db()) as db:
        rows = db.execute("SELECT symbol,checked FROM scanner_sec_assets").fetchall()
    old = {symbol for symbol, _ in rows}
    if rows and now-max(checked for _,checked in rows)<21600:
        return old, None
    try:
        key = os.getenv("APCA_API_KEY_ID_LIVE", "").strip()
        secret = os.getenv("APCA_API_SECRET_KEY_LIVE", "").strip()
        if not key or not secret:
            key, secret = _alpaca_credentials()
        if not key or not secret:
            raise ValueError("Missing asset credentials")
        base = os.getenv("ALPACA_LIVE_BASE_URL", "https://api.alpaca.markets").rstrip("/")
        response = requests.get(base+"/v2/assets", params={"status":"active","asset_class":"us_equity"}, headers={"APCA-API-KEY-ID":key,"APCA-API-SECRET-KEY":secret,"Accept":"application/json"}, timeout=(4,12))
        response.raise_for_status()
        eligible = _scanner_equity_asset_symbols(response.json())
        with closing(_wire_db()) as db:
            with db:
                db.execute("DELETE FROM scanner_sec_assets")
                db.executemany("INSERT INTO scanner_sec_assets(symbol,checked) VALUES (?,?)", [(symbol,now) for symbol in eligible])
        return eligible, None
    except Exception as exc:
        return old, "SEC asset mapping: "+_scanner_provider_error(exc)


def _scanner_sec_rows(xml, cik_map):
    root = ET.fromstring(xml)
    if _xml_local_name(root.tag).lower() != "feed":
        raise ValueError("SEC response is not Atom")
    rows, count = [], 0
    for entry in root.iter():
        if _xml_local_name(entry.tag).lower() != "entry":
            continue
        count += 1
        title = _wire_text(_wire_field(entry,"title"))
        match = re.fullmatch(r"([A-Z0-9/-]+)\s+-\s+(.+?)\s+\((\d{10})\)\s+\(Filer\)",title,re.I)
        if not match:
            continue
        form, company, cik = match.groups()
        form = form.upper()
        if not (form in OFFERING_FORMS or form.startswith("424B") or form in {"8-K","8-K/A","6-K","6-K/A"}):
            continue
        symbols = cik_map.get(cik, [])
        stamp = _wire_time(_wire_field(entry,"updated"))
        link = _wire_field(entry,"link")
        parsed = urlsplit(link)
        if not symbols or not stamp or parsed.scheme != "https" or parsed.hostname not in {"www.sec.gov","sec.gov"}:
            continue
        accession = re.search(r"\d{10}-\d{2}-\d{6}",link) or re.search(r"(?<=/)\d{18}(?=/)",link)
        ident = accession.group().replace("-","") if accession else sha256(link.encode()).hexdigest()[:24]
        rows.append(dict(id="sec-"+ident,headline=f"{company} files Form {form}",summary="SEC filing metadata; review the original filing.",source="SEC EDGAR",provider="sec_edgar",created_at=stamp.isoformat(),url=link,symbols=symbols,form=form,category=_sec_filing_category(form),impact="info"))
    return rows, count


def _scanner_poll_sec(now, previous):
    if not _sec_user_agent():
        return [], "SEC user agent unavailable", 300
    try:
        ticker_map = _fetch_sec_ticker_map()
        if not ticker_map:
            raise ValueError("SEC ticker map empty")
        eligible, asset_error = _scanner_sec_asset_snapshot()
        if not eligible:
            return [], asset_error or "SEC equity assets unavailable", 300
        cik_map = {}
        for ticker, info in ticker_map.items():
            symbols = _scanner_valid_symbols([ticker])
            if symbols and ticker in eligible:
                cik_map.setdefault(str(info["cik"]).zfill(10), []).extend(symbols)
    except Exception as exc:
        return [], "SEC ticker map: "+_scanner_provider_error(exc), 300
    rows, errors = [], [asset_error] if asset_error else []
    # Rotate the first form after an outage; do not hammer seven endpoints
    # when the SEC host is repeatedly timing out.
    forms = list(_SEC_SCAN_FORMS)
    offset = int(now // 120) % len(forms)
    forms = forms[offset:] + forms[:offset]
    consecutive_timeouts = 0
    for form in forms:
        try:
            response = requests.get(_SEC_SCAN_URL,params=dict(action="getcurrent",type=form,owner="exclude",count=100,output="atom"),headers={"User-Agent":_sec_user_agent(),"Accept":"application/atom+xml"},timeout=(3,10))
            response.raise_for_status()
            consecutive_timeouts = 0
            batch,count = _scanner_sec_rows(response.content,cik_map)
            rows.extend(batch)
            # A full page may hide intervening filings; flag obvious gaps.
            if count >= 100 and previous and (not batch or min(_wire_sort_key(r) for r in batch)>previous):
                errors.append(form+" page may be incomplete")
        except Exception as exc:
            errors.append(form+": "+_scanner_provider_error(exc))
            if getattr(getattr(exc,"response",None),"status_code",None) in (403,429,503):
                retry = getattr(exc.response, "headers", {}).get("Retry-After", "")
                retry_at = _wire_time(retry) if not retry.isdigit() else None
                delay = max(300, int(retry) if retry.isdigit() else int(retry_at.timestamp()-time.time()) if retry_at else 0)
                return rows, "; ".join(errors), delay
            if isinstance(exc, (requests.exceptions.Timeout, requests.exceptions.ConnectionError)):
                consecutive_timeouts += 1
                if consecutive_timeouts >= 2:
                    return rows, "; ".join(errors) + "; SEC transport backoff (remaining forms pending)", 120
            else:
                consecutive_timeouts = 0
        time.sleep(0.2)
    return rows, "; ".join(errors) if errors else None, 60 if errors else 30


def _wire_poll(key):
    # A shared SQLite lease prevents each Gunicorn worker polling the same feed.
    now = time.time()
    with closing(_wire_db()) as db:
        with db:
            db.execute("INSERT OR IGNORE INTO wire_state(feed) VALUES (?)", (key,))
            previous = db.execute("SELECT checked FROM wire_state WHERE feed=? AND ok=1", (key,)).fetchone()
            if key == "alpaca_news":
                previous = db.execute("SELECT MAX(published) FROM wire_articles WHERE feed=?", (key,)).fetchone()
            claimed = db.execute("UPDATE wire_state SET next_poll=? WHERE feed=? AND next_poll<=?", (now+(180 if key in _SCANNER_EXTRA_FEEDS else 90), key, now)).rowcount
    if not claimed:
        return False
    if key in _SCANNER_EXTRA_FEEDS:
        fn = _scanner_poll_alpaca if key == "alpaca_news" else _scanner_poll_sec
        try:
            rows,error,delay = fn(now, previous[0] if previous else None)
        except Exception as exc:
            rows,error,delay = [], _scanner_provider_error(exc), 60
    else:
        source, url = _WIRE_FEEDS[key]
        rows, error, delay = [], None, WIRE_NEWS_TTL_SECONDS
        try:
            response = requests.get(url, headers={"Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml, */*", "User-Agent": "TradingTerminal/1.0"}, timeout=(3, 8))
            if response.status_code in (403, 429, 503):
                delay = 300
                retry = response.headers.get("Retry-After", "")
                if retry.isdigit():
                    delay = max(delay, int(retry))
                else:
                    retry_at = _wire_time(retry)
                    if retry_at:
                        delay = max(delay, retry_at.timestamp()-time.time())
            response.raise_for_status()
            rows = _wire_parse(response.content, source)
        except Exception as exc:
            error = f"{source} unavailable: {exc}"[:500]
            delay = max(delay, 60)
    checked = time.time()
    cutoff = checked - 7*86400
    with closing(_wire_db()) as db:
        with db:
            for row in rows:
                published = _wire_sort_key(row)
                if not cutoff <= published <= checked+300:
                    continue
                db.execute("INSERT INTO wire_articles(feed,id,published,first_seen,payload) VALUES (?,?,?,?,?) ON CONFLICT(feed,id) DO UPDATE SET published=excluded.published,payload=excluded.payload", (key,row["id"],published,checked,json.dumps(row,ensure_ascii=False)))
            db.execute("DELETE FROM wire_articles WHERE feed=? AND published<?", (key,cutoff))
            db.execute("UPDATE wire_state SET next_poll=?,checked=?,ok=?,error=? WHERE feed=?", (max(now+(15 if key == "alpaca_news" else WIRE_NEWS_TTL_SECONDS),checked+delay if error else now),checked,int(error is None),error,key))
    return True


def _fetch_wire_feed(key):
    # API requests only read the shared cache; external requests run off-thread.
    cache_key = "persistent_wire:" + key
    cached = _cache.get(cache_key)
    if cached is not None:
        return cached
    try:
        with closing(_wire_db()) as db:
            state = db.execute("SELECT checked,ok,error FROM wire_state WHERE feed=?",(key,)).fetchone()
            records = db.execute("SELECT payload,first_seen FROM wire_articles WHERE feed=? AND published>=? ORDER BY published DESC",(key,time.time()-7*86400)).fetchall()
        rows = []
        for payload,first_seen in records:
            row = json.loads(payload)
            row["detected_at"] = datetime.fromtimestamp(first_seen,timezone.utc).isoformat()
            rows.append(row)
        if not state or state[0] is None:
            ok,error = False,"Waiting for first background poll"
        elif time.time()-state[0]>120 and state[1]:
            ok,error = False,"News collector has not refreshed this feed recently"
        else:
            ok,error = bool(state[1]),state[2]
        result = {"ok":ok,"error":error,"items":rows}
    except Exception as exc:
        result = {"ok":False,"error":f"News cache unavailable: {exc}","items":[]}
    return _cache.put(cache_key,result,5.0)


_wire_stop = None
_wire_thread = None


def start_wire_news_collector():
    global _wire_stop,_wire_thread
    if _wire_thread is not None and _wire_thread.is_alive():
        return
    stop = threading.Event()
    _wire_stop = stop
    def run_key(key):
        while not stop.is_set():
            try:
                _wire_poll(key)
            except Exception as exc:
                print(f"[news-wire] {key} collector error: {type(exc).__name__}",flush=True)
            stop.wait(5)
    def run():
        keys = _scanner_provider_keys()
        with ThreadPoolExecutor(max_workers=len(keys)) as pool:
            list(pool.map(run_key,keys))
    _wire_thread = threading.Thread(target=run,name="wire-news-collector",daemon=True)
    _wire_thread.start()


def stop_wire_news_collector():
    if _wire_stop is not None:
        _wire_stop.set()


def _wire_name(value):
    return " ".join(re.findall(r"[a-z0-9]+", str(value or "").casefold()))


def _wire_matches(row, symbol, company):
    # Never treat a bare ticker (e.g. AI, ON, A) as a company mention.
    ticker = re.escape(symbol)
    text = row.get("_match_text") or row.get("headline") or ""
    exchange = r"(?:NASDAQ(?: +(?:CAPITAL|GLOBAL(?: +SELECT)?)(?: +MARKET)?)?|NYSE(?: +(?:AMERICAN|ARCA))?|NYSEAMERICAN|AMEX|OTCQB|OTCQX|OTC(?: +PINK)?|OTCMKTS)"
    if re.search(r"\b" + exchange + r"\s*:\s*" + ticker + r"(?![A-Z0-9.\-])", text, re.IGNORECASE):
        return True
    if re.search(r"(?<![A-Za-z0-9])\$" + ticker + r"(?![A-Za-z0-9.\-])", text):
        return True
    name = _wire_name(company)
    headline = _wire_name(row.get("headline"))
    if len(name) >= 8 and len(name.split()) >= 2 and (" " + name + " ") in (" " + headline + " "):
        return True
    tokens = name.split()
    while tokens and tokens[-1] in {"inc", "incorporated", "corp", "corporation", "ltd", "limited", "plc", "llc", "ag", "co", "company", "sa", "nv"}:
        tokens.pop()
    short = " ".join(tokens)
    # Do not match a single abbreviated word or a bare ticker.
    return len(tokens) >= 2 and len(short) >= 10 and (" " + short + " ") in (" " + headline + " ")


def _merge_wire_news(symbol, company, alpaca, limit):
    feeds = {key: _fetch_wire_feed(key) for key in _WIRE_FEEDS}
    candidates = list(alpaca.get("items") or [])
    for result in feeds.values():
        for row in result.get("items") or []:
            if _wire_matches(row, symbol, company):
                item = {key: value for key, value in row.items() if key != "_match_text"}
                item["symbols"] = [symbol]
                candidates.append(item)
    items, seen_titles, seen_urls = [], set(), set()
    for item in sorted(candidates, key=_wire_sort_key, reverse=True):
        title = _wire_name(item.get("headline"))
        url = str(item.get("url") or "").split("#", 1)[0].split("?", 1)[0].rstrip("/")
        if not title or title in seen_titles or (url and url in seen_urls):
            continue
        seen_titles.add(title)
        if url:
            seen_urls.add(url)
        items.append(item)
    statuses = {key: {"ok": bool(result.get("ok")), "error": result.get("error")} for key, result in feeds.items()}
    return {"items": items[:max(1, min(50, int(limit)))], "wire_sources": statuses}



# Scanner catalyst index: only local, already collected newswire articles.
_SCANNER_WIRE_TICKER = re.compile(
    r"(?:\b(?i:NASDAQ(?: +(?:CAPITAL|GLOBAL(?: +SELECT)?)(?: +MARKET)?)?|NYSE(?: +(?:AMERICAN|ARCA))?|NYSEAMERICAN|AMEX|OTCQB|OTCQX|OTC(?: +PINK)?|OTCMKTS)\s*:\s*|(?<![A-Za-z0-9])\$)"
    r"([A-Z][A-Z0-9]{0,9}(?:[.-][A-Z0-9]{1,4})?)(?=$|[^A-Za-z0-9.\-]|\.(?=$|\s))"
)


def _scanner_wire_symbols(row):
    # Explicit exchange-qualified symbols or cashtags only; never bare words.
    if row.get("provider") in _SCANNER_EXTRA_FEEDS:
        return set(_scanner_valid_symbols(row.get("symbols")))
    return set(_SCANNER_WIRE_TICKER.findall(row.get("_match_text") or row.get("headline") or ""))


def _scanner_wire_label(row):
    # Filing existence alone does not confirm an offering, dilution or material event.
    if row.get("provider") == "sec_edgar":
        form = str(row.get("form") or "")
        if form in OFFERING_FORMS or form.startswith("424B"):
            return "SEC / registration or prospectus", "review"
        return "SEC / current report", "review"
    # Headline classification is informational, not a prediction of price direction.
    text = str(row.get("headline") or "").lower()
    if re.search(r"class action|law (?:firm|offices)|securities fraud|lead plaintiff|investor (?:alert|notice|action notice)", text):
        return "Legal notice", "neutral"
    if re.search(r"reverse (?:stock |share )?split|share consolidation", text):
        return "Reverse split", "risk"
    if re.search(r"\b(?:convertible (?:senior |subordinated )?(?:notes?|debt|bonds?)|exchangeable (?:senior )?notes?)\b", text):
        return "Convertible financing", "risk"
    if re.search(r"\b(?:public|registered direct|registered|direct|equity|at.the.market|underwritten) offering\b|private placement|shelf registration|warrant exercise|equity line of credit|securities purchase agreement|stock offering|common stock offering", text):
        return "Offering / financing", "risk"
    if row.get("category") == "offering":
        return "Financing mention", "review"
    if re.search(r"\bfda\b|food and drug administration|clinical trial|clinical study|clinical results|phase [123]|phase (?:i|ii|iii)\b|topline|top-line", text):
        if re.search(r"reject|deni(?:al|es|ed)|complete response letter|clinical hold|failed|did not meet|misses? (?:the )?(?:primary )?endpoint", text):
            return "FDA / clinical setback", "risk"
        if re.search(r"(?:to report|will report|to present|will present|plans to report|upcoming|scheduled|to announce|will announce|to release|will release)", text):
            return "Clinical / FDA event upcoming", "review"
        if re.search(r"\bfda\b|food and drug administration", text):
            if re.search(r"\b(?:approval|approves|approved)\b", text) and not re.search(r"pending|seek|submission|application|potential|expects?|await|approval process|not approved|conditional|trial|study|investigational", text):
                return "FDA approval headline", "review"
            return "FDA / regulatory news", "review"
        return "Clinical / trial news", "review"
    if re.search(r"\bcontract(?:s)?\b|partnership|strategic agreement|purchase order|supply (?:framework )?agreement|framework agreement|time charter|distribution agreement|licensing agreement|commercial agreement", text):
        return "Contract / partnership", "review"
    if re.search(r"acquisition|\bmerger\b|to acquire|acquires?\b", text):
        return "Merger / acquisition", "review"
    if re.search(r"patent (?:approval|grant|issuance)|(?:granted|receives?|issued) (?:a |new |u\.s\. )?patent", text):
        return "Patent news", "review"
    if row.get("category") == "earnings" or re.search(r"financial results|quarterly results|earnings|revenue guidance", text):
        return "Earnings / results", "review"
    return "Company news", "neutral"


def get_scanner_catalysts():
    """A single market-wide 24h snapshot; no network requests or trading changes."""
    now = time.time()
    with closing(_wire_db()) as db:
        eligible_sec = {r[0] for r in db.execute("SELECT symbol FROM scanner_sec_assets")}
        states = {key: (checked, ok, error) for key, checked, ok, error in db.execute(
            "SELECT feed,checked,ok,error FROM wire_state"
        )}
        records = db.execute(
            "SELECT id,published,first_seen,payload FROM wire_articles WHERE published>=? AND published<=? ORDER BY published DESC,first_seen ASC",
            (now-86400, now+300),
        ).fetchall()
    health = {key: bool(key in states and states[key][0] is not None and states[key][1] and now-states[key][0] <= 120) for key in _scanner_provider_keys()}
    if not eligible_sec:
        health["sec_edgar"] = False
    items = {}
    articles = []
    article_keys = set()
    seen = set()
    for article_id, published, first_seen, payload in records:
        if article_id in seen:
            continue
        seen.add(article_id)
        row = json.loads(payload)
        label, tone = _scanner_wire_label(row)
        symbols = _scanner_wire_symbols(row)
        is_sec = row.get("provider") == "sec_edgar"
        if is_sec:
            symbols = symbols & eligible_sec
        # One filing in the news list, all eligible share classes in ticker badges.
        for symbol in sorted(symbols, key=lambda v: (len(v),v)):
            current = items.get(symbol)
            item = {"headline": row.get("headline"), "source": row.get("source"),
                    "url": row.get("url"), "created_at": row.get("created_at"),
                    "detected_at": datetime.fromtimestamp(first_seen, timezone.utc).isoformat(),
                    "label": label, "tone": tone, "provider": row.get("provider") or "public_wire"}
            article_key = ("SEC", article_id) if is_sec else (symbol, _wire_name(item["headline"]))
            if article_key not in article_keys:
                article_keys.add(article_key)
                articles.append(dict(item, symbol=symbol, id=article_id, **({"related_symbols":sorted(symbols)} if is_sec else {})))
            if current is None:
                items[symbol] = item
            elif tone == "risk" and current["tone"] != "risk" and "recent_risk" not in current:
                # Keep the newest headline; surface a separate older risk warning.
                current["recent_risk"] = item
    return {"as_of": datetime.fromtimestamp(now, timezone.utc).isoformat(),
            "window_hours": 24, "scope": "public_wires_alpaca_sec", "feeds": health, "items": items, "articles": articles}


# V8: read-only market snapshots, independent of news collection and trading.
_scanner_market_lock = threading.Lock()


def _scanner_market_row(raw):
    if not isinstance(raw, dict):
        return None
    trade = raw.get("latestTrade") or {}
    day = raw.get("dailyBar") or {}
    if not isinstance(trade, dict) or not isinstance(day, dict):
        return None
    try:
        price = float(trade.get("p"))
        if not 0 < price < float("inf"):
            price = None
    except (ValueError, TypeError, OverflowError):
        price = None
    try:
        volume = float(day.get("v"))
        if not 0 <= volume < float("inf"):
            volume = None
    except (ValueError, TypeError, OverflowError):
        volume = None
    trade_at = _wire_time(trade.get("t"))
    day_at = _wire_time(day.get("t"))
    return {"price": price if trade_at else None,
            "volume": volume if day_at else None,
            "price_time": trade_at.isoformat() if trade_at else None,
            "volume_time": day_at.isoformat() if day_at else None}


def get_scanner_market():
    # One bounded, cached batch request sequence for current news tickers only.
    # This endpoint is separate from the news snapshot, so failures cannot hide news.
    with _scanner_market_lock:
        hit = _cache.get("scanner:market:v8")
        if hit is not None:
            return hit
        news = get_scanner_catalysts()
        symbols = list(dict.fromkeys(s for r in news.get("articles", [])
                       for s in _scanner_valid_symbols([r.get("symbol")])))
        capped = len(symbols) > 1000
        symbols = symbols[:1000]
        key = os.getenv("APCA_API_KEY_ID_LIVE", "").strip()
        secret = os.getenv("APCA_API_SECRET_KEY_LIVE", "").strip()
        if not key or not secret:
            key, secret = _alpaca_credentials()
        rows, errors = {}, []
        feed = "sip"
        if not key or not secret:
            errors.append("Market data credentials unavailable")
        else:
            headers = {"APCA-API-KEY-ID": key, "APCA-API-SECRET-KEY": secret, "Accept": "application/json"}
            for i in range(0, len(symbols), 200):
                chunk = symbols[i:i+200]
                try:
                    response = requests.get(f"{ALPACA_DATA_BASE_URL}/v2/stocks/snapshots",
                        params={"symbols": ",".join(chunk), "feed": feed}, headers=headers, timeout=(3, 6))
                    response.raise_for_status()
                    payload = response.json()
                    if not isinstance(payload, dict):
                        raise ValueError("Invalid market snapshot")
                    for symbol in chunk:
                        item = _scanner_market_row(payload.get(symbol))
                        if item is not None:
                            rows[symbol] = item
                except Exception as exc:
                    errors.append(_scanner_provider_error(exc))
                    # Stop on entitlement errors, outages or rate limiting; do not hammer the provider.
                    break
        result = {"as_of": datetime.now(timezone.utc).isoformat(), "feed": feed,
                  "items": rows, "requested": len(symbols), "partial": capped or bool(errors) or len(rows)<len(symbols),
                  "error": "; ".join(errors) if errors else None}
        return _cache.put("scanner:market:v8", result, 90 if errors else 45)


def get_symbol_intelligence(symbol: str, news_limit: int = 20, filings_limit: int = 12) -> Dict[str, Any]:
    normalized = _normalize_symbol(symbol)
    alpaca_news = _fetch_alpaca_news(normalized, limit=news_limit)
    halts_feed = _fetch_nasdaq_halts()
    earnings_feed = _fetch_nasdaq_earnings_today()
    filings = _fetch_sec_filings(normalized, limit=filings_limit)
    news = _merge_wire_news(normalized, filings.get("company"), alpaca_news, news_limit)

    halts = [
        row for row in halts_feed.get("items", [])
        if str(row.get("symbol") or "").strip().upper() == normalized
    ]
    active_halt = None
    if halts:
        # Current RSS is already limited to current halts. If a resume trade time
        # appears, retain the row for context but do not mark it actively halted.
        unresolved = [row for row in halts if not row.get("resumption_trade_time")]
        active_halt = unresolved[0] if unresolved else None

    earnings_today = next(
        (row for row in earnings_feed.get("items", []) if str(row.get("symbol") or "").upper() == normalized),
        None,
    )
    earnings_news = [item for item in news.get("items", []) if item.get("category") == "earnings"]
    offering_news = [item for item in news.get("items", []) if item.get("category") == "offering"]
    offering_filings = [item for item in filings.get("items", []) if item.get("category") == "offering"]
    earnings_filings = [item for item in filings.get("items", []) if item.get("category") == "earnings"]

    alerts: List[Dict[str, Any]] = []
    if active_halt:
        alerts.append(
            {
                "type": "halt",
                "severity": "critical",
                "title": f"HALTED - {active_halt.get('reason_code') or 'Trading Halt'}",
                "detail": active_halt.get("reason"),
            }
        )
    if offering_news or offering_filings:
        alerts.append(
            {
                "type": "offering",
                "severity": "critical",
                "title": "Offering / dilution signal detected",
                "detail": "Review the latest headline or SEC filing before entering.",
            }
        )
    if earnings_today:
        alerts.append(
            {
                "type": "earnings_today",
                "severity": "high",
                "title": "EARNINGS TODAY",
                "detail": str(earnings_today.get("time") or "Time not supplied"),
            }
        )
    elif earnings_news:
        alerts.append(
            {
                "type": "earnings",
                "severity": "high",
                "title": "Earnings-related news detected",
                "detail": earnings_news[0].get("headline"),
            }
        )

    return {
        "symbol": normalized,
        "as_of": datetime.now(timezone.utc).isoformat(),
        "active_halt": active_halt,
        "halt_status": "unknown" if not halts_feed.get("ok") else "halted" if active_halt else "no_active_halt_in_feed",
        "halts": halts,
        "alerts": alerts,
        "news": news.get("items", []),
        "filings": filings.get("items", []),
        "earnings": {
            "today": earnings_today,
            "calendar_date": earnings_feed.get("date"),
            "latest_news": earnings_news[0] if earnings_news else None,
            "latest_periodic_filing": earnings_filings[0] if earnings_filings else None,
        },
        "sources": {
            "alpaca_news": {"ok": bool(alpaca_news.get("ok")), "error": alpaca_news.get("error")},
            **news["wire_sources"],
            "nasdaq_halts": {"ok": bool(halts_feed.get("ok")), "error": halts_feed.get("error")},
            "nasdaq_earnings": {"ok": bool(earnings_feed.get("ok")), "error": earnings_feed.get("error")},
            "sec_filings": {"ok": bool(filings.get("ok")), "error": filings.get("error")},
        },
        "cache_policy": {
            "news_seconds": int(NEWS_TTL_SECONDS),
            "halts_seconds": int(HALTS_TTL_SECONDS),
            "earnings_seconds": int(EARNINGS_TTL_SECONDS),
            "filings_seconds": int(FILINGS_TTL_SECONDS),
        },
    }
