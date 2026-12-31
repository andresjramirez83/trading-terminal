import test from 'node:test'
import assert from 'node:assert/strict'
import { PineTS } from 'pinets'
import { LUXALGO_STRUCTURE_SOURCE } from '../src/components/chart/vela/LuxAlgoStructureSource.ts'
import { PROTECTED_STRUCTURE_SOURCE } from '../src/components/chart/vela/ProtectedStructureSource.ts'

// Inject deterministic pivots and break alerts at the boundary between the two
// studies. Use the real protected-zone Pine code and PineTS drawing objects.
const inputStudy = `//@version=6
indicator("Zone replay", overlay=true, max_boxes_count=500)
BULLISH = 1
BEARISH = -1
swingsLengthInput = 50
type pivot
    float currentLevel = na
    float lastLevel = na
    int barTime = na
type trend
    int bias = 0
type alerts
    bool internalBullishCHoCH = false
    bool internalBearishCHoCH = false
    bool internalBullishBOS = false
    bool internalBearishBOS = false
    bool swingBullishCHoCH = false
    bool swingBearishCHoCH = false
    bool swingBullishBOS = false
    bool swingBearishBOS = false
var pivot internalLow = pivot.new()
var pivot internalHigh = pivot.new()
var pivot swingLow = pivot.new()
var pivot swingHigh = pivot.new()
var trend swingTrend = trend.new()
alerts currentAlerts = alerts.new()
`

function bars(rows) {
  return rows.map(([low, high, close], index) => {
    const openTime = 1700000000000 + index * 300000
    return { openTime, closeTime: openTime + 300000 - 1,
      low, high, open: close, close, volume: 100 }
  })
}

async function replay(rows, events, source = PROTECTED_STRUCTURE_SOURCE) {
  const engine = new PineTS(bars(rows), 'TEST', '5')
  const result = await engine.run(inputStudy + events + '\n' + source + '\nplot(adzZones.size(), title="zones")\n')
  return {
    counts: result.plots.zones.data.map(v => v.value),
    boxes: result.plots.__boxes__.data[0].value.filter(b => !b._deleted),
  }
}

const highSetup = `
if bar_index == 0
    internalHigh.currentLevel := 0.157
    internalHigh.barTime := time
    internalLow.currentLevel := 0.140
    internalLow.barTime := time
currentAlerts.internalBearishCHoCH := bar_index == 3
currentAlerts.internalBearishBOS := bar_index == 4
`

const high = 'Internal Protected High (IPH)'
const low = 'Internal Protected Low (IPL)'
const majorLow = 'Protected Low Zone (PL)'
const wick = [[.145,.157,.15], [.15,.164,.156], [.144,.161,.15], [.13,.155,.135], [.11,.13,.12]]

function summary(result) {
  return result.boxes.map(b => [b.text, b.bottom, b.top])
}

test('a breakout followed by a reversal cannot turn the whole rally into an IPH', async () => {
  const rally = [[.145,.157,.15], [.15,.27,.25], [.23,.6569,.58], [.13,.59,.135], [.11,.13,.12]]
  assert.deepEqual((await replay(rally, highSetup)).counts, [0,0,0,0,0])
  // Isolate the first close, with no later higher wick.
  assert.deepEqual(summary(await replay(wick.with(1, [.15,.164,.16]), highSetup)), [])
})

test('a rejected high confirms on CHoCH or BOS and keeps the original wick', async () => {
  const result = await replay(wick, highSetup)
  assert.deepEqual(result.counts, [0,0,0,1,1])
  assert.deepEqual(summary(result), [[high,.157,.164]])
  assert.equal(result.boxes[0].left, bars(wick)[1].openTime)
  assert.deepEqual(summary(await replay(wick, highSetup.replace('bar_index == 3','false'))), [[high,.157,.164]])
  assert.deepEqual(summary(await replay(wick, highSetup.replace('bar_index == 4','false'))), [[high,.157,.164]])
  const sameBar = wick.with(1,[.13,.164,.135])
  const sameEvents = highSetup.replace('bar_index == 3','bar_index == 1').replace('bar_index == 4','false')
  assert.deepEqual((await replay(sameBar,sameEvents)).counts.slice(0,2), [0,1])
})

test('a deeper pending wick or a close through the reference cancels the setup', async () => {
  for (const second of [[.144,.17,.15], [.144,.163,.162]]) {
    assert.deepEqual(summary(await replay(wick.with(2, second), highSetup)), [])
  }
})

test('a breakdown cannot become an IPL, a reclaimed sweep can', async () => {
  const events = highSetup.replaceAll('internalBearish', 'internalBullish')
  const dip = [[.14,.157,.15], [.133,.15,.142], [.134,.155,.15], [.15,.168,.16], [.158,.19,.18]]
  assert.deepEqual(summary(await replay(dip, events)), [[low,.133,.14]])
  assert.deepEqual(summary(await replay(dip.with(1, [.133,.15,.135]), events)), [])
  assert.deepEqual(summary(await replay(dip.with(2, [.115,.155,.15]), events)), [])
})

test('one- and two-bar pivots cannot reintroduce a rejected internal breakout', async () => {
  const events = `
if bar_index == 0
    internalLow.currentLevel := 0.12
    internalLow.barTime := time
currentAlerts.internalBearishCHoCH := bar_index == 0
currentAlerts.internalBearishBOS := bar_index == 7
`
  const pullback = [[.13,.145,.14], [.14,.15,.145], [.14,.157,.15], [.14,.15,.145],
    [.14,.149,.145], [.15,.164,.156], [.14,.155,.15], [.105,.13,.11]]
  for (const disable of ['adzShowShort', 'adzShowOneBar']) {
    const source = PROTECTED_STRUCTURE_SOURCE.replace(disable + ' = input.bool(true', disable + ' = input.bool(false')
    assert.deepEqual(summary(await replay(pullback, events, source)), [[high,.157,.164]])
    assert.deepEqual(summary(await replay(pullback.with(5,[.15,.164,.16]), events, source)), [])
    assert.deepEqual(summary(await replay(pullback.with(6,[.14,.27,.15]), events, source)), [])
  }
})

test('a close under the swept low disqualifies a post-BOS IPL even with relaxed sweep settings', async () => {
  const source = PROTECTED_STRUCTURE_SOURCE
    .replace('adzSwFilter = input.string("Major or internal"', 'adzSwFilter = input.string("None"')
    .replace('adzSwReclaim = input.bool(true', 'adzSwReclaim = input.bool(false')
  const events = `
if bar_index == 0
    internalHigh.currentLevel := 9
    internalHigh.barTime := time
currentAlerts.internalBullishBOS := bar_index == 1
`
  const move = [[7,9,8], [10,13,12], [9,12,11], [11,15,14]]
  assert.deepEqual(summary(await replay(move, events, source)), [[low,9,10]])
  assert.deepEqual(summary(await replay(move.with(2,[9,12,9.5]), events, source)), [])
})

test('native major sweep handling stays independent', async () => {
  const events = highSetup.replaceAll('internal', 'swing')
  const result = await replay(wick.with(1,[.15,.164,.16]).with(2,[.15,.171,.16]), events)
  assert.deepEqual(summary(result), [['Protected High Zone (PH)',.157,.171]])
})

