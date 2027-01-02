import test from "node:test";
import assert from "node:assert/strict";
import {visibleSellerZones,trackSellerZones,activeSellerZones,internalHighBoxes,protectedLegHighBoxes,internalDemandSweeps,demandSweepMarkers,swingHighs} from "../src/components/chart/vela/InternalProtectedHigh.ts";

const sequence=[
 [ .855,1.02,.8332,.98 ],[ .9717,1,.896,.9634 ],
 [ .958,1.17,.9567,1.16 ],[1.16,1.19,1.06,1.0997],
 [1.1,1.1,1,1.08],[1.07,1.15,1.04,1.12],[1.12,1.13,1.06,1.09],
 [1.08,1.09,.9995,.9995],[.9995,1.06,.953,.9902],
 [.9906,1.02,.9646,.9801],[.9801,.9929,.9532,.9655],
 [.9654,1.0122,.96,1],[1,1.1,.9837,1.05],[1.05,1.16,.97,1.02],
 [1.03,1.06,1,1.02],[1.0202,1.05,.9603,.988],[.988,1.05,.96,.96],
 [.9598,.96,.6893,.8219],[.8225,.92,.82,.9146]
].map(([open,high,low,close],i)=>({time:i*900000,open,high,low,close}));
const show=rows=>internalHighBoxes(rows,"15m").filter(z=>z.t===3*900000);
test("VIVK internal BOS breaks 1.00, confirms the 1.15 rebound wick and ignores the later 1.16",()=>{
 for(let n=4;n<9;n++) assert.deepEqual(show(sequence.slice(0,n)),[]);
 const [z]=show(sequence.slice(0,9));
 assert.deepEqual([z.p,z.p2,z.extend,z.label],[sequence[5].high,sequence[3].high,true,"15m IPH 1.1500–1.1900"]);
 assert.deepEqual([z.color,z.fill],["#facc15","#facc152e"]);
 assert.deepEqual(show(sequence),[z]);
 assert.deepEqual(internalHighBoxes(sequence,"15m"),[z]);
});
test("wick below the low or an equal close is insufficient",()=>{
 const rows=structuredClone(sequence.slice(0,16));
 for(const b of rows.slice(7,13)) b.close=Math.max(1,b.close);
 assert.deepEqual(show(rows),[]);
});
test("a higher wick cancels the pending setup and an equal high is not a lower high",()=>{
 for(const high of [1.19,1.20]){
   const rows=structuredClone(sequence.slice(0,16));
   rows[5].high=high;
   assert.deepEqual(show(rows),[]);
 }
});
test("an ordinary swing high can anchor the box without a rejection close",()=>{
 const rows=structuredClone(sequence);
 rows[3].close=1.18;
 assert.equal(show(rows)[0].p,1.15);
});
test("retest preserves the high, a higher wick ends the original box without a label",()=>{
 const rows=structuredClone(sequence);
 rows.push({...rows.at(-1),high:1.19,time:19*900000},{...rows.at(-1),high:1.27,time:20*900000});
 assert.equal(show(rows)[0].extend,true);
 rows.push({...rows[18],time:21*900000});
 const [z]=show(rows);
 assert.deepEqual([z.t2,z.extend,z.label],[20*900000,false,""]);
});

test("a break without a prior lower high cannot borrow a later wick",()=>{
 const rows=structuredClone(sequence);
 // Strictly declining highs provide no failed retest before the break.
 rows[5].high=1.099;
 rows[5].close=1.08;
 rows[6].open=1.08;
 rows[6].high=1.098;
 assert.deepEqual(show(rows),[]);
});
test("both edges keep exact wick prices when the break confirms the rebound pivot",()=>{
 const rows=structuredClone(sequence.slice(0,8));
 rows[3].high=1.1927;
 rows[5].high=1.1483;
 rows[6].low=.98;
 rows[6].close=.99;
 const [z]=show(rows);
 assert.deepEqual([z.p2,z.p],[1.1927,1.1483]);
});

test("second VIVK-style sweep ends the old zone and locks the failed double top before iBOS",()=>{
 // Synthetic 15m bars. The pullback and its retest share a wick price.
 const rows=sequence.concat([
   [1.03,1.10,.95,1.06],[1.06,1.27,1.01,1.07],
   [1.07,1.1425,.89,1.09],[1.09,1.1425,.97,1.05],
   [1.05,1.08,.95,1.01],[1.01,1.04,.90,.98],
   [.98,1.07,.93,.99],[.99,1.02,.88,.89],
   [.89,.96,.85,.87],[.87,.99,.86,.98]
 ].map(([open,high,low,close],i)=>({open,high,low,close,time:(sequence.length+i)*900000})));
 const second=bars=>internalHighBoxes(bars,"15m").filter(z=>z.t===rows[20].time);
 assert.equal(show(rows)[0].t2,rows[20].time);
 assert.deepEqual(second(rows.slice(0,-1)),[]);
 const [z]=second(rows);
 assert.deepEqual([z?.p,z?.p2],[rows[22].high,rows[20].high]);
});

