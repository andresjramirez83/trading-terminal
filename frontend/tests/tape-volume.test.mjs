import test from "node:test"
import assert from "node:assert/strict"
import { readMarks, rememberMark, watchMarks, tapePins, tapeOverlay, tapeShapes as drawTape, tapeSessionDays, applyTapeHistory, createTapeHistoryLoader, readTapeHistoryStatus, retryTapeHistory } from "../src/components/chart/vela/TapeVolume.ts"

const t = Date.parse("2026-12-30T19:10:00Z")
const bars = Array.from({length: 12}, (_, i) => ({ time: t + i*60000 }))
const mark = (s, level = "early") => ({ end:t / 1000 + s, level })
const names = shapes => shapes.filter(x => x.kind === "text").map(x => x.text)
// Keep the geometry tests portable on the Ubuntu deployment host.
const frame = (step, { offset = 30, width = 600, top = 0, height = 400, data = bars } = {}) => ({
  width, theme: { font: "sans-serif" },
  x: time => offset+(time-t)/60000*step,
  data,
  proj: {paneRect: id=>id==="price" ? {top,height} : null},
})
const tapeShapes = (view,pins,pct) => drawTape(view,pins,pct,view.data)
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

test("missing, zero, clipped or hidden columns never produce floating words", () => {
  const pins=tapePins([mark(210)],bars,1)
  const data=withVolume({})
  for(const view of [frame(14,{data,offset:-40}),frame(15,{data,offset:-300}),
    frame(15,{data,height:0}),frame(14),frame(14,{data:withVolume({3:0})}),
    frame(14,{data:withVolume({3:NaN})}),
    {...frame(14,{data}),proj:{}},{...frame(14,{data}),x:()=>NaN}]) {
    assert.deepEqual(tapeShapes(view,pins),[])
  }
  assert.deepEqual(names(tapeShapes(frame(14,{data}),pins)),["BUYERS"])
})

