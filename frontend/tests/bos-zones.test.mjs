import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {bosZones,nearestBands,zoneReaction} from "../src/components/chart/vela/BosZones.ts";
const hooks=registerHooks({resolve(name,ctx,next){
  return next(name.startsWith(".")&&!name.endsWith(".ts")?name+".ts":name,ctx);
}});
const {withFiveMinuteTrap,demandStory}=await import("../src/components/chart/vela/DemandStory.ts");
const {buildCanonicalStructureSnapshot}=await import("../src/components/chart/studies/StructureStudy.ts");
const {fiveMinuteTrap}=await import("../src/components/chart/vela/FiveMinuteTrap.ts");
hooks.deregister();

// Illustrative prices only. A feed replay below checks actual native BOS events.
const sample=()=>[
  [3.7,3.8,3.5,3.6],[3.7,4.7,3.6,4.4],[4.4,4.93,4.13,4.25],
  [4.25,4.35,3.42,3.6],[3.6,3.8,3.1,3.2],[3.2,3.4,3.04,3.3],
  [3.7,4.26,3.6,3.8],[3.8,4.15,3.7,3.75],[3.7,3.8,3.04,3.2],
  [3.2,4.93,3.2,4.85],[4.9,5.3,4.8,5.2],[5.2,5.3,3.7,4]
].map(([open,high,low,close],i)=>({open,high,low,close,volume:5000,time:1800000000+i*900}));
const br={id:"a",label:"BOS",layer:"external",side:"low",index:4,referenceIndex:0,price:3.5};
const snap=(n=6,b=br)=>({asOfIndex:n,lines:[],confirmedPoints:[],breaks:[b]});
test("CPOP style higher red reversal replaces green only after confirmed lower low",()=>{
 const rows=sample();
 assert.deepEqual(bosZones(rows,snap(3)),[]);
 const [z]=bosZones(rows,snap(4));
 assert.deepEqual([z.bottom,z.top,z.originIndex,z.confirmationIndex,z.reaction.visits],[4.13,4.93,2,4,0]);
 assert.equal(bosZones(rows,snap(6))[0].reaction.latest.signal,"Upper wick rejection");
 assert.equal(bosZones(rows,snap(7))[0].reaction.visits,1);
 const r=bosZones(rows,snap(9))[0].reaction;
 assert.equal(r.visits,2);
 assert.equal(r.active,true);
 assert.equal(r.latest.signal,"Strong body into zone");
 assert.equal(nearestBands(bosZones(rows,snap(10)),5.2).supply.length,0);
 assert.equal(bosZones(rows,snap(11))[0].reaction.failures,1);
 assert.equal(bosZones(rows,snap(11))[0].reaction.active,true);
});
test("equal highs keep green, nested duplicate upgrades once",()=>{
 const rows=sample();
 rows[2].high=rows[1].high;
 const s=snap(6,{...br,label:"iBOS",layer:"internal"});
 assert.equal(bosZones(rows,s)[0].internal,true);
 s.breaks.push(br);
 assert.deepEqual(bosZones(rows,s).map(z=>[z.originIndex,z.internal,z.reversal]),[[1,false,false]]);
});
test("no supply from equal close, wick only, pending break, CHoCH or missing green",()=>{
 const rows=sample();
 for(const close of [3.5,3.6]){rows[4].close=close;assert.deepEqual(bosZones(rows,snap()),[]);}
 assert.deepEqual(bosZones(sample(),{...snap(),lines:[{id:"a",pending:true}]}),[]);
 assert.deepEqual(bosZones(sample(),snap(6,{...br,label:"iCHoCH"})),[]);
 const red=sample();red[1].open=4.6;
 assert.deepEqual(bosZones(red,snap()),[]);
});
test("mirrored green reversal on bullish BOS and separate demand reaction highs",()=>{
 const rows=sample().map(b=>({...b,high:10-b.low,low:10-b.high,open:10-b.open,close:10-b.close}));
 const [z]=bosZones(rows,snap(9,{...br,side:"high",price:6.5}));
 assert.deepEqual([z.side,z.originIndex,z.reversal],["demand",2,true]);
 const r=zoneReaction(rows,9,z,"demand");
 assert.equal(r.priorPeak,10-3.04);assert.equal(r.peak,10-3.2);
 rows[2].low=rows[1].low;
 assert.equal(bosZones(rows,snap(9,{...br,side:"high",price:6.5}))[0].originIndex,1);
});
test("Adaline reads closed supply, equal lows and visit history on the same snapshot",()=>{
 const rows=sample();
 for(const tf of ["15m","4h","1d"]){
   const story=demandStory(rows,tf,snap(8),[{active:true,confirmationIndex:1,originIndex:0,previousHigh:3.8,top:3.1,bottom:2.8}]);
   assert.equal(story.supply.top,4.93);
   assert.equal(story.supply.reaction.visits,1);
   assert.equal(story.equalLow,3.04);
   assert.equal(story.demandReaction.visits,2);
 }
});
test("CPOP and POAS native replay compares reversal and opposing candles over the next 12 bars",
 {skip:process.env.BOS_REPLAY!=="1"},async()=>{
 for(const symbol of ["CPOP","POAS"]){
   const response=await fetch("http://127.0.0.1:8000/bars?symbol="+symbol+"&timeframe=15m&limit=5000&lookback=30d");
   assert.ok(response.ok);
   const end=Date.parse("2027-01-01T00:00:00-08:00")/1000;
   const bars=(await response.json()).bars.map(b=>({...b,time:b.time>1e11?b.time/1000:b.time}))
     .filter(b=>b.time<end).sort((a,b)=>a.time-b.time).slice(-999);
   assert.ok(bars.some(b=>b.time>=end-86400),"Missing Dec 31 bars for "+symbol);
   const at=i=>new Date(bars[i].time*1000).toISOString();
   const seen=new Set(),results=[];
   for(let n=2;n<bars.length;n++){
     if(bars[n].time<end-3*86400)continue;
     const prefix=bars.slice(0,n+1);
     prefix.push({...bars[n],time:bars[n].time+900});
     const zones=bosZones(prefix,buildCanonicalStructureSnapshot(prefix));
     for(const z of zones){
       if(seen.has(z.side+z.origin))continue;
       seen.add(z.side+z.origin);
       if(z.confirmationIndex!==n || !z.reversal)continue;
       const finish=Math.min(n+12,bars.length-1);
       for(const i of [z.originIndex-1,z.originIndex]){
         const band={bottom:bars[i].low,top:bars[i].high,confirmationIndex:n};
         const r=zoneReaction(bars,finish,band,z.side);
         results.push({symbol,side:z.side,at:at(n),model:i===z.originIndex?"reversal":"default",
           low:band.bottom,high:band.top,bars:finish-n,visits:r.visits,failed:r.failures>0});
       }
     }
   }
   console.table(results);
   if(!results.length)console.log(symbol,"No qualifying reversal BOS in this sample");
 }
});