test("only native bullish legs qualify, starting at the most recent major PL",()=>{
 const base=(i,baseLayer,baseTf="15m")=>({t:sequence[i].time,baseTf,baseLayer});
 const run=(...bases)=>protectedLegHighBoxes(sequence,"15m",bases);
 assert.deepEqual(run(),[]);
 assert.deepEqual(run(base(0,"PL","1m")),[]);
 assert.deepEqual(run(base(0,"PL"),base(9,"PL")),[]);
 const both=run(base(0,"PL"),base(9,"IPL"));
 assert.deepEqual(both.slice(0,1),show(sequence));
 assert.deepEqual(both.slice(1).map(z=>[z.p,z.p2,z.t2]),[[1.13,1.15,sequence[13].time]]);
 assert.deepEqual(run(base(3,"PL")),[]);
});
test("a lower peak with its own break can use the same bullish base",()=>{
 const rows=structuredClone(sequence);
 rows[0].high=1.27;
 const root={t:rows[0].time,baseTf:"15m",baseLayer:"PL"};
 const both=protectedLegHighBoxes(rows,"15m",[root]);
 assert.deepEqual(both.slice(0,1),show(rows));
 assert.deepEqual(both.map(z=>z.p2),[1.19,1.15]);
 const fresh={t:rows[1].time,baseTf:"15m",baseLayer:"IPL"};
 assert.deepEqual(protectedLegHighBoxes(rows,"15m",[root,fresh]),both);
});

test("5m rebound replaces the low candle's repeated high before the internal break",()=>{
 // Synthetic VIVK-style bars. A shelf at 1.10 precedes the true rebound peak.
 const bars=[
   [1.05,.94,1.02],[1.19,1.06,1.12],[1.17,1.05,1.10],
   [1.10,1,1.05],[1.10,1.01,1.06],[1.08,1.04,1.06],
   [1.15,1.05,1.12],[1.13,1.06,1.08],[1.08,.98,.99],
   [1.16,.99,1.12],[1.10,1.02,1.06],[1.07,1.03,1.04]
 ].map(([high,low,close],i)=>({time:i*300000,open:close,high,low,close}));
 const run=n=>protectedLegHighBoxes(bars.slice(0,n),"5m",[
   {t:0,baseTf:"5m",baseLayer:"PL"}
 ]);
 assert.deepEqual(run(9),[]);
 const [z]=run(10);
 assert.deepEqual([z.t,z.p2,z.p],[bars[1].time,bars[1].high,bars[6].high]);
 const [original,lower]=run(12);
 assert.deepEqual(original,z);
 assert.deepEqual([lower.p,lower.p2,lower.t2],[1.13,1.15,bars[9].time]);
});

test("two separate breaks from one protected low, then only the lower pair is swept",()=>{
 const bars=[
   [.92,.85,.89],[1.19,1.05,1.09],[1.09,1,1.02],[1.15,1.03,1.10],
   [1.09,.97,.98],[1.10,.96,1.07],[1.05,.94,1],[1.08,.96,1.04],
   [1.04,.92,.93],[1.12,.95,1.09],[1.08,1,1.02]
 ].map(([high,low,close],i)=>({time:i*900000,open:close,high,low,close}));
 const run=n=>protectedLegHighBoxes(bars.slice(0,n),"15m",[
   {t:0,baseTf:"15m",baseLayer:"PL"}
 ]);
 assert.deepEqual(run(9).map(z=>z.p2),[1.19,1.15]);
 assert.deepEqual(run(10).map(z=>[z.p,z.p2,z.extend]),[[1.15,1.19,true],[1.09,1.15,true],[1.08,1.10,true],[1.04,1.08,true]]);
 assert.deepEqual(run(11).map(z=>z.t2),[undefined,undefined,bars[9].time,bars[9].time]);
});
test("one closing break retains the highest setup and its distinct bearish lower high",()=>{
 const bars=[
   [.92,.85,.89],[1.19,1.05,1.09],[1.09,.96,1.02],[1.15,1.03,1.10],
   [1.09,.99,1.01],[1.12,1.01,1.07],[1.08,.90,.94],[1,.93,.96]
 ].map(([high,low,close],i)=>({time:i*900000,open:close,high,low,close}));
 const zones=protectedLegHighBoxes(bars,"15m",[{t:0,baseTf:"15m",baseLayer:"IPL"}]);
 assert.deepEqual(zones.map(z=>[z.p,z.p2]),[[1.15,1.19],[1.09,1.15]]);
});

