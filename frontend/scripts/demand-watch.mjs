import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

const hooks=registerHooks({resolve(name,ctx,next){
  return next(name.startsWith('.')&&!name.endsWith('.ts')?name+'.ts':name,ctx);
}});
const {buildCanonicalStructureSnapshot}=await import('../src/components/chart/studies/StructureStudy.ts');
const {chartDemandZones}=await import('../src/components/chart/DemandZoneEngine.ts');
const {protectionBoxes}=await import('../src/components/chart/vela/OriginalProtectedLow.ts');
const {MarketNarrativeEngine}=await import('../src/trading/narrative/MarketNarrativeEngine.ts');
hooks.deregister();

const periods={'1m':60,'5m':300,'15m':900,'1h':3600};
export function bullishChange(bars,snapshot,tf='5m'){
  const i=snapshot.asOfIndex, b=bars[i];
  const point=snapshot.breaks.filter(x=>x.index===i && x.referenceIndex<i &&
    x.side==='high' && ['CHoCH','mCHoCH','iCHoCH','BOS','mBOS','iBOS'].includes(x.label) &&
    b.close>x.price && !snapshot.lines.some(l=>l.id===x.id&&l.pending))
    .sort((a,b)=>Number(a.layer==='internal')-Number(b.layer==='internal'))[0];
  return point?{at:(b.time+periods[tf])*1000,price:point.price,close:b.close,label:point.label}:null;
}

// Input is a sorted batch of completed native candles. Reserve a live slot,
// exactly as Vela does, without treating an incomplete bar as a break.
export function demandWatch(rows,tf='5m'){
  return demandSnapshot(rows,tf).zones;
}

export function demandSnapshot(rows,tf='5m'){
  const seconds=periods[tf];
  if(!Number.isInteger(seconds))throw Error('Unsupported demand timeframe');
  const history=rows.slice(-1499).map(b=>({...b,time:b.time/1000}));
  const last=history.at(-1);
  if(!last)return {zones:[],change:null};
  history.push({time:last.time+seconds,open:last.close,high:last.close,low:last.close,close:last.close,volume:0});
  const bases=protectionBoxes(history.map(b=>({...b,time:b.time*1000})),tf);

  const bars=history.slice(-1000);
  const snapshot=buildCanonicalStructureSnapshot(bars);
  const change=bullishChange(bars,snapshot,tf);
  const radar=tf==='5m'?discovery(bars,snapshot):undefined;
  if(!bases.length)return {zones:[],change,radar};
  const displayed=chartDemandZones(bars,snapshot,Math.min(...bases.map(b=>b.t)));
  const zones=displayed
    .filter(({zone:z})=>z.active&&z.confirmationIndex<=snapshot.asOfIndex&&z.top>z.bottom)
    .map(({zone:z})=>{
      const confirmed=(bars[z.confirmationIndex].time+seconds)*1000;
      const touched=last.time*1000>=confirmed && last.low<=z.top && last.high>=z.bottom;
      return {tf,id:'vela'+seconds/60+':'+bars[z.originIndex].time+':'+z.bottom+':'+z.top,
        bottom:z.bottom,top:z.top,layer:z.layer,active:true,confirmed,
        touch:touched?last.time*1000:null,change:change&&change.at>confirmed?change:null};
    });
  let idea;
  try { idea=MarketNarrativeEngine.reviewDemand(bars,tf,snapshot,displayed.map(d=>d.zone)); }
  catch(err){ console.error("Demand story unavailable",String(err)); }
  return {zones,change,idea,radar};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const batch=JSON.parse(readFileSync(0,'utf8'));
  const calculate=process.argv[3]==='--signals'?demandSnapshot:demandWatch;
  process.stdout.write(JSON.stringify(Object.fromEntries(
    Object.entries(batch).map(([symbol,rows])=>[symbol,calculate(rows,process.argv[2])]))));
}

function discovery(bars,snap){
  const n=snap.asOfIndex;
  if(n<1)return;
  const b=bars[n];
  const prior=bars.slice(Math.max(0,n-20),n);
  const low=snap.confirmedPoints.filter(p=>p.side==='low'&&p.layer!=='internal'&&p.confirmationIndex<n)
    .sort((a,b)=>b.index-a.index)[0];
  const reasons=[];
  if(low && b.low<low.wickPrice && b.close>low.wickPrice &&
    bars.slice(low.index+1,n).every(x=>x.low>=low.wickPrice))reasons.push('Swing low swept and reclaimed');
  if(prior.length===20){
    if(b.high>Math.max(...prior.map(x=>x.high)))reasons.push('New 20-bar high');
    if(b.volume>3*prior.reduce((s,x)=>s+x.volume,0)/20)reasons.push('Volume above 3× average');
  }
  return {asOf:(b.time+300)*1000,price:b.close,reasons};
}
