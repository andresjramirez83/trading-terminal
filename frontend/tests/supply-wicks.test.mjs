import test from 'node:test'
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import {bosZones,supplyDrawings} from '../src/components/chart/vela/BosZones.ts'
const hooks=registerHooks({resolve(s,c,next){return next(s.startsWith('.')&&!s.endsWith('.ts')?s+'.ts':s,c)}})
const {buildCanonicalStructureSnapshot}=await import('../src/components/chart/studies/StructureStudy.ts')
const {demandLegStart}=await import('../src/components/chart/DemandZoneEngine.ts')
hooks.deregister()
const bars=a=>a.map(([open,high,low,close],i)=>({open,high,low,close,time:1800000000+i*300,volume:100}))
const sample=bars([[4,4.93,3.9,4.5],[3.5,3.6,3.01,3.2],[3.2,3.5,3.12,3.45],
 [3.43,3.56,3.41,3.5201],[3.5297,3.56,3.08,3.16],[3.14,3.2,3.01,3.1],
 [3.1,3.25,2.77,3.15],[3.2,3.67,3.15,3.61],[3.61,3.7,3.42,3.55],[3.55,3.55,3.2,3.3]])
const snap=(n,layer='external')=>({asOfIndex:n,confirmedPoints:[{side:'low',layer,index:1,confirmationIndex:2}],lines:[],breaks:[]})
const draw=(s,rows=sample)=>supplyDrawings(rows,s.asOfIndex,bosZones(rows,s))
test('equal low and forming lower wick do not qualify, closed wick confirms full last green',()=>{
 assert.deepEqual(draw(snap(5)),[])
 const [d]=draw(snap(6))
 assert.deepEqual([d.zone.originIndex,d.zone.bottom,d.zone.top,d.zone.confirmationIndex,d.extend],[3,3.41,3.56,6,true])
 assert.equal(draw(snap(6,'internal'))[0].zone.internal,true)
 const late=snap(6)
 late.confirmedPoints[0].confirmationIndex=6
 assert.deepEqual(draw(late),[])
})
test('an earlier internal break cannot move the main confirmation forward',()=>{
 const rows=bars([[4.5,4.93,4,4.2],[3.02,3.26,3.01,3.26],[3.38,3.48,3.33,3.47],
   [3.46,3.5,3.37,3.42],[3.43,3.56,3.41,3.5201],[3.5297,3.56,3.08,3.16],[3.14,3.2,2.77,2.8]])
 const s=snap(6)
 s.confirmedPoints.push({side:'low',layer:'internal',index:2,confirmationIndex:3})
 s.breaks.push({id:'b',side:'low',index:6,referenceIndex:1,layer:'external',label:'BOS',price:3.01})
 assert.deepEqual(draw(s,rows).map(d=>[d.zone.originIndex,d.zone.confirmationIndex,d.zone.broken]),[[4,6,3.01]])
})
test('failure ends the original box and reclaim restores it without duplication',()=>{
 assert.deepEqual(draw(snap(8)).map(d=>[d.end,d.extend]),[[7,false]])
 assert.deepEqual(draw(snap(9)).map(d=>[d.zone.originIndex,d.extend]),[[3,true]])
})
test('CPOP external BOS draws both zones and preserves the first displacement',()=>{
 const rows=bars([[4.04,4.285,3.72,4.21],[4.4,4.93,4.32,4.67],[4.6791,4.7186,4.2901,4.3722],
 [4.38,4.44,4.1301,4.2601],[4.26,4.3999,4.15,4.29],[4.3,4.31,3.91,3.92],
 [3.91,4.15,3.91,3.9588],[3.9588,4.2,3.79,4.0651],[4.0616,4.0999,3.9401,3.965],
 [3.95,4.03,3.64,3.7311],[3.75,3.75,3.46,3.4693],[3.0199,3.26,3.01,3.26],
 [3.43,3.56,3.41,3.5201],[3.5297,3.56,3.08,3.16],[3.14,3.2,2.77,2.8]])
 const s={asOfIndex:14,confirmedPoints:[],lines:[],breaks:[
 {id:'a',side:'low',index:10,referenceIndex:0,layer:'external',label:'CHoCH',price:3.72},
 {id:'b',side:'low',index:14,referenceIndex:11,layer:'external',label:'BOS',price:3.01}]}
 assert.deepEqual(draw(s,rows).map(d=>[d.zone.originIndex,d.zone.bottom,d.zone.top]),[[4,4.15,4.3999],[12,3.41,3.56]])
})
test('CPOP real server drawing list retains 09:45 and 12:05 PT',{skip:process.env.ADALINE_WICK_REPLAY!=='1'},async()=>{
 const at=t=>Date.parse('2026-12-31T'+t+':00-08:00')/1000
 const rows=[]
 for(const day of ['29','30','31']){
   const response=await fetch('http://127.0.0.1:8000/bars?symbol=CPOP&timeframe=5m&session=extended&date=2026-12-'+day+'&limit=5000',{signal:AbortSignal.timeout(20000)})
   assert.ok(response.ok)
   const data=await response.json()
   assert.equal(data.trading_date,'2026-12-'+day)
   for(const b of data.bars)rows.push({...b,time:b.time>1e11?b.time/1000:b.time})
 }
 rows.sort((a,b)=>a.time-b.time)
 for(const cutoff of [at('12:20'),at('17:00')]){
   const window=rows.filter(b=>b.time<=cutoff).slice(-1000)
   const s=buildCanonicalStructureSnapshot(window)
   const drawn=supplyDrawings(window,s.asOfIndex,bosZones(window,s),demandLegStart(window,s))
   console.log('CPOP supply PT',JSON.stringify(drawn.map(d=>[new Date(d.zone.origin-28800000).toISOString().slice(11,16),d.zone.bottom,d.zone.top,d.extend])))
   for(const [t,lo,hi] of [['09:45',4.15,4.3999],['12:05',3.41,3.56]]){
     const matches=drawn.filter(d=>d.zone.origin===at(t)*1000)
     assert.equal(matches.length,1,'Check supply at '+t)
     const z=matches[0].zone
     assert.deepEqual([z.bottom,z.top],[lo,hi])
     if(t==='12:05')assert.equal(z.confirmed,at('12:15')*1000)
   }
 }
})
