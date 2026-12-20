"""Independent CSMA Demand 100 paper worker. Never submits to live endpoints."""
from __future__ import annotations
import asyncio
import hashlib
import inspect
import json
import math
import os
import re
import sqlite3
import sys
import time as clock
from datetime import datetime, timedelta, time, timezone
from decimal import Decimal, ROUND_DOWN, ROUND_UP
from pathlib import Path
from zoneinfo import ZoneInfo

ET = ZoneInfo('America/New_York')
UTC = timezone.utc
PAPER = 'https://paper-api.alpaca.markets'
STATE = Path('/var/lib/adaline-csma-paper')
ENGINE_HASH = 'ee9a2d7e4d9bc9b07079cc7baab7348515c27a3a2010bc515ec5d721bca37854'
CAP = 2500.0
RISK = 100.0
COST = .0025
TERMINAL = {'filled','canceled','expired','rejected','replaced'}
EPS=1e-9


def log(event, **data):
    print(json.dumps({'event':event,'time':datetime.now(UTC).isoformat(),**data}, default=str), flush=True)

def stamp(d,h,m=0): return datetime.combine(d,time(h,m),ET)
def ts(v):
    if isinstance(v,str) and not v.replace('.','',1).isdigit():
        return int(datetime.fromisoformat(v.replace('Z','+00:00')).timestamp())
    n=int(float(v)); return n//1000 if n>=10_000_000_000 else n

def number(v):
    try:
        f=float(v);return f if math.isfinite(f) else 0.0
    except (TypeError,ValueError):return 0.0

def normalize(rows):
    out={}
    for r in rows or []:
        try:
            t=ts(r.get('time',r.get('t')))
            o,h,l,c,v=(float(r.get(k,r.get(k[0],0))) for k in ('open','high','low','close','volume'))
            if t>0 and all(map(math.isfinite,(o,h,l,c,v))) and 0<l<=min(o,c)<=max(o,c)<=h and v>=0:
                out[t]=dict(time=t,open=o,high=h,low=l,close=c,volume=v)
        except (TypeError,ValueError,OverflowError):continue
    return out

def aggregate5(one):
    out={}
    for t,b in sorted(one.items()):
        if not time(4)<=datetime.fromtimestamp(t,ET).time()<time(20):continue
        k=t-t%300
        if k not in out:out[k]=dict(b,time=k)
        else:
            a=out[k];a['high']=max(a['high'],b['high']);a['low']=min(a['low'],b['low']);a['close']=b['close'];a['volume']+=b['volume']
    return list(out.values())

def ratio_bad(a,b,limit=1.25):return a>0 and b>0 and max(a/b,b/a)>limit+EPS

def first_signal(one,d,prior,cutoff,engine):
    # Same ordering as replay6: first fresh touch after running +50%; apply +100% AFTER selection.
    start=int(stamp(d,4).timestamp());end=int(stamp(d,20).timestamp())
    one={t:b for t,b in one.items() if t+60<=cutoff and time(4)<=datetime.fromtimestamp(t,ET).time()<time(20)}
    five=aggregate5(one); session=[b for t,b in sorted(one.items()) if start<=t<end]
    if not session:return None
    touched=set();zones=[];i=0;prev=prior;high=0;first_gap=None
    while i<len(five) and five[i]['time']+300<=start:i+=1
    if i:zones=engine(five[max(0,i-650):i],max_bars=650)
    times=sorted(set([b['time']+60 for b in session]+[b['time']+300 for b in five[i:] if start<b['time']+300<=min(end,cutoff)]))
    for decision in times:
        minute=one.get(decision-60)
        if minute and start<=minute['time']<end:
            high=max(high,minute['high'])
            if first_gap is None and high>=prior*1.5-EPS:first_gap=decision
            contacts=[z for z in zones if minute['low']<=z['top'] and minute['high']>=z['bottom']]
            fresh=[z for z in contacts if z.get('touch_count',0)==0 and z['id'] not in touched and max(prev,minute['open'])>z['top']]
            touched.update(z['id'] for z in contacts)
            if fresh and first_gap is not None:
                z=max(fresh,key=lambda a:(a['top'],a['confirmation_time']));p=minute['close'];origin=ts(z['origin_time'])
                pmend=int(stamp(d,9,30).timestamp());pm=max((b['high'] for b in session if b['time']<min(pmend,decision)),default=0)
                flags=[];last=None
                for t,b in sorted(one.items()):
                    if t+60>decision:break
                    if t+60>=origin:
                        if last and t-last['time']==60 and ratio_bad(b['open'],last['close'],2):flags.append('ADJACENT_2X')
                        if ratio_bad(b['high'],b['low'],3):flags.append('INTRABAR_3X')
                    last=b
                return dict(decision=decision,price=p,prior=prior,gain=100*(high/prior-1),zone=[z['bottom'],z['top']],zone_id=z['id'],pmh=pm if decision>=pmend and pm>p+EPS else None,flags=sorted(set(flags)))
            prev=minute['close']
        while i<len(five) and five[i]['time']+300<=decision:
            zones=engine(five[max(0,i-649):i+1],max_bars=650);i+=1
    return None

