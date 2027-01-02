// Completed extended sessions only. The last real bar is the decision bar.
import {registerHooks} from 'node:module';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const hooks=registerHooks({resolve(n,c,next){
  return next(n.startsWith('.')&&!n.endsWith('.ts')?n+'.ts':n,c);
}});
const {buildCanonicalStructureSnapshot:snapshot}=await import('../src/components/chart/studies/StructureStudy.ts');
const {bosZones}=await import('../src/components/chart/vela/BosZones.ts');
const {buildAutomaticDemandZones}=await import('../src/components/chart/DemandZoneEngine.ts');
hooks.deregister();

const round=n=>Number(n.toFixed(6));
const day=b=>new Date(b.time*1000).toISOString().slice(0,10);

// Prefer the most recent repeated wick beyond the band. Require separate tests.
function obstacle(bars,origin,edge,dir){
  const wick=b=>dir===1?b.high:b.low;
  for(let i=origin-1;i>=Math.max(0,origin-30);i--){
    const a=wick(bars[i]);
    if(dir*(a-edge)<=0)continue;
    for(let j=i-5;j>=Math.max(0,origin-30);j--){
      const b=wick(bars[j]);
      if(dir*(b-edge)<=0||Math.abs(a-b)>a*.0125)continue;
      const step=a>=1?.01:.0001;
      const price=round(Math.round((a+b)/(2*step)+1e-8)*step);
      if(dir*(price-edge)>0)return {price,tests:[day(bars[j]),day(bars[i])]};
    }
  }
}

function buffered(level,dir){
  // Illustrative risk references, never broker orders. Next grid point outside.
  const step=level>=1&&level<10?.05:level>=10?.1:.0001;
  const tick=dir===1?Math.ceil(level/step-1e-8)-1:Math.floor(level/step+1e-8)+1;
  return round(tick*step);
}

export function dailyIdea(rows){
  const bars=rows.map(b=>({...b,time:b.time/1000}));
  const n=bars.length-1, b=bars[n];
  if(n<6||!(b.volume>0))return null;
  // Reserve the decision bar as the live slot for the pre-sweep snapshot.
  const prior=snapshot(bars);
  const hits=prior.confirmedPoints.filter(p=>{
    if(p.layer==='internal'||p.confirmationIndex>=n||p.index>=n)return false;
    const q=p.wickPrice;
    return p.side==='low' ? b.low<q&&b.close>q&&bars.slice(p.index+1,n).every(x=>x.low>=q)
      : b.high>q&&b.close<q&&bars.slice(p.index+1,n).every(x=>x.high<=q);
  });
  if(!hits.length||new Set(hits.map(p=>p.side)).size>1)return null;
  const dir=hits[0].side==='low'?1:-1, long=dir===1;
  const point=hits.sort((a,b)=>dir*(a.wickPrice-b.wickPrice))[0];
  const swing=point.wickPrice, extreme=long?b.low:b.high, entry=b.close;
  const full=[...bars,{time:b.time+86400,open:entry,high:entry,low:entry,close:entry,volume:0}];
  const structure=snapshot(full);
  const zones=long?bosZones(full,structure).filter(z=>z.side==='supply'&&z.reaction.active)
    :buildAutomaticDemandZones(full,{structure}).filter(z=>z.active);
  const near=z=>long?z.bottom:z.top, far=z=>long?z.top:z.bottom;
  const zone=zones.filter(z=>z.confirmationIndex<=n&&dir*(near(z)-entry)>0&&z.top>z.bottom)
    .sort((a,b)=>dir*(near(a)-near(b))||Number(a.internal)-Number(b.internal))[0];
  const targets=[];
  if(zone){
    const name=long?'Supply':'Demand';
    targets.push({label:name+' tap',price:near(zone)},{label:name+' sweep',price:far(zone),strict:true});
    const next=obstacle(bars,zone.originIndex,far(zone),dir);
    if(next)targets.push({...next,label:long?'Prior resistance':'Prior support'});
  }
  const stops=[entry,swing,extreme].map((level,i)=>{
    const price=buffered(level,dir),risk=round(dir*(entry-price));
    return {label:['Body','Swing','Wick'][i],price,risk,
      ratios:targets.map(t=>Number((dir*(t.price-entry)/risk).toFixed(2)))};
  }).filter(s=>s.price>0&&s.risk>0);
  return {day:day(b),side:long?'Long':'Short',entry,swing,extreme,
    swingDay:day(bars[point.index]),known:day(bars[point.confirmationIndex]),
    zoneDay:zone&&day(bars[zone.originIndex]),targets,stops};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const out={};
  for(const [s,rows] of Object.entries(JSON.parse(readFileSync(0,'utf8')))){
    const idea=dailyIdea(rows);
    if(idea)out[s]=idea;
  }
  process.stdout.write(JSON.stringify(out));
}
