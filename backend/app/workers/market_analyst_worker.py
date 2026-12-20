"""Offline market behavior research. No broker, network or trading configuration access."""
from __future__ import annotations
import bisect, collections, gzip, hashlib, json, math, os, shutil, statistics, sys, tempfile, time
from datetime import datetime, time as dt_time, timezone
from pathlib import Path
from zoneinfo import ZoneInfo
ROOT=Path('/var/lib/adaline-market-research')
ET=ZoneInfo('America/New_York')
VERSION=1
HORIZONS=(5,15,30,60,120)
MIN_FREE=2*1024**3

def log(event,**kw):print(json.dumps(dict(event=event,time=datetime.now(timezone.utc).isoformat(),**kw)),flush=True)
def write(path,obj,compressed=False):
    path.parent.mkdir(parents=True,exist_ok=True)
    fd,tmp=tempfile.mkstemp(prefix='.analyst-',dir=path.parent)
    try:
        with os.fdopen(fd,'wb') as f:
            raw=json.dumps(obj,allow_nan=False,separators=(',',':')).encode()
            if compressed:raw=gzip.compress(raw,mtime=0)
            f.write(raw);f.flush();os.fsync(f.fileno())
        os.replace(tmp,path)
    finally:
        if os.path.exists(tmp):os.unlink(tmp)
def read(path):
    with (gzip.open(path,'rt') if path.suffix=='.gz' else path.open()) as f:return json.load(f)
def pct(a,b):return 100*(a/b-1) if b>0 else None
def mean(xs):return statistics.fmean(xs) if xs else None
def slope(xs):
    n=len(xs);m=(n-1)/2;den=sum((i-m)**2 for i in range(n));return sum((i-m)*x for i,x in enumerate(xs))/den if den else 0

def aggregate(rows):
    out={}
    for b in rows:
        t=b['time']//300*300
        if t not in out:out[t]=dict(b,time=t)
        else:
            a=out[t];a['high']=max(a['high'],b['high']);a['low']=min(a['low'],b['low']);a['close']=b['close'];a['volume']+=b['volume']
    return list(out.values())

def features(bars,i,ema,vwap,hod,lod,prior,pivhi,pivlo,csma):
    b=bars[i];p=b['close'];w=bars[max(0,i-19):i+1];before=w[:-1];cl=[x['close'] for x in w];vol=[x['volume'] for x in before];red=[x['volume'] for x in before if x['close']<x['open']];recent=bars[max(0,i-4):i+1];older=bars[max(0,i-9):max(0,i-4)];r=[pct(x['close'],y['close']) for y,x in zip(w,w[1:])];up=sum(max(x,0) for x in r[-14:]);dn=sum(max(-x,0) for x in r[-14:]);rsi=100*up/(up+dn) if len(r)>=14 and up+dn>0 else None
    hi=min((x for x in pivhi.values() if x>p),default=None);lo=max((x for x in pivlo.values() if x<p),default=None)
    # Bar-derived price-volume proxy, not a trade-by-price volume profile.
    bins=collections.defaultdict(float)
    for x in w:bins[round((x['high']+x['low']+x['close'])/3/p*100,1)]+=x['volume']
    poc=max(bins,key=bins.get)*p/100 if bins else None
    v5=pct(p,recent[0]['close']) if len(recent)==5 else None
    vprev=pct(older[-1]['close'],older[0]['close']) if len(older)==5 else None
    return dict(price=p,open=b['open'],high=b['high'],low=b['low'],volume=b['volume'],running_gain_pct=pct(hod,prior),ema9=ema[9],ema20=ema[20],ema50=ema[50],sma50=mean([x['close'] for x in bars[i-49:i+1]]) if i>=49 else None,vwap=vwap,csma50=csma[0],csma200=csma[1],csma_inside=min(csma)*.9<=p<=max(csma)*1.1 if all(csma) else None,relative_volume=b['volume']/mean(vol) if vol and mean(vol)>0 else None,red_volume_ratio=b['volume']/mean(red) if red and mean(red)>0 and b['close']<b['open'] else None,selling_velocity_5=v5,acceleration_proxy=v5-vprev if v5 is not None and vprev is not None else None,downside_efficiency=max(0,b['open']-b['close'])/p*100/(b['volume']/mean(vol)) if vol and mean(vol)>0 and b['volume']>0 else None,rsi14_simple=rsi,return_std20=statistics.pstdev(r) if len(r)>=10 else None,gap_retrace_pct=100*(hod-p)/(hod-prior) if hod>prior else None,session_range_retrace_pct=100*(hod-p)/(hod-lod) if hod>lod else None,poc20_proxy=poc,unswept_high=hi,unswept_low=lo,et=datetime.fromtimestamp(b['time'],ET).strftime('%H:%M'))

