import test from 'node:test';
import assert from 'node:assert/strict';
import { bullishChange,demandWatch } from '../scripts/demand-watch.mjs';

test('only a confirmed bullish close on the latest completed bar counts',()=>{
  const event={index:1,referenceIndex:0,label:'BOS',side:'high',price:10,id:'x'};
  const check=(patch={},pending=false)=>bullishChange([{}, {time:600,high:12,close:11}],
    {asOfIndex:1,breaks:[{...event,...patch}],lines:[{id:'x',pending}]});
  for(const label of ['BOS','iBOS','CHoCH','iCHoCH','mCHoCH'])
    assert.deepEqual(check({label}),{at:900000,price:10,close:11,label});
  for(const patch of [{side:'low'},{price:11},{price:11.5},{index:0},{referenceIndex:1},{label:'TH Break'}])
    assert.equal(check(patch),null);
  assert.equal(check({},true),null);
});

test('batch engine yields active Vela zones with stable origins',()=>{
  let seed=2,price=2;
  const rand=()=>((seed=seed*16807%2147483647)/2147483647);
  const rows=Array.from({length:1000},(_,i)=>{
    const open=price;
    price+=rand()*.1-.048;
    return {open,close:price,high:Math.max(open,price)+rand()*.03,low:Math.min(open,price)-rand()*.03,
      time:1800000000000+i*300000,volume:4000};
  });
  assert.deepEqual(demandWatch([]),[]);
  const zones=demandWatch(rows);
  assert.ok(zones.length);
  assert.ok(zones.every(z=>z.active && z.top>z.bottom && z.confirmed<=rows.at(-1).time+300000));
  assert.equal(new Set(zones.map(z=>z.id)).size,zones.length);
});

test('native bars determine zone identity and close time on each interval',()=>{
  const ids=new Set();
  for(const [tf,seconds] of Object.entries({'1m':60,'5m':300,'15m':900,'1h':3600})){
    const bar={time:1800000000,close:11};
    const snap={asOfIndex:1,lines:[],breaks:[{index:1,side:'high',referenceIndex:0,label:'CHoCH',price:10}]};
    assert.equal(bullishChange([{},bar],snap,tf).at,(bar.time+seconds)*1000);
    let seed=2,price=2;
    const rand=()=>((seed=seed*16807%2147483647)/2147483647);
    const rows=Array.from({length:1000},(_,i)=>{
      const open=price;
      price+=rand()*.1-.048;
      return {open,close:price,high:Math.max(open,price)+rand()*.03,low:Math.min(open,price)-rand()*.03,
        time:1800000000000+i*seconds*1000,volume:4000};
    });
    const zones=demandWatch(rows,tf);
    assert.ok(zones.length,tf);
    for(const z of zones){
      assert.equal(z.tf,tf);
      assert.ok(z.id.startsWith('vela'+seconds/60+':'));
      assert.ok(!ids.has(z.id));
      ids.add(z.id);
      assert.ok(rows.some(r=>r.time+seconds*1000===z.confirmed));
    }
  }
});
