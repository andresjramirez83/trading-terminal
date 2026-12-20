"""Versioned offline research. No broker/API access, never changes strategy."""
from __future__ import annotations
import collections, hashlib, inspect, json, math, statistics, subprocess, sqlite3, selectors, sys, tempfile, time, shutil
from datetime import datetime, timezone
from pathlib import Path
from app.workers import market_analyst_worker as v1
ROOT=v1.ROOT
VERSION=2
ORIGINAL_BUCKETS=v1.buckets
BUNDLE=ROOT/'engine'/'market_research_bridge.mjs'

def average(xs):return statistics.fmean(xs) if xs else None

def patterns(w):
    if len(w)!=30 or w[-1]['time']-w[0]['time']!=1740:return set()
    p=w[-1]['close'];cs=[b['close'] for b in w];chunks=[w[i:i+5] for i in range(0,30,5)];h=[max(b['high'] for b in x) for x in chunks];l=[min(b['low'] for b in x) for x in chunks];width=[a-b for a,b in zip(h,l)];a=v1.slope(h)/p;b=v1.slope(l)/p;res=set();eps=.0008
    if width[0]>0 and width[-1]<.65*width[0] and a<b:
        if abs(a)<eps and b>eps:res.add('ASCENDING_TRIANGLE_PROXY')
        if abs(b)<eps and a<-eps:res.add('DESCENDING_TRIANGLE_PROXY')
        if a<-eps and b>eps:res.add('SYMMETRIC_TRIANGLE_PROXY')
    rise=cs[9]/cs[0]-1;pull=cs[-1]/cs[9]-1;tail=cs[10:];trend=v1.slope(tail)/p
    if rise>.05 and -.5*rise<pull<0 and trend<0 and max(tail)<=max(cs[:10])*1.02:res.add('BULL_FLAG_PROXY')
    if rise<-.05 and 0<pull<-.5*rise and trend>0 and min(tail)>=min(cs[:10])*.98:res.add('BEAR_FLAG_PROXY')
    if abs(h[1]-h[4])/p<.015 and min(l[2:4])<min(h[1],h[4])*.97:res.add('DOUBLE_TOP_PROXY')
    if abs(l[1]-l[4])/p<.015 and max(h[2:4])>max(l[1],l[4])*1.03:res.add('DOUBLE_BOTTOM_PROXY')
    if h[2]>max(h[0],h[4])*1.02 and abs(h[0]-h[4])/p<.02 and abs(l[1]-l[3])/p<.02 and cs[-1]<min(l[1],l[3]):res.add('HEAD_SHOULDERS_BREAK_PROXY')
    if l[2]<min(l[0],l[4])*.98 and abs(l[0]-l[4])/p<.02 and abs(h[1]-h[3])/p<.02 and cs[-1]>max(h[1],h[3]):res.add('INVERSE_HEAD_SHOULDERS_PROXY')
    if abs(a-b)<eps and abs(a)>eps:res.add('CHANNEL_UP_PROXY' if a>0 else 'CHANNEL_DOWN_PROXY')
    if min(cs[10:20])<cs[0]*.95 and cs[-1]>=cs[0]*.99:res.add('V_REVERSAL_PROXY')
    if average(width[-2:])<.5*average(width[:2]):res.add('VOLATILITY_CONTRACTION_PROXY')
    return res

