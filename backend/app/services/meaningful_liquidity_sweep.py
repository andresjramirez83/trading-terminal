"""Alert-only meaningful liquidity sweep detection, based on completed minute bars.
No market-structure reconstruction or order actions. All reference levels precede the sweep.
"""
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from collections import defaultdict
import math

ET = ZoneInfo('America/New_York')
MIN_VOLUME = 500_000
MIN_DOLLARS = 25_000
MIN_RVOL = 2.0
MAX_AGE = 300
COOLDOWN_MS = 3600_000

def _num(v):
    try:
        v=float(v)
        return v if math.isfinite(v) else 0.0
    except (ValueError, TypeError, OverflowError):
        return 0.0

def _stamp(v):
    t=_num(v)
    if t > 1e10: t/=1000
    return int(t)

def _bars(raw, now):
    out={}
    for b in raw:
        t=_stamp(b.get('time'))
        o,h,l,c,v=(_num(b.get(k)) for k in ('open','high','low','close','volume'))
        if t>0 and t%60==0 and t+60<=now and 0<l<=min(o,c)<=max(o,c)<=h and v>0:
            d=datetime.fromtimestamp(t,ET); m=d.hour*60+d.minute
            if 240<=m<1200: out[t]=(t,o,h,l,c,v,d.date(),m)
    return sorted(out.values())

def _in_range(p, levels):
    # Reuse the production gate at the call site as well; this matches its 10% buffer.
    a,b=levels
    return min(p,a,b)>0 and min(a,b)*0.90<=p<=max(a,b)*1.10

def has_recent_volume(raw, now):
    bars=_bars(raw,now)
    if not bars or now-bars[-1][0]-60>MAX_AGE: return False
    date=datetime.fromtimestamp(now,ET).date()
    return sum(b[5] for b in bars if b[6]==date)>=MIN_VOLUME

