import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {list,bars,phone} from '../scripts/sweep-data.mjs';
import {book,ingest,seed} from '../scripts/major-signal.mjs';
import {messages,ledger} from '../scripts/sweep-phone.mjs';
const t=Date.parse('2026-12-31T21:00Z')/1000;
const row=(time,low,close=1.32,high=1.4)=>({time,low,close,high,open:close,volume:50});
const state=()=>({...book(),recent:[],next:t,levels:[{label:'1H swing L',price:1.27,at:t},{label:'RTHL',price:1.28,at:t},{label:'4H L',price:1.30,at:t}]});
test('POAS low wick notifies immediately at minute close, reclaim upgrades on 1/5/15',()=>{
 const s=state();
 const hit=ingest(s,[row(t,1.20,1.24)],t+60);
 assert.equal(hit.length,1);assert.equal(hit[0].hits.length,3);
 const one=ingest(s,[row(t+60,1.22)],t+120);
 assert.deepEqual(one.map(e=>[e.tf,e.floor,e.top]),[[1,1.2,1.27]]);
 assert.deepEqual(ingest(s,[],t+300).map(e=>e.tf),[5]);
 assert.deepEqual(ingest(s,[],t+900).map(e=>e.tf),[15]);
 assert.deepEqual(ingest(s,[row(t,1.2)],t+960),[]);
});
test('touch, gap, stale backfill, no repeat below a taken low',()=>{
 for(const b of [row(t,1.30),row(t,1.2,1.21,1.23)])assert.deepEqual(ingest(state(),[b],t+60),[]);
 const s=state();assert.deepEqual(ingest(s,[row(t,1.2)],t+120),[]);
 assert.deepEqual(ingest(s,[row(t+120,1.18)],t+180),[]);
});
test('hourly level first break and previous session low',()=>{
 const s=seed([row(t-4*3600,1.24),row(t-3600,1.25)],[],[],t);
 assert.deepEqual(ingest(s,[row(t,1.23)],t+60)[0].hits.map(h=>h.label).sort(),['1H L','4H L','RTHL'].sort());
});
test('watchlist union keeps nontradable and unselected equities',()=>{
 const r=list({symbols:['A']},{watchlists:[{symbols:['B','A']}]},{selected_symbols:['C']},{all_data:{a:{rows:[{symbol:'D'}]}}},[{symbol:'E',tradable:false},{symbol:'C'}]);
 assert.deepEqual(r.symbols,['A','B','C','D','E']);
});
test('all pages loaded, no duplicate symbols',async()=>{
 let calls=0;
 const data=await bars(['A','B'],'1Min',t,t+60,async url=>{
 const key=++calls===1?'A':'B';
 return {bars:{[key]:[{t:new Date(t*1000).toISOString(),v:2,h:2,l:1}]},next_page_token:calls===1?'p':null};
 });
 assert.equal(calls,2);assert.equal(data.get('B').length,1);
});
test('one digest, watchlist first, full events saved, retry and restart dedup',async()=>{
 const db=new DatabaseSync(':memory:');
 const rows=Array.from({length:200},(_,i)=>({symbol:'SY'+i,at:t,hits:[{label:'1H L',price:2}],low:1}));
 const watch=new Set(['SY199']);
 const q=ledger(db);q.record(rows,watch,t);
 assert.equal(db.prepare('select count(*) n from events').get().n,200);
 await assert.rejects(q.flush(t,async()=>{throw Error('offline')}));
 const out=[];const send=async(a,b)=>out.push(b);
 await q.flush(t+60,send);
 const after=ledger(db);after.record(rows,watch,t);await after.flush(t+60,send);
 assert.equal(out.length,1);assert.ok(out[0].startsWith('★ SY199'));assert.ok(out[0].length<=1024);
});
test('major high priority separate from ordinary, reject provider errors',async()=>{
 const m=messages(ingest(state(),[row(t,1.2)],t+60).map(e=>({...e,symbol:'TEST'})),new Set());
 const priorities=[];
 for(const x of m)await phone(x.title,x.message,async(_,o)=>{priorities.push(o.body.get('priority'));return {status:1}});
 assert.deepEqual(priorities,['1','0']);
 await assert.rejects(phone('TEST','TEST',async()=>({status:0})));
});
test('phone uses original pivot even when a higher swing label qualified the alert',()=>{
 const s=state();s.next=t-180;
 const events=ingest(s,[row(t-180,1.33),row(t-120,1.22),row(t-60,1.33),row(t,1.2)],t+60);
 const zone=events.find(e=>e.major);
 assert.equal(zone.top,1.22);
 assert.equal(zone.originTime,t-120);
});