def enrich(rec,engine,bridge=None):
    if not rec.get('qualified_50pct'):return []
    events=v1.analyze(rec,engine);bars=sorted(rec['bars'],key=lambda x:x['time']);day=rec['session_date'];prior=rec['prior_close'];session=[b for b in bars if datetime.fromtimestamp(b['time'],v1.ET).date().isoformat()==day];by={b['time']:i for i,b in enumerate(bars)};now={};hod=0.;lod=math.inf;ema={9:None,20:None,50:None};pv=vv=0.;prev=None;prevpat=set();range_ref=None;fvg=[];prev_sweep=None
    if not prior or prior<=0:return []
    def add(kind,f,t,target=None,direction=1,**extra):
        events.append(dict(event=kind,decision=t,features=dict(f),target=target,direction=direction,**extra,outcomes=v1.outcomes(session,t,f['price'],target,direction)))
    for i,b in enumerate(bars):
        t=b['time'];p=b['close'];today=datetime.fromtimestamp(t,v1.ET).date().isoformat()==day;old=ema.copy()
        for n in ema:ema[n]=p if ema[n] is None else ema[n]+2/(n+1)*(p-ema[n])
        if not today:prev=b;continue
        hod=max(hod,b['high']);lod=min(lod,b['low']);vv+=b['volume'];pv+=b['volume']*(b.get('vwap') or (b['high']+b['low']+p)/3)
        if hod<1.5*prior:prev=b;continue
        f=v1.features(bars,i,ema,pv/vv if vv else None,hod,lod,prior,{}, {},(rec.get('csma50'),rec.get('csma200')));w=bars[max(0,i-29):i+1];pat=patterns(w);pat0=v1.classify_pattern(w[-20:]);pat|={pat0} if pat0 else set()
        ret=[100*(x['close']/y['close']-1) for y,x in zip(w,w[1:])];sd=statistics.pstdev(ret[:-1]) if len(ret)>10 else 0
        f.update(patterns=sorted(pat),atr_pct=average([100*(x['high']-x['low'])/x['close'] for x in w[-14:]]),return_z=(ret[-1]-average(ret[:-1]))/sd if sd else None,ema_alignment='BULL' if ema[9]>ema[20]>ema[50] else 'BEAR' if ema[9]<ema[20]<ema[50] else 'MIXED',session_high=hod,session_low=lod,session_open=session[0]['open'] if session else None)
        pm=[x for x in session if x['time']<=t and datetime.fromtimestamp(x['time'],v1.ET).time()<v1.dt_time(9,30)];f.update(pmh=max((x['high'] for x in pm),default=None),pml=min((x['low'] for x in pm),default=None));now[t+60]=f
        for k in sorted(pat-prevpat):
            if k not in {'FALLING_WEDGE_PROXY','RISING_WEDGE_PROXY','COMPRESSION_PROXY','RANGE_PROXY'}:add(k,f,t+60)
        if prev and t-prev['time']==60:
            for n in ema:
                if prev['close']>=old[n] and p<ema[n]:add(f'EMA{n}_LOSS',f,t+60,direction=-1)
                if prev['close']<=old[n] and p>ema[n]:add(f'EMA{n}_RECLAIM',f,t+60)
            if f['downside_efficiency'] is not None and f['relative_volume'] is not None and f['relative_volume']>=1.5 and f['downside_efficiency']<.25 and p<b['open']:add('ABSORPTION_PROXY',f,t+60)
            if f['red_volume_ratio'] is not None and f['red_volume_ratio']<=.7 and f['acceleration_proxy'] is not None and f['acceleration_proxy']>0:add('SELLING_EXHAUSTION_PROXY',f,t+60)
            if range_ref:
                hi,lo,start=range_ref
                if t-start>1800:range_ref=None
                elif p>hi or p<lo:
                    add('RANGE_BREAK_UP_PROXY' if p>hi else 'RANGE_BREAK_DOWN_PROXY',f,t+60,direction=1 if p>hi else -1,range_high=hi,range_low=lo,range_age_minutes=(t-start)/60);range_ref=None
            if not range_ref and pat0=='RANGE_PROXY':range_ref=(max(x['high'] for x in w[-20:]),min(x['low'] for x in w[-20:]),t)
            if i>=2 and bars[i-2]['time']==t-120:
                if b['low']>bars[i-2]['high']:fvg.append((t,bars[i-2]['high'],b['low'],1))
                if b['high']<bars[i-2]['low']:fvg.append((t,b['high'],bars[i-2]['low'],-1))
            remaining=[]
            for start,lo,hi,direction in fvg:
                if start==t:remaining.append((start,lo,hi,direction));continue
                if (direction==1 and b['low']<=lo) or (direction==-1 and b['high']>=hi):add('FVG_FULL_FILL',f,t+60,direction=direction,fvg_age_minutes=(t-start)/60)
                elif t-start<7200:remaining.append((start,lo,hi,direction))
            fvg=remaining
        prev=b;prevpat=pat
    # Combine V1 event features with extra point-in-time data, without replacing pivot targets.
    for e in events:
        f=now.get(e['decision'],{});e['features']={**f,**e['features']}
        if e['event']=='DEMAND_TAP':
            i=by.get(e['decision']-60);z=e.get('zone_bottom');origin=e.get('zone_age_minutes');w=bars[max(0,i-19):i+1] if i is not None else [];e['consolidation_width_pct']=100*(max(x['high'] for x in w)-min(x['low'] for x in w))/e['features']['price'] if w else None
    events.sort(key=lambda e:(e['decision'],e['event']))
    # Canonical chart structure snapshots only on 15-minute baseline, demand and sweep decisions.
    if bridge:
        groups=collections.defaultdict(list)
        for e in events:
            if e['event'] in {'BASELINE','DEMAND_TAP','SELL_SIDE_SWEEP','BUY_SIDE_SWEEP'}:groups[e['decision']].append(e)
        for t,es in groups.items():
            f=es[0]['features'];snap=bridge([b for b in bars if b['time']+60<=t][-3250:],t,f['price'])
            for e in es:e['canonical_structure']=snap
            for x in snap:
                if es[0]['event']=='BASELINE' or any(e['event']=='BASELINE' for e in es):
                    if x.get('high') is not None:add('CANONICAL_'+x['tf']+'_HIGH_ABOVE',f,t,x['high'],1)
                    if x.get('low') is not None:add('CANONICAL_'+x['tf']+'_LOW_BELOW',f,t,x['low'],-1)
    return sorted(events,key=lambda e:(e['decision'],e['event']))

