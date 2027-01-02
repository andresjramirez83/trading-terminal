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
const {dailySqueezeWatches}=await import('../src/components/chart/vela/InternalProtectedHigh.ts');
hooks.deregister();

const round=n=>Number(n.toFixed(6));
const day=b=>new Date(b.time*1000).toISOString().slice(0,10);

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
  // Fixed identities even if one reference is unavailable or behind the entry.
  const add=(id,label,price,strict=false)=>{
    if(Number.isFinite(price)&&dir*(price-entry)>0)targets.push({id,label,price,strict});
  };
  const name=long?'Supply':'Demand';
  if(zone)add(1,name+' tap',near(zone));
  add(2,long?'Previous day high':'Previous day low',long?b.high:b.low);
  if(zone)add(3,name+' sweep',far(zone),true);
  const previous=bars[n-1];
  add(4,long?'Prior candle high':'Prior candle low',long?previous.high:previous.low);
  const closes=bars.slice(-50).map(x=>x.close);
  if(closes.length===50)add(5,'Yellow CSMA 50',round(closes.reduce((x,y)=>x+y,0)/50));
  // Independent overhead objectives can remain open after the original T1–T5.
  const squeeze=long?dailySqueezeWatches(full,structure.confirmedPoints,n,structure.breaks)
    .filter(z=>z.taken===undefined&&z.top>entry)
    .map(z=>({bottom:z.bottom,top:z.top,reference:z.reference,origin:day(bars[z.origin]),
      retest:day(bars[z.retest]),ready:day(bars[z.ready])})):[];
  const stops=[entry,swing,extreme].map((level,i)=>{
    const price=buffered(level,dir),risk=round(dir*(entry-price));
    return {label:['Body','Swing','Wick'][i],price,risk,
      ratios:targets.map(t=>Number((dir*(t.price-entry)/risk).toFixed(2)))};
  }).filter(s=>s.price>0&&s.risk>0);
  return {model:2,squeeze,priorDay:day(previous),day:day(b),side:long?'Long':'Short',entry,swing,extreme,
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
