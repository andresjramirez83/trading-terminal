import test from 'node:test'
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import { registerHooks as registerEdges } from 'node:module'
const edgeResolver=registerEdges({resolve(s,c,next){return next(s==="./BattleEdges"?s+".ts":s,c)}})
const {demandBattle,battleTargetLines}=await import('../src/components/chart/vela/DemandBattle.ts')
edgeResolver.deregister()
const hooks=registerHooks({resolve(s,c,next){return next(s.startsWith('.')&&!s.endsWith('.ts')?s+'.ts':s,c)}})
const {detectBattleZones}=await import('../src/components/chart/studies/BattleZonesStudy.ts')
const {chartDemandZones,demandDrawings}=await import('../src/components/chart/DemandZoneEngine.ts')
const {buildCanonicalStructureSnapshot}=await import('../src/components/chart/studies/StructureStudy.ts')
hooks.deregister()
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
 const data=[...cpop,...[
   [4.42,4.62,4,4.05],[4.04,4.285,3.85,4.04],[4.04,4.285,3.72,4.21],
   [4.2194,4.45,4.12,4.2799],[4.27,4.68,4.2,4.4085],[4.4,4.93,4.32,4.67],
   [4.6791,4.7186,4.2901,4.3722],[4.38,4.44,4.1301,4.2601],[4.26,4.3999,4.15,4.29],
   [4.3,4.31,3.91,3.92],[3.91,4.15,3.91,3.9588],[3.9588,4.2,3.79,4.0651],
   [4.0616,4.0999,3.9401,3.965],[3.95,4.03,3.64,3.7311],[3.75,3.75,3.46,3.4693],
   [3.46,3.55,3.33,3.395],[3.395,3.43,3.21,3.2801],[3.33,3.52,3.3179,3.52],
   [3.51,3.6649,3.45,3.555],[3.55,3.6287,3.28,3.3898],[3.385,3.4999,3.3,3.476],
   [3.455,3.5895,3.29,3.35],[3.3338,3.36,3.09,3.0901]
 ].map(([open,high,low,close],i)=>({open,high,low,close,time:cpop.at(-1).time+300*(i+1),volume:100}))]
const z={originIndex:12,confirmationIndex:15,bottom:3.16,top:3.66,previousHigh:4.19}
const now=n=>demandBattle(data.slice(0,n+1),z,n)
test('CPOP 5m pre-retest baseline and frozen level',()=>{
 const prefix=data.slice(0,34)
 console.log('CPOP legacy sample',detectBattleZones(prefix).map(x=>x.price))
 assert.equal(now(14),undefined)
 const target=now(15)
 assert.deepEqual([target.lowerTarget,target.upperTarget],[3,3.2601])
 assert.equal(target.price,3.2)
 assert.equal(target.resistance,3.24)
 assert.equal(target.support,3.16)
 assert.equal(now(33).near,null)
 assert.equal(now(34).near,data[34].time*1000)
 assert.equal(now(34).hit,null)
 assert.equal(now(36).peak,3.6649)
 assert.equal(now(36).state,'Rebound above test high')
 assert.equal(now(40).state,'Line lost')
 const [live]=battleTargetLines(data,33,[z,z])
 assert.ok(live.dashed&&live.extend&&live.t===data[15].time*1000)
 const [old]=battleTargetLines(data,40,[z])
 assert.equal(old.p,live.p)
 assert.equal(old.t2,data[40].time*1000)
 assert.equal(old.extend,false)
})
test('no prior recovery, no defense, no new high or no demand confluence rejects the line',()=>{
 for(const [i,patch] of [[9,{close:3.1}],[10,{close:3.12}],[12,{close:3.18}],[15,{high:4.19}]]){
   const a=data.map(b=>({...b}))
   Object.assign(a[i],patch)
   if(i===9)for(let j=10;j<12;j++)a[j].close=3.14
   if(i===10)a[11].close=3.12
   assert.equal(demandBattle(a,z,33),undefined)
 }
 assert.equal(demandBattle(data,{...z,bottom:3.25},33),undefined)
})
test('CPOP 5m full history before and after 10:25 PT',{skip:process.env.ADALINE_WICK_REPLAY!=='1'},async()=>{
 const rows=[]
 for(const day of ['29','30','31']){
   const date='2026-12-'+day
   const r=await fetch('http://127.0.0.1:8000/bars?symbol=CPOP&timeframe=5m&session=extended&date='+date+'&limit=5000',{signal:AbortSignal.timeout(20000)})
   assert.ok(r.ok)
   const response=await r.json()
   assert.equal(response.trading_date,date)
   for(const b of response.bars)rows.push({...b,time:b.time>1e11?b.time/1000:b.time})
 }
 rows.sort((a,b)=>a.time-b.time)
 const at=t=>Date.parse('2026-12-31T'+t+':00-08:00')/1000
 const check=t=>{
   const bars=rows.filter(b=>b.time<at(t)).slice(-999)
   const end=bars.length-1
   assert.equal(bars[end].time,at(t)-300)
   if(t==='10:25'){
     const old=detectBattleZones(bars)
     console.log('Battle legacy before 10:25 PT',JSON.stringify(old.map(x=>x.price)))
   }
   bars.push({...bars[end],time:at(t)})
   const snap=buildCanonicalStructureSnapshot(bars)
   const boxes=demandDrawings(bars,snap,chartDemandZones(bars,snap))
   const base=boxes.find(d=>bars[d.startIndex].time===at('08:35'))
   assert.ok(base,'Missing original 08:35 red demand')
   const target=demandBattle(bars,base.zone,end)
   assert.ok(target,'No prior resistance flip found')
   const line=battleTargetLines(bars,end,boxes.map(d=>d.zone)).find(l=>l.p===target.price)
   assert.ok(line?.dashed)
   console.log('Battle PT',t,target.price,target.state)
   assert.equal(target.price,3.2)
   assert.equal(target.confirmed,at('08:50')*1000)
   return target
 }
 assert.equal(check('08:55').near,null)
 assert.equal(check('10:25').near,null)
 assert.equal(check('10:30').hit,null)
 assert.equal(check('10:40').peak,3.6649)
 assert.equal(check('11:00').lost,at('10:55')*1000)
})