def detect(raw, levels, now):
    """Return fresh qualified events; session volume is a lower bound on observed shares."""
    if not levels or len(levels)!=2 or not all(math.isfinite(x) and x>0 for x in levels): return []
    bars=_bars(raw,now)
    if not bars: return []
    date=datetime.fromtimestamp(now,ET).date()
    # Previous observed regular trading session, not overnight or the current session.
    daily=defaultdict(list)
    for b in bars:
        if b[6]<date and 570<=b[7]<960: daily[b[6]].append(b)
    previous=daily[max(daily)] if daily else []
    # Require observed trading near both ends, plus substantial coverage; otherwise do not claim a session extreme.
    pd=previous if len(previous)>=312 and previous[0][7]<=575 and previous[-1][7]>=954 else []
    minute={b[0]:b for b in bars if b[6]==date}
    today=list(minute.values()); total=0.0; pending={}; events=[]
    groups={15:defaultdict(list),60:defaultdict(list)}
    sessions=defaultdict(list)
    def refs_at(b):
        t=b[0]; m=b[7]; refs=[]
        def extrema(name, rs, priority):
            if rs:
                refs.append((name+' low','bullish',min(x[3] for x in rs),priority))
                refs.append((name+' high','bearish',max(x[2] for x in rs),priority))
        extrema('Previous RTH',pd,5)
        if m>=570:
            pm=sessions['PM']
            if len(pm)>=264 and pm[0][7]<=245 and pm[-1][7]>=564: extrema('Premarket',pm,5)
        session='PM' if m<570 else 'RTH' if m<960 else 'AH'
        rs=sessions[session]
        # Running session extremes are known before the sweep; avoid first 15 minutes.
        if len(rs)>=15: extrema(session+' prior extreme',rs,4)
        for n, buckets in groups.items():
            start=t//(n*60)*(n*60)-n*60
            rs=buckets.get(start,[])
            if len(rs)>=math.ceil(n*.8): extrema(f'Previous {n}m candle',rs,4 if n==60 else 3)
        for n,p in zip((50,200),levels):
            refs.append((f'CSMA{n}','bullish',p,3)); refs.append((f'CSMA{n}','bearish',p,3))
        return refs
    prev=None
    for b in today:
        t,o,h,l,c,v,_,m=b; total+=v
        # All prior references and previous close are known before current candle.
        if prev and t-prev[0]<=120:
            for name,side,p,rank in refs_at(b):
                # Require an approach from the correct side and strict penetration. Equality is not a sweep.
                if not _in_range(p,levels): continue
                bull=side=='bullish'; eps=max(1e-9,p*1e-9)
                key=(name,side,round(p,8))
                if key not in pending and ((prev[4]>=p and l<p-eps) if bull else (prev[4]<=p and h>p+eps)):
                    pending[key]=[t,p,l if bull else h,rank]
        for key,state in list(pending.items()):
            name,side,_=key; start,p,extreme,rank=state; bull=side=='bullish'
            if t-start>240:
                del pending[key]; continue
            extreme=min(extreme,l) if bull else max(extreme,h); state[2]=extreme
            if not (c>p if bull else c<p): continue
            del pending[key]
            when=t+60
            if not 0<=now-when<=MAX_AGE or not _in_range(c,levels) or total<MIN_VOLUME: continue
            recent=[minute[k] for k in range(when-300,when,60) if k in minute]
            baseline=[minute[k] for k in range(when-1500,when-300,60) if k in minute]
            if len(recent)<4 or len(baseline)<16: continue
            dollars=sum(x[4]*x[5] for x in recent)
            base=sum(x[5] for x in baseline)/20
            rvol=(sum(x[5] for x in recent)/5)/base if base else 0
            if dollars<MIN_DOLLARS or rvol<MIN_RVOL: continue
            events.append(dict(source=name,side=side,level=p,sweep_time=start,reclaim_time=when,sweep_extreme=extreme,price=c,session_volume=total,dollar_volume5=dollars,rvol5=rvol,rank=rank,bars_to_reclaim=(t-start)//60))
        for n,buckets in groups.items(): buckets[t//(n*60)*(n*60)].append(b)
        sessions['PM' if m<570 else 'RTH' if m<960 else 'AH'].append(b)
        prev=b
    # Combine overlapping liquidity sources into a single message for the same direction/reclaim candle.
    merged={}
    for e in sorted(events,key=lambda e:(e['reclaim_time'],e['side'],-e['rank'])):
        k=(e['reclaim_time'],e['side'])
        if k not in merged: merged[k]=dict(e,sources=[e['source']])
        elif e['source'] not in merged[k]['sources']: merged[k]['sources'].append(e['source'])
    return list(merged.values())

def records(symbol, events, seen, now_ms):
    """Legacy scanner record shape plus explicit liquidity metadata. One recent setup per direction."""
    out=[]; used=set()
    for e in events:
        side=e['side']; prefix=f'MEANINGFUL:{symbol}:{side}:'
        if side in used or any(k.startswith(prefix) and 0<=now_ms-_num(v)<COOLDOWN_MS for k,v in seen.items()): continue
        when=e['reclaim_time']*1000; sweep=e['sweep_time']*1000; level=e['level']; p=e['price']; ext=e['sweep_extreme']
        stage='IMMEDIATE' if e['bars_to_reclaim']==0 else 'DELAYED'; source=', '.join(e['sources'])
        msg=f'{symbol} {side.upper()} LIQUIDITY RECLAIM | {source} | level ${level:.4f}; sweep ${ext:.4f}; close ${p:.4f}; volume {e["session_volume"]:,.0f}; 5m ${e["dollar_volume5"]:,.0f}; RVOL {e["rvol5"]:.2f}x. Setup only.'
        out.append(dict(e,key=prefix+str(when),symbol=symbol,timeframe='1m',timeframe_minutes=1,stage=stage,message=msg,source=source,reference_level=level,liquidity_level=level,hl_price=level,hl=level,level_price=level,sweep_low=ext if side=='bullish' else level,sweep_high=ext if side=='bearish' else level,reclaim_close=p,reclaim_price=p,signal_price=p,sweep_time=sweep,reclaim_time=when,signal_time=when,sweep_time_ms=sweep,reclaim_time_ms=when,confirmed_at=when,confirmation_time=when,signal_time_ms=when,timestamp=when,time=when, status='IMMEDIATE_RECLAIM' if stage=='IMMEDIATE' else 'DELAYED_RECLAIM'))
        used.add(side)
    return out

def self_test():
    start=int(datetime(2026,12,14,9,30,tzinfo=ET).timestamp())
    def bar(i,o=3.5,h=3.6,l=3.4,c=3.5,v=20_000):return dict(time=(start+60*i)*1000,open=o,high=h,low=l,close=c,volume=v)
    raw=[bar(i,v=20_000 if i<25 else 60_000) for i in range(30)]
    raw[-1]=bar(29,h=3.6,l=3.19,c=3.5,v=60_000)
    now=start+1800; levels=(3.33,5.24)
    a=detect(raw,levels,now); assert any('CSMA50' in e['sources'] for e in a),a
    assert any('Previous 15m candle low' in e['sources'] for e in a),a
    assert not detect(raw,levels,now-1) # incomplete last minute
    assert not detect(raw,(6.,7.),now)
    assert not detect([dict(b,volume=100) for b in raw],levels,now)
    assert not detect([dict(b,volume=30_000) for b in raw],levels,now)
    assert not detect(raw,levels,now+301)
    eq=raw[:-1]+[bar(29,l=3.33,v=60_000)]; assert not any('CSMA50' in e['sources'] for e in detect(eq,levels,now))
    r=records('TEST',a,{},now*1000); assert r and len(r)==1
    assert not records('TEST',a,{r[0]['key']:now*1000},now*1000)
    print('MEANINGFUL SWEEP: 10 synthetic checks passed')

if __name__=='__main__': self_test()
