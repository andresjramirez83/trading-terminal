// Run with Node 22.15+ from frontend: node --experimental-strip-types --test tests/demand-red-high.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// Resolve the chart's extensionless TypeScript imports while loading the actual engine.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !specifier.endsWith('.ts')) specifier += '.ts'
    return next(specifier, context)
  }
})
const { buildAutomaticDemandZones: detect, chartDemandZones } = await import('../src/components/chart/DemandZoneEngine.ts')
hooks.deregister()

function bars(rows) {
  return rows.map(([open, high, low, close], index) =>
    ({ time: 1700000000 + index * 300, open, high, low, close, volume: 100 }))
}

test('5m replay uses the red high only after a closed break and keeps the prior zone', () => {
  // Synthetic warm-up and representative OHLC values, not historical market data.
  const candles = bars([
    [1.76, 1.81, 1.74, 1.78], [1.78, 1.83, 1.77, 1.80], [1.80, 1.86, 1.79, 1.83],
    [1.83, 1.90, 1.82, 1.87], [1.87, 1.91, 1.85, 1.90], [1.90, 1.92, 1.87, 1.91],
    [1.91, 1.95, 1.88, 1.90], [1.90, 1.92, 1.86, 1.87], [1.87, 1.88, 1.84, 1.87],
    [1.87, 1.93, 1.85, 1.89], [1.89, 1.91, 1.87, 1.88], [1.88, 1.90, 1.86, 1.87],
    [1.87, 1.92, 1.82, 1.89], [1.90, 2.45, 1.85, 2.37], [2.37, 2.71, 2.37, 2.71],
    [2.85, 3.68, 2.75, 3.34], [3.36, 3.75, 3.17, 3.42], [3.40, 3.58, 3.27, 3.41],
    [3.40, 3.47, 3.12, 3.19], [3.19, 3.40, 3.07, 3.15], [3.16, 3.98, 3.12, 3.87],
    [3.87, 4.29, 3.84, 4.03], [4.03, 4.33, 3.92, 3.99], [3.99, 4.22, 3.96, 4.03],
    [4.03, 4.19, 3.95, 4.08], [4.08, 4.46, 4.02, 4.25], [4.25, 5.34, 4.25, 5.29],
    [5.31, 5.90, 5.08, 5.38], [5.39, 5.58, 5.26, 5.35], [5.35, 5.55, 4.90, 4.98],
    [4.99, 5.07, 3.97, 4.24], [4.24, 4.41, 4.05, 4.36], [4.36, 4.87, 4.33, 4.63],
  ])
  // The native provider reserves the last candle as live.
  for (const count of [26, 27]) {
    assert.equal(detect(candles.slice(0, count)).some(z => z.originIndex === 22), false)
  }
  const fresh = detect(candles.slice(0, 28)).find(z => z.originIndex === 22)
  assert.equal(fresh?.status, 'fresh')
  const zones = detect(candles).filter(z => z.originIndex >= 18)
  assert.deepEqual(zones.map(z => [z.originIndex, z.confirmationIndex, z.bottom, z.top, z.layer]), [
    [18, 20, 3.07, 3.47, 'internal'],
    [22, 26, 3.92, 4.33, 'internal'],
  ])
  assert.equal(zones[1].touchCount, 1)
  assert.equal(zones[1].active, true)
})

const pivot = [4.03, 4.33, 3.92, 3.99]
const green = [3.99, 4.22, 3.96, 4.03]
const breakout = [4.25, 5.34, 4.25, 5.29]
const live = [5.31, 5.90, 5.08, 5.38]
function high(referenceIndex, index, price = 4.33, layer = 'external', label = 'BOS') {
  return { side: 'high', layer, label, referenceIndex, index, price }
}
function replay(rows, breaks = [high(0, rows.length - 2)]) {
  const structure = { confirmedPoints: [], asOfIndex: rows.length - 2, breaks }
  return detect(bars(rows), { structure })
}
const bounds = zones => zones.map(z => [z.originIndex, z.bottom, z.top])

test('equal and higher red lows, a green lower wick or a doji keep the original wick range', () => {
  for (const pause of [[4.10, 4.21, 3.92, 4.00], [4.10, 4.31, 3.94, 4.01],
                       [3.99, 4.10, 3.89, 4.03], [4.00, 4.10, 3.88, 4.00]]) {
    assert.deepEqual(bounds(replay([pivot, pause, green, breakout, live])), [[0, 3.92, 4.33]])
  }
})

