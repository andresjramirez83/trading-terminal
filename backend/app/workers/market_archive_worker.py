"""Read-only SIP candle archive for detected 50% runners; no order operations."""
from __future__ import annotations
import asyncio
import gzip
import json
import math
import os
import re
import shutil
import sys
import tempfile
import time as clock
from datetime import date, datetime, timedelta, time, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ET = ZoneInfo('America/New_York')
UTC = timezone.utc
ROOT = Path('/var/lib/adaline-market-research')
EXCHANGES = {'AMEX','ARCA','BATS','NASDAQ','NYSE','NYSEARCA','TXSE'}
INTERVAL = 300
MIN_FREE = 2 * 1024**3


def log(event, **kw):
    print(json.dumps(dict(event=event, time=datetime.now(UTC).isoformat(), **kw), allow_nan=False), flush=True)


def at(day, hour=0, minute=0):
    return datetime.combine(day, time(hour,minute), ET)


def seconds(value):
    if isinstance(value, str) and not value.replace('.', '', 1).isdigit():
        return int(datetime.fromisoformat(value.replace('Z','+00:00')).timestamp())
    n=int(float(value)); return n//1000 if n>=10_000_000_000 else n


def normalize(rows, start, stop, duration):
    result={}
    for r in rows or []:
        try:
            t=seconds(r.get('time',r.get('t')))
            o,h,l,c,v=[float(r.get(k,r.get(k[0],0))) for k in ('open','high','low','close','volume')]
            if not (start<=t and t+duration<=stop and all(map(math.isfinite,(o,h,l,c,v))) and 0<l<=min(o,c)<=max(o,c)<=h and v>=0):continue
            if not time(4)<=datetime.fromtimestamp(t,ET).time()<time(20):continue
            b=dict(time=t,open=o,high=h,low=l,close=c,volume=v)
            for key,aliases in [('vwap',('vwap','vw')),('trade_count',('trade_count','n'))]:
                val=next((r[k] for k in aliases if r.get(k) is not None),None)
                if val is not None:
                    try:
                        val=float(val)
                        if math.isfinite(val) and val>=0:b[key]=val
                    except (TypeError,ValueError):pass
            result[t]=b
        except (ValueError,TypeError,OverflowError):continue
    return result


def atomic_json(path, obj, compressed=False):
    path.parent.mkdir(parents=True,exist_ok=True)
    fd,tmp=tempfile.mkstemp(prefix='.write-',dir=path.parent)
    try:
        with os.fdopen(fd,'wb') as raw:
            if compressed:
                with gzip.GzipFile(fileobj=raw,mode='wb',mtime=0) as f:f.write(json.dumps(obj,separators=(',',':'),allow_nan=False).encode())
            else:raw.write(json.dumps(obj,separators=(',',':'),allow_nan=False).encode())
            raw.flush();os.fsync(raw.fileno())
        os.replace(tmp,path)
    finally:
        if os.path.exists(tmp):os.unlink(tmp)


def read(path):
    if not path.exists():return None
    if path.suffix=='.gz':
        with gzip.open(path,'rt') as f:return json.load(f)
    return json.loads(path.read_text())


def folder(root,day):return root/'charts'/str(day)


def prior_close(rows, prior_day, prior_end):
    p=[b for t,b in sorted(rows.items()) if at(prior_day,9,30).timestamp()<=t<prior_end]
    return p[-1]['close'] if p else None


def archive_record(symbol, day, prior_day, prior_end, bars, cutoff, old=None, levels=None):
    start=int(at(day,4).timestamp()); end=int(at(day,20).timestamp())
    prior=prior_close(bars,prior_day,prior_end)
    session=[b for t,b in sorted(bars.items()) if start<=t<end]
    peak=max((b['high'] for b in session),default=0)
    first=next((b for b in session if prior and b['high']>=prior*1.5-1e-9),None)
    return dict(schema_version=1,symbol=symbol,session_date=str(day),timezone='America/New_York',feed='sip',adjustment='raw',timeframe='1Min',timestamp_unit='unix_seconds',session='04:00-20:00 ET',context_start=str(day-timedelta(days=7)),prior_session=str(prior_day),prior_close=prior,running_high=peak or None,running_gain_pct=100*(peak/prior-1) if prior and peak else None,qualified_50pct=first is not None,first_threshold_candle=first['time'] if first else None,first_threshold_close=first['close'] if first else None,csma50=levels[0] if levels else None,csma200=levels[1] if levels else None,csma_at_threshold=(min(levels)*.9<=first['close']<=max(levels)*1.1) if levels and first else None,first_collected_at=(old or {}).get('first_collected_at') or datetime.now(UTC).isoformat(),last_collected_at=datetime.now(UTC).isoformat(),requested_through=cutoff,session_window_complete=cutoff>=end,split_audit='not performed; raw split-sensitive research data',data_note='Historical SIP bars collected via API, may be revised. Missing minutes are not fabricated. Session window complete means requested, not guaranteed complete.',bars=[b for _,b in sorted(bars.items())])


