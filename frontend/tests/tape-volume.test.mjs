import test from "node:test"
import assert from "node:assert/strict"
import { readMarks, rememberMark, watchMarks, tapePins, tapeShapes } from "../src/components/chart/vela/TapeVolume.ts"

const t = Date.parse("2026-12-30T19:10:00Z")
const bars = Array.from({length: 12}, (_, i) => ({ time: t + i*60000 }))
const mark = (s, level = "early") => ({ end:t / 1000 + s, level })
const names = shapes => shapes.filter(x => x.kind === "text").map(x => x.text)
const frame = (step, offset = 30) => ({width:600,height:300,x:time=>offset+(time-t)/60000*step})

test("completed 15s windows land on the real volume bars, including exact minute boundaries", () => {
  const events = [mark(210), mark(465,"strong"), mark(540)]
  assert.deepEqual(tapePins(events,bars,1), [
    {time:bars[3].time,level:"early"}, {time:bars[7].time,level:"strong"}, {time:bars[8].time,level:"early"}
  ])
  assert.deepEqual(tapePins([mark(0),mark(30),mark(120),mark(780)],bars.slice(1),1),
    [{time:bars[1].time,level:"early"}])
  assert.equal(tapePins([mark(75)], [bars[0],bars[2]],1).length,0)
  assert.equal(tapePins(events,[],1).length,0)
  assert.equal(tapePins(events,bars,NaN).length,0)
})

test("only the strongest warning on the same bar survives a timeframe change", () => {
  const events = [mark(315),mark(330,"strong"),mark(345)]
  assert.deepEqual(tapePins(events,bars,1),[{time:bars[5].time,level:"strong"}])
  const set = [mark(210),mark(465,"strong")]
  assert.equal(tapePins(set,[bars[0],bars[5]],5).length,2)
  assert.deepEqual(tapePins(set,[bars[0]],15),[{time:t,level:"strong"}])
})

test("one compact badge per spot, strong wins overlaps, zoom reveals suppressed early marks", () => {
  const pins = tapePins([mark(210),mark(465,"strong"),mark(510)],bars,1)
  assert.deepEqual(names(tapeShapes(frame(4),pins)),["S"])
  assert.deepEqual(names(tapeShapes(frame(10),pins)),["S","E"])
  const shapes = tapeShapes(frame(25),pins)
  assert.deepEqual(names(shapes),["S","E","E"])
  assert.equal(shapes.length,6)
  assert.ok(shapes.every(s=>s.front && !s.hit))
  assert.deepEqual(shapes.find(s=>s.text==="S").at,[205,288])
  assert.deepEqual(tapeShapes(frame(12,-300),pins),[])
  assert.deepEqual(tapeShapes({...frame(12),height:0},pins),[])
  assert.deepEqual(tapeShapes({...frame(12),x:()=>NaN},pins),[])
})

test("saved marks are symbol-specific, bounded, deduplicated and independent of sound", t => {
  const mem = new Map()
  const storage = {getItem:k=>mem.get(k),setItem:(k,v)=>mem.set(k,v)}
  const w = new EventTarget()
  Object.defineProperty(globalThis,"window",{value:w,configurable:true})
  Object.defineProperty(globalThis,"localStorage",{value:storage,configurable:true})
  t.after(()=>{delete globalThis.window; delete globalThis.localStorage})
  let paints = 0
  const off = watchMarks("XYZ",()=>paints++)
  const event = {symbol:"XYZ", end:1800000000, warning:"early"}
  rememberMark({...event,warning:null})
  rememberMark({...event,symbol:"OTHER"})
  assert.equal(paints,0)
  rememberMark(event)
  rememberMark(event)
  rememberMark({...event,warning:"strong"})
  rememberMark(event)
  assert.equal(paints,2)
  assert.deepEqual(readMarks(" xyz "),[{level:"strong",end:event.end}])
  off()
  for(let i=1;i<=80;i++) rememberMark({...event,end:event.end+i*15})
  assert.equal(paints,2)
  assert.equal(readMarks("XYZ").length,64)
  assert.equal(readMarks("XYZ").at(-1).end,event.end+1200)
  assert.equal(readMarks("OTHER").length,1)
  storage.setItem=()=>{throw Error("disabled")}
  rememberMark({...event,symbol:"NO_STORE"})
  assert.equal(readMarks("NO_STORE").length,1)
})
