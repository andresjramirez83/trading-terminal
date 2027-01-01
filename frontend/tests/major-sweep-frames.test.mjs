import test from 'node:test';
import assert from 'node:assert/strict';
import {visibleMajorLows} from '../src/components/chart/vela/MajorSweepLow.ts';
const minute=60000;
const bar=(m,low)=>({time:m*minute,low,volume:1});
const zone={time:75*minute,top:1.22,floor:1.2,confirmedAt:90*minute,reclaim:1.3};
test('POAS 15m zone keeps its bounds on a direct hourly, 4h or daily view',()=>{
 for(const tf of [30,60,240,1440,10080]){
   const m=Math.floor(75/tf)*tf;
   const view=[bar(m,1.2),bar(m+tf,1.24)];
   assert.deepEqual(visibleMajorLows([], [zone],view,tf),[{...zone,time:m*minute}]);
 }
 assert.equal(zone.time,75*minute);
});
test('smaller frames pinpoint the wick and coalesce matching zones',()=>{
 for(const tf of [1,5]){
   const view=[bar(75,1.25),bar(75+tf,1.2),bar(75+2*tf,1.22)];
   const native={...zone,time:(75+tf)*minute,top:1.27};
   const separate={...native,floor:1.15};
   assert.deepEqual(visibleMajorLows([native,separate],[zone],view,tf),[{...zone,time:native.time},separate]);
 }
});
test('equal touch holds, later strict breach retires, earlier low ignored',()=>{
 const view=[bar(0,1.1),bar(60,1.2),bar(120,1.2)];
 assert.equal(visibleMajorLows([], [zone],view,60).length,1);
 assert.deepEqual(visibleMajorLows([], [zone],[...view,bar(180,1.19)],60),[]);
 assert.deepEqual(visibleMajorLows([],[],view,60),[]);
});

test('POAS hourly uses the first intact wick after the breakout, keeping the 15m confirmation',()=>{
 const hour=(m,low)=>({...bar(m,low),high:1.45});
 const view=[hour(-240,1.21),hour(-180,1.06),hour(-120,1.25),hour(-60,1.32),
   hour(0,1.27),hour(60,1.20),hour(120,1.31)];
 const expected={...zone,time:60*minute,originTime:-120*minute,top:1.25};
 assert.deepEqual(visibleMajorLows([], [zone],view,60),[expected]);
 assert.deepEqual(visibleMajorLows([expected], [zone],view,60),[expected]);
 assert.deepEqual(visibleMajorLows([zone],[],view,15),[zone]);
 assert.equal(zone.top,1.22);
});
test('skip previously broken or untraded wicks and reject a gap over the old low',()=>{
 const view=[bar(-240,1.21),bar(-180,1.2),bar(-120,1.28),{...bar(-60,1.23),volume:0},
   bar(0,1.32),{...bar(60,1.2),high:1.34}];
 assert.equal(visibleMajorLows([], [zone],view,60)[0].top,1.28);
 view.at(-1).high=1.24;
 assert.equal(visibleMajorLows([], [zone],view,60)[0].top,zone.top);
});
test('each smaller frame selects its own swept wick and sweep sub-candle',()=>{
 for(const [tf,top] of [[1,1.211],[5,1.219]]){
   const view=[bar(45,1.12),bar(60,top),bar(75,1.30),{...bar(75+tf,1.20),high:1.33}];
   const [draw]=visibleMajorLows([], [zone],view,tf);
   assert.equal(draw.top,top);
   assert.equal(draw.time,(75+tf)*minute);
   assert.equal(draw.floor,1.20);
   assert.equal(draw.originTime,60*minute);
 }
});
test('an independently confirmed local wick takes precedence over shared geometry',()=>{
 const local={...zone,time:60*minute,originTime:0,top:1.26};
 assert.deepEqual(visibleMajorLows([local],[zone],[bar(0,1.26),bar(60,1.2)],60),[local]);
});