// Isolate selection from pivot timing. Feed confirmations at the normal
// creation boundary, before promotion and rendering on each closed bar.
const seed = `
if bar_index == 1
    adzCreate(true, 8.0, 7.0, time[1] - 300000, 3, true)
    adzCreate(true, 10.0, 9.0, time[1], 2, false)
if bar_index == 2
    adzCreate(false, 13.0, 14.0, time[1], 2, false)
`
function seeded(conditions = seed, source = PROTECTED_STRUCTURE_SOURCE.replace('adzFocus = input.bool(false','adzFocus = input.bool(true')) {
  const point = 'adzAutoPromote = input.bool'
  assert.ok(source.includes(point))
  return source.replace(point, conditions + '\n' + point)
}
const sequence = [
  [9, 12, 11], [11, 14, 12], [9.5, 12, 11], // Defended low outranks the new high
  [11, 13.5, 13.1], // Inside high, no rejection yet
  [11, 14, 12], // High holds on an equal touch of the extreme
  [10.5, 14.1, 12], // Wick above the high, no closing break
  [8.8, 12, 11], // Low retested after sweep, box stays unlabeled
]

test('show one internal across both sides, switch only on a hold or breach, retain major', async () => {
  const source = seeded()
  const expected = [low, low, low, high, high, ""]
  for (let end = 2; end <= sequence.length; end++) {
    const result = await replay(sequence.slice(0, end), '', source)
    const internal = expected[end - 2]
    assert.deepEqual(result.boxes.map(b => b.text), [majorLow, internal])
    assert.equal(result.counts.at(-1), [2,3,3,3,3,3][end - 2])
  }
})

test('use newest confirmation before a retest, and allow promotion of a hidden zone', async () => {
  const rows = sequence.slice(0,3).with(2,[11,12,11])
  const result = await replay(rows, '', seeded())
  assert.deepEqual(summary(result), [[majorLow,7,8], [high,13,14]])
  const promote = seed + `
if bar_index == 3
    adzPromote(true, time[3] - 1, 9.0)
`
  const upgraded = await replay([...rows, [11,12,11]], '', seeded(promote))
  assert.deepEqual(summary(upgraded), [[majorLow,7,8], [high,13,14], [majorLow,9,10]])
})

test('label cleanup leaves internal boxes after wicks and closes, hiding internals leaves majors', async () => {
  const all = seeded(seed, PROTECTED_STRUCTURE_SOURCE)
  assert.deepEqual(summary(await replay(sequence.slice(0,3), '', all)), [[majorLow,7,8],[low,9,10],[high,13,14]])
  const history = await replay(sequence, '', all)
  assert.deepEqual(summary(history), [[majorLow,7,8],['',9,10],[high,13,14]])
  assert.equal(history.counts.at(-1), 3)
  const closes = [...sequence,[8,12,8.5],[11,15,14.5]]
  const retired = await replay(closes,'',all)
  assert.deepEqual(summary(retired), [[majorLow,7,8],['',9,10],['',13,14]])
  assert.equal(retired.counts.at(-1),1)
  assert.deepEqual(retired.boxes.slice(1).map(b=>[b.extend,b.right]),
    [['n',bars(closes)[7].openTime],['n',bars(closes)[8].openTime]])
  const hidden = seeded().replace('adzShowInternal = input.bool(true','adzShowInternal = input.bool(false')
  assert.deepEqual(summary(await replay(sequence.slice(0,4), '', hidden)), [[majorLow,7,8]])
})

const majorHigh = 'Protected High Zone (PH)'
const stack = `
if bar_index == 1
    adzCreate(false, 12.0, 13.0, time[1], 2, false)
    adzCreate(false, 13.0, 14.0, time, 3, true)
    adzCreate(true, 10.0, 9.0, time[1], 2, false)
`
const intact = [[10,13,11], [11,14,11], [10,13,12.5]]
const throughInternal = [...intact, [10,13.01,11]]
const throughBoth = [...throughInternal, [11,14,12], [10,14.01,11], [10,12,11]]

test('label cleanup retains IPH through wick sweeps and removes it on a close above', async () => {
  const all = seeded(stack, PROTECTED_STRUCTURE_SOURCE)
  const before = await replay([...intact,[9,13,11]],'',all)
  assert.deepEqual(summary(before), [[high,12,13],[majorHigh,13,14],[low,9,10]])
  const after = await replay(throughBoth,'',all)
  assert.deepEqual(summary(after), [[high,12,13],[majorHigh,13,14],[low,9,10]])
  assert.equal(after.counts.at(-1),3)
  const gap = [...intact,[15,16,15.5],[10,12,11]]
  for (const source of [all, seeded(stack), all.replace('adzShowHistory = input.bool(true','adzShowHistory = input.bool(false')]) {
    const result = await replay(gap,'',source)
    assert.equal(result.counts.at(-1),1)
    assert.deepEqual(summary({boxes:result.boxes.filter(b=>b.extend==='r')}), [[low,9,10]])
    if(source===all) assert.ok(result.boxes.some(b=>b.extend==='n' && b.text==='' && b.top===13))
  }
})

test('label cleanup on open candles retains internal boxes while awaiting the close', async () => {
  const rows = bars([...intact, [8,15,11]])
  const lastOpen = Date.now() - 10000
  const data = rows.map((row, i) => {
    const openTime = lastOpen - (rows.length - 1 - i) * 300000
    return {...row, openTime, closeTime: openTime + 299999}
  })
  const source = seeded(stack, PROTECTED_STRUCTURE_SOURCE)
  const output = await new PineTS(data, 'TEST', '5').run(inputStudy + source + `
plot(barstate.isconfirmed ? 1 : 0, title="closed")
plot(adzZones.size(), title="remaining")
`)
  assert.deepEqual(output.plots.closed.data.map(v => v.value), [1,1,1,0])
  assert.deepEqual(output.plots.remaining.data.map(v => v.value), [0,3,3,3])
  const boxes = output.plots.__boxes__.data[0].value.filter(b => !b._deleted)
  assert.deepEqual(summary({boxes}), [[high,12,13],[majorHigh,13,14],['',9,10]])
  assert.equal(boxes[0].extend, 'r')
})

test('a freshly confirmed high can replace a breached one at the same price', async () => {
  const fresh = stack + `
if bar_index == 6
    adzCreate(false, 12.0, 13.0, time, 2, false)
`
  const rows = throughBoth.with(4,[11,14,13.5]).with(6,[10,13,11])
  const result = await replay(rows, '', seeded(fresh, PROTECTED_STRUCTURE_SOURCE))
  assert.deepEqual(summary(result), [['',12,13],[majorHigh,13,14],[low,9,10],[high,12,13]])
  assert.equal(result.boxes[3].left, bars(rows)[6].openTime)
})