def groups(e):
    yield from ORIGINAL_BUCKETS(e);f=e['features'];k=e['event'];
    if e.get('target') is not None:
        distance=abs(e['target']/f['price']-1)*100;yield k+'/target_distance_'+str(sum(distance>=x for x in [2,5,10,20]))
    if k not in {'DEMAND_TAP','SELL_SIDE_SWEEP','BUY_SIDE_SWEEP','BASELINE','VWAP_LOSS','VWAP_RECLAIM'}:return
    for name,val in [('ema',f.get('ema_alignment')),('vwap',None if f.get('vwap') is None else 'ABOVE' if f['price']>=f['vwap'] else 'BELOW'),('gain',None if f.get('running_gain_pct') is None else '100+' if f['running_gain_pct']>=100 else '50-100'),('rvol',None if f.get('relative_volume') is None else 'HIGH' if f['relative_volume']>=1.5 else 'LOW')]:
        if val is not None:yield k+'/'+name+'_'+val
    if k=='DEMAND_TAP':
        for name,value,edges in [('width',e.get('zone_width_pct'),[3,8]),('age',e.get('zone_age_minutes'),[30,60,120]),('depth',e.get('penetration_pct'),[0,33,67,100]),('rsi',f.get('rsi14_simple'),[30,50,70])]:
            if value is not None:yield k+'/'+name+'_'+str(sum(value>=x for x in edges))
        for p in f.get('patterns',[]):yield k+'/'+p
        r=f.get('gap_retrace_pct');tap=e.get('session_tap');
        if r is not None:yield k+'/tap'+str(min(tap,4))+'_fib'+str(sum(r>=x for x in [0,23.6,38.2,50,61.8,78.6,100]))

def simulate(e,session):
    t=e['decision'];b=[x for x in session if t<=x['time']<t+1800]
    if len(b)<24 or not b or b[0]['time']!=t or session[-1]['time']+60<t+1800:return None
    entry=b[0]['open'];stop=entry*.98;target=entry*1.05;exit=b[-1]['close'];reason='TIMEOUT';end=b[-1]['time']+60
    for x in b:
        if x['low']<=stop:exit=min(x['open'],stop);reason='STOP';end=x['time']+60;break
        if x['high']>=target:exit=target;reason='TARGET';end=x['time']+60;break
    q=math.floor(min(2500/(entry*1.0025),100/(entry*(1.0025-.98*.9975))))
    if q<1:return None
    return dict(pnl=q*(exit*.9975-entry*1.0025),entry=entry,exit=exit,exit_reason=reason,end=end)

def vector(e):
    f=e['features'];p=f['price'];vals=[f.get('running_gain_pct'),f.get('gap_retrace_pct'),f.get('relative_volume'),f.get('rsi14_simple'),f.get('selling_velocity_5'),f.get('acceleration_proxy'),f.get('return_std20'),f.get('red_volume_ratio'),e.get('session_tap'),e.get('zone_width_pct'),e.get('penetration_pct'),e.get('zone_age_minutes')]+[None if f.get(x) is None else 100*(p/f[x]-1) for x in ('ema9','ema20','ema50','vwap')]
    return vals

