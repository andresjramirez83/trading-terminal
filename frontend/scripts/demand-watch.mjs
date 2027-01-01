import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

const hooks=registerHooks({resolve(name,ctx,next){
  return next(name.startsWith('.')&&!name.endsWith('.ts')?name+'.ts':name,ctx);
}});
const {buildCanonicalStructureSnapshot}=await import('../src/components/chart/studies/StructureStudy.ts');
const {chartDemandZones}=await import('../src/components/chart/DemandZoneEngine.ts');
const {protectionBoxes}=await import('../src/components/chart/vela/OriginalProtectedLow.ts');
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
  if(!bases.length)return {zones:[],change};
  const zones=chartDemandZones(bars,snapshot,Math.min(...bases.map(b=>b.t)))
    .filter(({zone:z})=>z.active&&z.confirmationIndex<=snapshot.asOfIndex&&z.top>z.bottom)
    .map(({zone:z})=>{
      const confirmed=(bars[z.confirmationIndex].time+seconds)*1000;
      const touched=last.time*1000>=confirmed && last.low<=z.top && last.high>=z.bottom;
      return {tf,id:'vela'+seconds/60+':'+bars[z.originIndex].time+':'+z.bottom+':'+z.top,
        bottom:z.bottom,top:z.top,layer:z.layer,active:true,confirmed,
        touch:touched?last.time*1000:null,change:change&&change.at>confirmed?change:null};
    });
  return {zones,change};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const batch=JSON.parse(readFileSync(0,'utf8'));
  const calculate=process.argv[3]==='--signals'?demandSnapshot:demandWatch;
  process.stdout.write(JSON.stringify(Object.fromEntries(
    Object.entries(batch).map(([symbol,rows])=>[symbol,calculate(rows,process.argv[2])]))));
}