test('full native study keeps exactly one visible internal when multiple survive', async () => {
  // A deterministic price path with no injected pivots or structure events.
  let seed = 42
  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 4294967296
  }
  let price = 10
  const data = Array.from({length: 1000}, (_, i) => {
    const open = price
    price += (random() - .5) * .5
    const openTime = 1700000000000 + i * 3600000
    return {openTime, closeTime: openTime + 3599999, open, close: price,
      high: Math.max(open,price) + random() * .3,
      low: Math.min(open,price) - random() * .3, volume: 15}
  })
  const engine = new PineTS(data, 'TEST', '60')
  const result = await engine.run(LUXALGO_STRUCTURE_SOURCE + PROTECTED_STRUCTURE_SOURCE.replace('adzFocus = input.bool(false','adzFocus = input.bool(true') + `
int internalCount = 0
int shownCount = 0
for zone in adzZones
    if not zone.major
        internalCount += 1
        if not na(zone.drawing)
            shownCount += 1
plot(internalCount, title="tracked")
plot(shownCount, title="visible")
`)
  const counts = result.plots.tracked.data.map(v => v.value)
  assert.equal(counts.length, data.length)
  assert.ok(counts.some(count => count > 1))
  assert.deepEqual(result.plots.visible.data.map(v => v.value), counts.map(n => Math.min(n, 1)))
})

const failedHigh = 'Failed Breakout High'
// A fresh local high, a close through it, and an immediate close back in.
// Price can revisit the band before the first close below the breakout low.
const failure = [
  [12,14,13], [13,15,14], [14,16,15], [14,17,16], [15,16,15],
  [16,20,19], [18,23,22], [19,22.9,19.8], [18.8,21,20.5],
  [18,21.5,19.5], [17.5,20,18], [17,19,17.9],
]

const withFailedHigh = PROTECTED_STRUCTURE_SOURCE.replace('adzShowFailedHigh = input.bool(false', 'adzShowFailedHigh = input.bool(true')
const replayWithFailedHigh = (rows, events, source = withFailedHigh) => replay(rows, events, source)

test('failed breakout high box and label are hidden by default', async () => {
  assert.notEqual(withFailedHigh, PROTECTED_STRUCTURE_SOURCE)
  assert.deepEqual(summary(await replay(failure, '')), [])
})

test('failed breakout waits for a later strict close, keeps the prior high and anchors to the peak', async () => {
  const trace = withFailedHigh + `
int visibleFailures = 0
for f in adzFailedHighs
    if not na(f.drawing)
        visibleFailures += 1
plot(visibleFailures, title="failedHighCount")
`
  const engine = new PineTS(bars(failure), 'TEST', '5')
  const result = await engine.run(inputStudy + trace)
  assert.deepEqual(result.plots.failedHighCount.data.map(v => v.value), failure.map((_, i) => Number(i === 11)))
  const boxes = result.plots.__boxes__.data[0].value.filter(b => !b._deleted)
  assert.deepEqual(summary({boxes}), [[failedHigh,20,23]])
  assert.equal(boxes[0].left, bars(failure)[6].openTime)
  assert.equal(boxes[0].extend, 'r') // PineTS extend.right
  assert.deepEqual(summary(await replayWithFailedHigh(failure.slice(0,-1), '')), [])
})

test('failed high requires a fresh high, immediate rejection, and an intact peak', async () => {
  for (const [i, row, expected = []] of [
    [3,[14,20,16]], // equal previous reference
    [6,[18,23,20]], // no close above
    [6,[21,23,22]], // gap clear of the level
    [7,[19,22,20]], // equal return close
    [7,[19,22,20.5]], // still above, too late to return on a future candle
    [7,[17,22,17.8]], // already broke the floor on the return bar
    // The higher wick rejects 23 in its own right. It must never revive 20.
    [7,[19,24,19.8], [['High Liquidity',23,24]]],
    [8,[19,23.1,19.8]], // new extreme while waiting
  ]) {
    assert.deepEqual(summary(await replayWithFailedHigh(failure.with(i,row),'')), expected, 'bar '+i+' '+row)
  }
  // A multi-candle rally cannot revive a stale reference and stretch
  // the original high over the whole advance.
  const rally = [...failure.slice(0,6),[19,30,27],[25,66,58],[13,59,15],[11,13,12]]
  assert.deepEqual(summary(await replayWithFailedHigh(rally, '')), [])
})

test('a failed high stays separate from protected zones, stops on a strict breach, and respects display settings', async () => {
  const equal = [...failure,[16,23,18]]
  const intact = await replayWithFailedHigh(equal, '')
  assert.deepEqual(summary(intact), [[failedHigh,20,23]])
  assert.equal(intact.counts.at(-1), 0)
  const breached = [...equal,[16,23.1,18]]
  const retired = await replayWithFailedHigh(breached, '')
  assert.deepEqual(summary(retired), [[failedHigh,20,23]])
  assert.equal(retired.boxes[0].extend, 'n') // PineTS extend.none
  assert.equal(retired.boxes[0].right, bars(breached).at(-1).openTime)
  for (const setting of ['adzShow', 'adzShowInternal', 'adzShowFailedHigh', 'adzFocus', 'adzShowHistory']) {
    const on = setting !== 'adzFocus'
    const source = withFailedHigh.replace(setting+' = input.bool('+on,setting+' = input.bool('+!on)
    assert.notEqual(source, withFailedHigh)
    assert.deepEqual(summary(await replayWithFailedHigh(setting==='adzShowHistory' ? breached : failure, '', source)), [], setting)
  }
})

test('a native zone at the same peak supersedes the failed high, a lower one coexists', async () => {
  const marker = '// Failed breakout highs are separate'
  const events = `
if bar_index == 11
    adzCreate(false, 21.0, 21.5, time[2], 2, false)
if bar_index == 12
    adzCreate(false, 20.5, 23.0, time[6], 3, true)
`
  const source = withFailedHigh.replace(marker, events + marker)
  assert.deepEqual(summary(await replayWithFailedHigh(failure, '', source)), [[high,21,21.5],[failedHigh,20,23]])
  assert.deepEqual(summary(await replayWithFailedHigh([...failure,[16,19,18]], '', source)), [[high,21,21.5],['Protected High Zone (PH)',20.5,23]])
})

test('full study draws the same failed high across chart intervals without injected alerts', async () => {
  const warmup = Array.from({length: 60}, (_, i) => {
    const mid = 11 + Math.sin(i * .35) * .5
    return [mid - .1, mid + .1, mid]
  })
  for (const minutes of [1, 5, 60]) {
    const duration = minutes * 60000
    const data = bars([...warmup, ...failure]).map((b, i) => {
      const openTime = 1700000000000 + i * duration
      return {...b, openTime, closeTime: openTime + duration - 1}
    })
    const result = await new PineTS(data, 'TEST', String(minutes)).run(LUXALGO_STRUCTURE_SOURCE + withFailedHigh)
    const boxes = result.plots.__boxes__.data[0].value.filter(b => !b._deleted && b.text === failedHigh)
    assert.deepEqual(summary({boxes}), [[failedHigh,20,23]])
    assert.equal(boxes[0].left, data[warmup.length + 6].openTime)
    assert.ok(boxes[0].right > data.at(-1).openTime)
  }
})

// Synthetic candles. Keep the new overlays independent of structure alerts.
const rejection = [
  [11,14,13], [12,16,14], [12,15,13], [13,17,15], [14,18,17],
  [16,20,18], [17,22,19], [16,19,17], [14,18,16],
]
const reclaim = [
  [13,15,14], [12,16,14], [10,14,12], [11,17,13], [12,20,17],
  [13,18,16], [12,20,15], [11,17.5,14], [9,16.5,12],
]

