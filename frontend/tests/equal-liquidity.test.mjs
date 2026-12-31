import test from "node:test";
import assert from "node:assert/strict";
import {equalLiquidity,liquidityShapes} from "../src/components/chart/vela/EqualLiquidity.ts";
const view={x:t=>t*10,y:p=>1000-p*100,width:1500};
const bars=values=>values.map((low,time)=>({low,high:low+.1+time*.001,time}));
const lows=rows=>equalLiquidity(rows).filter(p=>!p.high);
const dots=shapes=>shapes.filter(s=>s.kind==="rect");
const labels=shapes=>shapes.filter(s=>s.kind==="text");

test("VIVK 18:15 and 19:00 PT have yellow dots, 01:00 removes only text",()=>{
  const rows=bars([.6856,.7,.7197,.7277,.7]);
  const pairs=lows(rows);
  const fresh=liquidityShapes(view,pairs);
  assert.equal(labels(fresh).length,1);
  assert.equal(labels(fresh)[0].text,"Liquidity");
  assert.equal(labels(fresh)[0].size,9);
  assert.equal(labels(fresh)[0].fill,undefined);
  assert.equal(dots(fresh).length,7);
  assert.ok(dots(fresh).every(d=>d.fill==="#fff33d" && d.stroke.color===d.fill && d.to[0]-d.from[0]+d.stroke.width===3));
  assert.deepEqual(liquidityShapes(view,pairs,{low:.7,high:.9,time:5}),fresh);
  const sweep={time:28,low:.6893,high:.96};
  assert.deepEqual(liquidityShapes(view,pairs,sweep),dots(fresh));
  assert.deepEqual(liquidityShapes(view,lows([...rows,sweep])),dots(fresh));
});
test("adjacent 10:00 and 10:15 lows remain labeled and a third touch extends them once",()=>{
  const rows=bars([.8617,.8617,.8617]);
  assert.equal(dots(liquidityShapes(view,lows(rows.slice(0,2)))).length,3);
  const p=lows(rows);
  assert.equal(p.length,1);
  assert.equal(p[0].last,2);
  assert.equal(labels(liquidityShapes(view,p)).length,1);
});
test("separate highs and lows, intervening breaches, flat bars and pairing window",()=>{
  const high=equalLiquidity([{time:0,high:1.09,low:.9},{time:1,high:1.09,low:1}]);
  assert.equal(labels(liquidityShapes(view,high)).length,1);
  assert.equal(labels(liquidityShapes(view,high,{time:2,high:1.091,low:1})).length,0);
  assert.equal(lows(bars([.7,.69,.7])).length,0);
  assert.equal(lows(bars([.7,.7001])).length,0);
  assert.equal(lows([{time:0,high:.7,low:.7},...bars([.7])]).length,0);
  assert.equal(lows(bars([.7,...Array(51).fill(.8),.7])).length,1);
  assert.ok(!lows(bars([.7,...Array(51).fill(.8),.7])).some(p=>p.level===.7));
  assert.ok(lows(bars([.7,.7,...Array(60).fill(.8),.69])).some(p=>p.level===.7 && p.taken && p.last===1));
});

const diamonds=shapes=>shapes.filter(s=>s.kind==="path");
test("VIVK 01:00 wick gets one diamond only after the 15m candle closes back above .70",()=>{
 const rows=bars([.6856,.7,.7197,.7277,.7]);
 const sweep={time:28,low:.6893,high:.96,close:.8219};
 assert.deepEqual(diamonds(liquidityShapes(view,lows(rows),sweep)),[]);
 const pairs=lows([...rows,sweep]);
 const shapes=liquidityShapes(view,pairs);
 assert.deepEqual(dots(shapes),dots(liquidityShapes(view,lows(rows))));
 assert.equal(labels(shapes).length,0);
 const [marker]=diamonds(shapes);
 assert.equal(marker.fill,"#fcd34d");
 assert.deepEqual(marker.points[1],[284,view.y(.6893)]);
 assert.deepEqual(liquidityShapes(view,pairs,undefined,true),[marker]);
 const panned={...view,x:t=>t*10-100};
 assert.equal(diamonds(liquidityShapes(panned,pairs)).length,1);
 for(const close of [.70,.695])assert.equal(diamonds(liquidityShapes(view,lows([...rows,{...sweep,close}]))).length,0);
});
test("one marker per wick, including mirrored high sweeps",()=>{
 const rows=bars([.7,.7,.8,.8]);
 const b={time:4,high:1,low:.69,close:.81};
 assert.equal(diamonds(liquidityShapes(view,lows([...rows,b]))).length,1);
 const highs=[{time:0,high:1,low:.7},{time:1,high:1,low:.8}];
 for(const [close,count] of [[.99,1],[1,0],[1.01,0]]){
   const pairs=equalLiquidity([...highs,{time:2,high:1.1,low:.9,close}]);
   assert.equal(diamonds(liquidityShapes(view,pairs)).length,count);
 }
});

test("bright dots stay separated on a narrow gray zone and match on both sides",()=>{
 for(const high of [true,false]){
   const pair={first:0,last:1,level:.7,high,taken:true};
   const marks=dots(liquidityShapes({...view,x:t=>t*14},[pair]));
   assert.equal(marks.length,3);
   assert.ok(marks.every(m=>m.stroke.color==="#fff33d" && m.front));
   assert.ok(marks[1].from[0]-marks[0].to[0]-marks[0].stroke.width>=2);
 }
});
