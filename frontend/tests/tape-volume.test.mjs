import test from "node:test"
import assert from "node:assert/strict"
import { readMarks, rememberMark, watchMarks, tapePins, tapeShapes } from "../src/components/chart/vela/TapeVolume.ts"

const t = Date.parse("2026-12-30T19:10:00Z")
const bars = Array.from({length: 12}, (_, i) => ({ time: t + i*60000 }))
const mark = (s, level = "early") => ({ end:t / 1000 + s, level })
const names = shapes => shapes.filter(x => x.kind === "text").map(x => x.text)
// Keep the geometry tests portable on the Ubuntu deployment host.
const frame = (step, { offset = 30, width = 600, top = 0, height = 400, data = bars } = {}) => ({
  width, theme: { font: "sans-serif" },
  x: time => offset+(time-t)/60000*step,
  bars: (a,b) => data.filter(v=>v.time>=a && v.time<=b),
  proj: {
    paneRect: id=>id==="price" ? {top,height} : null,
    pxToPoint: x=>({time:t+(x-offset)/step*60000}),
    barsBetween: (a,b)=>Math.abs(b-a)/60000
  },
})
const withVolume = volumes => bars.map((bar,i)=>({...bar,volume:volumes[i]??100}))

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

test.before(() => {
  const metrics = { measureText(text) {
    const size=parseInt(this.font.split(" ")[1])
    const half=text.length*size*.35
    return {actualBoundingBoxLeft:half,actualBoundingBoxRight:half,
      actualBoundingBoxAscent:.4*size,actualBoundingBoxDescent:.35*size}
  } }
  Object.defineProperty(globalThis,"document",{value:{createElement:()=>({getContext:()=>metrics})},configurable:true})
})
test.after(()=>{delete globalThis.document})

test("white words stay centered inside each marked bar with no badge or outside text", () => {
  const data=withVolume({3:80,7:100,8:90})
  const pins=tapePins([mark(210),mark(465,"strong"),mark(510)],bars,1)
  const shapes=tapeShapes(frame(10.8,{data,top:15}),pins)
  assert.deepEqual(names(shapes),["BUYERS","BUYERS+","BUYERS"])
  assert.equal(shapes.length,3)
  for(const [i,s] of shapes.entries()) {
    assert.equal(s.color,"#ffffff")
    assert.ok(s.front && !s.hit && s.bold && !s.plate)
    assert.equal(s.angle,-Math.PI/2)
    assert.equal(s.align,"center")
    assert.equal(s.baseline,"middle")
    const index=[3,7,8][i], x=30+index*10.8
    assert.ok(s.at[0]-.4*s.size>=x-3.5 && s.at[0]+.35*s.size<=x+3.5)
    const h=data[index].volume*.8
    const half=s.text.length*s.size*.35
    assert.equal(s.at[1],415-h/2)
    assert.ok(s.at[1]-half>=415-h+2 && s.at[1]+half<=415-2)
  }
  assert.deepEqual(names(tapeShapes(frame(10.8,{data}),tapePins([mark(465),mark(480,"strong")],bars,1))),["BUYERS+"])
})

test("tiny, missing, zero, clipped or hidden columns never produce floating words", () => {
  const pins=tapePins([mark(210)],bars,1)
  const data=withVolume({})
  for(const view of [frame(6,{data}),frame(14,{data,offset:-40}),frame(15,{data,offset:-300}),
    frame(15,{data,height:0}),frame(14),frame(14,{data:withVolume({3:0})}),
    frame(14,{data:withVolume({3:15})}),frame(14,{data:withVolume({3:NaN})}),
    {...frame(14,{data}),proj:{}},{...frame(14,{data}),x:()=>NaN}]) {
    assert.deepEqual(tapeShapes(view,pins),[])
  }
  assert.deepEqual(names(tapeShapes(frame(14,{data}),pins)),["BUYERS"])
})

test("live volume, native height settings and a pan past the peak refit the words", () => {
  const data=withVolume({0:400,3:100})
  const pins=tapePins([mark(210)],bars,1)
  const view=frame(15,{data,offset:-6})
  assert.deepEqual(tapeShapes(view,pins),[]) // partially visible peak determines the scale
  const panned=frame(15,{data,offset:-15})
  assert.deepEqual(names(tapeShapes(panned,pins)),["BUYERS"])
  assert.deepEqual(tapeShapes(panned,pins,5),[])
  data[3].volume=350
  assert.deepEqual(names(tapeShapes(view,pins)),["BUYERS"])
  assert.equal(tapeShapes(view,pins)[0].at[1],365)
  assert.equal(tapeShapes(view,pins,40)[0].at[1],330)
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
