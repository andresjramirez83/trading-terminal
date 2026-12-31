import test from 'node:test'
import assert from 'node:assert/strict'
import { PineTS } from 'pinets'
import { PROTECTED_STRUCTURE_SOURCE as src } from '../src/components/chart/vela/ProtectedStructureSource.ts'

// Run the production drawing, retirement and CISD code in isolation so
// unrelated native BOS signals cannot make a negative fixture pass.
function section(a, b) {
  const i = src.indexOf(a), j = src.indexOf(b, i + 1)
  assert.ok(i >= 0 && j > i, a)
  return src.slice(i,j)
}
const study = [
  '//@version=5', 'indicator("Sweep CISD regression", overlay=true)',
  'swingsLengthInput = 50',
  section('adzShow =', '// A native swing BOS'),
  section('adzCloseBreak =', '// Retain each eligible').trimEnd().replace(/if adzShow and barstate.isconfirmed$/, ''),
  section('// Sweep CISD', '// Automatic major protection'),
  'float sweptPrice = na',
  'float floorPrice = na',
  'float ceilingPrice = na',
  'for zone in adzZones',
  '    if zone.bullish',
  '        floorPrice := zone.extreme',
  '        sweptPrice := zone.oldLevel',
  '    else',
  '        ceilingPrice := zone.extreme',
  'plot(sweptPrice, title="swept")',
  'plot(floorPrice, title="floor")',
  'plot(ceilingPrice, title="ceiling")',
  'plot(adzCisdLow.trigger, title="pending")',
].join('\n')

const lead = [
  [11,12,10,11.5], [11.5,12,9,10], [10,13,9.5,12],
  [12,12.2,10,11],
]
const raid = [11,11.2,8,9.5]
const equalClose = [9.5,12.5,9.1,12]
const confirm = [12,12.8,11.9,12.4]
async function run(rows, mirror=false, minutes=1) {
  const step = minutes*60000
  const candles = rows.map(([o,h,l,c], i) => {
    const openTime = Date.UTC(2026,0,5,15) + i*step
    const [open,high,low,close] = mirror ? [30-o,30-l,30-h,30-c] : [o,h,l,c]
    return {openTime,closeTime:openTime+step-1,open,high,low,close,volume:1000}
  })
  const last = candles.at(-1)
  candles.push({...last, openTime:last.openTime+step, closeTime:last.closeTime+step})
  const {plots} = await new PineTS(candles, 'TEST', String(minutes), candles.length).run(study)
  return (name,i=-2) => plots[name].data.at(i).value
}
const absent = x => x == null || Number.isNaN(x)
test('first red open is frozen, wick and equal close do not confirm', async () => {
  const p = await run([...lead,raid,equalClose,confirm])
  assert.equal(p('pending',4),12)
  assert.equal(p('pending',5),12)
  assert.ok(absent(p('floor',5)))
  assert.equal(p('floor'),8)
  assert.ok(absent(p('pending')))
})
test('equal touch, unswept range and failed reclaim do not qualify', async () => {
  for (const bar of [[11,11.2,9,9.5],[11,11.2,9.1,9.5],[11,11.2,8,8.5]]) {
    const p = await run([...lead,bar,equalClose,confirm])
    assert.ok(absent(p('floor')))
  }
})
test('mirrored sweep confirms a protected high', async () => {
  const p = await run([...lead,raid,equalClose,confirm],true)
  assert.ok(absent(p('ceiling',5)))
  assert.equal(p('ceiling'),22)
})
test('a reclaimed wick survives but a close below retires protection', async () => {
  const p = await run([...lead,raid,equalClose,confirm,[12,12,7.8,10],[10,10,7,7.5]])
  assert.equal(p('floor',7),8)
  assert.ok(absent(p('floor')))
})

// Synthetic five-bar impulse and pullback. No confirmed low pivot.
const rise = [[5,8,4,7],[7,11,6,10],[10,14,9,13],[13,13,8,10]]
const rebound = [9,15,8.5,14]
test('a prior pullback candle sweep needs CISD and keeps exact zone edges', async () => {
  const bars = [...rise,[10,11,7,9],rebound]
  const p = await run(bars)
  assert.equal(p('pending',4),13)
  assert.ok(absent(p('floor',4)))
  assert.equal(p('floor'),7)
  assert.equal(p('swept'),8)
  const m = await run(bars,true)
  assert.equal(m('ceiling'),23)
})
test('no previous-candle protection on equal lows, no sweep or failed reclaim', async () => {
  for (const bar of [[10,11,8,9],[10,11,8.25,9],[10,11,7,8],[10,11,7,7.5]]) {
    const p = await run([...rise,bar,rebound])
    assert.ok(absent(p('pending',4)))
    assert.ok(absent(p('floor')))
  }
})

test('equal lows need a strict raid, reclaim and closed CISD before IPL', async () => {
  const pair = [[10,11.5,9.8,11],[11,13,10,12],[12,12.5,9,11],[11,12,9,10],[10,11,8,9.5]]
  const p = await run([...pair,[9.5,12.5,9.4,12],[12,13,11,12.5]])
  assert.ok(absent(p('pending',3)))
  assert.equal(p('pending',4),12)
  assert.ok(absent(p('floor',5)))
  assert.equal(p('floor'),8)
  assert.equal(p('swept'),9)
  const failed = await run([...pair.slice(0,4),[10,11,8,8.5],[9,13,8.5,12.5]])
  assert.ok(absent(failed('floor')))
})

// Five-minute pullback. The inside close is 0.0006 below the red open.
const insideLeg = [
  [3.16,3.98,3.13,3.8699], [3.8699,4.29,3.84,4.0309],
  [4.0303,4.33,3.92,3.98], [3.98,4.22,3.96,4.0297],
]
const insideSweep = [4.03,4.19,3.95,4.0777]
test('5m green inside low sweep confirms IPL before the breakout', async () => {
  const p = await run([...insideLeg,insideSweep,[4.075,4.46,4.02,4.2502],
    [4.2502,5.34,4.25,5.29],[5.3041,5.9,5.08,5.3809]],false,5)
  assert.ok(absent(p('floor',3)))
  assert.equal(p('floor',4),3.95)
  assert.equal(p('swept',4),3.96)
  assert.equal(p('floor'),3.95)
  assert.equal(p('swept'),3.96)
})
test('inside IPL rejects touches, parent breaches, weak closes and stale opens', async () => {
  for (const rows of [
    [...insideLeg,[4.03,4.19,3.96,4.0777]],
    [...insideLeg,[4.03,4.19,3.91,4.0777]],
    [...insideLeg,[4.01,4.19,3.95,4.0303]],
    [...insideLeg,[4.01,4.19,3.98,4.02],insideSweep],
    [...insideLeg.slice(0,3),[3.98,4.22,3.96,4.04],insideSweep],
  ]) {
    const p = await run(rows,false,5)
    assert.ok(absent(p('floor')),JSON.stringify(rows))
  }
})
