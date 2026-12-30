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
const { buildAutomaticDemandZones: detect } = await import('../src/components/chart/DemandZoneEngine.ts')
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