def classify_pattern(w):
    # Fixed 20 observed bars, no future confirmation. Exploratory geometric proxies.
    if len(w)!=20 or w[-1]['time']-w[0]['time']!=19*60:return None
    chunks=[w[i:i+5] for i in range(0,20,5)];hs=[max(b['high'] for b in c) for c in chunks];ls=[min(b['low'] for b in c) for c in chunks];width=[h-l for h,l in zip(hs,ls)];p=w[-1]['close'];a=slope(hs)/p;b=slope(ls)/p
    if width[0]<=0:return None
    narrowing=width[-1]<=.6*width[0] and a<b
    if narrowing:
        if a<0 and b<0:return 'FALLING_WEDGE_PROXY'
        if a>0 and b>0:return 'RISING_WEDGE_PROXY'
        return 'COMPRESSION_PROXY'
    if max(hs)-min(hs)<=.35*max(width) and max(ls)-min(ls)<=.35*max(width):return 'RANGE_PROXY'
    return None

def outcomes(session,t,price,target=None,direction=1):
    ans={};end=session[-1]['time']+60 if session else 0
    for h in HORIZONS:
        future=[b for b in session if t<=b['time']<t+h*60];n=len(future)
        if end<t+h*60 or n<math.ceil(.8*h):ans[str(h)]=dict(valid=False,bars=n);continue
        hi=max(b['high'] for b in future);lo=min(b['low'] for b in future)
        hit=next((int((b['time']-t)/60)+1 for b in future if target is not None and (b['high']>=target if direction==1 else b['low']<=target)),None)
        # Conservative stop-first on an ambiguous same-candle hit.
        def race():
            for b in future:
                if b['low']<=price*.98:return False
                if b['high']>=price*1.05:return True
            return False
        ans[str(h)]=dict(valid=True,bars=n,max_up_pct=pct(hi,price),max_down_pct=pct(lo,price),close_return_pct=pct(future[-1]['close'],price),hit_up5=hi>=price*1.05,hit_down3=lo<=price*.97,up5_before_down2=race(),target_hit=hit is not None if target is not None else None,target_minutes=hit)
    return ans