test('a strictly lower red wick disqualifies the pivot even if it closes back above the low', () => {
  const lower = [4.03, 4.11, 3.9199, 3.99]
  assert.deepEqual(bounds(replay([pivot, green, lower, green, breakout, live])), [[2, 3.9199, 4.11]])
  const bounce = [4.06, 4.17, 3.96, 4.02]
  assert.ok(replay([pivot, lower, green, bounce, breakout, live]).every(z => z.originIndex !== 0))
})

test('a green high cannot originate demand and the latest consecutive selling group stays intact', () => {
  const up = [3.94, 4.33, 3.92, 4.01]
  assert.deepEqual(replay([up, green, breakout, live]), [])
  const rows = [up, [4.02, 4.21, 3.96, 3.98], green, [4.03, 4.15, 3.86, 3.91],
                [3.91, 4.01, 3.81, 3.87], breakout, live]
  assert.deepEqual(bounds(replay(rows)), [[3, 3.81, 4.15]])
})

test('a wick, equal close, or still-open breakout cannot confirm demand', () => {
  for (const close of [4.29, 4.33]) {
    assert.deepEqual(replay([pivot, green, [4.10, 5.50, 4.01, close], live]), [])
  }
  assert.deepEqual(replay([pivot, green, green, breakout], [high(0, 3)]), [])
})

test('neutral or bearish structure blocks internal breaks until a bullish reversal', () => {
  const rows = [[4.1, 4.2, 3.97, 4.0], [4.0, 4.1, 3.8, 3.90], pivot, green, breakout, live]
  const down = { side: 'low', index: 1, referenceIndex: 0, price: 3.97, layer: 'external', label: 'BOS' }
  const inside = high(2, 4, 4.33, 'internal', 'iBOS')
  assert.deepEqual(replay(rows, [inside]), [])
  assert.deepEqual(replay(rows, [down, inside]), [])
  assert.deepEqual(replay(rows, [down, high(2, 4)]), [])
  const reversal = high(2, 4, 4.33, 'external', 'CHoCH')
  const zones = replay(rows, [inside, down, reversal])
  assert.deepEqual(bounds(zones), [[2, 3.92, 4.33]])
  assert.equal(zones[0].layer, 'major')
})

test('a later red wick retests the box and only a closed breach invalidates it', () => {
  const rows = [pivot, green, breakout, [4.50, 4.55, 3.75, 4.07], [4.07, 4.15, 3.78, 3.90]]
  const events = [high(0, 2)]
  assert.equal(replay(rows, events)[0].active, true)
  const [zone] = replay([...rows, live], events)
  assert.equal(zone.originIndex, 0)
  assert.equal(zone.invalidationIndex, 4)
  assert.equal(zone.active, false)
})

