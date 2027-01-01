// Only the phone route is filtered. Keep the raw detections for chart review.
export const minShares=100000, minDollars=100000;
const minute=60;
export function quality(rows,end,wickAt){
  const recent=rows.filter(b=>b.time>=end-15*minute&&b.time<end);
  if(recent.length<13||recent.at(-1).time!==end-minute)return {reason:'sparse'};
  if(!recent.some(b=>b.time===wickAt))return {reason:'stale'};
  let shares=0,dollars=0,flat=0,largest=0;
  const ranges=[];
  for(const [i,b] of recent.entries()){
    const {open,high,low,close,volume}=b;
    if(![open,high,low,close,volume].every(x=>Number.isFinite(x)&&x>0)||
       low>Math.min(open,close)||high<Math.max(open,close))return {reason:'invalid'};
    const prev=recent[i-1];
    if(prev&&(b.time-prev.time>120||b.time<=prev.time||Math.abs(open/prev.close-1)>.05))
      return {reason:'gap'};
    if(high===low)flat++;
    ranges.push((high-low)/close);
    shares+=volume;
    dollars+=volume*(b.vwap>=low&&b.vwap<=high?b.vwap:close);
    largest=Math.max(largest,volume);
  }
  if(flat>=3)return {reason:'flat'};
  if(shares<minShares||dollars<minDollars)return {reason:'volume'};
  if(largest>shares*.6)return {reason:'isolated volume'};
  ranges.sort((a,b)=>a-b);
  if(ranges.at(-1)>Math.max(.05,8*ranges[Math.floor(ranges.length/2)]))return {reason:'range spike'};
  return {shares,dollars:Math.round(dollars)};
}

export function selectSweeps(state,rows,end,events){
  const window=state.minuteWindow??=[];
  for(const b of rows)if(b.time>=end-900&&b.time<end&&b.time>(window.at(-1)?.time??0))window.push(b);
  while(window.length&&window[0].time<end-900)window.shift();
  const latest=window.at(-1);
  const pending=state.phonePending??=[];
  for(const e of events){
    if(e.major)continue;
    const distinct=new Set(e.hits.map(h=>h.price)).size;
    if(distinct>=2&&e.hits.some(h=>/swing L$/i.test(h.label)))continue; // owned by major detector
    if(distinct<2&&!e.hits.some(h=>/^(PDL|PWL|(?:1H|4H|1D|1W) swing L)$/i.test(h.label)))continue;
    pending.push({hits:e.hits,low:e.low,wickAt:e.at-60,reclaim:Math.max(...e.hits.map(h=>h.price))});
  }
  state.phonePending=pending.filter(p=>{
    if(p.wickAt<end-900||window.some(b=>b.time>p.wickAt&&b.low<p.low))return false;
    if(!latest||latest.time!==end-60||latest.close<=p.reclaim)return true;
    events.push({...p,at:end,tf:1,significant:true});
    return false;
  });
  for(const e of events){
    if(!e.major&&!e.significant)continue;
    e.quality=quality(window,end,e.wickAt);
  }
  return events;
}
