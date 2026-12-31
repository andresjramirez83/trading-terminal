import test from "node:test";
import assert from "node:assert/strict";
import {quarterBoxes,completedQuarters,protectionBoxes} from "../src/components/chart/vela/OriginalProtectedLow.ts";

const start=Date.parse("2026-12-30T15:00:00-08:00");
const sweep=start+6*900000;
// Synthetic consolidation, breakout, and two later wick retests.
const data=[
 [.74,.66,.74],[.75,.7,.72],[.76,.71,.72],[.74,.7,.71],
 [.73,.7,.72],[.7899,.71,.71],[.74,.675,.71],[.75,.71,.72],
 [.8437,.6886,.8437],[.85,.83,.84],[.86,.82,.85],[1.08,.84,1.04],
 [1.63,.6856,.77],[.99,.7,.75],[.96,.6893,.82],[.92,.82,.91]
].map(([high,low,close],i)=>({time:start+i*900000,high,low,close}));
function verify(bars){
 const zones=quarterBoxes(bars).filter(z=>z.p<=.70 && z.p2>=.675);
 assert.equal(zones.length,1);
 assert.equal(zones[0].t,sweep);
 assert.equal(zones[0].label,"15m PL 0.6750–0.7000");
 assert.equal(zones[0].p,.675);
 assert.equal(zones[0].p2,.70);
}
test("VIVK-style 16:30 origin confirms at 17:00 close and survives both retests",()=>{
 assert.deepEqual(quarterBoxes(data.slice(0,9)),[]);
 for(const n of [10,14,16])verify(data.slice(0,n));
});
test("equal touch, failed reclaim and equal breakout high cannot confirm",()=>{
 for(const [i,change] of [[6,{low:.7}],[6,{close:.7}],[8,{high:.7899,close:.7899}]]){
   const input=data.slice(0,10);
   input[i]={...input[i],...change};
   assert.deepEqual(quarterBoxes(input),[]);
 }
});
test("only a completed strict close below the original floor retires the zone",()=>{
 const bars=data.slice(0,10);
 const next=close=>bars.push({time:bars.at(-1).time+900000,low:.66,high:.85,close});
 next(.675);next(.67);verify(bars);
 next(.8);assert.deepEqual(quarterBoxes(bars),[]);
});
test("minute aggregation preserves prices, drops partial edges and ignores intrabar dips",()=>{
 const minutes=data.flatMap(b=>[{...b,close:b.low},{...b,time:b.time+840000,high:b.close,low:b.close}]);
 assert.deepEqual(completedQuarters(minutes.slice(1)),data.slice(1,-1));
 verify(minutes);
});

test("VIVK Dec 30 15m and 1m feed replay",{skip:!process.env.VIVK_15M_REPLAY},async()=>{
  const cutoff=Date.parse("2026-12-31T14:16:00-08:00");
  for(const tf of ["15m","1m"]){
    const res=await fetch("http://127.0.0.1:8000/bars?symbol=VIVK&timeframe="+tf+"&limit=3000");
    assert.ok(res.ok);
    const bars=(await res.json()).bars.map(b=>({...b,time:b.time<1e11?b.time*1000:b.time}))
      .filter(b=>b.time<cutoff).sort((a,b)=>a.time-b.time).slice(-1500);
    console.log(tf,bars.length,completedQuarters(bars).filter(b=>Math.abs(b.time-sweep)<=1800000),
      quarterBoxes(bars).map(z=>[z.t,z.label]));
    if(tf==="15m"){
      const shown=protectionBoxes(bars,tf);
      assert.ok(shown.some(z=>z.t===Date.parse("2026-12-31T03:30:00-08:00") && z.label==="15m IPL 0.8504–0.8534"));
      assert.ok(!shown.some(z=>z.p===.962 && z.p2===.98));
    }
    assert.ok(quarterBoxes(bars).some(z=>z.t===sweep && z.p===.675 && z.p2===.7),tf+" missing origin");
  }
});