async function liquidityReplay(rows, {source = PROTECTED_STRUCTURE_SOURCE, native = false, live = false} = {}) {
  const data = bars(rows)
  if (live) {
    const start = Date.now() - 10000 - (rows.length - 1) * 300000
    for (const [i, bar] of data.entries()) {
      bar.openTime = start + i * 300000
      bar.closeTime = bar.openTime + 299999
    }
  }
  const {plots} = await new PineTS(data, 'TEST', '5').run((native ? LUXALGO_STRUCTURE_SOURCE : inputStudy) + source + `
plot(adzLiquidityAbove, title="overhead")
plot(adzReclaimedLow, title="reclaim")
plot(adzReclaimTags.size(), title="markers")
int activeSetups = 0
for marker in adzReclaimTags
    if marker.active
        activeSetups += 1
plot(activeSetups, title="activeSetups")
`)
  const visible = key => (plots[key]?.data[0]?.value ?? []).filter(o => !o._deleted)
  const tags = visible('__labels__')
  return {
    bands: visible('__boxes__').filter(b => b.text === 'High Liquidity'),
    equal: tags.filter(t => t.text === 'Liquidity'),
    setups: tags.filter(t => t.text === 'Sweep + Liquidity'),
    lines: visible('__lines__'),
    overhead: plots.overhead.data.map(p => p.value),
    reclaimed: plots.reclaim.data.map(p => p.value),
    activeSetups: plots.activeSetups.data.map(p => p.value),
    markers: plots.markers.data.map(p => p.value),
    time: i => data.at(i).openTime,
  }
}

test('high liquidity anchors to the rejection only after a later closed candle breaks its low', async () => {
  const result = await liquidityReplay(rejection)
  assert.deepEqual(result.bands.map(b => [b.left,b.bottom,b.top,b.extend]), [[result.time(6),20,22,'r']])
  assert.deepEqual((await liquidityReplay(rejection.slice(0,-1))).bands, []) // close on the low
  assert.deepEqual((await liquidityReplay(rejection, {live:true})).bands, [])
  assert.equal((await liquidityReplay([...rejection,[13,22,16]])).bands.length, 1)
  assert.deepEqual((await liquidityReplay([...rejection,[13,22.1,16]], {live:true})).bands, [])
})

test('equal highs, stale references, breakouts, oversized wicks and cancelled rejections leave no new band', async () => {
  for (const [i,row] of [[6,[17,20,19]], [1,[12,20,14]], [6,[17,22,21]], [6,[17,27,19]],
    [7,[16,21,20.5]], [7,[16,23,22.5]]]) {
    assert.deepEqual((await liquidityReplay(rejection.with(i,row))).bands, [], 'bar '+i+' '+row)
  }
  const source = seeded(`
if bar_index == 8
    adzCreate(false, 20.0, 22.0, time[2], 2, false)
`, PROTECTED_STRUCTURE_SOURCE)
  assert.deepEqual(summary(await replay(rejection, '', source)), [[high,20,22]])
})

test('equal prints connect once, stop at the last touch and do not count as a sweep', async () => {
  const rows = [...reclaim.slice(0,8),[11,20,15],[12,21,20.5]]
  const result = await liquidityReplay(rows)
  const touch = await liquidityReplay(rows.slice(0,-1))
  assert.deepEqual(touch.equal.filter(t=>t.y===20).map(t => [t.x,t.y]), [[touch.time(6),20]])
  assert.deepEqual(result.equal.filter(t=>t.y===20), [])
  const dotted = result.lines.filter(l => l.style === 'style_dotted' && l.y1===20)
  assert.deepEqual(dotted.map(l => [l.x1,l.x2,l.y1,l.y2,l.extend]), [[result.time(4),result.time(8),20,20,'n']])
  assert.deepEqual(result.setups, [])
  assert.deepEqual(result.overhead.map(Number.isFinite), rows.map((_,i) => i === 7))
  assert.deepEqual((await liquidityReplay(reclaim.slice(0,7), {live:true})).equal, [])
})

test('the full study marks a low sweep only at the close with an earlier untouched pair overhead', async () => {
  const result = await liquidityReplay([...reclaim,[8,16,12],[11,21,20]], {native:true})
  const first = await liquidityReplay(reclaim, {native:true})
  assert.deepEqual(first.setups, [])
  assert.equal(first.markers.at(-1), 1)
  assert.deepEqual(result.setups,[])
  assert.equal(result.overhead[8], 20)
  assert.equal(result.reclaimed[8], 10)
  assert.deepEqual(result.markers, [0,0,0,0,0,0,0,0,1,1,1])
  assert.ok(result.lines.some(l => l.style === 'style_dashed' && l.x1 === result.time(2)
    && l.x2 === result.time(8) && l.y1 === 10 && l.y2 === 10 && l.extend === 'n'))
  assert.equal((await liquidityReplay(reclaim, {live:true})).markers.at(-1), 0)
})

test('no setup on a touch, failed reclaim, near match, late match or consumed liquidity', async () => {
  for (const rows of [
    reclaim.with(8,[10,16.5,12]), // exact low
    [...reclaim.with(8,[9,16.5,10]), [8,15.5,11]], // no second chance
    reclaim.with(6,[12,19.9999,15]), // genuinely different highs
    reclaim.with(6,[12,19,15]).with(8,[9,20,12]), // pair completed on the sweep
    [...reclaim.with(6,[12,19,15]), [12,20,18]], // pair only known later
    reclaim.with(7,[11,21,14]), // already taken
    reclaim.with(8,[9,20,12]), // reached on the reclaim
    reclaim.with(8,[9,21,12]), // both sides swept
  ]) assert.equal((await liquidityReplay(rows)).markers.at(-1), 0, JSON.stringify(rows))
})

test('liquidity controls are independent and signals survive a later native IPL', async () => {
  const without = key => PROTECTED_STRUCTURE_SOURCE.replace(key+' = input.bool(true',key+' = input.bool(false')
  const hidden = await liquidityReplay(reclaim,{source:without('adzShowEqual')})
  assert.deepEqual(hidden.equal, [])
  assert.equal(hidden.markers.at(-1), 1)
  const off = await liquidityReplay(reclaim,{source:without('adzShowReclaim')})
  assert.equal(off.equal.length, 1)
  assert.deepEqual(off.setups, [])
  assert.equal(off.markers.at(-1), 0)
  assert.deepEqual((await liquidityReplay(rejection,{source:without('adzShowRejection')})).bands, [])
  const source = seeded(`
if bar_index == 9
    adzCreate(true, 10.0, 9.0, time[1], 2, false)
`, PROTECTED_STRUCTURE_SOURCE)
  const rows = [...reclaim,[11,18.5,16]]
  assert.deepEqual(summary(await replay(rows, '', source)), [[low,9,10]])
  const result = await liquidityReplay(rows,{source})
  assert.equal(result.markers.at(-1), 1)
  assert.deepEqual(result.setups, [])
})

// A major low can stay pending for many bars before its native confirmation.
// Feed the study prices at the pivot boundary. No symbol or price constants
// are needed by the production study.
const selloff = [
  [1.01,1.26,1.12], [.86,1.11,.92], [.80,.92,.83], [.82,.88,.87],
  [.78,.875,.79], [.73,.80,.75], [.70,.75,.72], [.6613,.74,.68],
  [.69,.83,.81], [.81,1.35,1.30],
]
const swingSetup = `
if bar_index == 0
    swingHigh.currentLevel := 1.26
    swingHigh.barTime := time
    swingLow.currentLevel := 1.01
    swingLow.barTime := time
currentAlerts.swingBullishBOS := bar_index == 9
`
const protectedLows = result => result.boxes.filter(b => b.text === majorLow)
const lowBounds = result => protectedLows(result).map(b => [b.bottom, b.top])