def target(signal,fill):
    pm=signal.get('pmh')
    return (pm,'PMH') if pm and pm>fill+EPS else (fill*1.05,'FALLBACK5')

def tick_price(p,up):
    d=Decimal(str(p));tick=Decimal('.01') if d>=1 else Decimal('.0001')
    return float(d.quantize(tick,rounding=ROUND_UP if up else ROUND_DOWN))

def quantity(limit):return math.floor(min(CAP/(limit*(1+COST)),RISK/(limit*((1+COST)-.98*(1-COST)))))

def cid(symbol,d,side,seq=0):
    return 'adcs100-'+d.replace('-','')+'-'+hashlib.sha256(symbol.encode()).hexdigest()[:12]+'-'+side+str(seq)

class Paper:
    def __init__(self):
        import requests
        from dotenv import load_dotenv
        load_dotenv(Path(__file__).resolve().parents[2]/'.env',override=True)
        self.headers={'APCA-API-KEY-ID':os.environ.get('APCA_API_KEY_ID_PAPER','').strip(),'APCA-API-SECRET-KEY':os.environ.get('APCA_API_SECRET_KEY_PAPER','').strip()}
        if not all(self.headers.values()):raise RuntimeError('Paper credentials unavailable')
        if self.headers['APCA-API-KEY-ID']==os.environ.get('APCA_API_KEY_ID_LIVE','').strip():raise RuntimeError('Paper and live keys match; refusing')
        self.session=requests.Session();self.session.trust_env=False
    def request(self,method,path,params=None,payload=None,missing=False):
        if not path.startswith('/v2/') or '://' in path:raise RuntimeError('Invalid paper path')
        r=self.session.request(method,PAPER+path,headers=self.headers,params=params,json=payload,timeout=(5,10),allow_redirects=False)
        if missing and r.status_code==404:return None
        if not 200<=r.status_code<300:raise RuntimeError(f'Paper {method} {path.split("?")[0]} HTTP {r.status_code}')
        return r.json() if r.content else None
    def account(self):return self.request('GET','/v2/account')
    def calendar(self,d):return self.request('GET','/v2/calendar',{'start':str(d-timedelta(days=10)),'end':str(d)})
    def positions(self):return self.request('GET','/v2/positions')
    def orders(self,s):return self.request('GET','/v2/orders',{'status':'open','symbols':s,'limit':500,'nested':'true'})
    def lookup(self,c):return self.request('GET','/v2/orders:by_client_order_id',{'client_order_id':c},missing=True)
    def cancel(self,oid):return self.request('DELETE','/v2/orders/'+oid)
    def submit(self,p):
        if p.get('side') not in ('buy','sell') or not p.get('client_order_id','').startswith('adcs100-'):raise RuntimeError('Invalid bot order')
        return self.request('POST','/v2/orders',payload=p)