def analyze(rec,engine):
    day=rec['session_date'];prior=float(rec['prior_close'] or 0)
    if prior<=0 or not rec.get('qualified_50pct'):return []
    bars=sorted(rec['bars'],key=lambda b:b['time']);session=[b for b in bars if datetime.fromtimestamp(b['time'],ET).date().isoformat()==day];five=aggregate(bars);j=0;zones=[];zstate={};pivhi={};pivlo={};ema={9:None,20:None,50:None};pv=vv=0;hod=0;lod=math.inf;events=[];prev=None;prev_vwap=None;prevpat=None;last_structure=None;last_session_time=None;csma=(rec.get('csma50'),rec.get('csma200'))
    def add(kind,f,**extra):
        t=b['time']+60;target=extra.get('target');direction=extra.get('direction',1)
        events.append(dict(event=kind,decision=t,features=f,**extra,outcomes=outcomes(session,t,f['price'],target,direction)))
    for i,b in enumerate(bars):
        t=b['time'];p=b['close'];today=datetime.fromtimestamp(t,ET).date().isoformat()==day
        for n in ema:ema[n]=p if ema[n] is None else ema[n]+2/(n+1)*(p-ema[n])
        # Confirm pivots using two completed bars to the right; strict extremes.
        if i>=4 and bars[i]['time']-bars[i-4]['time']==240:
            a=bars[i-2];others=bars[i-4:i-2]+bars[i-1:i+1]
            if all(a['high']>x['high'] for x in others):pivhi[a['time']]=a['high']
            if all(a['low']<x['low'] for x in others):pivlo[a['time']]=a['low']
        sh=[(k,v) for k,v in pivhi.items() if b['high']>v];sl=[(k,v) for k,v in pivlo.items() if b['low']<v]
        for k,v in sh:pivhi.pop(k)
        for k,v in sl:pivlo.pop(k)
        # Zones are known only after their 5-minute bucket has completed, before current minute starts.
        if today:
            oldj=j
            while j<len(five) and five[j]['time']+300<=t:j+=1
            if j!=oldj:zones=engine(five[max(0,j-650):j],max_bars=650)
            hod=max(hod,b['high']);lod=min(lod,b['low']);vv+=b['volume'];pv+=b['volume']*(b.get('vwap') or (b['high']+b['low']+p)/3);vw=pv/vv if vv else None
            qualified=hod>=1.5*prior
            f=features(bars,i,ema,vw,hod,lod,prior,pivhi,pivlo,csma) if qualified else None
            for z in zones:
                zid=z['id'];inside=b['low']<=z['top'] and b['high']>=z['bottom'];st=zstate.setdefault(zid,dict(inside=False,taps=0,prior_5m_taps=z.get('touch_count',0)))
                if inside and not st['inside']:
                    st['taps']+=1
                    if qualified:
                        depth=100*(z['top']-b['low'])/(z['top']-z['bottom']);origin=int(z['origin_time']);origin=origin//1000 if origin>=10**10 else origin
                        # Use known structural breakout reference, not future session high.
                        add('DEMAND_TAP',f,zone_id=zid,session_tap=st['taps'],prior_5m_taps=st['prior_5m_taps'],zone_top=z['top'],zone_bottom=z['bottom'],zone_width_pct=pct(z['top'],z['bottom']),penetration_pct=depth,zone_age_minutes=(t-origin)/60,origin_to_hod_retrace_pct=100*(hod-p)/(hod-z['bottom']) if hod>z['bottom'] else None,target=hod if hod>p else None,from_above=prev is not None and max(prev,b['open'])>z['top'])
                st['inside']=inside
            if qualified:
                if sl:add('SELL_SIDE_SWEEP',f,swept_levels=len(sl),swept_price=min(v for k,v in sl),target=f['unswept_high'],direction=1,reclaimed=any(p>v for k,v in sl))
                if sh:add('BUY_SIDE_SWEEP',f,swept_levels=len(sh),swept_price=max(v for k,v in sh),target=f['unswept_low'],direction=-1,reclaimed=any(p<v for k,v in sh))
                if prev_vwap is not None and vw is not None and prev is not None:
                    if prev>=prev_vwap and p<vw:add('VWAP_LOSS',f,direction=-1)
                    if prev<=prev_vwap and p>vw:add('VWAP_RECLAIM',f)
                structure='UP' if any(p>v for k,v in sh) else 'DOWN' if any(p<v for k,v in sl) else None
                if structure:
                    add('PIVOT_BREAK_'+('DIRECTION_CHANGE' if last_structure and last_structure!=structure else 'CONTINUATION'),f,direction=1 if structure=='UP' else -1);last_structure=structure
                pat=classify_pattern(bars[max(0,i-19):i+1]);
                if pat and pat!=prevpat:add(pat,f)
                prevpat=pat
                # Fixed clock sampling provides comparison observations, not independent trials.
                if t%900==0:
                    add('BASELINE',f,target=f['unswept_high'])
                    if f['unswept_high'] is not None:add('UNSWEPT_HIGH_ABOVE',f,target=f['unswept_high'])
                    if f['unswept_low'] is not None:add('UNSWEPT_LOW_BELOW',f,target=f['unswept_low'],direction=-1)
                    if ema[9]>ema[20]>ema[50]:add('EMA_BULL_ALIGNMENT',f)
                    if ema[9]<ema[20]<ema[50]:add('EMA_BEAR_ALIGNMENT',f,direction=-1)
                if i>=2 and bars[i-2]['time']==t-120:
                    if b['low']>bars[i-2]['high']:add('BULL_FVG',f,target=bars[i-2]['high'],direction=-1)
                    if b['high']<bars[i-2]['low']:add('BEAR_FVG',f,target=bars[i-2]['low'])
            prev_vwap=vw;last_session_time=t
        prev=p
    return events