test("two internal demands preserve two distinct confirmed impulse highs without waiting for bearish BOS",()=>{
 const bars=[.95,1.08,1.10,1.04,1.06,1.27,1.14,1.12].map(high=>({high}));
 const first={layer:"internal",confirmationIndex:1,previousHigh:1.05};
 const second={layer:"internal",confirmationIndex:5,previousHigh:1.10};
 const run=n=>internalDemandSweeps(bars.slice(0,n),n-1,[first,second]);
 assert.deepEqual(run(4),[]);
 assert.deepEqual(run(5),[2]);
 assert.deepEqual(run(7),[2]);
 assert.deepEqual(run(8),[2,5]);
 assert.deepEqual(demandSweepMarkers(bars,6,[first,second]),[
   {index:2,price:1.10,label:"SWEEP"},{index:5,price:1.27,label:"SWEEP"}
 ]);
 assert.deepEqual(internalDemandSweeps(bars,6,[first,{...first,confirmationIndex:2}]),[2]);
 assert.deepEqual(internalDemandSweeps(bars,6,[{...first,previousHigh:1.08},
   {...second,layer:"major"},{...first,invalidationIndex:2}]),[]);
});

test("15m provisional wick pairs survive as history without a closing break",()=>{
 const highs=[.82,.88,.86,.83,1.10,1.08,1.04,1.05,1.03,1.09,1.06,1.09,1.04,1.27];
 const bars=highs.map((high,i)=>({time:i*900000,high,open:.79,low:.76,close:.78}));
 const bases=[{t:0,baseTf:"15m",baseLayer:"PL"}];
 const run=(n,roots=bases)=>protectedLegHighBoxes(bars.slice(0,n),"15m",roots,true);
 assert.deepEqual(run(3),[]);
 assert.deepEqual(run(14,[]),[]);
 assert.deepEqual(run(14,[{...bases[0],baseTf:"1m"}]),[]);
 const boxes=run(14);
 assert.deepEqual(boxes.map(z=>[z.p2,z.p,z.t2]),[
   [.88,.86,bars[4].time],[1.10,1.08,undefined],[1.05,1.03,bars[9].time],[1.09,1.06,undefined]
 ]);
 assert.ok(boxes.every(z=>z.dashed && !z.label));
 assert.deepEqual(protectedLegHighBoxes(bars,"15m",bases),[]);
});
test("confirmed protected high replaces its provisional pair with the actual rebound wick",()=>{
 const at=n=>protectedLegHighBoxes(sequence.slice(0,n),"15m",[
   {t:0,baseTf:"15m",baseLayer:"PL"}
 ],true).filter(z=>z.t===sequence[3].time);
 assert.equal(at(6)[0].dashed,true);
 assert.deepEqual(at(9),show(sequence));
});

test("VIVK external 1.63 waits for its own bearish BOS and keeps the first confirmed internal 1.19",()=>{
 const bars=[{time:-900000,open:.8,high:.90,low:.675,close:.8},
   {time:0,open:.8445,high:1.63,low:.6856,close:.77},
   ...sequence.map(b=>({...b,time:b.time+900000})),
   {time:20*900000,open:1,high:1.27,low:.95,close:1.06},
   {time:21*900000,open:1,high:1.14,low:.89,close:1.09},
   {time:22*900000,open:1,high:1.1,low:.64,close:.65},
   {time:23*900000,open:.65,high:.85,low:.64,close:.79}];
 const points=[1,5,21].map(index=>({index,confirmationIndex:index+1,layer:"external",side:"high"}));
 const br={index:23,referenceIndex:0,price:.675,label:"BOS",side:"low",layer:"external"};
 function run(events,n=bars.length,tf="15m"){
   const swings=swingHighs(bars.map(b=>({...b,time:b.time/1000})),points,n-2,events);
   return protectedLegHighBoxes(bars.slice(0,n),tf,[{t:-900000,baseTf:tf,baseLayer:"PL"}],true,swings);
 }
 const outer=zones=>zones.find(z=>z.p2===1.63);
 assert.ok(run([]).some(z=>z.p2===1.19 && z.p===1.15));
 assert.equal(outer(run([])),undefined);
 for(const change of [{layer:"internal"},{label:"CHoCH"},{side:"high"},{referenceIndex:18},{price:.65}]){
   assert.equal(outer(run([{...br,...change}])),undefined);
 }
 assert.equal(outer(run([br],24)),undefined);
 const zone=outer(run([br]));
 assert.deepEqual([zone.p,zone.p2,zone.dashed],[1.19,1.63,false]);
 // The same structural confirmation on 4H uses the adjacent wick for geometry.
 assert.equal(outer(run([],bars.length,"4h")),undefined);
 const four=outer(run([br],bars.length,"4h"));
 assert.deepEqual([four.p,four.p2,four.label],[bars[2].high,1.63,"4h PH 1.0200–1.6300"]);

 // A break of a shallower external level alone is insufficient.
 const shallow={...br,price:.72};
 for(const close of [.70,.6856]){
   bars[23].close=close; // wick .64 is already below .6856
   assert.equal(outer(run([shallow])),undefined);
 }
 bars[24].close=.6855;
 assert.equal(outer(run([shallow])),undefined); // still live
 bars.push({...bars[24],time:24*900000});
 assert.equal(outer(run([shallow])).p,1.19);
 bars[24].high=1.64;
 assert.equal(outer(run([shallow])),undefined); // swept before qualification
});