test("live volume, native height settings and a pan past the peak refit the words", () => {
  const data=withVolume({0:400,3:100})
  const pins=tapePins([mark(210)],bars,1)
  const view=frame(15,{data,offset:-6})
  assert.deepEqual(names(tapeShapes(view,pins)),["BUYERS"]) // short column extends upward
  const panned=frame(15,{data,offset:-15})
  assert.deepEqual(names(tapeShapes(panned,pins)),["BUYERS"])
  assert.deepEqual(names(tapeShapes(panned,pins,5)),["BUYERS"])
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

test("short bars retain their full white words without crossing the time axis", () => {
  const pins=tapePins([mark(210),mark(465,"strong")],bars,1)
  const data=withVolume({3:1,7:2})
  const shapes=tapeShapes(frame(15,{data}),pins)
  assert.deepEqual(names(shapes),["BUYERS","BUYERS+"])
  for(const s of shapes) {
    const half=s.text.length*s.size*.35
    assert.ok(s.at[1]+half<=398+1e-8 && s.at[1]-half<398)
  }
})

test("dates come from actual loaded SIP candles, respecting DST and weekends", () => {
  const dates=["2026-03-06T08:59:00Z","2026-03-06T09:00:00Z",
    "2026-03-06T23:59:00Z","2026-03-07T01:00:00Z","2026-03-07T15:00:00Z",
    "2026-03-09T07:59:00Z","2026-03-09T08:00:00Z",
    "2026-03-10T08:00:00Z","2026-03-10T09:00:00Z"].map(x=>({time:Date.parse(x)}))
  assert.deepEqual(tapeSessionDays(dates,1),["2026-03-10","2026-03-09","2026-03-06"])
  assert.deepEqual(tapeSessionDays(dates,1440),[])
  assert.deepEqual(tapeSessionDays([],1),[])
  const overnight=[{time:Date.parse("2026-03-10T07:59:00Z")}]
  assert.deepEqual(tapeSessionDays(overnight,1),[])
  assert.deepEqual(tapeSessionDays(overnight,5),["2026-03-10"])
})

test("history merges all dates beyond 64 live slots, upgrades once, and never emits a live event", t => {
  const w=new EventTarget(), storage=new Map()
  globalThis.window=w
  globalThis.localStorage={getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}
  t.after(()=>{delete globalThis.window;delete globalThis.localStorage})
  let paints=0, live=0
  watchMarks("HIST",()=>paints++)
  w.addEventListener("adaline:tape15",()=>live++)
  const d="2026-12-30", first=Date.parse(d+"T12:00:00Z")/1000
  const marks=Array.from({length:90},(_,i)=>({end:first+15*(i+1),level:"early"}))
  const make=(day,marks,through)=>({symbol:"HIST",days:[{day,state:"ready",marks,through}]})
  const now=first+86400
  applyTapeHistory("HIST",d,make(d,marks,first+3600),now)
  const prior="2026-12-29", old={end:first-86400+15,level:"strong"}
  applyTapeHistory("HIST",prior,make(prior,[old],first-86400+3600),now)
  rememberMark({symbol:"HIST",end:marks[0].end,warning:"strong"})
  assert.equal(readMarks("HIST").length,91)
  assert.deepEqual(readMarks("HIST").slice(0,2),[old,{end:marks[0].end,level:"strong"}])
  assert.equal(readMarks("NOT_HIST").length,0)
  assert.equal(live,0)
  assert.equal(paints,3)
  assert.throws(()=>applyTapeHistory("OTHER",d,make(d,marks,first+3600),now))
  assert.throws(()=>applyTapeHistory("HIST",d,make(d,[{end:now+15,level:"early"}],first+3600),now))
  applyTapeHistory("HIST",d,make(d,[],0),now)
  assert.equal(readMarks("HIST").length,91)
})

test("loader automatically requests every loaded day and accepts older added bars", async t=>{
  globalThis.window=new EventTarget()
  const originalFetch=globalThis.fetch
  const calls=[], started=new Set()
  const dates=["2026-03-10","2026-03-09","2026-03-06"]
  globalThis.fetch=async(url,{method})=>{
    const day=new URL(url,"https://test.invalid").searchParams.get("day")
    calls.push([day,method])
    if(method==="POST") started.add(day)
    const end=Date.parse(day+"T15:00:00Z")/1000
    return {ok:true,status:200,json:async()=>({symbol:"AUTO",days:started.has(day)?[{
      day,state:"ready",through:end+15,marks:[{end,level:"early"}]}]:[]})}
  }
  const loader=createTapeHistoryLoader("AUTO","/api")
  t.after(()=>{loader.dispose();delete globalThis.window;globalThis.fetch=originalFetch})
  const candle=d=>({time:Date.parse(d+"T14:59:00Z")})
  const wait=async(predicate)=>{
    for(let i=0;i<100;i++){if(predicate())return;await new Promise(r=>setTimeout(r,20))}
    assert.fail("history request timed out")
  }
  loader.update(dates.slice(0,2).map(candle),1)
  await wait(()=>readTapeHistoryStatus("AUTO")?.ready===2)
  assert.deepEqual(readMarks("AUTO").length,2)
  loader.update(dates.map(candle),1)
  await wait(()=>readTapeHistoryStatus("AUTO")?.ready===3)
  assert.equal(readMarks("AUTO").length,3)
  assert.deepEqual(calls.filter(x=>x[1]==="POST").map(x=>x[0]),dates)
  retryTapeHistory("AUTO")
  await wait(()=>calls.filter(x=>x[1]==="POST").length===6)
})

test("loader polls an in-progress day without starting a second replay when the session advances", async t=>{
  globalThis.window=new EventTarget()
  const originalFetch=globalThis.fetch, calls=[]
  const day="2026-03-10", time=Date.parse(day+"T15:00:00Z"), end=time/1000
  let started=false
  globalThis.fetch=async(url,{method})=>{
    calls.push(method)
    const state=started?"ready":"loading"
    if(method==="POST")started=true
    return {ok:true,status:200,json:async()=>({symbol:"POLL",days:
      method==="GET"&&!started?[]:[{day,state,through:state==="ready"?end+15:0,
        marks:state==="ready"?[{end,level:"strong"}]:[]}]})}
  }
  const loader=createTapeHistoryLoader("POLL","/api")
  t.after(()=>{loader.dispose();delete globalThis.window;globalThis.fetch=originalFetch})
  loader.update([{time:time-60000}],1)
  for(let i=0;i<100 && readTapeHistoryStatus("POLL")?.ready!==1;i++)
    await new Promise(r=>setTimeout(r,50))
  assert.equal(readTapeHistoryStatus("POLL")?.ready,1)
  assert.deepEqual(calls,["GET","POST","GET"])
  assert.deepEqual(readMarks("POLL"),[{end,level:"strong"}])
})

test("5m warnings remain visible at narrow zoom and stay on their own bars",()=>{
  const data=withVolume({0:1000,5:3,10:5}).filter((_,i)=>i%5===0)
  const pins=tapePins([mark(315),mark(615,"strong")],data,5)
  for(const step of [6,8.5,9]) {
    const view=frame(step,{data})
    view.x=time=>30+(time-t)/300000*step
    const shapes=tapeShapes(view,pins)
    assert.deepEqual(names(shapes),["BUYERS","BUYERS+"])
    for(const [i,shape] of shapes.entries()) {
      assert.ok(Math.abs(shape.at[0]-view.x(pins[i].time))<1)
      assert.equal(shape.color,"#ffffff")
    }
    // Rotated glyphs use the mock font metrics above. A wide enough
    // column needs no vertical shift. Check the two rendered rectangles.
    const [early,strong] = shapes
    const horizontal = strong.at[0] - .4*strong.size - (early.at[0] + .35*early.size)
    const vertical = strong.at[1] - strong.text.length*strong.size*.35
      - (early.at[1] + early.text.length*early.size*.35)
    assert.ok(horizontal>=0 || vertical>=0, 'overlapping words at step '+step)
    if (step===6) assert.ok(vertical>=2, 'adjacent narrow columns must stagger')
    if (step===9) assert.ok(horizontal>=1, 'room for side by side words')
  }
})

test("CYCU 5m maps all seven Dec 30 warning times without Vela projection or bar helpers",()=>{
  const marks=[1798658010,1798658265,1798661670,1798663470,1798663785,1798667235,1798668375]
    .map((end,i)=>({end,level:i===1?"strong":"early"}))
  const start=Date.parse("2026-12-30T11:00:00-08:00")
  const data=Array.from({length:40},(_,i)=>({time:start+i*300000,volume:i===0?100000:300}))
  const {tapeBars,tapePins:pins}=tapeOverlay(marks,data,5)
  assert.deepEqual(pins.map(p=>(p.time-start)/300000),[2,3,14,20,21,33,37])
  for(const step of [6,8.75,12]){
    const pane={width:600,height:740,x:time=>24+(time-start)/300000*step}
    const shapes=drawTape(pane,pins,20,tapeBars)
    assert.deepEqual(names(shapes),["BUYERS","BUYERS+","BUYERS","BUYERS","BUYERS","BUYERS","BUYERS"])
    shapes.forEach((shape,i)=>assert.ok(Math.abs(shape.at[0]-pane.x(pins[i].time))<1))
    assert.deepEqual(drawTape(pane,pins,20,[]),[])
  }
})