def buckets(e):
    yield e['event']
    f=e['features'];c=f['csma_inside'];yield e['event']+'/CSMA_'+('UNKNOWN' if c is None else 'INSIDE' if c else 'OUTSIDE')
    if e['event']=='DEMAND_TAP':
        yield 'DEMAND_TAP/session_tap_'+str(min(e['session_tap'],4))
        r=f['gap_retrace_pct'];edges=[0,23.6,38.2,50,61.8,78.6,100];k=bisect.bisect_right(edges,r) if r is not None else None
        if k is not None:yield 'DEMAND_TAP/gap_retrace_'+str(k)
        r=e.get('origin_to_hod_retrace_pct')
        if r is not None:yield 'DEMAND_TAP/origin_to_hod_retrace_'+str(bisect.bisect_right(edges,r))
        yield 'DEMAND_TAP/tap_'+str(min(e['session_tap'],4))+'_prior_'+('ZERO' if e['prior_5m_taps']==0 else 'TOUCHED')
        if f['red_volume_ratio'] is not None:yield 'DEMAND_TAP/red_volume_'+('LOW' if f['red_volume_ratio']<=.7 else 'OTHER')
        yield 'DEMAND_TAP/'+('ABOVE_VWAP' if f['vwap'] is not None and f['price']>=f['vwap'] else 'BELOW_OR_UNKNOWN_VWAP')

def summarize(paths):
    counts={};files=0;events=0
    for path in paths:
        a=read(path);files+=1
        for e in a['events']:
            events+=1
            for key in buckets(e):
                for h,o in e['outcomes'].items():
                    r=counts.setdefault((key,h),dict(n=0,missing=0,up5=0,down3=0,up5_first=0,target_n=0,target_hits=0,target_minutes=0,sum_up=0.,sum_down=0.,sessions=set()))
                    if not o['valid']:r['missing']+=1;continue
                    r['n']+=1;r['sessions'].add(a['symbol']+' '+a['session_date']);r['up5']+=o['hit_up5'];r['down3']+=o['hit_down3'];r['up5_first']+=o['up5_before_down2'];r['sum_up']+=o['max_up_pct'];r['sum_down']+=o['max_down_pct']
                    if o['target_hit'] is not None:r['target_n']+=1;r['target_hits']+=o['target_hit'];r['target_minutes']+=o['target_minutes'] or 0
    rows=[]
    for (key,h),r in sorted(counts.items()):
        n=r['n'];row=dict(group=key,horizon=int(h),observations=n,symbol_sessions=len(r['sessions']),missing=r['missing'],up5_rate=r['up5']/n if n else None,down3_rate=r['down3']/n if n else None,up5_before_down2_rate=r['up5_first']/n if n else None,target_observations=r['target_n'],target_hit_rate=r['target_hits']/r['target_n'] if r['target_n'] else None,mean_target_minutes=r['target_minutes']/r['target_hits'] if r['target_hits'] else None,mean_up_pct=r['sum_up']/n if n else None,mean_down_pct=r['sum_down']/n if n else None);rows.append(row)
    return dict(version=VERSION,generated_at=datetime.now(timezone.utc).isoformat(),symbol_sessions=files,events=events,notes=['Exploratory, unadjusted raw SIP data: splits not audited; missing coverage excluded; 80% minute coverage minimum.','Events overlap; observations are not independent. BASELINE is an unmatched 15-minute clock sample, not a controlled comparison. Target distances vary. No statistical significance or trading recommendations.','EMA uses observed bars; simple RSI proxy uses percent returns, not Wilder RSI. Pivot and geometric patterns are research proxies, not the chart market-structure engine. Session tap count excludes prior-session taps; prior 5m tap count stored separately.','Gap retracement buckets 0 below 0; 1 0–23.6; 2 23.6–38.2; 3 38.2–50; 4 50–61.8; 5 61.8–78.6; 6 78.6–100; 7 100+.','CSMA levels archived, not independently audited; VWAP uses bar VWAP when present otherwise typical price. POC and selling metrics are proxies.'],rows=rows)