def model(rows):
    # One first demand signal per symbol/session; chronological date split, not random.
    days=sorted({r['day'] for r in rows});n=len(days);cut=days[int(n*.7)] if n>=10 else None
    train=[r for r in rows if cut and r['day']<cut];test=[r for r in rows if cut and r['day']>=cut]
    status=dict(status='INSUFFICIENT_DATA',samples=len(rows),dates=n,train=len(train),holdout=len(test),target='5% before 2% within 30m, signal close, not fills')
    if len(train)<80 or len(test)<30 or len({r['y'] for r in train})<2:return status
    m=len(rows[0]['x']);means=[];scales=[]
    for j in range(m):
        v=[r['x'][j] for r in train if r['x'][j] is not None];means.append(average(v) or 0.);scales.append(statistics.pstdev(v) if len(v)>1 and statistics.pstdev(v)>1e-8 else 1.)
    def xform(r):return [1.]+[max(-8,min(8,(a-means[j])/scales[j])) if a is not None else 0 for j,a in enumerate(r['x'])]+[float(a is None) for a in r['x']]
    def pred(w,x):return 1/(1+math.exp(-max(-30,min(30,sum(a*b for a,b in zip(w,x))))))
    data=[(xform(r),r['y']) for r in train];w=[0.]*(1+2*m)
    for _ in range(150):
        g=[0.]*len(w)
        for x,y in data:
            d=pred(w,x)-y
            for j,a in enumerate(x):g[j]+=d*a
        w=[a-.1*(g[j]/len(data)+(.01*a if j else 0)) for j,a in enumerate(w)]
    base=average([r['y'] for r in train]);preds=[(pred(w,xform(r)),r['y']) for r in test];status.update(status='TRAINED_EXPLORATORY',cutoff=cut,holdout_brier=average([(p-y)**2 for p,y in preds]),baseline_brier=average([(base-y)**2 for p,y in preds]),holdout_accuracy=average([float((p>=.5)==bool(y)) for p,y in preds]),weights=w,means=means,scales=scales,feature_names=['gain','gap_retrace','rvol','rsi','velocity','accel','std','red_volume','tap','width','penetration','age','ema9_distance','ema20_distance','ema50_distance','vwap_distance']);return status

def summarize(paths):
    # V1 summary function uses a deterministic group generator; replace only in this process.
    orig=v1.buckets;v1.buckets=lambda e: dict.fromkeys(groups(e))
    try:rep=v1.summarize(paths)
    finally:v1.buckets=orig
    rep['version']=2;rep['notes']+=['V2: canonical structure snapshots at selected decisions on up to 650 bars per timeframe; pattern, range/battle-zone and volume proxies are not native Vela studies.','Candidate ranking uses training expectancy only; overlapping subgroups, repeated review and multiple testing mean holdout is exploratory, not independent validation.','No split audit or quote/order flow archive; do not treat these results as evidence of a live edge. Research model/backtest: date-ordered exploratory, no automatic changes.']
    trades=collections.defaultdict(list);dataset=[]
    for path in paths:
        a=v1.read(path);d=a['session_date'];first=None
        for e in a['events']:
            if e.get('simulation'):
                for k in set(groups(e)):
                    if k in ('BASELINE','DEMAND_TAP') or k.startswith('DEMAND_TAP/'):trades[k].append(dict(day=d,symbol=a['symbol'],decision=e['decision'],**e['simulation']))
            if first is None and e['event']=='DEMAND_TAP' and e['outcomes']['30']['valid']:first=e
        if first:dataset.append(dict(day=d,symbol=a['symbol'],decision=first['decision'],x=vector(first),y=int(first['outcomes']['30']['up5_before_down2']),chart_input=first.get('chart_input',[])))
    dates=sorted({r['day'] for rr in trades.values() for r in rr});cut=dates[int(.7*len(dates))] if len(dates)>=10 else None
    def stats(rs):
        n=len(rs);return dict(n=n,net=sum(r['pnl'] for r in rs),win_rate=sum(r['pnl']>0 for r in rs)/n if n else None,expectancy=average([r['pnl'] for r in rs]))
    out=[]
    for k,rs in sorted(trades.items()):
        keep=[];seen=set()
        for r in sorted(rs,key=lambda r:r['decision']):
            key=(r['day'],r['symbol'])
            if key not in seen:keep.append(r);seen.add(key)
        out.append(dict(group=k,all=stats(keep),train=stats([r for r in keep if cut and r['day']<cut]),holdout=stats([r for r in keep if cut and r['day']>=cut])))
    baseline=next((r['train']['expectancy'] for r in out if r['group']=='DEMAND_TAP'),None)
    candidates=[dict(group=r['group'],train_n=r['train']['n'],train_expectancy=r['train']['expectancy'],train_delta=r['train']['expectancy']-baseline,holdout_n=r['holdout']['n'],holdout_expectancy=r['holdout']['expectancy']) for r in out if baseline is not None and r['group'].startswith('DEMAND_TAP/') and r['train']['n']>=20 and r['train']['expectancy']>max(0,baseline)]
    candidates=sorted(candidates,key=lambda r:r['train_delta'],reverse=True)[:10]
    rep['research_backtest']=dict(cutoff=cut,rows=out,candidates=candidates,method='First qualifying event per group/symbol/day; next 1m open, 5% target, 2% stop, 30min, 25bps each side, no portfolio constraints; not the CSMA bot replay.')
    rep['research_model']=model(dataset);return rep,dataset