class Store:
    def __init__(self,path):
        self.db=sqlite3.connect(path,timeout=10)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('CREATE TABLE IF NOT EXISTS trades(symbol TEXT, day TEXT, state TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(symbol,day))')
        self.db.execute('CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL)')
        self.db.commit()
    def bind_account(self,account_id):
        if not account_id:raise RuntimeError('No paper account ID')
        old=self.db.execute("SELECT value FROM metadata WHERE key='account_id'").fetchone()
        if old and old[0]!=account_id:raise RuntimeError('Paper account changed; refusing to manage old orders')
        self.db.execute("INSERT OR IGNORE INTO metadata VALUES('account_id',?)",(account_id,));self.db.commit()
    def get(self,s,d):return self.db.execute('SELECT 1 FROM trades WHERE symbol=? AND day=?',(s,d)).fetchone() is not None
    def save(self,r):
        self.db.execute('INSERT INTO trades VALUES(?,?,?,?) ON CONFLICT(symbol,day) DO UPDATE SET state=excluded.state,data=excluded.data',(r['symbol'],r['day'],r['state'],json.dumps(r)))
        self.db.commit()
    def active(self):
        return [json.loads(x[0]) for x in self.db.execute("SELECT data FROM trades WHERE state IN ('ENTRY','OPEN','EXIT','CONFLICT')")]

def payload(s,side,q,p,c):return dict(symbol=s,side=side,type='limit',time_in_force='day',extended_hours=True,qty=str(q),limit_price=str(p),client_order_id=c)

def check_qty(rows,s):return sum(number(x.get('qty')) for x in rows if x.get('symbol')==s)

