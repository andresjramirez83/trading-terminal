import test from "node:test";
import assert from "node:assert/strict";
import { liquiditySweepZones } from "../src/components/chart/vela/LiquiditySweepZones.ts";

const bar = (low, high, volume = 100) => ({low, high, open: high, close: low, volume});
const pivot = {side:"low", index:0, confirmationIndex:1, layer:"external"};
const run = (bars, confirmedPoints = []) => liquiditySweepZones(
  [...bars,bar(0,99)], {asOfIndex:bars.length-1, confirmedPoints}
);
const base = [bar(4,4.2),bar(4.05,4.15),bar(3.92,4.1)];

test("first low sweep prints on a falling close without a breakout, reclaim or reaction",()=>{
  const [z] = run(base,[pivot]);
  assert.deepEqual(z,{side:"sell-side",layer:"external",price:4,sweepIndex:2,zoneLow:3.92,zoneHigh:4});
  assert.deepEqual(run([...base,bar(3.8,4.01)],[pivot]),[z]);
});
test("first high sweep mirrors the low on a rising close",()=>{
  const bars = [bar(4.8,5),bar(4.85,4.95),bar(4.9,5.08)]
    .map(b=>({...b,open:b.low,close:b.high}));
  assert.deepEqual(run(bars,[{...pivot,side:"high",layer:"internal"}]),[
    {side:"buy-side",layer:"internal",price:5,sweepIndex:2,zoneLow:5,zoneHigh:5.08}
  ]);
});
test("equal prints are liquidity, a strict outside wick sweeps both sides once",()=>{
  const pair=[bar(4,5),bar(4,5)];
  assert.deepEqual(run(pair),[]);
  const zones=run([...pair,bar(3,6,0),bar(3.9,5.1),bar(3.8,5.2)]);
  assert.deepEqual(zones.map(z=>[z.sweepIndex,z.zoneLow,z.zoneHigh]),[[3,3.9,4],[3,5,5.1]]);
});
test("no live-bar or late-pivot backfill, duplicate ranks share one zone",()=>{
  assert.deepEqual(run(base.slice(0,2),[pivot]),[]);
  assert.deepEqual(run([...base,bar(3.8,4.01)],[{...pivot,confirmationIndex:3}]),[]);
  assert.deepEqual(run(base,[pivot,{...pivot,layer:"internal"}]),run(base,[pivot]));
});
test("a fully displaced candle ends projection without moving the original wick",()=>{
  assert.deepEqual(run([...base,bar(3.7,3.9)],[pivot]),[{...run(base,[pivot])[0],end:3}]);
});