test('1m continuation when the next wick prevents a native pivot high', () => {
  // Representative pattern, including a warm-up for native bullish structure.
  const candles = bars([
    [0.91, 0.96, 0.90, 0.95], [0.95, 0.96, 0.92, 0.93], [0.93, 0.97, 0.92, 0.94],
    [0.94, 0.98, 0.93, 0.96], [0.96, 0.99, 0.95, 0.98], [0.98, 1.01, 0.96, 0.99],
    [0.99, 1.03, 0.98, 1.01], [1.01, 1.02, 0.96, 0.98], [0.98, 1.00, 0.95, 0.97],
    [0.97, 0.99, 0.94, 0.95], [0.95, 0.98, 0.92, 0.94], [0.94, 0.99, 0.93, 0.98],
    [0.98, 1.06, 0.97, 1.04], [1.04, 1.10, 1.03, 1.08], [1.08, 1.12, 1.07, 1.10],
    [1.10, 1.16, 1.08, 1.11], [1.11, 1.19, 1.10, 1.18], [1.18, 1.19, 1.10, 1.13],
    [1.13, 1.15, 1.11, 1.14], [1.15, 1.22, 1.14, 1.19], [1.19, 1.24, 1.17, 1.23],
    [1.23, 1.25, 1.18, 1.22], [1.23, 1.34, 1.22, 1.32], [1.33, 1.37, 1.24, 1.25],
    [1.25, 1.29, 1.23, 1.26], [1.25, 1.28, 1.23, 1.26], [1.26, 1.46, 1.25, 1.455],
    [1.455, 1.50, 1.40, 1.45], [1.44, 1.53, 1.40, 1.47], [1.46, 1.62, 1.46, 1.59],
    [1.59, 1.79, 1.58, 1.76], [1.76, 1.88, 1.66, 1.82], [1.83, 1.89, 1.76, 1.77],
    [1.77, 1.83, 1.65, 1.70], [1.70, 1.80, 1.62, 1.73],
  ]).map((bar, i) => ({ ...bar, time: 1700000000 + i * 60 }))
  const fromRed = rows => detect(rows).filter(z => z.originIndex === 27)
  assert.deepEqual(fromRed(candles.slice(0, 30)), []) // the breakout is still live
  const [fresh] = fromRed(candles.slice(0, 31))
  assert.equal(fresh?.confirmationIndex, 29)
  assert.equal(fresh.layer, 'internal')
  assert.equal(fresh.previousHigh, 1.53)
  assert.deepEqual(bounds(fromRed(candles)), [[27, 1.40, 1.50]])
  assert.ok(detect(candles).some(z => z.originIndex === 23 && z.confirmationIndex === 26))
})

const start = [[1, 1.10, 0.95, 1.05], [1.07, 1.30, 1.02, 1.27], [1.27, 1.46, 1.25, 1.45]]
const upBreak = high(0, 1, 1.10)
const redHigh = [1.46, 1.50, 1.40, 1.45]
const wick = [1.45, 1.53, 1.40, 1.47]
const push = [1.47, 1.62, 1.46, 1.59]
const openBar = [1.59, 1.79, 1.58, 1.76]
const continuation = (rows, events = [upBreak]) =>
  replay([...start, redHigh, ...rows, openBar], events).filter(z => z.originIndex === 3)

test('wait for a close above all intervening highs and keep the red candle bounds', () => {
  const equalClose = [1.47, 1.55, 1.46, 1.53]
  const belowPeak = [1.53, 1.56, 1.49, 1.54]
  assert.deepEqual(continuation([wick, equalClose, belowPeak]), [])
  const zones = continuation([wick, equalClose, belowPeak, push])
  assert.deepEqual(bounds(zones), [[3, 1.40, 1.50]])
  assert.equal(zones[0].previousHigh, 1.56)
  assert.equal(zones[0].confirmationIndex, 7)
  assert.deepEqual(bounds(continuation([push])), [[3, 1.40, 1.50]])
})

test('only a strictly lower red low cancels the original red high during the advance', () => {
  const lowerRed = [1.48, 1.49, 1.3999, 1.45]
  assert.deepEqual(continuation([wick, lowerRed, push]), [])
  for (const pause of [[1.48, 1.49, 1.40, 1.45], [1.48, 1.49, 1.44, 1.45], [1.45, 1.49, 1.39, 1.47]]) {
    assert.deepEqual(bounds(continuation([wick, pause, push])), [[3, 1.40, 1.50]])
  }
})

test('a pause below or equal to the current high never starts a continuation', () => {
  for (const top of [1.45, 1.46]) {
    const rows = [...start, [1.45, top, 1.40, 1.42], wick, push, openBar]
    assert.deepEqual(replay(rows, [upBreak]), [])
  }
})

test('a continuation cannot start a trend or survive a bearish change of character', () => {
  assert.deepEqual(continuation([wick, push], []), [])
  assert.deepEqual(continuation([wick, push], [high(0, 1, 1.1, 'internal', 'iBOS')]), [])
  const down = { side: 'low', index: 5, referenceIndex: 3, price: 1.40, layer: 'external', label: 'CHoCH' }
  const greenGap = [1.35, 1.42, 1.34, 1.39]
  assert.deepEqual(continuation([wick, greenGap, push], [upBreak, down]), [])
})

test('a native confirmation for the same red candle wins without duplicating the zone', () => {
  const native = high(3, 5, 1.50, 'external', 'BOS')
  const zones = continuation([[1.45, 1.49, 1.42, 1.47], push], [upBreak, native])
  assert.deepEqual(bounds(zones), [[3, 1.40, 1.50]])
  assert.equal(zones[0].layer, 'major')
})

