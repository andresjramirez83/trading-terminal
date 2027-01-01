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

export function bullishChange(bars,snapshot){
  const i=snapshot.asOfIndex, b=bars[i];
  const point=snapshot.breaks.filter(x=>x.index===i && x.referenceIndex<i &&
    x.side==='high' && ['CHoCH','mCHoCH','iCHoCH','BOS','mBOS','iBOS'].includes(x.label) &&
    b.close>x.price && !snapshot.lines.some(l=>l.id===x.id&&l.pending))
    .sort((a,b)=>Number(a.layer==='internal')-Number(b.layer==='internal'))[0];
  return point?{at:(b.time+300)*1000,price:point.price,close:b.close,label:point.label}:null;
}

// Input is a sorted batch of completed 5m candles. Reserve a live slot,
// exactly as Vela does, without treating an incomplete bar as a break.
export function demandWatch(rows){
  const history=rows.slice(-1499).map(b=>({...b,time:b.time/1000}));
  const last=history.at(-1);
  if(!last)return [];
  history.push({time:last.time+300,open:last.close,high:last.close,low:last.close,close:last.close,volume:0});
  const bases=protectionBoxes(history.map(b=>({...b,time:b.time*1000})),'5m');
  if(!bases.length)return [];
  const bars=history.slice(-1000);
  const snapshot=buildCanonicalStructureSnapshot(bars);
  const change=bullishChange(bars,snapshot);
  return chartDemandZones(bars,snapshot,Math.min(...bases.map(b=>b.t)))
    .filter(({zone:z})=>z.active&&z.confirmationIndex<=snapshot.asOfIndex&&z.top>z.bottom)
    .map(({zone:z})=>{
      const confirmed=(bars[z.confirmationIndex].time+300)*1000;
      const touched=last.time*1000>=confirmed && last.low<=z.top && last.high>=z.bottom;
      return {id:'vela5:'+bars[z.originIndex].time+':'+z.bottom+':'+z.top,
        bottom:z.bottom,top:z.top,layer:z.layer,active:true,confirmed,
        touch:touched?last.time*1000:null,change:change&&change.at>confirmed?change:null};
    });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const batch=JSON.parse(readFileSync(0,'utf8'));
  process.stdout.write(JSON.stringify(Object.fromEntries(
    Object.entries(batch).map(([symbol,rows])=>[symbol,demandWatch(rows)]))));
}