test("a lower green wick supplements existing demand without changing its boundaries",()=>{
 const rows=sample().map(b=>({...b,high:10-b.low,low:10-b.high,open:10-b.open,close:10-b.close}));
 const snapshot=snap(4,{...br,side:"high",price:6.5});
 const fallback=demandStory(rows,"4h",snapshot,[]);
 assert.equal(fallback.top,10-4.13);
 const original={bottom:5.3,top:6.4,previousHigh:6.5,active:true,originIndex:1,confirmationIndex:4};
 const idea=demandStory(rows,"4h",snapshot,[original]);
 assert.deepEqual([idea.bottom,idea.top],[5.3,6.4]);
 assert.equal(idea.internalDemand.top,10-4.13);
});

test("native breaks carry their actual timeframe and candle time",()=>{
 const rows=sample();
 const s=snap(5,{...br,label:"iCHoCH"});
 s.confirmedPoints=[{side:"high",layer:"external",label:"LH",index:0,confirmationIndex:1}];
 s.breaks.unshift({...br,id:"up",index:1,side:"high",price:3.8});
 const demand=[{active:true,originIndex:0,confirmationIndex:1,previousHigh:3.8,top:2.8,bottom:2.5}];
 for(const tf of ["5m","15m"]){
   const story=demandStory(rows,tf,s,demand);
   const m=story.marks.find(m=>m.trap);
   assert.equal(m.label,tf+" iCHoCH ↓ · Buyer trap");
   assert.equal(m.time,rows[4].time*1000);
   assert.equal(story.trap.tf,tf);
 }
});
test("verified 5m source projects onto the containing 15m candle once",()=>{
 const rows=sample();
 const t=rows[4].time*1000;
 const base={tf:"15m",asOf:t+900000,trap:{tf:"15m",time:t,structure:"iCHoCH"},
   marks:[{trap:true,time:t,label:"15m iCHoCH ↓ · Buyer trap",price:3.1,above:false}]};
 for(const offset of [0,300000,600000]){
   const source={tf:"5m",time:t+offset,structure:"CHoCH"};
   const view=withFiveMinuteTrap(base,rows,source);
   assert.deepEqual(view.marks.map(m=>[m.time,m.label]),[[t,"15m iCHoCH ↓ · 5m Buyer trap"]]);
   assert.equal(view.lowerTrap.time,source.time);
 }
 const next={time:t+900000,tf:"5m",structure:"CHoCH"};
 assert.equal(withFiveMinuteTrap(base,rows,next),base);
 assert.equal(withFiveMinuteTrap(base,rows,undefined),base);
 assert.equal(withFiveMinuteTrap(base,rows.slice(0,4),{...next,time:t}),base);
 const later=withFiveMinuteTrap({...base,asOf:t+1800000},rows,next);
 assert.deepEqual(later.marks.map(m=>m.time),[t,t+900000]);
 assert.equal(later.marks[1].price,rows[5].low);
 assert.equal(base.marks[0].label,"15m iCHoCH ↓ · Buyer trap");
 assert.equal(fiveMinuteTrap([],base.asOf),undefined);
});
test("CPOP 5m trap replay reads only the native bars available at cutoff",{skip:process.env.CPOP_TRAP_REPLAY!=="1"},async()=>{
 const r=await fetch("http://127.0.0.1:8000/bars?symbol=CPOP&timeframe=5m&limit=5000&lookback=14d&session=extended");
 assert.ok(r.ok);
 const rows=(await r.json()).bars.map(b=>({...b,time:b.time>1e11?b.time/1000:b.time})).sort((a,b)=>a.time-b.time);
 const end=Date.parse("2026-12-31T16:30:00-08:00");
 const source=fiveMinuteTrap(rows,end);
 assert.ok(rows.some(b=>b.time*1000>=end-86400000 && b.time*1000<end && b.high===4.93),"Missing CPOP Dec 31 session");
 assert.deepEqual(source,fiveMinuteTrap(rows.filter(b=>b.time*1000+300000<=end),end));
 if(!source){console.log("CPOP has no qualifying 5m buyer trap in the selected story");return;}
 assert.ok(source.time+300000<=end);
 assert.ok(source.inducedAt<source.time && source.close<source.level && source.low<=source.close);
 console.table([{event:"5m Buyers induced",time:new Date(source.inducedAt).toISOString()},
   {event:"5m Buyer trap",time:new Date(source.time).toISOString(),structure:source.structure,
     level:source.level,close:source.close,low:source.low}]);
});