test('major low stops at the swept swing before a one-bar lower high', async () => {
  const result = await replay(selloff, swingSetup)
  assert.deepEqual(lowBounds(result), [[.6613,.68]])
  assert.equal(protectedLows(result)[0].left, bars(selloff)[7].openTime)
  assert.deepEqual(lowBounds(await replay(selloff.slice(0,-1), swingSetup)), [])
  assert.deepEqual(lowBounds(await replay(selloff.with(9,[.81,1.35,1.26]), swingSetup)), [])
  assert.deepEqual(lowBounds(await replay(selloff, swingSetup.replace('swingBullishBOS', 'internalBullishBOS'))), [])
})

test('a straight decline or a rebound reaching the prior high cannot create a lower high', async () => {
  const straight = selloff.with(3,[.79,.84,.80])
  assert.deepEqual(lowBounds(await replay(straight, swingSetup)), [[.6613,.68]])
  for (const high of [1.26,1.28]) {
    assert.deepEqual(lowBounds(await replay(selloff.with(3,[.82,high,.87]), swingSetup)), [[.6613,.68]])
  }
})

test('major low fill contracts to the floor on a touch and retires only on a close below', async () => {
  const two = selloff.with(6,[.75,.79,.78])
  assert.deepEqual(lowBounds(await replay(two, swingSetup)), [[.6613,.68]])
  assert.deepEqual(lowBounds(await replay(two.with(7,[.73,.78,.75]).with(8,[.74,.83,.81]), swingSetup)), [[.73,.73]])
  const held = [...two, [.68,1.3,.72], [.6613,.75,.71]]
  assert.deepEqual(lowBounds(await replay(held, swingSetup)), [[.6613,.6613]])
  const wickOnly = [...held,[.65,.72,.68]]
  assert.equal(protectedLows(await replay(wickOnly, swingSetup))[0].extend, 'r')
  const broken = await replay([...wickOnly,[.64,.70,.65]], swingSetup)
  assert.equal(protectedLows(broken)[0].extend, 'n')
  assert.deepEqual(lowBounds(broken), [[.6613,.6613]])
})

test('post-change and reversal paths respect the same swept low without borrowing a later pivot', async () => {
  const rows = [[1.1,1.26,1.20],...selloff,[1.30,1.5,1.45]]
  const pivot = `
if bar_index == 2
    internalLow.currentLevel := 1.01
    internalLow.barTime := time[1]
`
  const transition = pivot + `
currentAlerts.swingBullishCHoCH := bar_index == 0
`
  assert.deepEqual(lowBounds(await replay(rows,transition)), [[.6613,.68]])
  const reversal = pivot + `
swingTrend.bias := bar_index < 10 ? BEARISH : BULLISH
if bar_index == 0
    swingHigh.currentLevel := 1.26
    swingHigh.barTime := time
currentAlerts.swingBullishCHoCH := bar_index == 10
currentAlerts.swingBullishBOS := bar_index == 11
`
  assert.deepEqual(lowBounds(await replay(rows.slice(0,-1),reversal)), [])
  assert.deepEqual(lowBounds(await replay(rows,reversal)), [[.6613,.68]])
})

test('liquidity label on a protected high disappears on a wick even if the zone holds', async () => {
  const source = seeded(`
if bar_index == 5
    adzCreate(false, 19.0, 20.0, time[1], 3, true)
`, PROTECTED_STRUCTURE_SOURCE)
  const rows = reclaim.slice(0,6)
  const ph = await liquidityReplay(rows,{source})
  assert.deepEqual(ph.equal.map(t=>[t.x,t.y]), [[ph.time(4),20]])
  const pair = await liquidityReplay(reclaim,{source})
  assert.deepEqual(pair.equal.map(t=>[t.x,t.y]), [[pair.time(5),20]])
  const taken = [...reclaim,[12,20.1,18],[13,19.3,16]]
  const r = await liquidityReplay(taken,{source})
  assert.deepEqual(r.equal,[])
  assert.ok(r.lines.some(l=>l.style==='style_dotted' && l.y1===20))
  assert.ok(summary(await replay(taken,'',source)).some(([name])=>name==='Protected High Zone (PH)'))
})

test('liquidity label on an expired pair is removed on a later sweep without moving the dots', async () => {
  const rows = [...reclaim, ...Array.from({length:53},(_,i)=>[12,17+i/100,15])]
  const before = await liquidityReplay(rows)
  assert.ok(before.equal.some(t=>t.y===20))
  const after = await liquidityReplay([...rows,[13,20.2,16]])
  assert.ok(!after.equal.some(t=>t.y===20))
  assert.ok(after.lines.some(l=>l.style==='style_dotted' && l.y1===20 &&
    l.x1===after.time(4) && l.x2===after.time(6)))
})

test('equal lows connect exact touches once and retain dots after a wick sweep', async () => {
  const rows = [[13,18,15],[11,17,14],[11,16,12],[12,15,13],[11,14,12]]
  const marks = r => r.equal.filter(t=>t.y===11)
  const dots = r => r.lines.filter(l=>l.style==='style_dotted' && l.y1===11)
  const first = await liquidityReplay(rows.slice(0,3))
  assert.equal(marks(first).length,1)
  const held = await liquidityReplay(rows)
  assert.deepEqual(marks(held).map(t=>t.x),[(held.time(1)+held.time(4))/2])
  const taken = await liquidityReplay([...rows,[10,13,12],[11.5,12.5,12]])
  assert.deepEqual(marks(taken),[])
  assert.deepEqual(dots(taken).map(l=>[l.x1,l.x2,l.y2,l.extend]),[[taken.time(1),taken.time(4),11,'n']])
  assert.equal(marks(await liquidityReplay([...rows,[10,13,12]],{live:true})).length,0)
  assert.equal(dots(await liquidityReplay(rows.slice(0,3).with(2,[11.01,16,12]))).length,0)
  assert.equal(dots(await liquidityReplay(rows.slice(0,3),{live:true})).length,0)
})

test('label cleanup keeps sweep records and dashed lines after a failed reclaim', async () => {
  const held = await liquidityReplay([...reclaim,[9,16,10]])
  assert.deepEqual(held.setups,[])
  assert.equal(held.markers.at(-1),1)
  assert.equal(held.activeSetups.at(-1),1)
  for(const fail of [[9.25,16,9.5],[8.95,16,12]]) {
    const r = await liquidityReplay([...reclaim,fail,[11,17,15]])
    assert.equal(r.markers.at(-1),1)
    assert.equal(r.activeSetups.at(-1),0)
    assert.deepEqual(r.setups,[])
    assert.ok(r.lines.some(l=>l.style==='style_dashed' && l.y1===10 && l.x2===r.time(8)))
  }
})