test('later retests and invalidation do not move a continuation origin', () => {
  const zones = continuation([wick, push, [1.59, 1.60, 1.41, 1.48], [1.48, 1.49, 1.37, 1.39]])
  assert.deepEqual(bounds(zones), [[3, 1.40, 1.50]])
  assert.equal(zones[0].touchCount, 1)
  assert.equal(zones[0].invalidationIndex, 7)
})

test('a native break below an intervening wick waits for the stronger close', () => {
  const native = high(3, 5, 1.50, 'internal', 'iBOS')
  const partial = [1.47, 1.55, 1.46, 1.52]
  assert.deepEqual(continuation([wick, partial], [upBreak, native]), [])
  const zones = continuation([wick, partial, push], [upBreak, native])
  assert.deepEqual(bounds(zones), [[3, 1.40, 1.50]])
  assert.equal(zones[0].confirmationIndex, 6)
  const major = high(3, 5, 1.50, 'major', 'mBOS')
  assert.equal(continuation([wick, partial, push], [upBreak, major])[0].layer, 'major')
})

test('a later native upgrade keeps the first confirmation and the original wick range', () => {
  const later = high(3, 6, 1.50, 'major', 'mBOS')
  const zones = continuation([wick, push, [1.60, 1.70, 1.58, 1.65]], [upBreak, later])
  assert.deepEqual(bounds(zones), [[3, 1.40, 1.50]])
  assert.equal(zones[0].confirmationIndex, 5)
  assert.equal(zones[0].layer, 'major')
})

test('demand becomes inactive on a closed breach but keeps its continuous box', () => {
  const rows = [pivot, green, breakout, [4.5,4.55,3.75,4.07], [4.07,4.15,3.78,3.90], live]
  const snapshot = {confirmedPoints:[], breaks:[high(0,2)], asOfIndex:3}
  const [held] = chartDemandZones(bars(rows),snapshot)
  assert.equal(held.label,'DEMAND · 100% MITIGATED')
  assert.equal(held.extend,true)
  const [old] = chartDemandZones(bars(rows),{...snapshot,asOfIndex:4})
  assert.equal(old.label,'OLD DEMAND')
  assert.equal(old.extend,true)
  assert.equal(old.endIndex,4)
  assert.equal(old.zone.active,false)
  assert.equal(old.zone.invalidationIndex,4)
  assert.deepEqual(bounds([old.zone]),bounds([held.zone]))
})

test('intact early demand survives more than 24 later zones on the chart', () => {
  const rows = [], breaks = []
  for(let i=0;i<26;i++) {
    breaks.push(high(rows.length,rows.length+2,4.33+i*2))
    for(const row of [pivot,green,breakout]) rows.push(row.map(price=>price+i*2))
  }
  const snapshot = {confirmedPoints:[],breaks,asOfIndex:rows.length-1}
  const display = chartDemandZones(bars(rows),snapshot)
  assert.equal(display.length,26)
  assert.equal(display[0].zone.originIndex,0)
  assert.equal(display[0].zone.active,true)
  assert.equal(display[0].extend,true)
})

test('chart demand resumes only above the ceiling without splitting the drawing', () => {
  const rows = [pivot,green,breakout,[4.5,4.6,3.7,3.92],[4,4.2,3.7,3.8],
    [3.8,4.6,3.7,4.1],[4.1,4.6,4,4.33],[4.3,4.6,4.2,4.34],
    [4.3,4.4,3.6,3.8],[3.8,4.7,3.7,4.5],live]
  const chart = asOfIndex => chartDemandZones(bars(rows),{
    confirmedPoints:[],breaks:[high(0,2)],asOfIndex
  })
  assert.equal(chart(3)[0].extend,true)
  for(const i of [4,5,6,7,8,9]) {
    const shown = chart(i)
    assert.equal(shown.length,1)
    const [box] = shown
    assert.deepEqual([box.startIndex,box.endIndex,box.extend],[0,i,true])
    assert.equal(box.zone.active,i===7 || i===9)
    assert.equal(box.color,box.zone.active?'#22c55e':'#16a34a')
    assert.deepEqual(bounds([box.zone]),[[0,3.92,4.33]])
  }
})