test("Buyers induced precedes a strict 3.20 close break, including a first zone visit",()=>{
 const rows=sample();
 rows[0].low=3.2;
 Object.assign(rows[4],{low:3.01,close:3.12});
 const s=snap(4,{...br,price:3.2,label:"CHoCH"});
 s.confirmedPoints=[{side:"high",layer:"external",label:"LH",index:0,confirmationIndex:1}];
 s.breaks.unshift({...br,id:"up",index:1,side:"high",price:3.8});
 const demand=[{active:true,originIndex:0,confirmationIndex:1,previousHigh:3.8,top:3.05,bottom:2.8}];
 const run=()=>demandStory(rows,"5m",s,demand);
 const idea=run();
 assert.deepEqual(idea.marks.filter(m=>m.induced||m.trap).map(m=>[m.label,m.time]),[
   ["5m BOS ↑ · Buyers induced",rows[1].time*1000],["5m CHoCH ↓ · Buyer trap",rows[4].time*1000]]);
 assert.deepEqual([idea.trap.level,idea.trap.close,idea.trap.low],[3.20,3.12,3.01]);
 assert.equal(idea.marks.some(m=>m.label==="New high"),false);
 s.asOfIndex=3;
 assert.ok(run().marks.some(m=>m.induced));
 assert.equal(run().trap,undefined);
 s.asOfIndex=4;
 for(const close of [3.2,3.21]){
   rows[4].close=close;
   assert.equal(run().buyerTrap,false);
 }
 rows[4].close=3.12;
 s.lines=[{id:"up",pending:true}];
 assert.equal(run().trap,undefined);
 s.lines=[];s.breaks.shift();
 assert.equal(run().trap,undefined);
});