class Bridge:
    def __init__(self,bundle):self.bundle=bundle;self.p=None
    def __call__(self,bars,t,p):
        if self.p is None or self.p.poll() is not None:self.p=subprocess.Popen(['/usr/bin/node','--max-old-space-size=256',str(self.bundle)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,bufsize=1)
        try:
            self.p.stdin.write(json.dumps(dict(bars=bars,decision=t,price=p))+'\n');self.p.stdin.flush()
            with selectors.DefaultSelector() as sel:
                sel.register(self.p.stdout,selectors.EVENT_READ)
                if not sel.select(120):raise TimeoutError('Canonical chart engine timeout')
            r=json.loads(self.p.stdout.readline())
            if 'error' in r:raise RuntimeError(r['error'])
            return r['out']
        except Exception:
            self.close();raise
    def close(self):
        if self.p is not None:
            if self.p.poll() is None:
                self.p.terminate()
                try:self.p.wait(timeout=5)
                except subprocess.TimeoutExpired:self.p.kill();self.p.wait()
            self.p.stdin.close();self.p.stdout.close();self.p=None

def paper_execution():
    p=Path('/var/lib/adaline-csma-paper/trades.sqlite3')
    try:
        with sqlite3.connect(p.as_uri()+'?mode=ro',uri=True,timeout=2) as db:
            db.execute('PRAGMA query_only=ON');rows=[json.loads(x[0]) for x in db.execute('SELECT data FROM trades')]
    except (sqlite3.Error,OSError,ValueError):return dict(status='UNAVAILABLE')
    fills=[r for r in rows if r.get('entry_fill') and (r.get('signal') or {}).get('price')];closed=[r for r in rows if r.get('state')=='CLOSED' and isinstance(r.get('pnl'),(float,int))]
    return dict(status='AVAILABLE',records=len(rows),fills=len(fills),closed=len(closed),mean_entry_vs_signal_pct=average([100*(r['entry_fill']/r['signal']['price']-1) for r in fills]),mean_signal_to_fill_seconds=average([r['entry_time']-r['signal']['decision'] for r in fills if r.get('entry_time') and r['signal'].get('decision')]),gross_pnl=sum(r['pnl'] for r in closed),reasons=dict(collections.Counter(r.get('exit_reason','UNKNOWN') for r in closed)),skips=dict(collections.Counter(r.get('reason','UNKNOWN') for r in rows if r.get('state')=='SKIP')),note='Entry vs signal close, not a true execution slippage benchmark. No historical quotes retained.')

def cycle(root,engine,sha,bridge):
    if shutil.disk_usage(root).free<v1.MIN_FREE:raise RuntimeError('Low disk space')
    out=root/'analysis-v2';changed=set();n=0
    for path in sorted((root/'charts').glob('*/*.json.gz')):
        dest=out/'events'/path.parent.name/path.name;s=path.stat()
        if dest.exists():
            old=v1.read(dest)
            if old.get('source_mtime_ns')==s.st_mtime_ns and old.get('source_size')==s.st_size and old.get('engine_sha')==sha:continue
        try:
            a=v1.read(path)
            if a.get('schema_version')!=1 or not a.get('session_window_complete'):continue
            ev=enrich(a,engine,bridge);session=[b for b in a['bars'] if datetime.fromtimestamp(b['time'],v1.ET).date().isoformat()==a['session_date']]
            first_demand=next((e for e in ev if e['event']=='DEMAND_TAP' and e['outcomes']['30']['valid']),None)
            if first_demand:first_demand['chart_input']=[b for b in a['bars'] if b['time']+60<=first_demand['decision']][-60:]
            for e in ev:
                if e['event'] in ('BASELINE','DEMAND_TAP'):e['simulation']=simulate(e,session)
            v1.write(dest,dict(version=2,symbol=a['symbol'],session_date=a['session_date'],source_mtime_ns=s.st_mtime_ns,source_size=s.st_size,engine_sha=sha,events=ev),True);changed.add(path.parent.name);n+=1;v1.log('ANALYZED_V2',symbol=a['symbol'],events=len(ev))
        except Exception as exc:v1.log('ANALYSIS_ERROR_V2',file=path.name,error=str(exc)[:200])
        if n>=5:break
    paths=list((out/'events').glob('*/*.json.gz'))
    if n or not (out/'report.json').exists():
        rep,data=summarize(paths);rep['paper_execution']=paper_execution() if root==ROOT else {'status':'SYNTHETIC'};v1.write(out/'report.json',rep);v1.write(out/'training'/'dataset.json.gz',dict(version=2,feature_names=['gain','gap_retrace','rvol','rsi','velocity','accel','std','red_volume','tap','width','penetration','age','ema9_distance','ema20_distance','ema50_distance','vwap_distance'],features='point-in-time numerical features x and preceding 60 candles chart_input; future binary outcome y separate',rows=data),True)
        for d in changed:
            rep,_=summarize([p for p in paths if p.parent.name==d]);v1.write(out/'daily'/f'{d}.json',rep)
    if root==ROOT and not n:
        rep=v1.read(out/'report.json');execution=paper_execution()
        if rep.get('paper_execution')!=execution:rep['paper_execution']=execution;v1.write(out/'report.json',rep)
    v1.log('HEARTBEAT_V2',analyzed=n,archived_sessions=len(paths))

def selftest():
    v1.selftest();t=int(datetime(2026,1,5,4,tzinfo=v1.ET).timestamp());bars=[dict(time=t+i*60,open=2+i*.001,high=2.02+i*.001,low=1.98+i*.001,close=2+i*.001,volume=100) for i in range(145)];a=dict(symbol='TEST',session_date='2026-01-05',prior_close=1,qualified_50pct=True,bars=bars,csma50=1,csma200=3,schema_version=1,session_window_complete=True)
    with tempfile.TemporaryDirectory() as d:
        r=Path(d);v1.write(r/'charts'/'2026-01-05'/'TEST.json.gz',a,True);cycle(r,lambda x,max_bars:[],'test',None);rep=v1.read(r/'analysis-v2'/'report.json');assert rep['events'] and rep['version']==2 and rep['research_backtest']['rows'];assert rep['research_model']['status']=='INSUFFICIENT_DATA';cycle(r,lambda x,max_bars:[],'test',None)
    assert all(b['time']+60<=e['decision'] for e in enrich(a,lambda x,max_bars:[]) for b in e.get('chart_input',[]))
    assert model([])['status']=='INSUFFICIENT_DATA'
    fixture=[dict(day=f'2026-01-{d:02d}',x=[float(j%2)]*16,y=j%2) for d in range(1,16) for j in range(12)]
    assert model(fixture)['status']=='TRAINED_EXPLORATORY'
    print('RESEARCH V2 SELFTEST OK',flush=True)

if __name__=='__main__':
    if '--selftest' in sys.argv:selftest();sys.exit(0)
    from app.services.demand_zone_alert_service import build_active_demand_zones as engine
    sha=hashlib.sha256(Path(inspect.getsourcefile(engine)).read_bytes()).hexdigest()
    if sha!='ee9a2d7e4d9bc9b07079cc7baab7348515c27a3a2010bc515ec5d721bca37854':raise RuntimeError('Demand engine changed')
    sha=hashlib.sha256((sha+hashlib.sha256(BUNDLE.read_bytes()).hexdigest()+hashlib.sha256(Path(__file__).read_bytes()).hexdigest()).encode()).hexdigest()
    import fcntl
    with (ROOT/'analyst.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        bridge=Bridge(BUNDLE)
        try:
            while True:
                try:cycle(ROOT,engine,sha,bridge)
                except Exception as e:v1.log('ANALYST_ERROR_V2',error=str(e)[:200])
                time.sleep(900)
        finally:bridge.close()
