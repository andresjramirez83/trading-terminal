import {selectSweeps} from './sweep-quality.mjs';
import {registerHooks} from 'node:module';
const hooks=registerHooks({resolve(name,ctx,next){
  return next(name.startsWith('.')&&!name.endsWith('.ts')?name+'.ts':name,ctx);
}});
const {sessionStamp}=await import('../src/components/chart/vela/SessionStamp.ts');
const {advanceMajorLows}=await import('../src/components/chart/vela/MajorSweepLow.ts');
const {aggregateLiquidityHistory}=await import('../src/components/chart/LiquidityHistory.ts');
const {buildHigherTimeframeLiquidityLevels}=await import('../src/components/chart/analysis/LiquiditySweepEngine.ts');
hooks.deregister();

function context(hourly,end){
  const hour=hourly.filter(b=>b.time+3600<=end).slice(-1200).map(bar=>({bar,closedAt:bar.time+3600}));
  const levels=buildHigherTimeframeLiquidityLevels(hour,'1h',end);
  for(const tf of ['4h','1d','1w']){
    const history=aggregateLiquidityHistory(hour,tf,end);
    levels.push(...buildHigherTimeframeLiquidityLevels(history,tf,end));
  }
  return {levels};
}

// Prices and timestamps in this streaming book use dollars and Unix seconds.
export function book(){
  return {recent:[],levels:[],ranges:{},frames:[1,5,15].map(tf=>({tf,tail:[],rising:false,pending:[],wicks:{pivots:[]}}))};
}
function add(s,label,price,at,until=null,tf=0){
  if(!(price>0))return;
  if(!label.endsWith('swing L'))s.levels=s.levels.filter(l=>l.label!==label);
  else if(s.levels.some(l=>l.label===label&&l.price===price&&l.tf===tf))return;
  s.levels.push({label,price,at,until,tf,high:false});
}
export function references(hourly,end){
  const ctx=context(hourly,end);
  const out=[];
  for(const l of ctx.levels){
    if(l.side!=='sell-side')continue;
    const label=l.source==='htf-swing'?l.label.split(' ')[0]+' swing L':l.label;
    if(label==='PDL'||label==='PWL')continue; // rolling sessions below
    if(hourly.some(b=>b.time>=l.availableAt&&b.low<l.price))continue;
    out.push({label,price:l.price,at:l.availableAt,high:false,tf:0});
  }
  return out;
}
export function mergeRefs(s,refs){
  for(const l of refs){
    if(s.recent.some(b=>b.time>=l.at&&b.low<l.price))continue;
    if(s.levels.some(x=>x.label===l.label&&x.at>=l.at&&x.price===l.price))continue;
    add(s,l.label,l.price,l.at);
  }
}
function range(s,key,start,end,b,until=null){
  if(b.time<start||b.time>=end)return;
  const old=s.ranges[key];
  s.ranges[key]={low:old?.end===end?Math.min(old.low,b.low):b.low,end,until};
}
function roll(s,b){
  for(const [key,r] of Object.entries(s.ranges)){
    if(r.end>b.time)continue;
    add(s,key,r.low,r.end,r.until);
    delete s.ranges[key];
  }
  const {minute,day,early}=sessionStamp(b.time*1000);
  const midnight=b.time-minute*60, open=midnight+3600, close=midnight+(early?600:780)*60;
  const hour=Math.floor(b.time/3600)*3600;
  range(s,'1H L',hour,hour+3600,b);
  const weekday=(day+4)%7;
  if(weekday===0||weekday===6||minute<60||minute>=1020)return;
  const end=open+57600, bell=midnight+390*60;
  const four=open+Math.floor((b.time-open)/14400)*14400;
  range(s,'4H L',four,four+14400,b);
  range(s,'PML',open,bell,b,end);
  range(s,'RTHL',bell,close,b,end);
  range(s,'PDL',open,end,b);
  range(s,'PWL',open-(weekday-1)*86400,end+(5-weekday)*86400,b);
}
function finish(s,f,events){
  const b=f.bar;
  if(!b)return;
  f.tail.push([b.low,b.high]);
  if(f.tail.length>50){
    const [lo,hi]=f.tail.shift();
    const high=f.tail.every(x=>x[1]<hi);
    if(high)f.rising=false;
    else if(!f.rising&&f.tail.every(x=>x[0]>lo)){
      f.rising=true;
      add(s,f.tf+'m swing L',lo,b.time+f.tf*60,null,f.tf);
    }
  }
  f.pending=f.pending.filter(z=>z.floor<=b.low);
  advanceMajorLows(f.pending,b,b.hits,f.wicks??={pivots:[]});
  for(const z of f.pending)if(z.time===b.time)z.wickAt=b.wickAt;
  for(const z of f.pending)if(z.confirmedAt!==undefined)
    events.push({tf:f.tf,major:true,...z,at:b.time+f.tf*60});
  f.pending=f.pending.filter(z=>z.confirmedAt===undefined);
  f.bar=null;
}
export function step(s,b,frames=s.frames){
  const events=[];
  for(const f of frames)if(f.bar&&f.bar.time+60*f.tf<=b.time)finish(s,f,events);
  roll(s,b);
  const hits=[];
  s.levels=s.levels.filter(l=>{
    if(l.until&&b.time>=l.until)return false;
    if(l.at>b.time||b.low>=l.price)return true;
    if(b.high>=l.price)hits.push(l);
    return false;
  });
  if(hits.length)events.push({at:b.time+60,low:b.low,hits});
  for(const f of frames){
    const period=f.tf*60;
    const bar=f.bar??={time:Math.floor(b.time/period)*period,low:b.low,high:b.high,hits:[]};
    if(bar.wickAt===undefined||b.low<bar.low)bar.wickAt=b.time;
    bar.low=Math.min(b.low,bar.low);
    bar.high=Math.max(b.high,bar.high);
    bar.close=b.close;
    bar.hits.push(...hits.filter(l=>(!l.tf||l.tf===f.tf)&&l.at<=bar.time));
    if(b.time+60>=bar.time+period)finish(s,f,events);
  }
  return events;
}

export function seed(minutes,quarters,hourly,end){
  const s=book();
  // Use older 15m candles only for their own structure. Never feed them
  // to smaller frames or issue alerts while rebuilding state.
  const cut=minutes.length?Math.floor(minutes[0].time/900)*900:end;
  for(const b of quarters)if(b.time<cut)step(s,b,[s.frames[2]]);
  for(const b of minutes)step(s,b);
  s.recent=minutes.filter(b=>b.time>=end-7200).map(({time,low})=>({time,low}));
  const boundary=Math.floor(end/3600)*3600;
  mergeRefs(s,references(hourly.filter(b=>b.time<boundary),boundary));
  s.minuteWindow=minutes.filter(b=>b.time>=end-900&&b.time<end);
  s.next=end;
  return s;
}

export function ingest(s,rows,end){
  const events=[];
  for(const b of rows){
    if(b.time<s.next||b.time>=end)continue;
    s.recent.push({time:b.time,low:b.low});
    events.push(...step(s,b));
  }
  for(const f of s.frames)if(f.bar&&f.bar.time+f.tf*60<=end)finish(s,f,events);
  s.recent=s.recent.filter(b=>b.time>=end-7200);
  s.next=end;
  return selectSweeps(s,rows,end,events.filter(e=>e.at===end));
}