const sequence=[
 [1.63,.69,.77],[1.19,1.06,1.10],[.96,.6893,.8219],
 [.968,.8661,.9352],[.918,.8538,.9097],[.9101,.8534,.8534],
 [.8829,.8504,.8699],[1.1,.98,1],[1.19,.95,1],
 [1.27,.9525,1.06],[1.14,.89,1.09],[.91,.8617,.8621],[.97,.8617,.9612],
 [1.09,.94,1.03],[1.025,.98,.9964],[1.04,.99,1],[1.01,.962,1],
 [1.07,1,1.06],[1.09,1.03,1.04],[1.05,1,1.04]
];
const series=step=>sequence.map(([high,low,close],i)=>({time:start+i*step,high,low,close}));
test("only a completed higher wick confirms IPL, a shallower bounce cannot duplicate it",()=>{
 for(const [tf,minutes] of [["1m",1],["5m",5],["15m",15],["30m",30],["1h",60],["4h",240],["1d",1440],["1w",10080],["1M",43200]]){
   const bars=series(minutes*60000);
   const show=rows=>protectionBoxes(rows,tf).filter(z=>z.label.startsWith(tf+" "));
   assert.deepEqual(show(bars.slice(0,10)),[]);
   const [ipl]=show(bars.slice(0,11));
   assert.equal(ipl.label,tf+" IPL 0.8504–0.8534");
   assert.equal(ipl.t,bars[6].time);
   assert.deepEqual(show(bars),[ipl]);
   bars[9].high=1.64;
   assert.equal(show(bars)[0].label,tf+" PL 0.8504–0.8534");
 }
});
test("internal floor survives a wick and an equal close, then retires on a completed lower close",()=>{
 const bars=series(900000);
 const next=close=>bars.push({time:bars.at(-1).time+900000,low:.84,high:1,close});
 next(.8504);next(.85);
 assert.ok(protectionBoxes(bars,"15m").some(z=>z.p===.8504));
 next(.9);
 assert.ok(!protectionBoxes(bars,"15m").some(z=>z.p===.8504));
});
test("1m keeps a matching 15m reference only once",()=>{
 const rows=series(900000);
 const bars=rows.flatMap(b=>[{...b},{...b,time:b.time+60000,low:b.close,high:b.close}]);
 const same=protectionBoxes(bars,"1m").filter(z=>z.p===.8504 && z.p2===.8534);
 assert.equal(same.length,1);
 assert.equal(same[0].label,"15m IPL 0.8504–0.8534");
});

test("an earlier unconfirmed base cannot block the next sweep or the following internal leg",()=>{
  // An earlier high delays both bases. The old single pending slot lost
  // the second one, then a new outside candle monopolized that slot.
  const prefix=[
    [.99,.58,.64],[.82,.565,.67],[.66,.60,.61],[.61,.5031,.59],[.59,.52,.56],
  ];
  const rows=[...prefix,...data.slice(0,12).map(b=>[b.high,b.low,b.close]),
    ...sequence].map(([high,low,close],i)=>({time:start+i*900000,high,low,close}));
  const at=n=>protectionBoxes(rows.slice(0,n),"15m");
  const shown=at(rows.length);
  assert.equal(shown.filter(z=>z.p===.5031 && z.p2===.565).length,1);
  assert.equal(shown.filter(z=>z.p===.675 && z.p2===.70).length,1);
  assert.ok(!at(27).some(z=>z.p===.8504));
  assert.equal(shown.filter(z=>z.label==="15m IPL 0.8504–0.8534").length,1);
  assert.ok(!shown.some(z=>z.p===.962));
});

test("a pending outside wick cannot suppress an independent internal high",()=>{
  const prefix=[[1,.70,.90],[.95,.68,.80],[.97,.72,.87],[1.63,.67,.77]];
  const rows=[...prefix,...sequence.slice(1)].map(([high,low,close],i)=>({time:start+i*900000,high,low,close}));
  const shown=protectionBoxes(rows,"15m");
  assert.ok(!shown.some(z=>z.p===.67));
  assert.ok(shown.some(z=>z.label==="15m IPL 0.8504–0.8534"));
});
