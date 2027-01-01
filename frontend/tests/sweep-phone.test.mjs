import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {list,bars,phone} from '../scripts/sweep-data.mjs';
import {book,ingest,seed} from '../scripts/major-signal.mjs';
import {messages,ledger} from '../scripts/sweep-phone.mjs';
const t=Date.parse('2026-12-31T21:00Z')/1000;
const row=(time,low,close=1.32,high=1.4)=>({time,low,close,high,open:close,volume:50});
const state=()=>({...book(),recent:[],next:t,levels:[{label:'1H swing L',price:1.27,at:t},{label:'RTHL',price:1.28,at:t},{label:'4H L',price:1.30,at:t}]});
test('POAS low wick is logged immediately at minute close, reclaim upgrades on 1/5/15',()=>{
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
test('one significant digest, watchlist first, full events saved, retry and restart dedup',async()=>{
 const db=new DatabaseSync(':memory:');
 const rows=Array.from({length:200},(_,i)=>({symbol:'SY'+i,at:t,significant:true,quality:{shares:300000,dollars:300000},wickAt:t-60,hits:[{label:'PDL',price:2}],low:1}));
 const watch=new Set(['SY199']);
 const q=ledger(db);q.record(rows,watch,t);
 assert.equal(db.prepare('select count(*) n from events').get().n,200);
 await assert.rejects(q.flush(t,async()=>{throw Error('offline')}));
 const out=[];const send=async(a,b)=>out.push(b);
 await q.flush(t+60,send);
 const after=ledger(db);after.record(rows,watch,t);await after.flush(t+60,send);
 assert.equal(out.length,1);assert.ok(out[0].startsWith('★ SY199'));assert.ok(out[0].length<=1024);
});
test('only qualified major goes high priority, silence ordinary, reject provider errors',async()=>{
 const m=messages(ingest(state(),[row(t,1.2)],t+60).map(e=>({...e,symbol:'TEST',quality:{shares:300000,dollars:300000}})),new Set());
 const priorities=[];
 for(const x of m)await phone(x.title,x.message,async(_,o)=>{priorities.push(o.body.get('priority'));return {status:1}});
 assert.deepEqual(priorities,['1']);
 await assert.rejects(phone('TEST','TEST',async()=>({status:0})));
});
test('phone uses original pivot even when a higher swing label qualified the alert',()=>{
 const s=state();s.next=t-180;
 const events=ingest(s,[row(t-180,1.33),row(t-120,1.22),row(t-60,1.33),row(t,1.2)],t+60);
 const zone=events.find(e=>e.major);
 assert.equal(zone.top,1.22);
 assert.equal(zone.originTime,t-120);
});

import {quality,selectSweeps} from '../scripts/sweep-quality.mjs';
const liquid=()=>Array.from({length:15},(_,i)=>({...row(t+(i-14)*60,1.31,1.32,1.33),volume:20000}));
test('thin, gappy, malformed, flat and spike-dominated stocks stay silent',()=>{
 const check=rows=>quality(rows,t+60,t).reason;
 assert.equal(check(liquid()),undefined);
 assert.equal(check(liquid().slice(4)),'sparse');
 assert.equal(check(liquid().map(b=>({...b,volume:100}))),'volume');
 assert.equal(check(liquid().map(b=>({...b,open:.1,close:.1,low:.099,high:.101}))),'volume');
 for(const [patch,reason] of [[{open:1.5},'invalid'],[{high:2},'range spike'],[{volume:2000000},'isolated volume'],[{open:1.5,high:1.51},'gap']]){
   const a=liquid();Object.assign(a[10],patch);assert.equal(check(a),reason);
 }
 const a=liquid();for(const b of a.slice(0,4))b.high=b.low=b.close;
 assert.equal(check(a),'flat');
});
test('require reclaim, ignore lone hourly and session lows, reject stale wicks',()=>{
 const raw=label=>({hits:[{label,price:1.315}],at:t+60,low:1.31});
 for(const label of ['PML','1H L','RTHL','1m swing L']){
   assert.deepEqual(messages(selectSweeps({},liquid(),t+60,[raw(label)]),new Set()),[]);
 }
 for(const label of ['PDL','PWL','1H swing L']){
   const s={},a=liquid();a.at(-1).close=1.313;
   assert.equal(messages(selectSweeps(s,a,t+60,[raw(label)]),new Set()).length,0);
   const out=selectSweeps(s,[{...a[0],time:t+60}],t+120,[]);
   assert.equal(messages(out,new Set()).length,1);
 }
 assert.equal(quality(liquid(),t+60,t-900).reason,'stale');
});
test('one qualifying wick across 1/5/15m and restarts sends once, raw events retained',async()=>{
 const db=new DatabaseSync(':memory:'),s=state(),sent=[];
 s.minuteWindow=liquid().slice(0,-1);
 s.levels=[{label:'1H swing L',price:1.315,at:t},{label:'RTHL',price:1.317,at:t}];
 for(let i=0;i<15;i++){
   const end=t+60*(i+1),b={...liquid()[0],time:end-60};
   const events=ingest(s,[b],end).map(e=>({...e,symbol:'DEMO'}));
   const q=ledger(db);q.record(events,new Set(),end);
   await q.flush(end,async title=>sent.push(title));
 }
 assert.equal(sent.length,1);assert.match(sent[0],/MAJOR/);
 assert.equal(db.prepare('SELECT count(*) n FROM events').get().n,4);
});
test('count distinct prices only, invalidate broken wicks, require strict reclaim',()=>{
 const s={},a=liquid();a.at(-1).close=1.315;
 const event={at:t+60,low:1.31,hits:[{label:'1H L',price:1.315},{label:'PML',price:1.315}]};
 selectSweeps(s,a,t+60,[event]);
 assert.equal(s.phonePending.length,0);
 event.hits[1].price=1.312;
 selectSweeps(s,[],t+60,[event]);
 assert.equal(s.phonePending.length,1);
 assert.deepEqual(selectSweeps(s,[{...a[0],low:1.309,time:t+60}],t+120,[]),[]);
 assert.equal(s.phonePending.length,0);
});
test('low volume never queues a major even for a watched stock',async()=>{
 const q=ledger(new DatabaseSync(':memory:'));
 const events=ingest(state(),[row(t,1.2)],t+60).map(e=>({...e,symbol:'TEST'}));
 assert.ok(events.some(e=>e.major));
 assert.equal(q.record(events,new Set(['TEST']),t+60),0);
 await q.flush(t+60,async()=>assert.fail('unexpected push'));
});