test("VIVK Dec 31 15m: the PMH close precedes the rebound and the 06:30 sweep ends its box",()=>{
 // Server replay PT, Dec 30 18:00 range reference then Dec 31 03:30–06:45.
 const start=Date.parse("2026-12-31T03:30:00-08:00");
 const bars=[
  [.8445,1.63,.6856,.77],
  [.853,.8829,.8504,.8699],[.8699,.8811,.86,.8603],
  [.8605,1.09,.8603,1.0699],[1.0603,1.10,.98,1],
  [1,1.04,.97,.99],[.99,1.02,.95,.9623],[.9624,1.04,.9443,1.0298],
  [1.0292,1.03,.9658,.9867],[.9867,1.07,.9766,1.0197],
  [1.02,1.02,.98,.989],[.989,1.01,.9506,.9875],[.9877,.9949,.9525,.9682],
  [.9688,1.27,.9525,1.06],[1.06,1.14,.89,1.09]
 ].map(([open,high,low,close],i)=>({open,high,low,close,time:i?start+(i-1)*900000:start-38*900000}));
 const swings=[false,true].map(external=>({external,time:bars[4].time,confirmedAt:bars[5].time}));
 const markers=demandSweepMarkers(bars,13,[{layer:"internal",confirmationIndex:3,previousHigh:.968}]);
 assert.deepEqual(markers.map(m=>m.index),[4]);
 const marked=new Set(markers.map(m=>bars[m.index].time));
 const show=(n,times=marked)=>protectedLegHighBoxes(bars.slice(0,n),"15m",
   [{t:bars[0].time,baseTf:"15m",baseLayer:"PL"}],true,swings,times)
   .filter(z=>z.t===bars[4].time && !z.dashed);
 assert.deepEqual(show(11),[]);
 assert.deepEqual(show(12).map(z=>[z.p,z.p2,z.extend]),[[1.07,1.10,true]]);
 assert.deepEqual(show(15).map(z=>[z.p,z.p2,z.t2]),[[1.07,1.10,bars[13].time]]);
 assert.deepEqual(show(15,new Set()),[]);
 bars[6].close=.98;
 assert.deepEqual(show(12),[]);
});

test("VIVK 11:00 PT nested internal candidate survives a second external classification",()=>{
 const bars=[
  [.9688,1.27,.9525,1.06],[.862,.97,.8617,.9612],
  [.9611,1,.925,.9368],[.9355,.975,.935,.945],
  [.9421,1.09,.9401,1.03],[1.0381,1.06,.9816,1.0072],
  [1.0088,1.025,.98,.9964]
 ].map(([open,high,low,close],i)=>({open,high,low,close,
   time:Date.parse("2026-12-31T11:00:00-08:00")+(i===0?-18:i-4)*900000}));
 const points=[false,true].map(external=>({time:bars[4].time,confirmedAt:bars[5].time,external}));
 const boxes=(swings,start=0,n=7)=>protectedLegHighBoxes(bars.slice(0,n),"15m",
   [{t:bars[start].time,baseLayer:"PL",baseTf:"15m"}],true,swings)
   .filter(z=>z.t===bars[4].time);
 assert.deepEqual(boxes(points,0,6),[]);
 assert.deepEqual(boxes(points).map(z=>[z.p,z.p2,z.dashed,z.extend]),[[1.06,1.09,true,true]]);
 assert.deepEqual(boxes(points),boxes([points[0]]));
 assert.deepEqual(boxes([points[1]]),[]);
 assert.deepEqual(boxes(points,1),[]);
});

test("POAS 15m: a local peak must clear the prior internal HH before it can create a sweep or box",()=>{
 // Representative bars around the repeated 1.90 level and subsequent break.
 const run=(price,withHH=true)=>{
  const bars=[1.7,1.96,1.82,1.9,1.75,1.69,price,1.45,1.52,1.43,1.42]
   .map((high,i)=>({time:i*900000,open:1.41,high,low:i===7?1.33:i===9?1.28:1.36,close:i===9?1.30:1.40}));
  bars[2].low=1.20; bars[4].low=1.21;
  const points=withHH?[{side:"high",index:3,confirmationIndex:4,label:"iHH",layer:"internal"}]:[];
  const swings=swingHighs(bars.map(b=>({...b,time:b.time/1000})),points,9);
  const zones=protectedLegHighBoxes(bars,"15m",[{t:0,baseTf:"15m",baseLayer:"PL"}],true,swings);
  const markers=demandSweepMarkers(bars,9,[{layer:"internal",confirmationIndex:6,previousHigh:1.69}],points);
  return [zones.filter(z=>z.t===bars[6].time).map(z=>z.p2),markers.map(m=>m.price)];
 };
 assert.deepEqual(run(1.90),[[],[]]);
 assert.deepEqual(run(1.89),[[],[]]);
 assert.deepEqual(run(1.90,false),[[],[]]);
 assert.deepEqual(run(1.91),[[1.91],[1.91]]);
});

