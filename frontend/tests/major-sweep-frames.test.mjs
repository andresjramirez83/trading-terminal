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