class Bot:
    def __init__(self,paper,market,store,engine,gate):
        self.paper=paper;self.market=market;self.store=store;self.engine=engine;self.gate=gate
        self.day=None;self.groups=[];self.priors={};self.highs={};self.cursors={};self.history={};self.candidates=set();self.seen=set();self.calendar_cache=None;self.broker_lock=asyncio.Lock()
    async def call(self,fn,*a):
        async with self.broker_lock:return await asyncio.to_thread(fn,*a)
    async def quote(self,s):
        raw=await self.market._get('/v2/stocks/'+s+'/quotes/latest',params={'feed':'sip'})
        q=raw.get('quote') or {};bid=number(q.get('bp'));ask=number(q.get('ap'))
        age=clock.time()-ts(q.get('t',0))
        if not (0<bid<=ask and -2<=age<=20):raise ValueError('Missing or stale SIP quote')
        return bid,ask
    async def bulk(self,ss,tf,a,b):
        try:return await self.market.get_bulk_bars(ss,timeframe=tf,start=a,end=b,feed='sip',adjustment='raw',chunk_size=100,concurrency=2)
        except Exception as e:
            if len(ss)>1 and ('400' in str(e) or 'invalid symbol' in str(e).lower()):
                n=len(ss)//2;return {**await self.bulk(ss[:n],tf,a,b),**await self.bulk(ss[n:],tf,a,b)}
            if len(ss)==1 and ('400' in str(e) or 'invalid symbol' in str(e).lower()):log('INVALID_SYMBOL',symbol=ss[0]);return {}
            raise
    async def audit(self,s,d):
        if s in self.history:return self.history[s]
        a=stamp(d-timedelta(days=14),0);b=datetime.now(ET)
        raw,split=await asyncio.gather(*[self.market._historical_bars(symbol=s,timeframe='1Day',start=a,end=b,feed='sip',adjustment=x) for x in ('raw','split')])
        maps=[{datetime.fromtimestamp(t,ET).date():v for t,v in normalize(x).items()} for x in (raw,split)]
        r,sp=maps;ratios={k:r[k]['close']/sp[k]['close'] for k in r.keys()&sp.keys()};changes=[];prev=None
        for k,v in sorted(ratios.items()):
            if prev and (k-prev[0]).days<=7 and ratio_bad(v,prev[1],1.05):changes.append(k)
            prev=(k,v)
        if self.prior_day not in ratios:raise ValueError('Prior split audit unavailable')
        self.history[s]=(r,changes,ratios)
        return self.history[s]
    async def evaluate(self,s,d):
        if s in self.seen or self.store.get(s,str(d)):return
        now=datetime.now(ET);cutoff=int(now.timestamp()-5)//60*60
        raw,changes,ratios=await self.audit(s,d)
        rows=normalize(await self.market._historical_bars(symbol=s,timeframe='1Min',start=stamp(d-timedelta(days=7),4),end=datetime.fromtimestamp(cutoff,ET),feed='sip',adjustment='raw'))
        rows={t:b for t,b in rows.items() if t+60<=cutoff and time(4)<=datetime.fromtimestamp(t,ET).time()<time(20)}
        prev=[(t,b) for t,b in sorted(rows.items()) if datetime.fromtimestamp(t,ET).date()==self.prior_day and time(9,30)<=datetime.fromtimestamp(t,ET).time()<time(16)]
        if not prev:return
        prior=prev[-1][1]['close']
        if ratio_bad(raw[self.prior_day]['close'],prior) or any(self.prior_day<x<=d for x in changes):self.seen.add(s);log('AUDIT_REJECT',symbol=s);return
        past=[x for x in changes if d-timedelta(days=7)<=x<d]
        if past:rows={t:b for t,b in rows.items() if t>=int(stamp(max(past),4).timestamp())}
        sig=await asyncio.to_thread(first_signal,rows,d,prior,cutoff,self.engine)
        if sig is None:return
        r=dict(symbol=s,day=str(d),state='SKIP',signal=sig)
        def skip(reason):r['reason']=reason;self.store.save(r);self.seen.add(s);log('SIGNAL_SKIPPED',**r)
        if sig['gain']<100-EPS:return skip('FIRST_TOUCH_GAIN_BELOW_100')
        if sig['flags']:return skip('RAW_PRICE_FLAGS')
        if clock.time()-sig['decision']>45:return skip('LATE_DISCOVERY')
        if STATE.joinpath('pause').exists() or STATE.joinpath('flatten').exists():return skip('PAUSED')
        if self.store.active():return skip('ONE_ACTIVE_TRADE_LIMIT')
        if sig['decision']+1800>int(stamp(d,20).timestamp()):return skip('INSUFFICIENT_SESSION_TIME')
        from app.services.csma_alert_gate import in_range
        levels=await self.gate(self.market,s,now)
        if not levels or not in_range(sig['price'],*levels):return skip('CSMA_UNKNOWN_OR_OUTSIDE')
        r['levels']=list(levels);log('CSMA_QUALIFIED',symbol=s,signal=sig,levels=list(levels))
        # Live audit cannot know future daily close. Check available corporate-action announcements too.
        ca=await self.market._get('/v1/corporate-actions',params={'symbols':s,'types':'forward_split,reverse_split,unit_split','start':str(d-timedelta(days=14)),'end':str(d),'limit':1000,'data_quality':'all'})
        if not isinstance(ca,dict) or not isinstance(ca.get('corporate_actions'),dict) or ca.get('next_page_token'):return skip('CORPORATE_ACTION_RESPONSE_UNCERTAIN')
        for items in ca['corporate_actions'].values():
            if not isinstance(items,list):return skip('CORPORATE_ACTION_RESPONSE_UNCERTAIN')
            for item in items:
                dates=[item.get(k) for k in ('ex_date','effective_date','payable_date') if item.get(k)]
                if not dates or any(str(self.prior_day)<str(x)[:10]<=str(d) for x in dates):return skip('SPLIT_ACTION_OR_UNKNOWN_DATE')
        if check_qty(await self.call(self.paper.positions),s)!=0 or await self.call(self.paper.orders,s):return skip('EXISTING_PAPER_POSITION_OR_ORDER')
        account=await self.call(self.paper.account)
        if account.get('trading_blocked') or account.get('account_blocked') or account.get('status')!='ACTIVE':return skip('PAPER_ACCOUNT_BLOCKED')
        bid,ask=await self.quote(s);limit=tick_price(ask*1.0025,True);q=quantity(limit)
        if q<1 or q*limit>number(account.get('buying_power')):return skip('INSUFFICIENT_BUYING_POWER')
        if clock.time()-sig['decision']>45 or self.store.active() or STATE.joinpath('pause').exists() or STATE.joinpath('flatten').exists():return skip('ENTRY_WINDOW_CLOSED')
        r.update(state='ENTRY',entry=payload(s,'buy',q,limit,cid(s,str(d),'b')),created=clock.time(),sold=0.0,sale_value=0.0,seq=0,split_audit='point-in-time; current-day daily ratio may be unavailable')
        self.store.save(r);self.seen.add(s);log('ENTRY_INTENT',**r)
    async def initialize(self,d,calendar):
        p=[x for x in calendar if x['date']<str(d)]
        if not p:raise RuntimeError('No previous trading session')
        self.prior_day=datetime.fromisoformat(max(x['date'] for x in p)).date()
        self.priors={};self.highs={};self.cursors={};self.history={};self.candidates=set();self.seen=set()
        universe=await self.market.get_ticker_universe(limit=20000)
        symbols=sorted({x['symbol'] for x in universe if x.get('tradable',True) and re.fullmatch(r'[A-Z][A-Z0-9.\-]{0,14}',str(x.get('symbol',''))) and x.get('exchange') in ('AMEX','ARCA','BATS','NASDAQ','NYSE','NYSEARCA','TXSE')})
        if not symbols:raise RuntimeError('No exchange-listed tradable universe')
        self.groups=[symbols[i:i+250] for i in range(0,len(symbols),250)];self.day=d
        log('UNIVERSE',symbols=len(symbols),day=str(d),prior_day=str(self.prior_day))
    async def scanner(self):
        while True:
            try:
                now=datetime.now(ET);d=now.date()
                if not time(4)<=now.time()<time(19,30) or STATE.joinpath('pause').exists() or STATE.joinpath('flatten').exists():await asyncio.sleep(10);continue
                if not self.calendar_cache or self.calendar_cache[0]!=d:self.calendar_cache=(d,await self.call(self.paper.calendar,d))
                cal=self.calendar_cache[1]
                if not any(x['date']==str(d) for x in cal):await asyncio.sleep(60);continue
                if self.day!=d:await self.initialize(d,cal)
                start=clock.monotonic();covered=0
                for i,group in enumerate(self.groups):
                    if datetime.now(ET).date()!=d or datetime.now(ET).time()>=time(19,30) or STATE.joinpath('pause').exists() or STATE.joinpath('flatten').exists():break
                    if i not in self.cursors:
                        previous=await self.bulk(group,'5Min',stamp(self.prior_day,9,30),stamp(self.prior_day,16))
                        for s,rs in previous.items():
                            norm=normalize(rs);valid=[v for t,v in sorted(norm.items()) if stamp(self.prior_day,9,30).timestamp()<=t<stamp(self.prior_day,16).timestamp()]
                            if valid:self.priors[s]=valid[-1]['close']
                    cutoff=int(clock.time()-5)//60*60
                    cursor=self.cursors.get(i,int(stamp(d,4).timestamp()))
                    # Initial/backlog prescreen uses completed 5m; trailing minutes always raw 1m.
                    if cutoff-cursor>600:
                        boundary=cutoff//300*300
                        result=await self.bulk(group,'5Min',datetime.fromtimestamp(cursor//300*300,ET),datetime.fromtimestamp(boundary,ET))
                        for s,rs in result.items():
                            h=max((v['high'] for t,v in normalize(rs).items() if t+300<=boundary),default=0);self.highs[s]=max(self.highs.get(s,0),h)
                        cursor=boundary
                    if cutoff>cursor:
                        result=await self.bulk(group,'1Min',datetime.fromtimestamp(max(int(stamp(d,4).timestamp()),cursor-120),ET),datetime.fromtimestamp(cutoff,ET))
                        for s,rs in result.items():
                            h=max((v['high'] for t,v in normalize(rs).items() if t+60<=cutoff),default=0);self.highs[s]=max(self.highs.get(s,0),h)
                    self.cursors[i]=cutoff;covered+=len(group)
                    self.candidates.update(s for s in group if self.priors.get(s,0)>0 and self.highs.get(s,0)>=2*self.priors[s]-EPS)
                    for s in sorted(self.candidates.intersection(group)-self.seen):
                        try:await self.evaluate(s,d)
                        except Exception as e:log('SIGNAL_ERROR',symbol=s,error=type(e).__name__,detail=str(e)[:150])
                    await asyncio.sleep(.05)
                log('SCAN_CYCLE',covered=covered,universe=sum(map(len,self.groups)),prior_known=len(self.priors),candidates=len(self.candidates),seconds=round(clock.monotonic()-start,1))
                await asyncio.sleep(max(1,60-(clock.monotonic()-start)))
            except Exception as e:log('SCANNER_ERROR',error=type(e).__name__,detail=str(e)[:200]);await asyncio.sleep(15)
    async def manage(self,r):
        s=r['symbol'];state=r['state'];now=clock.time()
        if state=='CONFLICT':return
        if state in ('ENTRY','EXIT'):
            p=r['entry'] if state=='ENTRY' else r['exit'];o=await self.call(self.paper.lookup,p['client_order_id'])
            if o is None:
                # Persist intent before POST. A timeout is reconciled by deterministic client ID, never a new ID.
                if state=='ENTRY' and now-r['created']>60:
                    # Keep ambiguous submissions reserved until a human verifies; unsent intents can safely expire.
                    if r.get('entry_attempted'):r['state']='CONFLICT';r['reason']='AMBIGUOUS_ENTRY_REQUIRES_RECONCILIATION'
                    else:r['state']='SKIP';r['reason']='ENTRY_EXPIRED_UNSENT'
                    self.store.save(r);log(r['reason'],symbol=s);return
                if state=='ENTRY' and (STATE.joinpath('pause').exists() or STATE.joinpath('flatten').exists() or now-r['signal']['decision']>45) and not r.get('entry_attempted'):
                    r['state']='SKIP';r['reason']='ENTRY_WINDOW_OR_PAUSE';self.store.save(r);return
                if state=='ENTRY' and r.get('entry_attempted') and (now-r['signal']['decision']>45 or STATE.joinpath('pause').exists() or STATE.joinpath('flatten').exists()):return
                if state=='ENTRY':
                    if check_qty(await self.call(self.paper.positions),s)!=0 or await self.call(self.paper.orders,s):r['state']='CONFLICT';r['reason']='POSITION_OR_ORDER_CONFLICT';self.store.save(r);log('CONFLICT',**r);return
                    r['entry_attempted']=True;self.store.save(r)
                if state=='EXIT':
                    if abs(check_qty(await self.call(self.paper.positions),s)-(r['bought']-r['sold']))>EPS or await self.call(self.paper.orders,s):
                        r['state']='CONFLICT';r['reason']='EXIT_POSITION_OR_ORDER_CONFLICT';self.store.save(r);log('CONFLICT',**r);return
                await self.call(self.paper.submit,p);return
            status=str(o.get('status','')).lower();filled=number(o.get('filled_qty'));avg=number(o.get('filled_avg_price'))
            if status not in TERMINAL:
                if now-r['created']>15 or (STATE.joinpath('flatten').exists() or STATE.joinpath('pause').exists()) and state=='ENTRY':await self.call(self.paper.cancel,o['id'])
                return
            if status=='replaced':r['state']='CONFLICT';r['reason']='ORDER_REPLACED_EXTERNALLY';self.store.save(r);log('CONFLICT',**r);return
            if state=='ENTRY':
                if filled<=0:r['state']='SKIP';r['reason']='ENTRY_'+status.upper();self.store.save(r);log('NO_FILL',**r);return
                if avg<=0:raise RuntimeError('Filled entry has no average price')
                tp,source=target(r['signal'],avg);r.update(state='OPEN',bought=filled,entry_fill=avg,entry_time=ts(o.get('filled_at') or o.get('updated_at') or datetime.now(UTC).isoformat()),stop=avg*.98,target=tp,target_source=source)
                self.store.save(r);log('ENTRY_FILLED',**r);return
            if filled>0:
                if avg<=0:raise RuntimeError('Filled exit has no average price')
                r['sold']+=filled;r['sale_value']+=filled*avg
            if r['sold']>=r['bought']-EPS:
                r['state']='CLOSED';r['pnl']=r['sale_value']-r['entry_fill']*r['bought'];self.store.save(r);log('TRADE_CLOSED',**r);return
            r['state']='OPEN';self.store.save(r);log('EXIT_RETRY',symbol=s,remaining=r['bought']-r['sold']);return
        if state!='OPEN':return
        q=r['bought']-r['sold'];pos=check_qty(await self.call(self.paper.positions),s);orders=await self.call(self.paper.orders,s)
        if abs(pos-q)>EPS or orders:
            r['state']='CONFLICT';r['reason']='EXTERNAL_POSITION_OR_ORDER_CHANGE';self.store.save(r);log('CONFLICT',**r);return
        bid,ask=await self.quote(s)
        reason=r.get('exit_reason') or ('EMERGENCY' if STATE.joinpath('flatten').exists() else 'STOP' if bid<=r['stop'] else 'TARGET' if bid>=r['target'] else 'TIMEOUT' if now-r['entry_time']>=1800 else None)
        if not reason:return
        # Synthetic exits latch the reason and keep retrying the unfilled remainder. No account-wide cancels.
        price=tick_price(bid*.9975,False)
        if price<=0:raise ValueError('Invalid exit price')
        r['seq']+=1;r.update(state='EXIT',created=now,exit_reason=reason,exit=payload(s,'sell',q,price,cid(s,r['day'],'s',r['seq'])))
        self.store.save(r);log('EXIT_INTENT',**r)
    async def run(self):
        task=asyncio.create_task(self.scanner());last=0
        try:
            while True:
                active=self.store.active()
                for r in active:
                    try:await self.manage(r)
                    except Exception as e:log('MANAGE_ERROR',symbol=r['symbol'],error=type(e).__name__,detail=str(e)[:180])
                if clock.monotonic()-last>=60:log('HEARTBEAT',active=len(active),paused=STATE.joinpath('pause').exists(),emergency=STATE.joinpath('flatten').exists());last=clock.monotonic()
                await asyncio.sleep(2)
        finally:task.cancel()


def selftest():
    d=datetime(2026,1,5).date();start=int(stamp(d,4).timestamp())
    def bar(t,o,h,l,c):return dict(time=t,open=o,high=h,low=l,close=c,volume=100)
    zone={'id':'a','top':1.4,'bottom':1.2,'origin_time':start-300,'confirmation_time':start-300,'touch_count':0}
    def engine(rows,max_bars):return [zone]
    one={start-9*3600-300:bar(start-9*3600-300,1,1.4,1,1.4),start:bar(start,1.5,1.7,1.3,1.4),start+60:bar(start+60,1.4,2.2,1.3,2)}
    sig=first_signal(one,d,1,start+120,engine);assert sig['decision']==start+60 and 69<sig['gain']<71
    assert first_signal(one,d,1,start+30,engine) is None
    assert target({'pmh':2},1.5)==(2,'PMH') and target({'pmh':2},2)[1]=='FALLBACK5'
    assert quantity(2)*2*(1+COST)<=CAP and tick_price(.123456,True)==.1235
    assert len(cid('ABCD',str(d),'s',123))<=48
    store=Store(':memory:');r={'symbol':'ABC','day':str(d),'state':'ENTRY'};store.save(r);assert store.get('ABC',str(d)) and len(store.active())==1
    r['state']='CLOSED';store.save(r);assert not store.active()
    print('CSMA PAPER SELFTEST OK',flush=True)

async def lifecycle_test():
    # Fake broker; no network or real orders. Verify persistent intent, fill, exit, closure.
    class Fake:
        def __init__(self):self.rows={};self.pos=0;self.submissions=0
        def positions(self):return [{'symbol':'TEST','qty':str(self.pos)}] if self.pos else []
        def orders(self,s):return []
        def lookup(self,c):return self.rows.get(c)
        def submit(self,p):
            self.submissions+=1;q=float(p['qty']);buy=p['side']=='buy';self.pos+=q if buy else -q
            self.rows[p['client_order_id']]={'id':'fake','status':'filled','filled_qty':str(q),'filled_avg_price':'1.00' if buy else '1.06','filled_at':datetime.now(UTC).isoformat()}
            return self.rows[p['client_order_id']]
    fake=Fake();store=Store(':memory:');bot=Bot(fake,None,store,None,None)
    async def quote(s):return 1.06,1.07
    bot.quote=quote
    now=clock.time();d=str(datetime.now(ET).date());r=dict(symbol='TEST',day=d,state='ENTRY',signal={'decision':now,'pmh':None},entry=payload('TEST','buy',10,1,cid('TEST',d,'b')),created=now,sold=0.,sale_value=0.,seq=0)
    store.save(r)
    await bot.manage(store.active()[0]);await bot.manage(store.active()[0]);assert store.active()[0]['state']=='OPEN'
    await bot.manage(store.active()[0]);assert store.active()[0]['state']=='EXIT'
    await bot.manage(store.active()[0]);await bot.manage(store.active()[0]);assert not store.active() and fake.pos==0 and fake.submissions==2
    print('PAPER MOCK ENTRY/EXIT LIFECYCLE OK',flush=True)

async def main():
    from app.services.alpaca_market_service import AlpacaMarketService
    from app.services.demand_zone_alert_service import build_active_demand_zones
    from app.services.csma_alert_gate import levels_for,ALERT_RANGE_BUFFER
    path=Path(inspect.getsourcefile(build_active_demand_zones));actual=hashlib.sha256(path.read_bytes()).hexdigest()
    if actual!=ENGINE_HASH or ALERT_RANGE_BUFFER!=.10:raise RuntimeError('Demand/CSMA engine differs from validated version; refusing to trade')
    paper=Paper();market=AlpacaMarketService()
    if not (market.feed=='sip' and market.overnight_feed=='boats' and market.include_overnight):raise RuntimeError('SIP+BOATS required')
    account=await asyncio.to_thread(paper.account)
    if account.get('status')!='ACTIVE' or account.get('trading_blocked') or account.get('account_blocked'):raise RuntimeError('Paper account not ready')
    log('PAPER_PREFLIGHT_OK',endpoint=PAPER,engine_sha=actual)
    if '--preflight' in sys.argv:
        d=datetime.now(ET).date();cal=await asyncio.to_thread(paper.calendar,d)
        if not cal:raise RuntimeError('Paper calendar unavailable')
        sample=await market._get('/v1/corporate-actions',params={'symbols':'AAPL','types':'forward_split,reverse_split,unit_split','start':str(d-timedelta(days=14)),'end':str(d),'limit':1000,'data_quality':'all'})
        if not isinstance(sample,dict) or not isinstance(sample.get('corporate_actions'),dict) or sample.get('next_page_token'):raise RuntimeError('Corporate action API schema incompatible')
        prior=max(x['date'] for x in cal if x['date']<str(d));pd=datetime.fromisoformat(prior).date()
        bars=await market.get_bulk_bars(['AAPL'],timeframe='5Min',start=stamp(pd,9,30),end=stamp(pd,10),feed='sip',adjustment='raw',chunk_size=100,concurrency=1)
        if not normalize(bars.get('AAPL',[])):raise RuntimeError('SIP bulk bars unavailable')
        log('DATA_PREFLIGHT_OK',corporate_actions=True,calendar=True,bulk_sip=True)
        return
    STATE.mkdir(parents=True,exist_ok=True);os.chmod(STATE,0o700)
    import fcntl
    lock=open(STATE/'worker.lock','a');fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    store=Store(STATE/'trades.sqlite3');store.bind_account(account.get('id'))
    await Bot(paper,market,store,build_active_demand_zones,levels_for).run()

if __name__=='__main__':
    selftest()
    if '--selftest' in sys.argv:asyncio.run(lifecycle_test())
    else:asyncio.run(main())