test("POAS-style 15m: a later 1.41 rebound cannot widen the box below the next 1.57 wick",()=>{
 const bars=[
   [1.40,1.45,1.38,1.42],[1.42,1.63,1.40,1.53],
   [1.53,1.57,1.37,1.40],[1.40,1.42,1.32,1.35],
   [1.35,1.39,1.34,1.38],[1.38,1.41,1.35,1.36],
   [1.36,1.38,1.29,1.30],[1.30,1.35,1.28,1.32]
 ].map(([open,high,low,close],i)=>({time:i*900000,open,high,low,close}));
 const run=n=>protectedLegHighBoxes(bars.slice(0,n),"15m",[
   {t:0,baseTf:"15m",baseLayer:"PL"}
 ],true).find(z=>z.t===bars[1].time);
 assert.equal(run(7).dashed,true);
 assert.equal(run(7).p,bars[2].high);
 const z=run(8);
 assert.deepEqual([z.p,z.p2,z.label],[1.57,1.63,"15m IPH 1.5700–1.6300"]);
 bars[2].high=1.5687;
 assert.equal(run(8).p,1.5687);
});

test("POAS-style 1H high can follow an earlier white low with no native PL or IPL",()=>{
 const bars=[
   [1.05,1.11,.98,1.08],[1.08,1.52,1.06,1.40],[1.40,1.45,1.31,1.38],
   [1.38,1.63,1.34,1.40],[1.40,1.44,1.30,1.35],[1.35,1.48,1.32,1.43],
   [1.43,1.46,1.29,1.31],[1.31,1.34,1.20,1.24],[1.24,1.32,1.23,1.31]
 ].map(([open,high,low,close],i)=>({time:i*3600000,open,high,low,close}));
 const base={time:0,confirmedAt:900000};
 const run=(lows,rows=bars,bases=[])=>protectedLegHighBoxes(rows,"1h",bases,true,[],new Set(),lows);
 assert.deepEqual(run([]),[]);
 assert.deepEqual(run([{time:0}]),[]);
 assert.deepEqual(run([{time:bars[7].time,confirmedAt:bars[7].time}]),[]);
 assert.deepEqual(run([base],bars.slice(0,-1)),[]);
 const [zone]=run([base]);
 assert.deepEqual([zone.t,zone.p,zone.p2,zone.label],[bars[3].time,1.48,1.63,"1h IPH 1.4800–1.6300"]);
 assert.deepEqual(run([base],bars,[{t:bars[6].time,baseTf:"1h",baseLayer:"PL"}]),[]);
 bars[3].low=1.24;
 assert.deepEqual(run([base]).map(z=>z.p2),[]);
 bars[3].low=1.34;
 bars[1].high=1.63;
 assert.deepEqual(run([base]).map(z=>z.p2),[1.48]);
 bars[1].high=1.67;
 assert.deepEqual(run([base]).map(z=>z.p2),[1.48]);
});

test("CPOP-style decline confirms lower highs independently of sweeps and retires each on its own wick",()=>{
 // Representative bars, with a final forming slot. No future rebound needed.
 const bars=[
  [4.40,4.10,4.30],[4.93,4.30,4.40],[4.15,3.90,4.00],
  [4.20,3.95,4.10],[4.05,3.85,3.90],[3.98,3.40,3.50],
  [3.55,3.20,3.32],[3.65,3.30,3.50],[3.58,3.05,3.12],
  [3.24,2.77,2.90],[3.65,2.90,3.55],[3.77,3.32,3.50],
  [4.26,3.50,4.10],[4.15,3.80,3.90]
 ].map(([high,low,close],i)=>({time:i*300000,open:close,high,low,close}));
 for(const tf of ["1m","5m","15m","1h"]){
  const run=n=>protectedLegHighBoxes(bars.slice(0,n),tf,[{t:0,baseTf:tf,baseLayer:"PL"}],true,
    [{time:bars[1].time,confirmedAt:bars[2].time,external:false,higherHigh:true}])
    .filter(z=>[bars[3].time,bars[7].time].includes(z.t) && !z.dashed);
  assert.deepEqual(run(6),[]); // equal close and wick break, next bar still forming
  assert.deepEqual(run(7).map(z=>[z.p,z.p2]),[[4.05,4.20]]);
  assert.deepEqual(run(10).map(z=>[z.p,z.p2]),[[4.05,4.20],[3.58,3.65]]);
  assert.ok(run(12).every(z=>z.extend && z.label.startsWith(tf+" IPH ")));
  assert.deepEqual(run(13).map(z=>z.t2),[undefined,bars[11].time]);
  assert.deepEqual(run(14).map(z=>[z.t2,z.label]),[[bars[12].time,""],[bars[11].time,""]]);
 }
});