test('chart demand keeps green major zones and separate internal levels above them', () => {
  for (const [floor,top,visible] of [
    [3.92,4.20,false], [4.01,4.23,false], [4.10,4.55,false],
    [4.33,4.60,false], [4.34,4.60,true],
  ]) {
    const rows = [pivot,green,breakout,[top-0.02,top,floor,top-0.05],
      [top-0.04,top+0.20,top-0.06,top+0.10],live]
    const snapshot = {confirmedPoints:[],breaks:[high(0,2),high(3,4,top,'internal')],asOfIndex:4}
    const data = bars(rows)
    assert.equal(detect(data,{structure:snapshot}).length,2)
    const shown = chartDemandZones(data,snapshot)
    const depth=Math.round((4.33-floor)/.41*100)
    const original=visible?'DEMAND':depth<=5?'DEMAND · TAPPED':`DEMAND · ${depth}% MITIGATED`
    assert.deepEqual(shown.map(d=>d.label),visible?[original,'INTERNAL DEMAND']:[original])
    assert.ok(shown.every(d=>d.color==='#22c55e'))
  }
})

test('failed internal demand stays in analysis and ends at the first break even after a reclaim', () => {
  const data = bars([pivot,green,breakout,
    [4.56,4.60,4.35,4.41],[4.41,4.79,4.40,4.70],
    [4.20,4.21,3.81,3.90],[4.01,4.45,3.75,3.85],
    [3.85,4.53,3.82,4.48],[4.48,4.90,4.40,4.72],live])
  const breaks = [high(0,2),high(3,4,4.60,'internal'),high(6,7,4.45)]
  const shown = chartDemandZones(data,{confirmedPoints:[],breaks,asOfIndex:8})
  assert.ok(shown.some(d=>d.zone.originIndex===6 && d.extend))
  assert.deepEqual(shown.map(d=>d.color),['#609b79','#16a34a','#22c55e'])
  assert.deepEqual(shown.filter(d=>d.startIndex===3).map(d=>[d.endIndex,d.extend,d.label]),[[5,false,'']])
  const failed=detect(data,{structure:{confirmedPoints:[],breaks,asOfIndex:8}}).find(z=>z.originIndex===3)
  assert.equal(failed.invalidationIndex,5)
  assert.equal(failed.status,'invalidated')
})

test('DFLI-style promoted major survives a breakdown while failed separate internal demand stops', () => {
  for(const [bottom,top,layer,visible] of [
    [3.96,4.18,'internal',false],[3.89,4.20,'external',false],
    [3.92,4.33,'internal',false],[3.60,3.99,'external',true],
    [4.40,4.70,'internal',true],
  ]) {
    const rows = [[2,2.1,1.8,1.9],[2,3.8,2,3.7],pivot,green,breakout,
      [4.1,4.12,3.75,3.8],[top-0.03,top,bottom,top-0.06],
      [top-0.01,5,top-0.02,4.9],[4.9,4.95,3.5,3.55],live]
    const breaks = [high(0,1,2.1),high(2,4,4.33,'internal'),high(6,7,top,layer)]
    const snapshot = {confirmedPoints:[],breaks,asOfIndex:8}
    const data = bars(rows)
    assert.ok(detect(data,{structure:snapshot}).some(z=>z.originIndex===6))
    const shown = chartDemandZones(data,snapshot)
    assert.deepEqual(shown.filter(d=>d.startIndex===2).map(d=>[d.zone.bottom,d.zone.top,d.endIndex,d.extend]),[[3.92,4.33,8,true]])
    const beforeFailure=chartDemandZones(data,{...snapshot,asOfIndex:7})
    assert.equal(beforeFailure.some(d=>d.startIndex===6),visible)
    assert.equal(shown.some(d=>d.startIndex===6),visible)
    if(visible && layer==='internal')assert.equal(shown.find(d=>d.startIndex===6).extend,false)
  }
})

