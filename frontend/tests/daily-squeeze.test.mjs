import test from 'node:test';
import assert from 'node:assert/strict';
import {dailySqueezeWatches} from '../src/components/chart/vela/InternalProtectedHigh.ts';

const bars=[[3.36,3,3.1],[3.19,2.9,3],[3.39,2.6,3.08],[3.11,2.9,3.01],
  [3.19,2.91,2.91],[3.08,2.42,2.43],[3.39,3,3.1],[4.93,1.67,3.2]]
  .map(([high,low,close],i)=>({time:i+1,high,low,close}));
const points=[{side:'high',layer:'internal',index:0,confirmationIndex:1},
  {side:'high',layer:'external',index:2,confirmationIndex:5}];
const breaks=[{side:'low',layer:'external',index:5,referenceIndex:1,price:2.9,label:'BOS'}];
const scan=(last,patch={})=>dailySqueezeWatches(bars.map((b,i)=>({...b,...patch[i]})),points,last,breaks);

test('sweep needs an intact earlier high, separate rejection and bearish break',()=>{
  assert.deepEqual(scan(4),[]);
  assert.deepEqual(scan(5),[{origin:2,reference:3.36,bottom:3.11,top:3.39,retest:4,ready:5,taken:undefined}]);
  for(const patch of [{0:{high:3.39}},{1:{high:3.37}},{4:{high:3.1}},{4:{close:3.13}},
    {5:{close:2.61}},{2:{close:3.37}},{4:{high:3.4}}])assert.deepEqual(scan(5,patch),[]);
});
test('equal high holds, strict wick through retires even on a close back below',()=>{
  assert.equal(scan(6)[0].taken,undefined);
  assert.equal(scan(7)[0].taken,7);
});
