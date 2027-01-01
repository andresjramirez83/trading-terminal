import test from "node:test";
import assert from "node:assert/strict";
import {majorSweepLows,newMajorSweep} from "../src/components/chart/vela/MajorSweepLow.ts";
const bar=(time,low,close)=>({time,low,close,high:1.40,volume:100});
const hits=[["PML",1.27],["1H swing L",1.27],["RTHL",1.28],["4H L",1.30]].map(([label,price])=>({label,price,high:false}));
const run=(bars,marks=hits)=>majorSweepLows(bars,[{time:1,hits:marks}]);
const rows=[bar(1,1.20,1.24),bar(2,1.22,1.31),bar(3,1.24,1.32)];
test("POAS-style reclaim confirms without BOS, using the swept swing wick",()=>{
 assert.deepEqual(run(rows.slice(0,2)),[]);
 assert.deepEqual(run(rows),[{time:1,floor:1.2,top:1.27,reclaim:1.3,confirmedAt:2}]);
 assert.deepEqual(run([rows[0],bar(2,1.22,1.3),rows[2]]),[]);
 assert.equal(run([bar(1,1.2,1.32),rows[1]])[0].confirmedAt,1);
});
test("two labels at one price, no swing, or only a touch do not qualify",()=>{
 assert.deepEqual(run(rows,hits.slice(0,2)),[]);
 assert.deepEqual(run(rows,hits.slice(2)),[]);
 assert.deepEqual(run([bar(1,1.27,1.31),rows[2]]),[]);
});
test("equal wick holds, live lower trade immediately retires, no revival",()=>{
 assert.equal(run([...rows,bar(4,1.20,1.31)]).length,1);
 const lower=bar(4,1.1999,1.33);
 assert.deepEqual(run([...rows,lower]),[]);
 assert.deepEqual(run([...rows,lower,bar(5,1.31,1.32)]),[]);
 assert.deepEqual(run([rows[0],bar(2,1.19,1.31),rows[2]]),[]);
});
test("no sound on load, repaint or history backfill",()=>{
 for(const prev of [undefined,1,3])assert.equal(newMajorSweep(prev,rows,run(rows)),false);
 assert.equal(newMajorSweep(2,rows,run(rows)),true);
});

test("only actual swing lows bound the box, independent of hit order",()=>{
 const swing={label:"Swing L",price:1.2356,high:false};
 const other={label:"4H L",price:1.21,high:false};
 for(const marks of [[swing,other],[...hits,swing,other],[other,swing,...hits]]){
   assert.equal(run(rows,marks)[0].top,1.2356);
 }
});

test("POAS: box touches the earlier untouched low and sweep wick, not the 1H label",()=>{
 const before=[bar(-5,1.15,1.24),bar(-4,1.31,1.35),bar(-3,1.2197,1.25),
   bar(-2,1.33,1.35),bar(-1,1.27,1.32),bar(0,1.32,1.33)];
 const [z]=run([...before,...rows]);
 assert.deepEqual(z,{time:1,originTime:-3,floor:1.2,top:1.2197,reclaim:1.3,confirmedAt:2});
});
test("a previous breach consumes the origin, an equal retest keeps it",()=>{
 const before=[bar(-5,1.31,1.32),bar(-4,1.22,1.3),bar(-3,1.34,1.35)];
 const end=[bar(-1,1.32,1.33),...rows];
 assert.equal(run([...before,bar(-2,1.22,1.32),...end])[0].originTime,-4);
 assert.equal(run([...before,bar(-2,1.19,1.32),...end])[0].top,1.27);
});