async function iphRetest(peak, major=false, priorHigh=4.68) {
  const rows = [[4.58,4.88,4.62],[4.48,4.65,4.50],[4.40,priorHigh,4.52],
    [4.39,peak,4.46],[4.25,4.53,4.30]]
  const source = seeded(`
if bar_index == 1
    adzCreate(false, 4.74, 4.88, time[1], 1, false)
if bar_index == 4
    adzCreate(false, 4.60, ${peak}, time[1], 2, ${major})
`, PROTECTED_STRUCTURE_SOURCE)
  return {result:await replay(rows,'',source), times:bars(rows).map(b=>b.openTime)}
}

test('IPH retest at either boundary or inside keeps one original zone and label', async () => {
  for (const peak of [4.74,4.82,4.88]) {
    const {result,times} = await iphRetest(peak)
    assert.deepEqual(result.counts,[0,1,1,1,1])
    assert.deepEqual(summary(result),[[high,4.74,4.88]])
    assert.equal(result.boxes[0].left,times[0])
  }
})

test('IPH retest preserves separate lower highs and majors but rejects wick-only replacements', async () => {
  const lower = await iphRetest(4.73)
  assert.deepEqual(summary(lower.result),[[high,4.74,4.88],[high,4.60,4.73]])
  const higher = await iphRetest(4.89)
  assert.deepEqual(summary(higher.result),[[high,4.74,4.88]])
  const consumed = await iphRetest(4.82,false,4.91)
  assert.deepEqual(summary(consumed.result),[[high,4.74,4.88]])
  const major = await iphRetest(4.82,true)
  assert.deepEqual(summary(major.result),[[high,4.74,4.88],[majorHigh,4.60,4.82]])
})

test('IPH retest keeps the earliest wick even when it confirms last or on the same bar', async () => {
  const rows = [[4.58,4.88,4.62],[4.48,4.65,4.50],[4.39,4.88,4.46],
    [4.25,4.53,4.30],[4.23,4.41,4.27]]
  for(const [first,second] of [[3,4],[4,3],[4,4]]) {
    const source = seeded(`
if bar_index == ${second}
    adzCreate(false, 4.60, 4.88, time[${second-2}], 2, false)
if bar_index == ${first}
    adzCreate(false, 4.74, 4.88, time[${first}], 1, false)
`, PROTECTED_STRUCTURE_SOURCE)
    const result = await replay(rows,'',source)
    assert.equal(result.counts.at(-1),1)
    assert.deepEqual(summary(result),[[high,4.74,4.88]])
    assert.equal(result.boxes[0].left,bars(rows)[0].openTime)
  }
})

// Opt-in replay against the terminal's local data service only.
test('IPH retest DFLI 5m Dec 30 evening', {skip:process.env.DFLI_REPLAY !== '1'}, async () => {
  const res = await fetch('http://127.0.0.1:8000/bars?symbol=DFLI&timeframe=5m&limit=1500')
  assert.ok(res.ok)
  const {bars:rows} = await res.json()
  const data = rows.map(b=>{
    const openTime = b.time < 1e11 ? b.time*1000 : b.time
    return {...b,openTime,closeTime:openTime+299999}
  }).filter(b=>b.openTime<=Date.parse('2026-12-30T18:45:00-08:00'))
  const start = Date.parse('2026-12-30T16:55:00-08:00')
  const end = Date.parse('2026-12-30T18:05:00-08:00')
  const window = data.filter(b=>b.openTime>=start && b.openTime<=end)
  assert.ok(window.length>=10,'Incomplete evening session')
  const {plots} = await new PineTS(data,'DFLI','5').run(LUXALGO_STRUCTURE_SOURCE+PROTECTED_STRUCTURE_SOURCE+'\nplot(adzZones.size(), title="zones")\n')
  const boxes = plots.__boxes__.data[0].value.filter(b=>!b._deleted && b.text===high)
    .sort((a,b)=>a.left-b.left)
  const pt = ms=>new Date(ms-8*3600000).toISOString().slice(11,16)
  console.log('DFLI PT highs',window.map(b=>pt(b.openTime)+'='+b.high).join(' '))
  console.log('DFLI IPH',boxes.map(b=>pt(b.left)+' '+b.bottom+'-'+b.top).join(', '))
  const first = start + 300000
  const second = end - 300000
  for (const stamp of [first,second]) {
    assert.equal(window.find(b=>b.openTime===stamp)?.high,4.88,'Missing DFLI equal high at '+pt(stamp))
  }
  const labels = boxes.filter(b=>b.left>=start && b.left<=end && Math.abs(b.top-4.88)<0.001)
  assert.equal(labels.length,1,'Expected exactly one $4.88 IPH label across both retests')
  const [zone] = labels
  assert.ok(zone.left===first || zone.left===second,'IPH must belong to one of the actual peaks')
  assert.ok(!boxes.some(b=>b.left>zone.left && b.left<=end && b.top>=zone.bottom && b.top<=zone.top),'Repeated IPH within the confirmed zone')
})

test('IPH retest POAS-style sweep holds through a lower retest and equal close, then releases on a strict close', async () => {
  const rows = [[1.38,1.53,1.50],[1.35,1.51,1.37],[1.32,1.50,1.36],
    [1.31,1.47,1.33],[1.40,1.55,1.53],[1.38,1.48,1.39],[1.40,1.56,1.54],
    [1.45,1.59,1.51],[1.33,1.48,1.36]]
  const source = seeded(`
if bar_index == 1
    adzCreate(false, 1.49, 1.53, time[1], 1, false)
if bar_index == 3
    adzCreate(false, 1.44, 1.50, time[1], 1, false)
if bar_index == 5
    adzCreate(false, 1.48, 1.55, time[1], 1, false)
if bar_index == 8
    adzCreate(false, 1.56, 1.59, time[1], 1, false)
`, PROTECTED_STRUCTURE_SOURCE)
  const held = await replay(rows.slice(0,6),'',source)
  assert.deepEqual(summary(held),[[high,1.49,1.53]])
  assert.equal(held.boxes[0].left,bars(rows)[0].openTime)
  const result = await replay(rows,'',source)
  assert.deepEqual(summary(result),[['',1.49,1.53],[high,1.56,1.59]])
  assert.equal(result.boxes[0].right,bars(rows)[6].openTime)
})

test('IPH retest keeps a naturally confirmed five-minute sweep above a later lower rejection', async () => {
  const candles = [
    [1.40,1.44,1.37,1.42],[1.42,1.50,1.41,1.48],[1.48,1.49,1.38,1.39],
    [1.39,1.45,1.38,1.44],[1.44,1.53,1.42,1.49],[1.49,1.50,1.34,1.36],
    [1.36,1.46,1.35,1.43],[1.43,1.44,1.32,1.35],[1.35,1.50,1.34,1.45],
    [1.45,1.46,1.31,1.33],
  ]
  const data = bars(candles.map(([,h,l,c])=>[l,h,c])).map((b,i)=>({...b,open:candles[i][0]}))
  const result = await new PineTS(data,'TEST','5').run(inputStudy + PROTECTED_STRUCTURE_SOURCE)
  const labels = result.plots.__boxes__.data[0].value.filter(b=>!b._deleted && b.text===high)
  assert.deepEqual(labels.map(b=>[b.left,b.bottom,b.top]),[[data[4].openTime,1.50,1.53]])
})

