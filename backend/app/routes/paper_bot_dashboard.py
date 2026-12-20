"""Read-only CSMA paper bot monitoring. No order or control endpoints."""
from __future__ import annotations

import hmac
import json
import math
import sqlite3
import subprocess
import threading
import time
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Header, HTTPException, Response

router = APIRouter(prefix='/paper-bot', tags=['paper-bot'])
STATE = Path('/var/lib/adaline-csma-paper')
ACTIVE = {'ENTRY', 'OPEN', 'EXIT', 'CONFLICT'}
_log_lock = threading.Lock()
_log_cache = (0.0, {})


def num(value):
    try:
        n = float(value)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError, OverflowError):
        return None


def text(value):
    return str(value or '')[:160]


def safe_row(row):
    signal = row.get('signal') or {}
    if not isinstance(signal, dict):
        signal = {}
    entry = row.get('entry') or {}
    if not isinstance(entry, dict):
        entry = {}
    levels = row.get('levels') or []
    zone = signal.get('zone') or []
    bought, sold, proceeds = (num(row.get(k)) for k in ('bought', 'sold', 'sale_value'))
    return dict(symbol=text(row.get('symbol')), day=text(row.get('day')), state=text(row.get('state')),
                reason=text(row.get('reason') or row.get('exit_reason')), target_source=text(row.get('target_source')),
                signal_time=num(signal.get('decision')), signal_price=num(signal.get('price')),
                gain=num(signal.get('gain')), zone=[num(v) for v in zone[:2]] if isinstance(zone, list) else [],
                csma=[num(v) for v in levels[:2]] if isinstance(levels, list) else [],
                quantity=bought, requested_qty=num(entry.get('qty')), remaining=max(0, bought-(sold or 0)) if bought is not None else None,
                entry=num(row.get('entry_fill')), entry_limit=num(entry.get('limit_price')),
                entry_time=num(row.get('entry_time')), stop=num(row.get('stop')), target=num(row.get('target')),
                exit=proceeds/sold if proceeds is not None and sold and sold>0 else None,
                pnl=num(row.get('pnl')) if row.get('state')=='CLOSED' else None)


def database_snapshot(path):
    if not path.is_file():
        raise OSError('database unavailable')
    with sqlite3.connect(path.as_uri()+'?mode=ro', uri=True, timeout=2) as db:
        db.execute('PRAGMA query_only=ON')
        rows = db.execute('SELECT symbol,day,state,data FROM trades ORDER BY day DESC, symbol').fetchall()
    active, closed, skipped, pnls = [], [], [], []
    reasons = {}
    invalid = 0
    for symbol, day, state, raw in rows:
        try:
            r = json.loads(raw)
            if not isinstance(r, dict):
                raise ValueError('invalid row')
            r.update(symbol=symbol, day=day, state=state)
            row = safe_row(r)
        except (ValueError, TypeError, AttributeError):
            invalid += 1
            continue
        if state in ACTIVE:
            active.append(row)
        elif state == 'CLOSED':
            closed.append(row)
            if row['pnl'] is not None:
                pnls.append(row['pnl'])
        elif state == 'SKIP':
            skipped.append(row)
            reason = row['reason'] or 'UNKNOWN'
            reasons[reason] = reasons.get(reason, 0)+1
    order = lambda r: r.get('signal_time') or r.get('entry_time') or 0
    closed.sort(key=order, reverse=True)
    skipped.sort(key=order, reverse=True)
    wins = sum(p>0 for p in pnls)
    loss = -sum(p for p in pnls if p<0)
    profit = sum(p for p in pnls if p>0)
    return dict(active=active, closed=closed[:100], skipped=skipped[:100], reasons=reasons,
                stats=dict(completed=len(closed), priced=len(pnls), skipped=len(skipped), wins=wins,
                           losses=sum(p<0 for p in pnls), breakeven=sum(p==0 for p in pnls),
                           pnl=sum(pnls), win_rate=100*wins/len(pnls) if pnls else None,
                           profit_factor=profit/loss if loss>0 else None, gross_profit=profit, gross_loss=loss,
                           invalid_rows=invalid))


def parse_journal(raw):
    heartbeat = scan = universe = None
    errors = []
    for line in raw.splitlines():
        try:
            event = json.loads(line)
            if not isinstance(event, dict):
                continue
        except ValueError:
            continue
        kind = event.get('event')
        at = text(event.get('time'))
        if kind == 'HEARTBEAT':
            heartbeat = dict(time=at, active=num(event.get('active')), paused=event.get('paused') is True, emergency=event.get('emergency') is True)
        elif kind == 'SCAN_CYCLE':
            scan = dict(time=at, **{k:num(event.get(k)) for k in ('covered','universe','prior_known','candidates','seconds')})
        elif kind == 'UNIVERSE':
            universe = dict(time=at, symbols=num(event.get('symbols')), day=text(event.get('day')))
        elif isinstance(kind, str) and (kind.endswith('_ERROR') or kind=='CONFLICT' or kind=='AMBIGUOUS_ENTRY_REQUIRES_RECONCILIATION'):
            errors.append(dict(time=at, event=kind[:80], symbol=text(event.get('symbol')), error=text(event.get('error') or event.get('reason'))))
    return dict(heartbeat=heartbeat, scan=scan, universe=universe, errors=errors[-20:][::-1])


def service_snapshot():
    global _log_cache
    with _log_lock:
        if time.monotonic()-_log_cache[0]<10 and _log_cache[1]:
            return _log_cache[1]
        result = dict(service='unknown', heartbeat=None, scan=None, universe=None, errors=[], journal_available=False)
        try:
            svc = subprocess.run(['systemctl','is-active','adaline-csma-paper.service'], capture_output=True, text=True, timeout=3)
            result['service'] = text(svc.stdout.strip()) or 'unknown'
        except (OSError, subprocess.SubprocessError):
            pass
        try:
            logs = subprocess.run(['journalctl','-u','adaline-csma-paper.service','-n','2000','-o','cat','--no-pager'], capture_output=True, text=True, timeout=5, check=True)
            result.update(parse_journal(logs.stdout), journal_available=True)
        except (OSError, subprocess.SubprocessError):
            pass
        _log_cache = (time.monotonic(), result)
        return result


@router.get('/status')
def paper_bot_status(response: Response, x_paper_bot_key: Optional[str] = Header(default=None)):
    response.headers['Cache-Control'] = 'no-store'
    try:
        key = (STATE/'dashboard.key').read_text(encoding='ascii').strip()
    except OSError:
        raise HTTPException(503, 'Paper dashboard access not configured', headers={'Cache-Control':'no-store'})
    if not x_paper_bot_key or len(key)<32 or not hmac.compare_digest(x_paper_bot_key.encode('utf-8'), key.encode('ascii')):
        raise HTTPException(401, 'Paper dashboard access key required', headers={'Cache-Control':'no-store'})
    try:
        data = database_snapshot(STATE/'trades.sqlite3')
    except (OSError, sqlite3.Error):
        raise HTTPException(503, 'Paper database unavailable', headers={'Cache-Control':'no-store'})
    return dict(mode='paper', now=time.time(), paused=(STATE/'pause').exists(), emergency=(STATE/'flatten').exists(), **data, **service_snapshot())