test('CYCU-style higher wick promotes original demand and a taller major retest does not redraw it',()=>{
  const data=bars([[1,1.1,.9,.95],[1,1.89,.98,1.75],[1.67,1.70,1.56,1.60],
    [1.60,1.92,1.58,1.86],[1.70,1.74,1.66,1.67],[1.68,2,1.67,1.95],live])
  const breaks=[high(0,1,1.1),high(2,3,1.70,'internal'),high(4,5,1.74)]
  const display=asOfIndex=>chartDemandZones(data,{confirmedPoints:[],breaks,asOfIndex})
    .filter(d=>d.startIndex>=2).map(d=>[d.startIndex,d.zone.bottom,d.zone.top,d.label,d.extend])
  assert.deepEqual(display(3),[[2,1.56,1.70,'DEMAND',true]])
  assert.deepEqual(display(5),[[2,1.56,1.70,'DEMAND · 29% MITIGATED',true]])
  data[3].high=1.89
  assert.equal(display(3)[0][3],'INTERNAL DEMAND')
  assert.equal(display(5)[0][3],'DEMAND · 29% MITIGATED')
})

const warmup = Array.from({length:20},()=>[1.44,1.49,1.42,1.47])
const spike = [1.49,1.78,1.26,1.40]
const rise = [1.40,1.64,1.39,1.60]
const launch = [1.47,1.81,1.46,1.80]
function wickReplay(rows) {
  return replay([...warmup,...rows,launch,live],[high(20,20+rows.length,rows[0][1])])
}
test('oversized wick on POAS-style red high uses the last intact red group before launch',()=>{
  const rows = [spike,rise,[1.60,1.61,1.49,1.50],[1.50,1.62,1.48,1.60],
    [1.60,1.63,1.52,1.54],[1.54,1.56,1.45,1.47]]
  const zones = wickReplay(rows)
  assert.deepEqual(bounds(zones),[[24,1.45,1.63]])
  assert.equal(zones[0].confirmationIndex,26)
  assert.equal(zones[0].previousHigh,1.78)
  const extra = [...warmup,...rows,launch,[1.80,1.81,1.28,1.33],live]
  assert.deepEqual(bounds(replay(extra,[high(20,26,1.78)])),bounds(zones))
})
test('oversized wick fallback accepts a single red candle and skips broken or missing bases',()=>{
  const base=[1.60,1.62,1.45,1.47]
  assert.deepEqual(bounds(wickReplay([spike,rise,base])),[[22,1.45,1.62]])
  assert.deepEqual(wickReplay([spike,rise]),[])
  assert.deepEqual(wickReplay([spike,rise,base,[1.39,1.44,1.37,1.43]]),[])
})
test('oversized wick inside a red group cannot widen its neighboring base',()=>{
  const up=[1.51,1.79,1.49,1.75]
  const base=[1.46,1.49,1.38,1.41]
  assert.deepEqual(bounds(wickReplay([up,spike,base])),[[22,1.38,1.49]])
})
test('normal wick and large body preserve the original red high',()=>{
  for(const ref of [[1.65,1.78,1.60,1.62],[1.76,1.78,1.26,1.32]]) {
    assert.deepEqual(bounds(wickReplay([ref,[1.62,1.68,1.61,1.65],[1.65,1.69,1.60,1.63]])),[[20,ref[2],ref[1]]])
  }
})

test('oversized wick POAS 1m overnight Dec 30 uses a narrower red base', {skip:process.env.POAS_REPLAY!=='1'}, async()=>{
  const at = clock=>Date.parse('2026-12-30T'+clock+':00-08:00')/1000
  const byTime = new Map()
  for (const suffix of ['&date=2026-12-31','&date=2026-12-30','']) {
    const response=await fetch('http://127.0.0.1:8000/bars?symbol=POAS&timeframe=1m&limit=3000'+suffix)
    if (!response.ok) continue
    for (const b of (await response.json()).bars) {
      const time=b.time>1e11?b.time/1000:b.time
      if(time<=at('20:00')) byTime.set(time,{...b,time})
    }
    if (byTime.has(at('18:00')) && [...byTime.keys()].some(t=>t>=at('19:15')) &&
        [...byTime.keys()].filter(t=>t<at('18:00')).length>=20) break
  }
  const data=[...byTime.values()].sort((a,b)=>a.time-b.time)
  const ref=data.findIndex(b=>b.time===at('18:00'))
  assert.ok(ref>=5,'Missing POAS overnight candle or pre-spike history')
  const candle=data[ref]
  const end=data.findIndex((b,i)=>i>ref && b.close>candle.high)
  console.log('POAS spike',candle,'first closing break',data[end])
  assert.ok(end>ref+1 && end<data.length-1,'Missing closed breakout')
  const zones=detect(data,{maxZones:1000})
  console.log('POAS demand',bounds(zones.filter(z=>z.originIndex>=ref && z.originIndex<end)))
  assert.ok(!zones.some(z=>z.bottom<=candle.low && z.top>=candle.high && z.originIndex>=ref))
  const isolated=detect(data,{structure:{confirmedPoints:[],breaks:[high(ref,end,candle.high)],asOfIndex:end}})
  const base=isolated.find(z=>z.confirmationIndex===end)
  assert.ok(base && base.originIndex>ref && base.originIndex<end,'Expected a later red base')
  assert.ok(base.top-base.bottom<candle.high-candle.low)
  console.log('POAS replacement',new Date(base.originTime*1000).toISOString(),base.bottom,base.top)
})

