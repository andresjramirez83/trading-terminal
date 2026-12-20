"""Authenticated, read-only market research archive browser."""
import gzip
import hmac
import json
import re
from pathlib import Path
from typing import Optional
from fastapi import APIRouter, Header, HTTPException, Response, Query

router = APIRouter(prefix='/market-research', tags=['market-research'])
ROOT = Path('/var/lib/adaline-market-research')
KEY = Path('/var/lib/adaline-csma-paper/dashboard.key')
DAY = re.compile(r'\d{4}-\d{2}-\d{2}')
SYMBOL = re.compile(r'[A-Z][A-Z0-9.\-]{0,14}')

def authorize(response, supplied):
    response.headers['Cache-Control'] = 'no-store'
    try:
        key = KEY.read_text(encoding='ascii').strip()
    except OSError:
        raise HTTPException(503, 'Research access not configured', headers={'Cache-Control':'no-store'})
    if not supplied or len(key) < 32 or not hmac.compare_digest(supplied.encode('utf-8'), key.encode('ascii')):
        raise HTTPException(401, 'Dashboard access key required', headers={'Cache-Control':'no-store'})

def read_json(path, limit=32*1024*1024):
    try:
        with (gzip.open(path, 'rb') if path.suffix == '.gz' else path.open('rb')) as stream:
            raw = stream.read(limit+1)
        if len(raw)>limit: raise ValueError('size limit')
        data = json.loads(raw)
        if not isinstance(data, dict): raise ValueError('invalid object')
        return data
    except FileNotFoundError:
        raise HTTPException(404, 'Research data not available yet')
    except (OSError, ValueError, EOFError):
        raise HTTPException(503, 'Research file unavailable or invalid')

def days():
    return sorted((p.name for p in (ROOT/'charts').glob('*') if p.is_dir() and DAY.fullmatch(p.name)), reverse=True)

def report(day=None):
    if day is not None and not DAY.fullmatch(day): raise HTTPException(400, 'Invalid date')
    p = ROOT/'analysis-v2'/('report.json' if day is None else 'daily/'+day+'.json')
    if not p.exists():
        return dict(version=2, generated_at=None, symbol_sessions=0, events=0, notes=['No report available for this selection yet.'], rows=[])
    return read_json(p)

@router.get('/report')
def research_report(response: Response, day: Optional[str]=None, x_paper_bot_key: Optional[str]=Header(default=None)):
    authorize(response, x_paper_bot_key)
    dates=days()
    return dict(report=report(day), archive_days=dates, daily_report_days=sorted((p.stem for p in (ROOT/'analysis-v2'/'daily').glob('*.json') if DAY.fullmatch(p.stem)),reverse=True))

@router.get('/library')
def library(response: Response, day: str, x_paper_bot_key: Optional[str]=Header(default=None)):
    authorize(response, x_paper_bot_key)
    if not DAY.fullmatch(day): raise HTTPException(400,'Invalid date')
    items=[]
    for p in sorted((ROOT/'charts'/day).glob('*.json.gz')):
        symbol=p.name[:-8]
        if SYMBOL.fullmatch(symbol):
            items.append(dict(symbol=symbol, analyzed=(ROOT/'analysis-v2'/'events'/day/p.name).is_file(), bytes=p.stat().st_size))
    return dict(day=day,items=items)

@router.get('/chart')
def chart(response: Response, day: str, symbol: str, x_paper_bot_key: Optional[str]=Header(default=None)):
    authorize(response,x_paper_bot_key)
    if not DAY.fullmatch(day) or not SYMBOL.fullmatch(symbol): raise HTTPException(400,'Invalid chart selection')
    name=symbol+'.json.gz'
    source=ROOT/'charts'/day/name
    data=read_json(source)
    if data.get('symbol')!=symbol or data.get('session_date')!=day: raise HTTPException(503,'Archive identity mismatch')
    ep=ROOT/'analysis-v2'/'events'/day/name
    events=[];current=False
    if ep.is_file():
        labels=read_json(ep);s=source.stat()
        current=labels.get('source_mtime_ns')==s.st_mtime_ns and labels.get('source_size')==s.st_size
        if current: events=labels.get('events',[])
    return dict(archive=data, events=events, analysis_current=current)

@router.get('/training')
def training(response: Response, x_paper_bot_key: Optional[str]=Header(default=None)):
    authorize(response,x_paper_bot_key)
    from fastapi.responses import FileResponse
    path=ROOT/'analysis-v2'/'training'/'dataset.json.gz'
    if not path.is_file():raise HTTPException(404,'Training data not available yet')
    return FileResponse(path,media_type='application/gzip',filename='adaline-research-v2-dataset.json.gz',headers={'Cache-Control':'no-store'})
