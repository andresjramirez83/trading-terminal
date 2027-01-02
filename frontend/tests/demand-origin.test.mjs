import test from 'node:test'
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
const hooks=registerHooks({resolve(s,c,next){return next(s.startsWith('.')&&!s.endsWith('.ts')?s+'.ts':s,c)}})
const {chartDemandZones}=await import('../src/components/chart/DemandZoneEngine.ts')
const {demandStory}=await import('../src/components/chart/vela/DemandStory.ts')
hooks.deregister()
const rows=a=>a.map(([open,high,low,close],i)=>({open,high,low,close,time:1800000000+i*300,volume:100}))
const snap=(asOfIndex,confirmedPoints=[])=>({asOfIndex,confirmedPoints,lines:[],breaks:[]})
const sequence=rows([[4,4.93,3.9,4.5],[3.1,3.2,2.77,2.8],[2.8,3.29,2.8,3.25],
 [3.25,3.27,3.1,3.16],[3.16,3.23,3.13,3.2],[3.2,3.29,3.15,3.24],[3.24,3.77,3.22,3.27],
 [3.27,5,3.26,4.95]])
const low={index:1,confirmationIndex:2,side:"low",layer:"external",label:"LL"}
test('internal wick clears the established rebound high, even below the major high',()=>{
 const show=n=>chartDemandZones(sequence,snap(n,[low]),null)
 assert.deepEqual(show(5),[])
 assert.deepEqual(show(6).map(d=>[d.label,d.startIndex,d.zone.bottom,d.zone.top,d.zone.previousHigh]),
   [['INTERNAL DEMAND',3,3.1,3.27,3.29]])
 assert.deepEqual(show(7).map(d=>[d.zone.layer,d.startIndex,d.zone.mitigationPercent]),[['major',3,6]])
 assert.deepEqual(chartDemandZones(sequence,snap(6)),[])
 assert.deepEqual(chartDemandZones(sequence,snap(6,[{...low,confirmationIndex:7}])),[])
})
test('lower highs do not reset the reference and a wick alone confirms the last red',()=>{
 const data=rows([[2,2.5,1.8,2.3],[2.3,2.4,1.32,1.4],[1.4,1.9,1.4,1.8],[1.73,1.75,1.67,1.68],
 [1.68,2.1,1.68,2],[2,2.5,1.99,2.1],[2.1,2.6,2,2.4],[2.4,2.45,1.72,2]])
 assert.deepEqual(chartDemandZones(data,snap(5)),[])
 const zones=chartDemandZones(data,snap(6)).map(d=>d.zone)
 assert.deepEqual(zones.map(z=>[z.originIndex,z.bottom,z.top,z.confirmationIndex]),[[3,1.67,1.75,6]])
 const story=demandStory(data,'5m',snap(7),zones,[])
 assert.equal(story.origin,data[3].time*1000)
 assert.equal(story.touched,data[7].time*1000)
 assert.equal(story.buyerTrap,false)
})
test('failed demand reclaims the same origin and requires a new visit',()=>{
 const data=rows([[2,2.5,1.7,1.9],[1.9,2.6,1.8,2.55],[2.55,2.57,1.5,1.6],[1.6,2.6,1.6,2.55]])
 const at=n=>chartDemandZones(data,snap(n))[0].zone
 assert.equal(at(2).active,false)
 assert.equal(at(3).active,true)
 assert.equal(demandStory(data,'5m',snap(3),[at(3)],[]).touched,null)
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
test('CPOP Dec 31 5m captures single red candles before each expansion',()=>{
 const got=chartDemandZones(cpop,snap(16)).map(d=>[d.startIndex,d.zone.confirmationIndex,d.zone.bottom,d.zone.top])
 assert.deepEqual(got,[[0,1,2.29,2.4022],[3,4,2.34,2.45],[7,10,2.44,2.8],[12,15,3.16,3.66]])
})
test('closed downside BOS followed by a higher low opens a separate internal leg',()=>{
 const s=snap(6)
 s.breaks=[{side:'low',layer:'external',label:'BOS',index:1,referenceIndex:0,price:3.9,id:'leg'}]
 assert.deepEqual(chartDemandZones(sequence,s).map(d=>[d.startIndex,d.zone.layer]),[[3,'internal']])
 s.lines=[{id:'leg',pending:true}]
 assert.deepEqual(chartDemandZones(sequence,s),[])
})
test('CPOP 5m second leg clears 3.90 and retains both overlapping bases in the scanner',async()=>{
  const {demandWatch}=await import('../scripts/demand-watch.mjs')
  // Simulated prehistory to initialize the native trend and protected leg.
  let seed=1, price=2
  const random=()=>((seed=seed*16807%2147483647)/2147483647)
  const warm=Array.from({length:80},(_,i)=>{
    const open=price
    price+=random()*.09-.04
    return {time:cpop[0].time-(80-i)*300,open,close:price,high:Math.max(open,price)+random()*.04,
      low:Math.min(open,price)-random()*.04,volume:3000}
  })
  const {demandSnapshot}=await import('../scripts/demand-watch.mjs')
  const stories=cpop.map((_,i)=>demandSnapshot([...warm,...cpop.slice(0,i+1)].map(b=>({...b,time:b.time*1000})),'5m').idea)
  assert.equal(stories[4]?.top,2.45)
  assert.equal(stories[4]?.watch,true)
  assert.equal(stories[4]?.touched,null)
  assert.equal(stories[7]?.touched,cpop[7].time*1000)
  assert.equal(stories[10]?.top,2.8)
  assert.equal(stories[10]?.second,true)
  assert.equal(stories[10]?.watch,true)
  assert.equal(stories[10]?.asOf,Date.parse('2026-12-31T08:30:00-08:00'))
  const run=rows=>demandWatch([...warm,...rows].map(b=>({...b,time:b.time*1000})),'5m')
    .filter(z=>[2.45,2.80,3.66].includes(z.top)).map(z=>[z.bottom,z.top,z.confirmed])
  const first=[2.34,2.45,(cpop[4].time+300)*1000]
  const second=[2.44,2.80,(cpop[10].time+300)*1000]
  assert.deepEqual(run(cpop.slice(0,10)),[first])
  for(const [wick,close] of [[3.89,3.85],[3.90,3.89]]){
    assert.deepEqual(run([...cpop.slice(0,10),{...cpop[10],high:wick,close}]),[first])
  }
  assert.deepEqual(run(cpop.slice(0,11)),[first,second])
  assert.deepEqual(run(cpop.slice(0,17)),[first,second,[3.16,3.66,(cpop[15].time+300)*1000]])
})
test('CPOP server 5m afternoon has independent internal demand',{skip:process.env.ADALINE_WICK_REPLAY!=='1'},async()=>{
 const response=await fetch('http://127.0.0.1:8000/bars?symbol=CPOP&timeframe=5m&date=2026-12-31&limit=5000',{signal:AbortSignal.timeout(20000)})
 assert.ok(response.ok)
 const at=hm=>Date.parse('2026-12-31T'+hm+':00-08:00')
 const data=(await response.json()).bars.map(b=>({...b,time:b.time>1e11?b.time:b.time*1000}))
   .filter(b=>b.time<at('17:00')).sort((a,b)=>a.time-b.time)
 const {demandWatch}=await import('../scripts/demand-watch.mjs')
 const matches=demandWatch(data,'5m').filter(z=>z.layer==='internal'&&z.confirmed>at('12:15')&&z.confirmed<=at('14:05'))
 assert.ok(matches.length,'No active CPOP 5m internal demand after the 12:15 PT low. Check replay data and structure.')
 console.log('CPOP internal demand',matches.map(z=>[new Date(z.confirmed).toISOString(),z.bottom,z.top]))
})