test('first protected origin includes same-bar demand and excludes earlier overlapping parents',()=>{
  const data=bars([[2,2.1,1.8,1.9],[2,3.8,2,3.7],pivot,green,breakout,
    [4.1,4.12,3.75,3.8],[4.15,4.18,3.96,4.12],[4.17,5,4.16,4.9],live])
  const snapshot={confirmedPoints:[],breaks:[high(0,1,2.1),high(2,4,4.33,'internal'),high(6,7,4.18,'internal')],asOfIndex:7}
  const at=start=>chartDemandZones(data,snapshot,start).map(d=>d.startIndex)
  assert.deepEqual(at(null),[])
  assert.deepEqual(at(data[6].time*1000),[6])
  assert.deepEqual(at(data[7].time*1000),[])
  assert.ok(at(undefined).includes(2))
})
test('protected display hides retired demand until a strict reclaim',()=>{
  const data=bars([pivot,green,breakout,[4,4.2,3.7,3.8],[3.8,4.6,3.7,4.33],[4.3,4.6,4.2,4.34],live])
  const at=asOfIndex=>chartDemandZones(data,{confirmedPoints:[],breaks:[high(0,2)],asOfIndex},data[0].time*1000)
  assert.equal(at(2).length,1)
  assert.equal(at(3).length,0)
  assert.equal(at(4).length,0)
  assert.equal(at(5)[0].startIndex,0)
})

test('protected leg retains overnight wick across midnight and truncates only the failed internal base',()=>{
  const data=bars([pivot,green,breakout,
    [4.56,4.60,4.35,4.41],[4.41,4.79,4.40,4.70],
    [4.70,4.73,4.30,4.35],[4.35,4.40,4.26,4.28],
    [4.45,4.55,4.36,4.39],[4.4,4.9,4.38,4.8],live])
  data[2].high=6
  data.forEach((b,i)=>b.time=Date.parse('2026-12-31T04:15:00Z')/1000+i*900)
  const breaks=[high(0,2),high(3,4,4.60),high(7,8,4.55)]
  const display=i=>chartDemandZones(data,{confirmedPoints:[],breaks,asOfIndex:i},data[0].time*1000)
  assert.equal(display(4).find(d=>d.startIndex===3)?.label,'INTERNAL DEMAND')
  assert.ok(display(5).some(d=>d.startIndex===3))
  for(const i of [6,8]){
    const ended=display(i).find(d=>d.startIndex===3)
    assert.deepEqual([ended.endIndex,ended.extend,ended.label],[6,false,''])
  }
  assert.equal(display(8).find(d=>d.startIndex===7)?.label,'INTERNAL DEMAND')
  assert.ok(display(8).some(d=>d.startIndex===0 && d.label==='DEMAND · 17% MITIGATED'))
})


// CPOP, Dec 31, 2026, 07:30–09:00 PT. No 08:05 bar in the supplied data.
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
    .filter(z=>[2.45,2.80,4.10].includes(z.top)).map(z=>[z.bottom,z.top,z.confirmed])
  const first=[2.34,2.45,(cpop[4].time+300)*1000]
  const second=[2.44,2.80,(cpop[10].time+300)*1000]
  assert.deepEqual(run(cpop.slice(0,10)),[first])
  for(const [wick,close] of [[3.89,3.85],[3.90,3.89],[4.19,3.90]]){
    assert.deepEqual(run([...cpop.slice(0,10),{...cpop[10],high:wick,close}]),[first])
  }
  assert.deepEqual(run(cpop.slice(0,11)),[first,second])
  assert.deepEqual(run(cpop.slice(0,17)),[first,second,[3.16,4.10,(cpop[15].time+300)*1000]])
})

