import test from 'node:test'
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
const hooks=registerHooks({resolve(s,c,next){return next(s.startsWith('.')&&!s.endsWith('.ts')?s+'.ts':s,c)}})
const {chartDemandZones,demandDrawings}=await import('../src/components/chart/DemandZoneEngine.ts')
const {buildCanonicalStructureSnapshot}=await import('../src/components/chart/studies/StructureStudy.ts')
hooks.deregister()
const bars=a=>a.map(([open,high,low,close],i)=>({open,high,low,close,time:1800000000+i*300,volume:100}))
const snap=n=>({asOfIndex:n,confirmedPoints:[],lines:[],breaks:[{index:3,referenceIndex:0,label:'BOS',side:'low',layer:'external',price:1.9}]})
test('old reclaimed boxes stop cluttering a fresh leg while its failed bases stay visible',()=>{
 const rows=bars([[2.1,2.2,1.9,2],[2,2.5,1.99,2.4],[2.4,2.4,1.91,2],
  [2,2.05,1.32,1.4],[1.4,1.75,1.39,1.73],[1.73,1.75,1.67,1.68],[1.68,2.6,1.68,2.45],
  [2.45,2.49,2.34,2.4],[2.4,4.19,2.4,4.07],[4.07,4.1,3.44,3.6],[3.6,3.66,3.16,3.26],
  [3.26,4.29,3.26,4.25],[4.25,4.93,4,4.5],[4.5,4.5,3,3.09]])
 const s=snap(13),all=chartDemandZones(rows,s)
 assert.equal(all[0].zone.active,true)
 assert.deepEqual(demandDrawings(rows,s,all).map(d=>[d.startIndex,d.endIndex,d.extend]),[[5,13,true],[7,13,true],[10,13,false]])
 assert.equal(demandDrawings(rows,snap(5),chartDemandZones(rows,snap(5))).length,1)
})
test('lower highs in a declining range cannot seed a fresh internal leg from a lone red bar',()=>{
 const rows=bars([[4,5,3.8,4.4],[3.8,4,3,3.2],[3.2,3.4,3.1,3.12],[3.12,3.5,3.1,3.25]])
 const s={...snap(3),breaks:[],confirmedPoints:[{layer:'external',side:'low',index:1,confirmationIndex:2}]}
 assert.deepEqual(chartDemandZones(rows,s),[])
})
// CPOP, Dec 31, 2026, 07:30-09:00 PT. No 08:05 bar in the supplied data.
const cpop = [
  [0,2.395,2.4022,2.29,2.3999,7080],[5,2.32,2.43,2.30,2.33,8910],
  [10,2.42,2.45,2.3912,2.4092,7277],[15,2.4,2.45,2.34,2.39,10391],
  [20,2.39,2.66,2.39,2.66,39303],[25,2.66,3.24,2.6421,3.24,94316],
  [30,3.25,3.90,2.77,2.81,1121762],[40,2.62,2.80,2.44,2.52,150010],
  [45,2.515,3.30,2.429,3.2212,1233181],[50,3.235,3.88,3,3.73,1421416],
  [55,3.72,4.19,3.42,4.07,1401687],[60,4.07,4.1,3.44,3.6,832877],
  [65,3.6,3.66,3.16,3.2601,648188],[70,3.2601,3.59,3.2601,3.5899,383855],
  [75,3.5281,3.85,3.31,3.62,855697],[80,3.625,4.29,3.43,4.25,928097],
  [85,4.1937,4.7,4.13,4.405,1489142],[90,4.4194,4.64,4.02,4.09,1041149],
].map(([minute,open,high,low,close,volume])=>({time:1798731000+60*minute,open,high,low,close,volume}))
test('morning CPOP boxes keep the last red candles after the selloff',()=>{
 const rows=[...cpop,{...cpop.at(-1),time:cpop.at(-1).time+300,low:3.09,close:3.0901}]
 const s={...snap(rows.length-1),breaks:[]}
 const boxes=demandDrawings(rows,s,chartDemandZones(rows,s))
 assert.deepEqual(boxes.map(d=>[d.startIndex,d.zone.bottom,d.zone.top,d.extend]),[[0,2.29,2.4022,true],[3,2.34,2.45,true],[7,2.44,2.8,true],[12,3.16,3.66,false]])
})
async function replayWindow(fetchDay){
 const byTime=new Map()
 for(const day of ['2026-12-29','2026-12-30','2026-12-31']){
   const payload=await fetchDay(day)
   assert.equal(payload.trading_date,day,'Missing CPOP session '+day)
   assert.ok(payload.bars.length,'Empty CPOP session '+day)
   for(const b of payload.bars){
     const time=b.time>1e11?b.time/1000:b.time
     byTime.set(time,{...b,time})
   }
 }
 return [...byTime.values()].sort((a,b)=>a.time-b.time).slice(-1000)
}
test('replay retains the previous session low and deduplicates timestamps',async()=>{
 const data=await replayWindow(async day=>{
   const time=Date.parse(day+'T12:00:00-05:00')
   return {trading_date:day,bars:[{time},{time:time/1000,low:day.endsWith('30')?1.32:2}]}
 })
 assert.deepEqual(data.map(b=>b.low),[2,1.32,2])
 await assert.rejects(replayWindow(async()=>({trading_date:'2026-12-28',bars:[]})),/Missing CPOP session/)
})
test('CPOP full replay checks both circles and the afternoon internal zone',{skip:process.env.ADALINE_WICK_REPLAY!=='1'},async()=>{
 const at=hm=>Date.parse('2026-12-31T'+hm+':00-08:00')/1000
 const rows=await replayWindow(async day=>{
   const response=await fetch('http://127.0.0.1:8000/bars?symbol=CPOP&timeframe=5m&session=extended&date='+day+'&limit=5000',{signal:AbortSignal.timeout(20000)})
   assert.ok(response.ok,'CPOP '+day+' HTTP '+response.status)
   return response.json()
 })
 const s=buildCanonicalStructureSnapshot(rows)
 const boxes=demandDrawings(rows,s,chartDemandZones(rows,s))
 const floor=rows.findLastIndex(b=>b.low===1.32 && b.time>=at('00:00')-86400 && b.time<at('00:00'))
 const show=boxes.map(d=>[new Date((rows[d.startIndex].time-28800)*1000).toISOString().slice(5,16),d.zone.bottom,d.zone.top,d.extend])
 console.log('CPOP drawn PT',JSON.stringify(show.slice(-15)))
 assert.ok(floor>=0,'Missing pre-rally 1.32 low in server history')
 assert.ok(boxes.every(d=>d.startIndex>=floor),'Pre-rally boxes still present')
 const band=boxes.find(d=>rows[d.startIndex].time===at('08:35'))?.zone
 assert.equal(band?.originalTop,3.66)
 assert.equal(band.expandedAtIndex,undefined)
 assert.ok(band.touchCount>=1)
 const checkAt=hm=>{
   const n=rows.findIndex(b=>b.time===at(hm))
   assert.ok(n>=0,'Missing CPOP '+hm)
   const prefix=rows.slice(0,n+2)
   const snapshot=buildCanonicalStructureSnapshot(prefix)
   const d=chartDemandZones(prefix,snapshot).find(d=>prefix[d.startIndex].time===at('08:35'))
   assert.ok(d,'Missing 08:35 zone at '+hm)
   return [d.zone.bottom,d.zone.top,d.zone.active]
 }
 assert.deepEqual(checkAt('10:25'),[3.16,3.66,true])
 assert.deepEqual(checkAt('10:35'),[3.16,3.66,true])
 assert.deepEqual(checkAt('10:55'),[3.16,3.66,false])
 const launch=rows.findLastIndex((b,i)=>i>=floor && b.time<at('06:30') && b.close<b.open)
 assert.ok(launch>=floor && boxes.some(d=>d.startIndex===launch),'Missing last red before the opening push')
 for(const [hm,lo,hi] of [['07:45',2.34,2.45],['08:10',2.44,2.8],['08:35',3.16,3.66]]){
   assert.ok(boxes.some(d=>rows[d.startIndex].time===at(hm)&&d.zone.bottom===lo&&d.zone.top===hi),'Missing '+hm+' PT')
 }
 assert.ok(boxes.some(d=>rows[d.startIndex].time>at('08:50')&&rows[d.startIndex].time<at('09:30')&&d.zone.layer==='major'),'Missing upper rally base')
 assert.ok(boxes.some(d=>d.zone.bottom===3.15&&d.zone.top===3.2695&&d.zone.layer==='internal'),'Missing afternoon demand')
})