def cycle(root,engine,engine_hash):
    if shutil.disk_usage(root).free<MIN_FREE:raise RuntimeError('Low disk space')
    out=root/'analysis-v1';done=0;changed_days=set()
    for path in sorted((root/'charts').glob('*/*.json.gz')):
        stat=path.stat();dest=out/'events'/path.parent.name/path.name
        if dest.exists():
            old=read(dest)
            if old.get('source_mtime_ns')==stat.st_mtime_ns and old.get('source_size')==stat.st_size and old.get('engine_sha')==engine_hash:continue
        try:
            rec=read(path)
            if rec.get('schema_version')!=1 or not rec.get('session_window_complete'):continue
            ev=analyze(rec,engine)
            write(dest,dict(version=VERSION,symbol=rec['symbol'],session_date=rec['session_date'],source=str(path),source_mtime_ns=stat.st_mtime_ns,source_size=stat.st_size,engine_sha=engine_hash,events=ev),True);done+=1;changed_days.add(path.parent.name)
            log('ANALYZED',symbol=rec['symbol'],day=rec['session_date'],events=len(ev))
        except Exception as exc:log('ANALYSIS_ERROR',file=path.name,error=str(exc)[:180])
        if done>=25:break
    reports=list((out/'events').glob('*/*.json.gz'));rep=out/'report.json'
    if done or not rep.exists():
        write(rep,summarize(reports))
    for day in sorted(changed_days):write(out/'daily'/f'{day}.json',summarize([p for p in reports if p.parent.name==day]))
    log('HEARTBEAT',analyzed=done,archived_sessions=len(reports),report=str(rep))

def selftest():
    d=datetime(2026,1,5,4,tzinfo=ET);t=int(d.timestamp());bars=[]
    for i in range(145):
        p=2+i*.001;bars.append(dict(time=t+i*60,open=p,high=p+.01,low=p-.01,close=p,volume=100))
    rec=dict(session_date='2026-01-05',prior_close=1,qualified_50pct=True,bars=bars,csma50=1,csma200=3)
    ev=analyze(rec,lambda rows,max_bars:[]);assert ev and all(x['decision']>t for x in ev);assert any(x['outcomes']['120']['valid'] for x in ev);assert not ev[-1]['outcomes']['120']['valid']
    a=outcomes([dict(time=t,high=1.1,low=.97,close=1.01)],t,1);assert not a['5']['valid']
    zone=dict(id='Z',top=1.9,bottom=1.7,origin_time=(t-600)*1000,touch_count=0)
    testbars=[dict(time=t-600,open=2,high=2.1,low=1.95,close=2,volume=100)]
    for i,low in enumerate([1.8,1.8,1.95,1.8,1.95,1.8]):testbars.append(dict(time=t+60*i,open=2,high=2.1,low=low,close=2,volume=100))
    taps=[x['session_tap'] for x in analyze(dict(rec,bars=testbars),lambda rows,max_bars:[zone]) if x['event']=='DEMAND_TAP'];assert taps==[1,2,3],taps
    with tempfile.TemporaryDirectory() as td:
        root=Path(td);p=root/'charts'/'2026-01-05'/'TEST.json.gz';write(p,dict(rec,schema_version=1,session_window_complete=True,symbol='TEST'),True);cycle(root,lambda rows,max_bars:[],'test');report=read(root/'analysis-v1'/'report.json');assert report['events']>0;cycle(root,lambda rows,max_bars:[],'test')
    print('ANALYST SELFTEST OK (synthetic data only; no network)',flush=True)

if __name__=='__main__':
    if '--selftest' in sys.argv:selftest();sys.exit(0)
    from app.services.demand_zone_alert_service import build_active_demand_zones
    import inspect
    engine_hash=hashlib.sha256(Path(inspect.getsourcefile(build_active_demand_zones)).read_bytes()).hexdigest()
    if engine_hash!='ee9a2d7e4d9bc9b07079cc7baab7348515c27a3a2010bc515ec5d721bca37854':raise RuntimeError('Demand engine changed; version research before mixing definitions')
    if not ROOT.is_dir():raise RuntimeError('Archive missing')
    if '--once' in sys.argv:cycle(ROOT,build_active_demand_zones,engine_hash);sys.exit(0)
    import fcntl
    with (ROOT/'analyst.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        while True:
            try:cycle(ROOT,build_active_demand_zones,engine_hash)
            except Exception as exc:log('ANALYST_ERROR',error=str(exc)[:180])
            time.sleep(900)