test('a partial overlap requires a close above the first push wick, not just a higher high',()=>{
  const data=cpop.slice(0,12).map(b=>({...b}))
  const structure={confirmedPoints:[],breaks:[high(1,4,2.43),high(7,10,2.8,'internal')],asOfIndex:10}
  const shown=()=>bounds(chartDemandZones(data,structure).map(d=>d.zone))
  for(const [wick,close] of [[3.89,3.85],[3.90,3.89],[4.19,3.89],[4.19,3.90]]){
    Object.assign(data[10],{high:wick,close})
    assert.deepEqual(shown(),[[2,2.34,2.45]],'wick '+wick+' close '+close)
  }
  data[10].close=4.07
  assert.deepEqual(shown(),[[2,2.34,2.45],[7,2.44,2.8]])
})

test('CPOP server replay confirms both 5m zones at 08:30 PT',{skip:process.env.CPOP_REPLAY!=='1'},async()=>{
  const {demandWatch}=await import('../scripts/demand-watch.mjs')
  const cutoff=Date.parse('2026-12-31T08:30:00-08:00')
  const response=await fetch('http://127.0.0.1:8000/bars?symbol=CPOP&timeframe=5m&limit=5000&lookback=14d')
  assert.ok(response.ok)
  const rows=(await response.json()).bars.map(b=>({...b,time:b.time>1e11?b.time:b.time*1000}))
    .filter(b=>b.time<cutoff).sort((a,b)=>a.time-b.time)
  assert.equal(rows.at(-1)?.time,cutoff-300000,'Missing CPOP 08:25 PT candle')
  const zones=demandWatch(rows,'5m')
  console.log('CPOP 08:30 PT active 5m zones',zones.map(z=>[z.bottom,z.top]))
  assert.ok(zones.some(z=>z.bottom===2.34 && z.top===2.45))
  assert.ok(zones.some(z=>z.bottom===2.44 && z.top===2.8 && z.confirmed===cutoff))
})

test('CPOP keeps the original range and tracks each visit depth independently',()=>{
  const data=[...cpop.slice(0,11),{...cpop[11],low:2.77,open:3.2,high:3.25,close:3.01}]
  const breaks=[high(1,4,2.43),high(6,10,3.90)]
  const show=asOfIndex=>chartDemandZones(data,{confirmedPoints:[],breaks,asOfIndex},data[0].time*1000)
  assert.equal(show(6)[0].label,'DEMAND')
  const pair=show(10)
  assert.deepEqual(pair.map(d=>[d.zone.bottom,d.zone.top,d.label,d.color,d.extend]),[
    [2.34,2.45,'DEMAND · 19% MITIGATED','#609b79',true],
    [2.44,2.8,'DEMAND','#22c55e',true]
  ])
  assert.deepEqual(show(11).map(d=>d.label),['DEMAND · 19% MITIGATED','DEMAND · 8% MITIGATED'])
  assert.ok(show(11).every(d=>d.zone.active && d.zone.touchCount===1))
})

test('secondary opportunity requires a failed band, sweep and separate retest',async()=>{
  const hook=registerHooks({resolve(s,c,next){return next(s.startsWith('.')&&!s.endsWith('.ts')?s+'.ts':s,c)}})
  const {reclaimedBase}=await import('../src/components/chart/vela/DemandStory.ts')
  hook.deregister()
  const zone={top:12,bottom:11,confirmationIndex:0}
  const rows=[13,10,13,12.5,10].map((close,i)=>({time:i+1,close,low:i===3?11.5:close,high:close}))
  const check=n=>reclaimedBase(rows.slice(0,n),[zone],9,3000,15)
  assert.equal(check(2),undefined)
  assert.equal(check(3).test,-1)
  assert.equal(check(4).held,true)
  assert.equal(check(5),undefined)
  assert.equal(reclaimedBase(rows.slice(0,4),[zone],9,2000,15),undefined)
})