test("CPOP 5m server replay keeps both exact wick boxes through the afternoon sweep",{skip:process.env.CPOP_REPLAY!=="1"},async()=>{
 const {protectionBoxes}=await import("../src/components/chart/vela/OriginalProtectedLow.ts");
 const response=await fetch("http://127.0.0.1:8000/bars?symbol=CPOP&timeframe=5m&date=2026-12-31&limit=5000");
 assert.ok(response.ok);
 const at=hm=>Date.parse("2026-12-31T"+hm+":00-08:00");
 const history=(await response.json()).bars.map(b=>({...b,time:b.time>1e11?b.time:b.time*1000}))
   .filter(b=>b.time<at("17:00")).sort((a,b)=>a.time-b.time);
 const {registerHooks}=await import("node:module");
 const hooks=registerHooks({resolve(name,ctx,next){
   return next(name.startsWith(".")&&!name.endsWith(".ts")?name+".ts":name,ctx);
 }});
 const {buildCanonicalStructureSnapshot}=await import("../src/components/chart/studies/StructureStudy.ts");
 hooks.deregister();
 const stamp=t=>new Date(t).toLocaleTimeString("en-US",{timeZone:"America/Los_Angeles"});
 console.log("10 AM context PT",history.filter(b=>b.time>=at("10:20")&&b.time<=at("12:20"))
   .map(b=>[stamp(b.time),b.open,b.high,b.low,b.close]));
 for(const cutoff of [at("12:20"),history.at(-1).time]){
   const bars=history.filter(b=>b.time<=cutoff).slice(-1500);
   const rows=bars.slice(-1000).map(b=>({...b,time:b.time/1000}));
   const snap=buildCanonicalStructureSnapshot(rows);
   const swings=swingHighs(rows,snap.confirmedPoints,snap.asOfIndex,snap.breaks);
   const {bosZones}=await import("../src/components/chart/vela/BosZones.ts");
   console.table(bosZones(rows,snap).filter(z=>z.side==="supply" && z.origin>=at("09:00")).map(z=>({origin:stamp(z.origin),confirmed:stamp(z.confirmed),bottom:z.bottom,top:z.top,internal:z.internal,active:z.reaction.active})));
   console.table(snap.breaks.filter(b=>b.side==="low" && rows[b.index].time*1000>=at("09:00")).map(b=>({time:stamp(rows[b.index].time*1000),reference:stamp(rows[b.referenceIndex].time*1000),label:b.label,layer:b.layer,price:b.price})));
   const bases=protectionBoxes(bars,"5m");
   console.table(protectedLegHighBoxes(bars,"5m",bases,true,swings,undefined,[],true).filter(z=>z.t>=at("10:20") && z.t<=at("12:20")).map(z=>({origin:stamp(z.t),bottom:z.p,top:z.p2,confirmed:z.confirmedAt?stamp(z.confirmedAt):"NO",swept:z.t2?stamp(z.t2):"NO",candidate:z.dashed})));
   const zones=protectedLegHighBoxes(bars,"5m",bases,true,swings)
     .filter(z=>!z.dashed && z.t>=at("09:00"));
   console.log("CPOP PT",stamp(cutoff),"confirmed boxes",zones.map(z=>[stamp(z.t),z.p,z.p2,z.t2?stamp(z.t2):"open"]));
   for(const [origin,lower,upper] of [["10:00",4.0999,4.20],["10:35",3.6287,3.6649],["10:50",3.36,3.5895]]){
     const hit=bars.slice(0,-1).find(b=>b.time>at("12:20")&&b.high>upper);
     if(cutoff>at("12:20"))assert.ok(hit,"Missing afternoon trade above "+upper);
     assert.deepEqual(zones.filter(z=>z.t===at(origin)).map(z=>[z.p,z.p2,z.t2,z.extend]),
       [[lower,upper,hit?.time,!hit]],"Check "+origin+" at "+stamp(cutoff));
   }
 }
});

test("CPOP-style outside rebound keeps the broken lower high in history with worker HH filtering",()=>{
 // Representative OHLC around the two server-reported wick boundaries.
 const bars=[
  [4.1,4.5,4,4.4],[4.4,4.93,4.25,4.5],[4.5,4.65,4.1,4.2],
  [4.2,4.24,3.9,3.93],[3.93,4.02,3.91,3.97],
  [3.97,4.20,3.79,4.07],[4.07,4.0999,3.93,3.98],
  [3.98,4.02,3.75,3.79],[3.79,3.88,3.2,3.35],
  [3.35,3.77,3.3,3.5],[3.5,4.26,3.45,4.1],[4.1,4.12,3.7,3.8]
 ].map(([open,high,low,close],i)=>({time:i*300000,open,high,low,close}));
 const run=n=>protectedLegHighBoxes(bars.slice(0,n),"5m",[{t:0,baseTf:"5m",baseLayer:"PL"}],true,
   [{time:bars[1].time,confirmedAt:bars[2].time,external:false,higherHigh:true}])
   .filter(z=>z.t===bars[5].time);
 assert.deepEqual(run(9),[]);
 assert.deepEqual(run(10).map(z=>[z.p,z.p2,z.extend]),[[4.0999,4.2,true]]);
 assert.deepEqual(run(12).map(z=>[z.p,z.p2,z.t2,z.label]),[[4.0999,4.2,bars[10].time,""]]);
});

