import test from "node:test";
import assert from "node:assert/strict";
import {dailyProtectedHistory,dailyProtectedDrawings} from "../src/components/chart/vela/InternalProtectedHigh.ts";

const bars=[[5.5,4,5],[6.393,4,5],[5.98,3.37,4.32],[6.71,3.6086,4.33],
  [5.27,3.84,4.5051],[6.42,4.4,5.8999],[4.49,3.31,3.72],[3.6577,3.05,3.18],[4.93,1.67,3.2]]
  .map(([high,low,close],i)=>({time:i+1,open:close,high,low,close}));

test("daily sweep requires a closed break and preserves both rebound and peak",()=>{
  assert.deepEqual(dailyProtectedHistory(bars.slice(0,-1),[]),[]);
  const history=dailyProtectedHistory(bars,[]);
  assert.deepEqual(history,[{t:4,p:6.42,p2:6.71,confirmedAt:8,t2:undefined}]);
  assert.equal(dailyProtectedDrawings(history,bars.at(-1))[0].extend,true);
  assert.deepEqual(dailyProtectedHistory(bars.map(b=>b.time===8?{...b,close:3.6086}:b),[]),[]);
});

test("untapped protection survives the live-to-closed handoff without duplicate origins",()=>{
  const zone={t:4,p:6.42,p2:6.71,confirmedAt:8};
  const h=dailyProtectedHistory(bars,[zone,zone]);
  assert.equal(h.length,1);
  const live={...bars.at(-1),high:6.72};
  assert.equal(dailyProtectedDrawings(h,{...live,high:6.71})[0].extend,true);
  const swept=dailyProtectedDrawings(h,live);
  assert.equal(swept[0].t2,9);
  assert.equal(swept[0].label,"");
  const next={...bars.at(-1),time:10};
  assert.deepEqual(dailyProtectedDrawings(dailyProtectedHistory([...bars.slice(0,-1),live,next],[zone]),next),swept);
});