test('Green-only retests leave the red candle fresh and preserve identity',async()=>{
 const data=[...cpop,...[
   [4.42,4.62,4,4.05],[4.04,4.285,3.85,4.04],[4.04,4.285,3.72,4.21],
   [4.2194,4.45,4.12,4.2799],[4.27,4.68,4.2,4.4085],[4.4,4.93,4.32,4.67],
   [4.6791,4.7186,4.2901,4.3722],[4.38,4.44,4.1301,4.2601],[4.26,4.3999,4.15,4.29],
   [4.3,4.31,3.91,3.92],[3.91,4.15,3.91,3.9588],[3.9588,4.2,3.79,4.0651]
 ].map(([open,high,low,close],i)=>({open,high,low,close,time:cpop.at(-1).time+300*(i+1),volume:100}))]
 const read=n=>chartDemandZones(data,{...snap(n),breaks:[]}).filter(d=>d.startIndex===12).map(d=>d.zone)
 const [before]=read(18)
 assert.deepEqual([before.top,before.touchCount,before.expandedAtIndex],[3.66,0,undefined])
 const [tap]=read(19)
 assert.deepEqual([tap.bottom,tap.top,tap.expandedAtIndex,tap.touchCount],[3.16,3.66,undefined,0])
 assert.equal(read(20)[0].touchCount,0)
 const end=read(data.length-1)
 assert.equal(end.length,1)
 assert.deepEqual([end[0].id,end[0].confirmationIndex,end[0].touchCount],[before.id,15,0])
 const {demandWatch}=await import('../scripts/demand-watch.mjs')
 const scan=n=>demandWatch(data.slice(0,n+1).map(b=>({...b,time:b.time*1000})),'5m').find(z=>z.bottom===3.16)
 assert.equal(scan(18).id,scan(19).id)
 assert.equal(scan(19).top,3.66)
})
test('A direct red test or a detached green candle keeps the red range',()=>{
 const show=(low,greenLow)=>chartDemandZones(bars([[4,4.19,3.9,4.1],[3.6,3.66,3.16,3.26],
  [3.71,3.85,greenLow,3.8],[3.8,4.29,3.75,4.25],[4.25,4.4,low,4.07],[4,4.3,3.79,4.2]]),
  {...snap(5),breaks:[]})[0].zone
 assert.equal(show(3.6,3.31).top,3.66)
 assert.equal(show(3.76,3.7).top,3.66)
})
test('A deeper bounce remains valid until a strict close below the original red low',()=>{
 const data=cpop.concat(bars([[4.04,4.285,3.85,4.04],[3.395,3.43,3.21,3.2801],
 [3.33,3.52,3.3179,3.52],[3.51,3.6649,3.45,3.555],[3.35,3.4,3.10,3.16],
 [3.3338,3.36,3.09,3.0901]]).map((b,i)=>({...b,time:cpop.at(-1).time+300*(i+1)})))
 const read=n=>chartDemandZones(data,{...snap(n),breaks:[]}).find(d=>d.startIndex===12).zone
 for(const n of [19,21,22])assert.deepEqual([read(n).bottom,read(n).top,read(n).active],[3.16,3.66,true])
 assert.equal(read(23).active,false)
})

test('single green fallback before the move, no stacking or doji origins',()=>{
 const data=bars([[3,4,2,3.5],[3.2,3.8,3,3.7],[3.7,4,3.4,3.7],[3.7,4.2,3.6,3.9],[3.9,4.3,3.8,4.1]])
 const get=n=>chartDemandZones(data,{...snap(n),breaks:[]}).map(d=>[d.startIndex,d.zone.bottom,d.zone.top])
 assert.deepEqual(get(2),[])
 assert.deepEqual(get(4),[[1,3,3.8]])
 data[0].open=3.9
 assert.deepEqual(get(4),[[0,2,4]])
})
test('internal green fallback respects an established low and a separate pullback',()=>{
 const data=bars([[4,5,3,4],[3,3.3,2,2.5],[2.5,3.9,2.4,3.5],[3.1,3.7,3,3.6],[3.6,4,3.5,3.9]])
 const s={...snap(4),breaks:[],confirmedPoints:[{layer:'external',side:'low',index:1,confirmationIndex:2}]}
 assert.deepEqual(chartDemandZones(data,s).map(d=>[d.startIndex,d.zone.layer]),[[3,'internal']])
})