test("POAS-style 4H IPH keeps the next wick when a later rebound reaches 3.60",()=>{
 const bars=[
   [2.7,2.9,2.6,2.85],[2.85,3.83,2.8,3.05],
   [3.05,3.11,2.70,2.85],[2.85,2.95,2.50,2.65],
   [2.65,3.00,2.6,2.95],[2.95,3.60,2.85,3.1],
   [3.1,3.15,2.35,2.4],[2.4,3.84,2.3,3.5],[3.5,3.6,3.4,3.5]
 ].map(([open,high,low,close],i)=>({time:i*14400000,open,high,low,close}));
 const run=(tf,n)=>protectedLegHighBoxes(bars.slice(0,n),tf,[{t:0,baseTf:tf,baseLayer:"PL"}],true)
   .find(z=>z.t===bars[1].time);
 assert.equal(run("4h",7).dashed,true);
 const z=run("4h",8);
 assert.deepEqual([z.p,z.p2,z.label,z.extend],[bars[2].high,3.83,"4h IPH 3.1100–3.8300",true]);
 assert.equal(run("1h",8).p,3.60);
 assert.equal(run("4h",9).t2,bars[7].time);
 bars[2].high=3.72;
 assert.equal(run("4h",8).p,3.72);
});

test("POAS 4H server replay checks the November 3.83 peak against its next wick",
 {skip:process.env.POAS_4H_REPLAY!=="1"},async()=>{
 const {protectionBoxes,sellerBaseHistory}=await import("../src/components/chart/vela/OriginalProtectedLow.ts");
 const r=await fetch("http://127.0.0.1:8000/bars?symbol=POAS&timeframe=4h&limit=5000&lookback=100d");
 assert.ok(r.ok);
 const rows=(await r.json()).bars.map(b=>({...b,time:b.time>1e11?b.time:b.time*1000}))
   .filter(b=>b.time<Date.parse("2027-01-01T00:00:00-08:00")).sort((a,b)=>a.time-b.time);
 const {registerHooks}=await import("node:module");
 const hooks=registerHooks({resolve(s,c,next){return next(s.startsWith(".")&&!s.endsWith(".ts")?s+".ts":s,c)}});
 const {buildCanonicalStructureSnapshot}=await import("../src/components/chart/studies/StructureStudy.ts");
 hooks.deregister();
 const bars=rows.slice(-1000).map(b=>({...b,time:b.time/1000}));
 const snap=buildCanonicalStructureSnapshot(bars);
 const swings=swingHighs(bars,snap.confirmedPoints,snap.asOfIndex,snap.breaks);
 const tracked=trackSellerZones(rows,"4h",protectedLegHighBoxes(rows,"4h",sellerBaseHistory(rows,"4h"),true,swings,undefined,[],true));
 const sweep=rows.find(b=>b.time>=Date.parse("2026-12-29") && Math.abs(b.high-2.48)<1e-6);
 assert.ok(sweep,"Missing POAS 2.48 sweep in 4H data");
 const hits=tracked.filter(z=>z.tapAt!==undefined && z.tapAt<sweep.time && z.t2===sweep.time);
 console.table(hits.map(z=>({floor:z.p,target:z.p2,tap:new Date(z.tapAt).toISOString(),sweep:new Date(z.t2).toISOString()})));
 assert.ok(hits.length,"No previously tapped wick was cleared by the 2.48 sweep. Inspect POAS 4H bars.");
 const boxes=protectedLegHighBoxes(rows,"4h",protectionBoxes(rows,"4h"),true,swings)
   .filter(z=>z.extend&&!z.dashed);
 for(const z of boxes){
   const i=rows.findIndex(b=>b.time===z.t);
   assert.ok(i>=0&&i+1<rows.length-1);
   console.log("POAS 4H",new Date(z.t).toISOString(),z.label,"next wick",rows[i+1].high);
   assert.deepEqual([z.p,z.p2],[rows[i+1].high,rows[i].high]);
 }
 assert.ok(boxes.some(z=>z.p2===3.83&&z.t>=Date.parse("2026-11-01")&&z.t<Date.parse("2026-12-02")),
   "Missing November POAS 3.83 peak. Check 4H history coverage and session alignment.");
});

