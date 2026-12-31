import test from "node:test";
import assert from "node:assert/strict";
import {quarterBoxes,completedQuarters} from "../src/components/chart/vela/OriginalProtectedLow.ts";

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
test("equal touch, failed reclaim and equal breakout close cannot confirm",()=>{
 for(const [i,change] of [[6,{low:.7}],[6,{close:.7}],[8,{close:.7899}]]){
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
  const cutoff=Date.parse("2026-12-31T13:08:00-08:00");
  for(const tf of ["15m","1m"]){
    const res=await fetch("http://127.0.0.1:8000/bars?symbol=VIVK&timeframe="+tf+"&limit=3000");
    assert.ok(res.ok);
    const bars=(await res.json()).bars.map(b=>({...b,time:b.time<1e11?b.time*1000:b.time}))
      .filter(b=>b.time<cutoff).sort((a,b)=>a.time-b.time).slice(-1500);
    console.log(tf,bars.length,completedQuarters(bars).filter(b=>Math.abs(b.time-sweep)<=1800000),
      quarterBoxes(bars).map(z=>[z.t,z.label]));
    assert.ok(quarterBoxes(bars).some(z=>z.t===sweep && z.p===.675 && z.p2===.7),tf+" missing origin");
  }
});