test('IPH retest POAS keeps two independent swept peaks and ignores the lower return', async () => {
  // Synthetic 5m bars. A nearby lower pivot forms before each raid.
  const candles = [
    [1.40,1.44,1.37,1.42],[1.42,1.49,1.41,1.48],[1.48,1.48,1.38,1.39],
    [1.39,1.45,1.38,1.44],[1.44,1.44,1.37,1.39],
    [1.39,1.52,1.38,1.48],[1.48,1.50,1.34,1.36],
    [1.36,1.52,1.35,1.46],[1.46,1.47,1.32,1.35],
    [1.35,1.41,1.34,1.39],[1.39,1.40,1.33,1.35],
    [1.35,1.53,1.34,1.50],[1.50,1.51,1.31,1.33],
    [1.33,1.45,1.32,1.42],[1.42,1.43,1.30,1.33],
    [1.33,1.50,1.32,1.44],[1.44,1.46,1.29,1.31],
  ]
  const data = bars(candles.map(([,h,l,c])=>[l,h,c])).map((b,i)=>({...b,open:candles[i][0]}))
  const result = await new PineTS(data,'TEST','5').run(inputStudy + PROTECTED_STRUCTURE_SOURCE)
  const boxes = result.plots.__boxes__.data[0].value.filter(b=>!b._deleted)
  const labels = boxes.filter(b=>b.text===high)
  assert.ok(boxes.some(b=>b.left===data[5].openTime && b.bottom===1.49 && b.top===1.52 && b.text==='' && b.extend==='r'))
  assert.deepEqual(labels.map(b=>[b.left,b.bottom,b.top]),[
    [data[11].openTime,1.52,1.53],
  ])
})

test('IPH retest POAS 5m Dec 31 premarket peaks and opening retest', {skip:process.env.POAS_REPLAY !== '1'}, async () => {
  const response = await fetch('http://127.0.0.1:8000/bars?symbol=POAS&timeframe=5m&date=2026-12-31&limit=1500')
  assert.ok(response.ok)
  const at = clock => Date.parse('2026-12-31T'+clock+':00-08:00')
  const {bars:rows} = await response.json()
  const data = rows.map(b=>{
    const openTime = b.time < 1e11 ? b.time*1000 : b.time
    return {...b,openTime,closeTime:openTime+299999}
  }).filter(b=>b.openTime<at('08:15'))
  const peak = (from,to) => data.filter(b=>b.openTime>=at(from)&&b.openTime<at(to))
    .sort((a,b)=>b.high-a.high || a.openTime-b.openTime)[0]
  const first=peak('02:00','02:30'), second=peak('06:00','06:30'), retest=peak('06:30','07:00')
  assert.ok(first && second && retest && data.at(-1).openTime>=at('08:00'),'Incomplete POAS history')
  const {plots} = await new PineTS(data,'POAS','5').run(LUXALGO_STRUCTURE_SOURCE+PROTECTED_STRUCTURE_SOURCE)
  const boxes = plots.__boxes__.data[0].value.filter(b=>!b._deleted)
  const labels = boxes.filter(b=>b.text===high)
  const preserved = boxes.some(b=>b.left===first.openTime && b.top===first.high && b.bottom===1.49 && b.text==='')
  const pt = ms=>new Date(ms-8*3600000).toISOString().slice(11,16)
  console.log('POAS PT peaks', [first,second,retest].map(b=>[pt(b.openTime),b.high,b.close]))
  console.log('POAS IPH',labels.map(b=>[pt(b.left),b.bottom,b.top]))
  if (!preserved || labels.some(z=>z.left===first.openTime) || !labels.some(z=>z.left===second.openTime) || labels.some(z=>z.left===retest.openTime)) {
    for(const b of data) if(b.openTime>=at('00:45')) console.log(pt(b.openTime),b.open,b.high,b.low,b.close)
  }
  assert.ok(preserved,'Missing historical 02:15 band')
  assert.ok(!labels.some(z=>z.left===first.openTime),'Stale IPH at 02:15')
  assert.ok(labels.some(z=>z.left===second.openTime && z.top===second.high),'Missing IPH at 06:10')
  assert.ok(!labels.some(z=>z.left===retest.openTime),'Unexpected IPH on opening retest')
})

test('IPH retest only transfers text after confirmation and keeps the old box silent on redraw', async () => {
  const rows = [[1.40,1.52,1.46],[1.36,1.45,1.38],[1.35,1.53,1.4998],
    [1.33,1.50,1.36],[1.31,1.42,1.33]]
  const source = seeded(`
if bar_index == 1
    adzCreate(false, 1.49, 1.52, time[1], 0, false)
if bar_index == 3
    adzCreate(false, 1.52, 1.53, time[1], 1, false)
if bar_index == 4
    adzCreate(false, 1.49, 1.52, time[4], 2, false)
`, PROTECTED_STRUCTURE_SOURCE)
  assert.deepEqual(summary(await replay(rows.slice(0,3),'',source)),[[high,1.49,1.52]])
  const result = await replay(rows,'',source)
  assert.deepEqual(summary(result).sort((a,b)=>a[1]-b[1]),[['',1.49,1.52],[high,1.52,1.53]])
})

test('liquidity labels stay tiny on all untouched levels and a wick removes only the swept label', async () => {
  const rows = [[10,20,15],[10,20,16],[11,19,15],[11,19,14]]
  const held = await liquidityReplay(rows)
  assert.deepEqual(held.equal.map(t=>t.y).sort((a,b)=>a-b),[10,11,19,20])
  assert.ok(held.equal.every(t=>t.size==='tiny'))
  assert.ok(held.equal.every(t=>t.style==='style_none' && t.color==null))
  const swept = await liquidityReplay([...rows,[11.5,19.1,15]])
  assert.deepEqual(swept.equal.map(t=>t.y).sort((a,b)=>a-b),[10,11,20])
  const dots = r=>r.lines.filter(l=>l.style==='style_dotted').map(l=>[l.x1,l.x2,l.y1,l.y2])
  assert.equal(dots(held).length,4)
  assert.deepEqual(dots(swept),dots(held))
})

