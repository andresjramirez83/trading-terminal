import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks as registerEdges } from 'node:module'
const edgeResolver=registerEdges({resolve(s,c,next){return next(s==="./BattleEdges"?s+".ts":s,c)}})
const {bodyBattles,bodyLines}=await import('../src/components/chart/vela/BodyBattle.ts')
edgeResolver.deregister()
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
test('CPOP body flip is frozen before the 9:15 retest and works without demand',()=>{
 const check=(i,rows=data)=>bodyBattles(rows,i).find(z=>z.origin===data[9].time*1000)
 assert.equal(check(14),undefined)
 const target=check(15)
 assert.deepEqual([target.lowerTarget,target.upperTarget],[3.66,3.85])
 assert.deepEqual([check(23).lowerTarget,check(23).upperTarget],[3.66,3.85])
 assert.deepEqual([target.low,target.high,target.confirmed,target.hit],[3.72,3.73,data[15].time*1000,null])
 assert.deepEqual(check(19),target)
 assert.equal(check(20).hit,data[20].time*1000)
 assert.equal(check(23).reboundHigh,4.93)
 assert.equal(check(32).lost,data[32].time*1000)
 const line=bodyLines(data,19).find(l=>l.p===3.72)
 assert.ok(line.extend&&line.dashed&&line.t===target.confirmed)
 assert.equal(bodyLines(data,32).find(l=>l.p===3.72).extend,false)
 const bad=data.map(b=>({...b}))
 bad[10].open=3.55
 assert.equal(check(15,bad),undefined)
 assert.equal(check(15,data.map((b,i)=>i===15?{...b,close:4.18}:b)),undefined)
 assert.equal(check(15,data.map((b,i)=>i>10&&i<15?{...b,close:3.8}:b)),undefined)
})
test('CPOP native 5m body level existed before pullback',{skip:process.env.ADALINE_WICK_REPLAY!=='1'},async()=>{
 const r=await fetch('http://127.0.0.1:8000/bars?symbol=CPOP&timeframe=5m&session=extended&date=2026-12-31&limit=5000',{signal:AbortSignal.timeout(20000)})
 assert.ok(r.ok)
 const rows=(await r.json()).bars.map(b=>({...b,time:b.time>1e11?b.time/1000:b.time})).sort((a,b)=>a.time-b.time)
 const at=t=>Date.parse('2026-12-31T'+t+':00-08:00')
 const check=t=>{
   const prefix=rows.filter(b=>b.time*1000<at(t))
   const zone=bodyBattles(prefix,prefix.length-1).find(z=>z.origin===at('08:20'))
   assert.ok(zone,'Missing body battle before '+t)
   console.log('Battle body PT',t,zone.low,zone.high,zone.hit?'tested':'waiting')
   return zone
 }
 const before=check('08:55')
 assert.deepEqual([before.low,before.high,before.confirmed],[3.72,3.73,at('08:50')])
 assert.equal(check('09:15').hit,null)
 assert.equal(check('09:20').hit,at('09:15'))
 assert.equal(check('09:35').reboundHigh,4.93)
})