async def calendar(day):
    # Only GET on the fixed paper calendar path. No order API client or operations.
    import httpx
    key=os.getenv('APCA_API_KEY_ID_PAPER','').strip();secret=os.getenv('APCA_API_SECRET_KEY_PAPER','').strip()
    if not key or not secret:raise RuntimeError('Paper calendar credentials unavailable')
    async with httpx.AsyncClient(timeout=15,follow_redirects=False,trust_env=False) as c:
        r=await c.get('https://paper-api.alpaca.markets/v2/calendar',headers={'APCA-API-KEY-ID':key,'APCA-API-SECRET-KEY':secret},params={'start':str(day-timedelta(days=21)),'end':str(day)})
        r.raise_for_status();rows=r.json()
    if not isinstance(rows,list) or not rows:raise RuntimeError('Calendar empty or invalid')
    return {date.fromisoformat(x['date']):x for x in rows}


class Collector:
    def __init__(self,market,root=ROOT):self.market=market;self.root=root;self.cal=None;self.calday=None
    async def bulk(self,ss,tf,start,end):
        if end<=start:return {}
        try:
            result=await self.market.get_bulk_bars(ss,timeframe=tf,start=datetime.fromtimestamp(start,ET),end=datetime.fromtimestamp(end,ET),feed='sip',adjustment='raw',chunk_size=250,concurrency=1)
            await asyncio.sleep(.35)
            return result
        except Exception as exc:
            if '400' in str(exc) or 'invalid symbol' in str(exc).lower():
                if len(ss)>1:
                    i=len(ss)//2;return {**await self.bulk(ss[:i],tf,start,end),**await self.bulk(ss[i:],tf,start,end)}
                log('INVALID_SYMBOL',symbol=ss[0]);return {}
            raise
    async def initialize(self,day,prior,prior_end):
        path=folder(self.root,day)/'collection.json';state=read(path)
        if state:return state
        rows=await self.market.get_ticker_universe(limit=20000)
        symbols=sorted({str(x['symbol']) for x in rows if x.get('tradable') is not False and x.get('exchange') in EXCHANGES and re.fullmatch(r'[A-Z][A-Z0-9.\-]{0,14}',str(x.get('symbol','')))})
        if not symbols:raise RuntimeError('No eligible symbols')
        state=dict(schema_version=1,day=str(day),prior=str(prior),prior_end=prior_end,groups=[symbols[i:i+250] for i in range(0,len(symbols),250)],priors={},highs={},cursor={},candidates=[],finalized=False)
        atomic_json(path,state);log('UNIVERSE',day=str(day),symbols=len(symbols));return state
    async def save_symbol(self,s,day,prior,prior_end,cutoff,final):
        from app.services.csma_alert_gate import levels_for
        path=folder(self.root,day)/(s+'.json.gz');old=read(path)
        ctx=int(at(day-timedelta(days=7),4).timestamp())
        # Refetch complete current session on final pass to capture provider corrections.
        start=ctx if old is None else int(at(day,4).timestamp()) if final else max(ctx,int(old['requested_through'])-180)
        data=await self.bulk([s],'1Min',start,cutoff)
        incoming=normalize(data.get(s,[]),start,cutoff,60)
        if not incoming and (old is None or final):raise RuntimeError('Candidate has no 1-minute bars for requested archive window')
        bars={int(b['time']):b for b in (old or {}).get('bars',[])};bars.update(incoming)
        levels=None
        if old and old.get('csma50') and old.get('csma200'):levels=(old['csma50'],old['csma200'])
        if levels is None:
            try:levels=await levels_for(self.market,s,at(day,12))
            except Exception:pass
        rec=archive_record(s,day,prior,prior_end,bars,cutoff,old,levels)
        atomic_json(path,rec,True)
        return rec['qualified_50pct']
    async def cycle(self,day,cal):
        if shutil.disk_usage(self.root).free<MIN_FREE:raise RuntimeError('Archive paused: less than 2 GiB free disk')
        prev=[d for d in cal if d<day]
        if not prev:raise RuntimeError('Prior calendar missing')
        prior=max(prev);h,m=map(int,cal[prior]['close'].split(':')[:2]);prior_end=int(at(prior,h,m).timestamp())
        state=await self.initialize(day,prior,prior_end)
        if state['finalized']:return
        path=folder(self.root,day)/'collection.json';start=int(at(day,4).timestamp());end=int(at(day,20).timestamp())
        cutoff=min(end,int((clock.time()-30)//300*300))
        if cutoff<=start:return
        final=cutoff==end
        candidates=set(state['candidates']); covered=0
        for i,group in enumerate(state['groups']):
            key=str(i)
            if key not in state['cursor']:
                raw=await self.bulk(group,'5Min',int(at(prior,9,30).timestamp()),prior_end)
                for s,rows in raw.items():
                    p=prior_close(normalize(rows,int(at(prior,9,30).timestamp()),prior_end,300),prior,prior_end)
                    if p:state['priors'][s]=p
                state['cursor'][key]=start
            cursor=int(state['cursor'][key])
            if cutoff>cursor:
                raw=await self.bulk(group,'5Min',max(start,cursor-300),cutoff)
                for s,rows in raw.items():
                    peak=max((b['high'] for b in normalize(rows,start,cutoff,300).values()),default=0)
                    state['highs'][s]=max(state['highs'].get(s,0),peak)
                    p=state['priors'].get(s,0)
                    if p and state['highs'][s]>=1.5*p-1e-9:candidates.add(s)
                state['cursor'][key]=cutoff
            covered+=len(group);state['candidates']=sorted(candidates);atomic_json(path,state)
        if not state['priors']:raise RuntimeError('No prior-session prices returned; refusing to mark coverage complete')
        failures=0;verified=0
        for s in sorted(candidates):
            try:verified+=int(await self.save_symbol(s,day,prior,prior_end,cutoff,final))
            except Exception as exc:failures+=1;log('ARCHIVE_ERROR',symbol=s,day=str(day),error=type(exc).__name__,detail=str(exc)[:160])
        state['finalized']=final and failures==0
        state['last_cycle']=datetime.now(UTC).isoformat();state['verified_50pct']=verified;state['archive_errors']=failures
        atomic_json(path,state)
        log('ARCHIVE_CYCLE',day=str(day),covered=covered,prior_known=len(state['priors']),candidates=len(candidates),verified=verified,errors=failures,finalized=state['finalized'],folder=str(folder(self.root,day)))
    async def run(self):
        while True:
            try:
                now=datetime.now(ET);day=now.date()
                if self.calday!=day:self.cal=await calendar(day);self.calday=day
                # Only today's trading session plus a previously started unfinished session.
                pending=[]
                for p in (self.root/'charts').glob('*/collection.json'):
                    try:
                        d=date.fromisoformat(p.parent.name);st=read(p)
                        if d<day and d in self.cal and not st['finalized']:pending.append(d)
                    except (ValueError,KeyError):continue
                if pending:await self.cycle(min(pending),self.cal)
                if day in self.cal and now.time()>=time(4,5):
                    st=read(folder(self.root,day)/'collection.json')
                    if now.time()<time(20) or (st and not st['finalized']) or now.time()<time(20,30):await self.cycle(day,self.cal)
                log('HEARTBEAT',folder=str(self.root),market_day=day in self.cal)
            except Exception as exc:log('COLLECTOR_ERROR',error=type(exc).__name__,detail=str(exc)[:180])
            await asyncio.sleep(INTERVAL)


def selftest():
    d=date(2026,1,5);p=date(2026,1,2);end=int(at(p,16).timestamp());start=int(at(d,4).timestamp())
    raw=[dict(time=(end-60)*1000,open=1,high=1,low=1,close=1,volume=10),dict(time=start,open=1.4,high=1.6,low=1.3,close=1.55,volume=20),dict(time=start+60,open=1.55,high=1.7,low=1.5,close=1.6,volume=30)]
    bars=normalize(raw,end-60,start+60,60);assert len(bars)==2
    r=archive_record('TEST',d,p,end,bars,start+60,levels=(1,2));assert r['qualified_50pct'] and r['first_threshold_candle']==start and r['csma_at_threshold']
    assert abs(r['running_gain_pct']-60)<1e-7 and not r['session_window_complete']
    with tempfile.TemporaryDirectory() as tmp:
        f=Path(tmp)/'TEST.json.gz';atomic_json(f,r,True);assert read(f)==r
    print('ARCHIVE SELFTEST OK (no market requests or orders)',flush=True)


async def main():
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parents[2]/'.env',override=True)
    from app.services.alpaca_market_service import AlpacaMarketService
    market=AlpacaMarketService()
    if market.feed!='sip':raise RuntimeError('SIP feed required')
    ROOT.mkdir(mode=0o700,parents=True,exist_ok=True);os.chmod(ROOT,0o700)
    if '--preflight' in sys.argv:
        cal=await calendar(datetime.now(ET).date());p=max(x for x in cal if x<datetime.now(ET).date())
        rows=await Collector(market).bulk(['AAPL'],'1Min',int(at(p,9,30).timestamp()),int(at(p,9,35).timestamp()))
        if not normalize(rows.get('AAPL',[]),int(at(p,9,30).timestamp()),int(at(p,9,35).timestamp()),60):raise RuntimeError('Raw SIP preflight returned no bars')
        if shutil.disk_usage(ROOT).free<MIN_FREE:raise RuntimeError('Insufficient archive disk space')
        log('ARCHIVE_PREFLIGHT_OK',folder=str(ROOT),free_gib=round(shutil.disk_usage(ROOT).free/1024**3,2));return
    import fcntl
    with open(ROOT/'collector.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        await Collector(market).run()


if __name__=='__main__':
    if '--selftest' in sys.argv:selftest()
    else:asyncio.run(main())
