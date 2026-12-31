import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import {rangeReclaims} from '../src/components/chart/vela/RangeReclaims.ts'

// Use the chart's actual level builder without loading React or JSX.
const source=readFileSync(new URL('../src/components/chart/vela/SignificantSweeps.tsx',import.meta.url),'utf8')
const engine=source.slice(source.indexOf('type Clock'),source.indexOf('export function SweepList'))
const {prepareSweeps,sweepShapes}=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(engine)).toString('base64'))
const bar=(time,low,high,close)=>({time:time*60000,open:close,low,high,close,volume:100})
const low=bar(1,9,12,11), live=bar(2,11,13,12)
function replay(bars,source='previous-day',expiresAt=undefined) {
  const levels=['sell-side','buy-side'].map((side,i)=>({side,price:i?20:10,source,availableAt:60,expiresAt}))
  const raw=prepareSweeps(bars,1,{levels},()=>({day:1,minute:0,early:false}))(bars.at(-1))
  return {raw,shown:rangeReclaims(bars,raw)}
}
test('raw list keeps the wick, only a completed reclaim prints',()=>{
  assert.equal(replay([low]).raw.length,1)
  assert.deepEqual(replay([low]).shown,[])
  const {raw,shown}=replay([low,live])
  assert.equal(raw[0].hits[0].label,'PDL')
  assert.equal(shown[0].hits[0].label,'PDL reclaimed')
  assert.equal(shown[0].time,low.time)
  const shapes=sweepShapes({height:300,width:400,x:()=>200,y:()=>100},shown)
  assert.equal(shapes.find(s=>s.kind==='text').text,'PDL reclaimed')
})
test('delayed reclaim is stamped on the next close, expires on failure or range rollover',()=>{
  const loss=bar(1,9,12,9.5), back=bar(2,9,12,11), last=bar(3,11,13,12)
  assert.equal(replay([loss,back,last]).shown[0].time,back.time)
  assert.deepEqual(replay([loss,bar(2,9,11,10),last,bar(4,11,13,12)]).shown,[])
  assert.deepEqual(replay([low,bar(2,8,11,9),last]).shown,[])
  assert.deepEqual(replay([low,live],'previous-day',120).shown,[])
})
test('strict PD and PW rejections mirror lows, excluding touches, gaps and two-sided breaks',()=>{
  for(const [name,code] of [['previous-day','PDH'],['previous-week','PWH']]){
    assert.equal(replay([bar(1,17,21,19),live],name).shown[0].hits[0].label,code+' rejected')
  }
  for(const b of [bar(1,10,13,11),bar(1,8,9,9),bar(1,9,21,11),bar(1,9,12,10)])
    assert.deepEqual(replay([b,live]).shown,[])
})
test('hourly, session and swing tags stay off the chart',()=>{
  const hits=['1H L','4H L','Swing L','AHL','RTHL'].map(label=>({label,high:false,price:10,opposite:20}))
  assert.deepEqual(rangeReclaims([low,live],[{...low,hits}]),[])
})