test('VIVK 5m Dec 31 liquidity and IPH diagnostic', {skip:process.env.VIVK_REPLAY !== '1'}, async()=>{
  const response=await fetch('http://127.0.0.1:8000/bars?symbol=VIVK&timeframe=5m&date=2026-12-31&limit=1500')
  assert.ok(response.ok)
  const at = clock=>Date.parse('2026-12-31T'+clock+':00-08:00')
  const {bars:rows}=await response.json()
  const data=rows.map(b=>{
    const openTime=b.time<1e11?b.time*1000:b.time
    return {...b,openTime,closeTime:openTime+299999}
  }).filter(b=>b.openTime<at('09:45'))
  assert.ok(data.some(b=>b.openTime===at('06:40')) && data.at(-1).openTime>=at('09:35'),'Missing VIVK morning bars')
  const source=PROTECTED_STRUCTURE_SOURCE
    .replace('var adzCisdState adzCisdHigh =', 'float vivkPivot = na\nvar adzCisdState adzCisdHigh =')
    .replace('    adzCisdStep(adzCisdHigh,', '    vivkPivot := crossedHigh\n    adzCisdStep(adzCisdHigh,')
  const {plots}=await new PineTS(data,'VIVK','5').run(LUXALGO_STRUCTURE_SOURCE+source+`
plot(vivkPivot, title="crossed")
plot(adzCisdHigh.runOpen, title="greenOpen")
plot(adzCisdHigh.swept, title="swept")
plot(adzCisdHigh.trigger, title="trigger")
plot(adzCisdHigh.wick, title="peak")
`)
  const pt=ms=>new Date(ms-8*3600000).toISOString().slice(11,16)
  console.log('VIVK PT O H L C | crossedPivot greenRunOpen pendingLevel CISDtrigger pendingPeak')
  for(const [i,b] of data.entries()){
    if(b.openTime<at('06:15')) continue
    const trace=['crossed','greenOpen','swept','trigger','peak'].map(k=>plots[k].data[i]?.value)
    if(b.openTime<=at('07:30') || b.openTime>=at('09:15') || trace[3]!==plots.trigger.data[i-1]?.value)
      console.log(pt(b.openTime),b.open,b.high,b.low,b.close,'|',trace.map(x=>Number.isFinite(x)?x:'-').join(' '))
  }
  const boxes=plots.__boxes__.data[0].value.filter(b=>!b._deleted && b.left>=at('06:15'))
  console.log('VIVK zones',boxes.map(b=>[pt(b.left),b.text||'unlabeled',b.bottom,b.top]))
  const tags=(plots.__labels__?.data[0]?.value??[]).filter(t=>!t._deleted && t.text==='Liquidity' && t.x>=at('06:15'))
  console.log('VIVK unswept',tags.map(t=>[pt(t.x),t.y]))
  assert.ok(tags.every(t=>t.style==='style_none' && t.color==null))
})

test('VIVK untouched major low excludes candles before and after confirmation',async()=>{
  const rows = [[.6893,1.03,.75],[.728,.85,.81],[.753,.89,.86],[.82,1.02,.98]]
  const source=seeded(`
if bar_index == 3
    adzCreate(true, 0.955, 0.6893, time[3], 3, true)
`,PROTECTED_STRUCTURE_SOURCE)
  assert.deepEqual(lowBounds(await replay(rows,'',source)),[[.6893,.728]])
  const retest=[...rows,[.71,.95,.89],[.82,.97,.96]]
  assert.deepEqual(lowBounds(await replay(retest,'',source)),[[.6893,.71]])
  const promote=seeded(`
if bar_index == 1
    adzCreate(true, 0.955, 0.6893, time[1], 1, false)
if bar_index == 3
    adzPromote(true, time[3]-1, 0.6893)
`,PROTECTED_STRUCTURE_SOURCE)
  assert.deepEqual(lowBounds(await replay(rows,'',promote)),[[.6893,.728]])
})

// Use the chart's primary feed, including its deduplication and history cap.
// The screenshot was taken at 13:08 PT. A premarket-only replay misses
// later swing confirmations. Exclude the still-open 13:08 candle.
async function vivkChartHistory(rows) {
  const { VelaFeed } = await import('../src/components/chart/vela/VelaFeed.ts')
  const feed = new VelaFeed()
  feed.reset('VIVK','1m')
  feed.history('VIVK','1m',rows.map(b=>({...b,time:b.time>1e11?b.time/1000:b.time}))
    .filter(b=>b.time*1000<Date.parse('2026-12-31T13:08:00-08:00')))
  return feed.snapshot('VIVK','1m').map(b=>({...b,openTime:b.time,closeTime:b.time+59999}))
}

test('VIVK untouched replay keeps the regular session and excludes future bars',async()=>{
  const stop=Date.parse('2026-12-31T13:08:00-08:00')
  const rows=Array.from({length:1602},(_,i)=>({time:stop+(i-1600)*60000,open:1,low:.9,high:1.1,close:1,volume:100}))
  const data=await vivkChartHistory([...rows.reverse(),{...rows[2],time:rows[2].time/1000}])
  assert.equal(data.length,1500)
  assert.equal(data.at(-1).openTime,stop-60000)
  assert.equal(data[0].openTime,stop-1500*60000)
})

test('VIVK untouched major low 1m Dec 31 through 13:08 PT', {skip:process.env.VIVK_LOW_REPLAY!=='1'},async()=>{
  const at = clock=>Date.parse('2026-12-31T'+clock+':00-08:00')
  const rows=[]
  let data=[]
  for(const suffix of ['', '&date=2026-12-30', '&date=2026-12-31']){
    const res=await fetch('http://127.0.0.1:8000/bars?symbol=VIVK&timeframe=1m&limit=3000'+suffix)
    if(!res.ok) continue
    rows.push(...(await res.json()).bars)
    data=await vivkChartHistory(rows)
    if(data.length===1500 && data.some(b=>b.openTime===at('01:00')) && data.at(-1).openTime>=at('13:00')) break
  }
  const i=data.findIndex(b=>b.openTime===at('01:00'))
  const pt=ms=>new Date(ms-8*3600000).toISOString().slice(5,16)
  console.log('VIVK PT window',data.length,pt(data[0].openTime),pt(data.at(-1).openTime))
  assert.ok(i>=0 && data.at(-1).openTime>=at('13:00'),'Incomplete VIVK chart history')
  const trace = `
plot(currentAlerts.swingBullishBOS ? 1 : 0, title="vivkBOS")
plot(currentAlerts.swingBullishCHoCH ? 1 : 0, title="vivkChange")
plot(adzMajorOriginLow, title="vivkFloor")
`
  const {plots}=await new PineTS(data,'VIVK','1').run(LUXALGO_STRUCTURE_SOURCE+PROTECTED_STRUCTURE_SOURCE+trace)
  const boxes=plots.__boxes__.data[0].value.filter(b=>!b._deleted)
  const origin=data[i], cap=Math.min(origin.open,origin.close,...data.slice(i+1).map(b=>b.low))
  for(let j=i;j<data.length;j++){
    if(plots.vivkBOS.data[j].value || plots.vivkChange.data[j].value)
      console.log('VIVK PT',pt(data[j].openTime),plots.vivkBOS.data[j].value?'BOS':'CHoCH',data[j].close,'leg low',plots.vivkFloor.data[j].value)
  }
  console.log('VIVK 01:00 PT low',origin.low,'untouched ceiling',cap,'boxes',
    boxes.filter(b=>b.text===majorLow || b.left===origin.openTime).map(b=>[pt(b.left),b.text,b.bottom,b.top]))
  const zone=boxes.find(b=>b.left===origin.openTime && b.text===majorLow)
  assert.ok(zone,'Missing 01:00 PT protected low')
  assert.equal(zone.bottom,origin.low)
  assert.ok(zone.top>=zone.bottom && zone.top<=Math.max(cap,zone.bottom)+1e-9)
  if(cap>origin.low) assert.ok(zone.top>zone.bottom,'Untouched wick should retain visible fill')
})

test('major low display clipping preserves the original structural swing reference',async()=>{
  const source=PROTECTED_STRUCTURE_SOURCE+`
float referenceTop = na
for managed in adzZones
    if managed.major and managed.bullish
        referenceTop := managed.oldLevel
plot(referenceTop, title="referenceTop")
`
  for(const [rows,top] of [[selloff,.80],[selloff.with(3,[.79,.84,.80]),1.01],[selloff.with(6,[.75,.79,.78]),.73]]){
    const {plots}=await new PineTS(bars(rows),'TEST','5').run(inputStudy+swingSetup+'\n'+source)
    assert.equal(plots.referenceTop.data.at(-1).value,top)
  }
})