test("4H sweep waits for the adjacent close and a separate tap, even before BOS",()=>{
 const bars=[2,3,2.5,4.77,3.32,3.1,3.32,4.77,4.78,3.6].map((high,i)=>
   ({time:i*14400000,open:1.8,high,low:1.7,close:1.9}));
 const read=n=>{
   const rows=bars.slice(0,n);
   const raw=protectedLegHighBoxes(rows,"4h",[{t:0,baseTf:"4h",baseLayer:"PL"}],true,[],undefined,[],true);
   const tracked=trackSellerZones(rows,"4h",raw);
   return [tracked,activeSellerZones(tracked,rows.at(-1))];
 };
 assert.deepEqual(read(5),[[],[]]);
 const [hidden,visible]=read(6);
 assert.equal(hidden.length,1);
 assert.deepEqual(visible,[]);
 assert.deepEqual(visibleSellerZones(hidden,"4h",bars[5]),[]);
 const [z]=read(7)[1];
 assert.deepEqual([z.origin,z.formedAt,z.tapAt,z.p,z.p2],[bars[3].time,bars[4].time,bars[6].time,3.32,4.77]);
 assert.equal(read(8)[1][0].tapAt,bars[6].time);
 assert.deepEqual(read(9)[1],[]);
 assert.equal(read(10)[1][0].p2,4.77);
 bars[6].high=3.85;
 bars[6].close=3.7;
 assert.equal(read(8)[1][0].tapAt,bars[6].time);
 bars[6].high=4.8;
 assert.deepEqual(read(7)[1],[]);
});
test("15m formation and earlier rebound cannot activate their own zone",()=>{
 const run=n=>{
   const rows=sequence.slice(0,n);
   return activeSellerZones(trackSellerZones(rows,"15m",show(rows)),rows.at(-1));
 };
 assert.deepEqual(run(13),[]);
 assert.equal(run(14)[0].tapAt,sequence[13].time);
 assert.equal(run(sequence.length).length,1);
});

test("POAS hides all untouched bands until entry",()=>{
 const zone={kind:"box",extend:true,t:30,formedAt:40,p:1.95,p2:2.48,dashed:false,label:"4h Liquidity 2.4800"};
 const older={...zone,t:10,formedAt:20,p:3.32,p2:4.77};
 const held={...older,t:1,formedAt:2,tapAt:3,p:4.8,p2:5.6};
 const show=high=>visibleSellerZones([zone,older,held],"4h",{time:50,high,low:1.3});
 assert.deepEqual(show(1.94).map(z=>[z.p2,z.dashed]),[[5.6,false]]);
 for(const high of [1.95,1.99,2.48]){
   assert.deepEqual(show(high).map(z=>[z.p2,z.tapAt,z.dashed]),[[2.48,50,false],[5.6,3,false]]);
 }
 assert.deepEqual(show(2.49).map(z=>z.p2),[5.6]);
 assert.deepEqual(visibleSellerZones([older,{...zone,tapAt:50}],"4h").map(z=>z.p2),[2.48]);
});

test("older hidden 4H band becomes a target across a fresh PL, then reactivates on a later retest",()=>{
 const bars=[2,3,2.5,4.77,3.32,2,2.4,2.1,2.48,1.95,1.4,3.45,3.1,4.77,4.8,3.4,3.5]
   .map((high,i)=>({time:i*14400000,open:1.2,low:1,high,close:1.3}));
 const bases=[0,5].map(i=>({t:bars[i].time,baseLayer:"PL",baseTf:"4h"}));
 const read=n=>{
   const rows=bars.slice(0,n);
   const raw=protectedLegHighBoxes(rows,"4h",bases,true,[],undefined,[],true);
   const records=trackSellerZones(rows,"4h",raw);
   const shown=visibleSellerZones(records,"4h",rows.at(-1));
   return {record:records.find(z=>z.p2===4.77),target:shown.find(z=>z.p2===4.77),shown};
 };
 assert.ok(read(11).record);
 assert.equal(read(11).target,undefined);
 assert.ok(!read(11).shown.some(z=>z.p2===2.48));
 assert.equal(read(12).target.label,"4h Liquidity · Target 4.7700");
 assert.equal(read(14).target.tapAt,bars[11].time);
 assert.equal(read(15).target,undefined);
 const {record,target}=read(17);
 assert.equal(target.p2,4.77);
 assert.deepEqual([record.tapAt,record.t2],[bars[11].time,undefined]);
});

test("seller history retains a confirmed base after the protected low disappears",async()=>{
 const {sellerBaseHistory,protectionBoxes}=await import("../src/components/chart/vela/OriginalProtectedLow.ts");
 const rows=[[.74,.66,.74],[.75,.7,.72],[.76,.71,.72],[.74,.7,.71],
 [.73,.7,.72],[.7899,.71,.71],[.74,.675,.71],[.75,.71,.72],
 [.8437,.6886,.8437],[.85,.66,.66],[.8,.64,.66]].map(([high,low,close],time)=>({time,high,low,close}));
 assert.deepEqual(sellerBaseHistory(rows.slice(0,9),"4h"),[]);
 assert.equal(protectionBoxes(rows,"4h").some(z=>z.t===6),false);
 assert.ok(sellerBaseHistory(rows,"4h").some(z=>z.t===6));
});

test("more than 24 later pivots cannot evict an untouched sweep from tracking",()=>{
 const highs=[2,3,2.5,4.77,3.32,2];
 for(let k=0;k<35;k++)highs.push(3-k*.02,2);
 highs.push(3.4,2);
 const rows=highs.map((high,time)=>({time,high,low:1,open:1.1,close:1.2}));
 const raw=protectedLegHighBoxes(rows,"4h",[{t:0,baseTf:"4h",baseLayer:"PL"}],true,[],undefined,[],true);
 const targets=activeSellerZones(trackSellerZones(rows,"4h",raw));
 assert.equal(targets.find(z=>z.p2===4.77)?.tapAt,rows.at(-2).time);
});