test("project both 5m events independently and keep their exact times",()=>{
 const rows=sample(),t=rows[4].time*1000;
 const source={tf:"5m",structure:"CHoCH",inducedAt:t-600000,time:t+300000,level:3.2,close:3.1,low:3.01};
 const story=withFiveMinuteTrap({tf:"15m",asOf:t+900000,marks:[]},rows,source);
 assert.deepEqual(story.marks.map(m=>[m.time,m.label]),[[t-900000,"5m Buyers induced"],[t,"5m Buyer trap"]]);
 assert.equal(story.lowerTrap.inducedAt,source.inducedAt);
});

test("a different low breaking cannot confirm the trap, the original wick stays fixed",()=>{
 const rows=sample();
 rows[0].low=3.2;
 Object.assign(rows[4],{low:3.01,close:3.25});
 Object.assign(rows[5],{low:3.02,close:3.19});
 const s=snap(4,{...br,price:3.5,referenceIndex:3});
 s.confirmedPoints=[{side:"high",layer:"external",label:"LH",index:0,confirmationIndex:1}];
 s.breaks.unshift({...br,id:"up",index:1,side:"high",label:"CHoCH",price:3.8});
 const demand=[{active:true,originIndex:0,confirmationIndex:1,previousHigh:3.8,top:2.9,bottom:2.8}];
 const run=()=>demandStory(rows,"5m",s,demand);
 assert.equal(run().induction.level,3.2);
 assert.equal(run().trap,undefined);
 s.asOfIndex=5;
 const result=run();
 assert.equal(result.trap.time,rows[5].time*1000);
 assert.equal(result.trap.level,3.2);
 assert.equal(result.trap.structure,"Wick break");
 assert.deepEqual(result.marks.find(m=>m.trap).section,{from:rows[1].time*1000,level:3.2});
});

test("CPOP-style rally BOS cannot qualify the later bounce under the 4.30 lower high",()=>{
 const rows=[[3.3,3.8,3.25,3.6],[3.7,4.93,3.5,4.5],[4.5,4.6,3.95,4],
   [4,4.3,3.88,4.1],[4,4.05,3.20,3.35],[3.4,4.22,3.32,4.15],[4.1,4.2,3.01,3.10]]
   .map(([open,high,low,close],i)=>({time:1800000000+i*300,open,high,low,close,volume:5000}));
 const s=snap(6,{...br,index:6,referenceIndex:4,price:3.20});
 s.confirmedPoints=[{side:"high",layer:"external",label:"HH",index:1,confirmationIndex:2},
   {side:"high",layer:"external",label:"LH",index:3,confirmationIndex:4}];
 s.breaks.unshift({...br,id:"rally",side:"high",price:3.8,index:1},
   {...br,id:"bounce",label:"CHoCH",side:"high",referenceIndex:3,index:5,price:4.1});
 const run=()=>demandStory(rows,"5m",s,[{active:true,originIndex:0,confirmationIndex:1,previousHigh:3.8,top:2.8,bottom:2.5}]);
 for(const close of [4.15,4.30,4.31]){
   Object.assign(rows[5],{high:4.4,close});
   assert.equal(run().buyerTrap,close>4.30);
   assert.equal(!!run().induction,close>4.30);
 }
 assert.equal(run().trap.level,3.20);
 assert.equal(run().trap.low,3.01);
});
