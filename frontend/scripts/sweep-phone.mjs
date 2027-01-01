import {DatabaseSync} from 'node:sqlite';
import {deflateRawSync,inflateRawSync} from 'node:zlib';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {bars,universe,phone} from './sweep-data.mjs';
import {seed,ingest,mergeRefs,references} from './major-signal.mjs';

const now=()=>Math.floor((Date.now()-10000)/60000)*60;
const clock=t=>new Date(t*1000).toLocaleTimeString('en-US',{timeZone:'America/Los_Angeles',hour:'2-digit',minute:'2-digit'});
const log=(...x)=>console.log(new Date().toISOString(),...x);
const eligible=e=>(e.major||e.significant)&&e.quality?.shares>0&&!e.quality.reason&&Number.isFinite(e.wickAt);
export function messages(events,watch){
  const out=[];
  for(const major of [true,false]){
    const rows=events.filter(e=>eligible(e)&&!!e.major===major).sort((a,b)=>Number(watch.has(b.symbol))-Number(watch.has(a.symbol)));
    if(!rows.length)continue;
    const title=(major?'MAJOR SWEEP · NEW PROTECTED LOW':'Significant low reclaims')+' · '+rows.length+' · '+clock(rows[0].at)+' PT';
    const lines=rows.map(e=>(watch.has(e.symbol)?'★ ':'')+e.symbol+' '+(major?
      e.tf+'m $'+e.floor+'–'+e.top:
      e.hits.map(l=>l.label+' '+l.price).join(', ')+' → '+e.low)+' · '+Math.floor(e.quality.shares/1000)+'k shares / 15m');
    if(major){
      let chunk='';
      for(const line of lines){
        if(chunk.length+line.length>960){out.push({title,message:chunk});chunk=''}
        chunk+=line+'\n';
      }
      if(chunk)out.push({title,message:chunk});
      continue;
    }
    let message='',count=0;
    for(const line of lines){
      if(message.length+line.length>940)break;
      message+=line+'\n';count++;
    }
    if(count<lines.length)message+='+'+(lines.length-count)+' more in server log';
    out.push({title,message});
  }
  return out;
}
export function ledger(db){
  db.exec('CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, at INTEGER, detail TEXT); CREATE TABLE IF NOT EXISTS queue(id INTEGER PRIMARY KEY, at INTEGER, title TEXT, message TEXT)');
  // Drop legacy unfiltered messages once, while keeping the event history.
  db.exec('CREATE TABLE IF NOT EXISTS phone_wicks(symbol TEXT, wick INTEGER, PRIMARY KEY(symbol,wick))');
  if(db.prepare('PRAGMA user_version').get().user_version===0)
    db.exec('BEGIN; DELETE FROM queue; PRAGMA user_version=1; COMMIT');
  return {
    record(events,watch,end){
      db.exec('BEGIN');
      try{
        const insert=db.prepare('INSERT OR IGNORE INTO events VALUES(?,?,?)');
        const fresh=events.filter(e=>insert.run(JSON.stringify([e.symbol,e.at,e.tf??0,e.wickAt,e.significant??false]),e.at,JSON.stringify(e)).changes);
        const claim=db.prepare('INSERT OR IGNORE INTO phone_wicks VALUES(?,?)');
        const selected=fresh.filter(eligible)
          .sort((a,b)=>Number(!!b.major)-Number(!!a.major)||b.tf-a.tf)
          .filter(e=>claim.run(e.symbol,e.wickAt).changes);
        db.prepare('DELETE FROM phone_wicks WHERE wick<?').run(end-86400);
        for(const m of messages(selected,watch))db.prepare('INSERT INTO queue(at,title,message) VALUES(?,?,?)').run(end,m.title,m.message);
        db.prepare('DELETE FROM events WHERE at<?').run(end-7*86400);
        db.exec('COMMIT');
        return selected.length;
      }catch(e){db.exec('ROLLBACK');throw e}
    },
    async flush(end,send=phone){
      db.prepare('DELETE FROM queue WHERE at<?').run(end-180);
      for(const m of db.prepare('SELECT * FROM queue ORDER BY id').all()){
        await send(m.title,m.message);
        db.prepare('DELETE FROM queue WHERE id=?').run(m.id);
        log('Pushover accepted',m.title);
      }
    }
  };
}
export async function main(path='/var/lib/adaline-sweeps/sweeps.sqlite',once=false){
  if(process.argv.includes('--history')){
    const db=new DatabaseSync('/var/lib/adaline-sweeps/sweeps.sqlite',{readOnly:true});
    const symbol=process.argv[3]?.toUpperCase()||'';
    for(const row of db.prepare("SELECT detail FROM events WHERE ?='' OR json_extract(detail,'$.symbol')=? ORDER BY at DESC LIMIT 500").iterate(symbol,symbol))console.log(row.detail);
    return;
  }
  const first=await universe();
  log('Watchlist union',first.watch.size,'Total US equities plus watchlists',first.symbols.length);
  if(process.argv.includes('--test-phone')){
    const end=now();
    const probe=first.symbols.slice(0,3);
    await bars(probe,'1Min',end-3600,end);
    await bars(probe,'1Hour',end-86400,end);
    await bars(probe,'15Min',end-86400,end);
    await phone('TEST · MAJOR SWEEP','Phone routing test only. No market signal. Watchlist union '+first.watch.size+', total '+first.symbols.length+'. 1m / 5m / 15m.');
    log('Pushover accepted TEST');return;
  }
  const db=new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; CREATE TABLE IF NOT EXISTS books(symbol TEXT PRIMARY KEY, at INTEGER, state TEXT); CREATE TABLE IF NOT EXISTS hours(symbol TEXT PRIMARY KEY, at INTEGER, data BLOB)');
  const queue=ledger(db);
  db.exec('CREATE INDEX IF NOT EXISTS event_time ON events(at)');
  const state=new Map();
  const save=db.prepare('INSERT OR REPLACE INTO books VALUES(?,?,?)');
  const saveHours=db.prepare('INSERT OR REPLACE INTO hours VALUES(?,?,?)');
  const hours=db.prepare('SELECT * FROM hours WHERE symbol=?');
  for(const row of db.prepare('SELECT * FROM books WHERE at>=?').iterate(now()-3600)){
    const saved=JSON.parse(row.state);
    if(saved.frames.every(f=>f.wicks))state.set(row.symbol,saved);
  }
  let roster=first;
  const failed=new Map();
  let reported=false;
  async function warm(){
    while(true){
      const end=now(),hour=Math.floor(end/3600)*3600;
      const need=s=>!state.has(s)&&!(failed.get(s)>end);
      const priority=roster.symbols.filter(s=>state.has(s)&&state.get(s).hour<hour&&!(failed.get(s)>end));
      const cold=priority.length&&![...roster.watch].some(need)?[]:roster.symbols.filter(need).slice(0,12);
      if(cold.some(s=>failed.has(s)))cold.splice(1);
      const group=cold.length?cold:priority.slice(0,40);
      if(!group.length){if(once)return;await sleep(3000);continue}
      try{
        const start=cold.length?hour-60*86400:Math.min(...group.map(x=>state.get(x).hour));
        const h=await bars(group,'1Hour',start,hour);
        const q=cold.length?await bars(group,'15Min',end-21*86400,end):null;
        const m=cold.length?await bars(group,'1Min',end-5*86400,end):null;
        for(const symbol of group){
          const old=cold.length?[]:JSON.parse(inflateRawSync(hours.get(symbol).data).toString());
          const history=[...new Map([...old,...h.get(symbol)].filter(b=>b.time>=hour-60*86400).map(b=>[b.time,b])).values()];
          const s=cold.length?seed(m.get(symbol),q.get(symbol),history,end):state.get(symbol);
          if(!cold.length)mergeRefs(s,references(history,hour));
          s.hour=hour;
          saveHours.run(symbol,hour,deflateRawSync(JSON.stringify(history),{level:1}));
          save.run(symbol,s.next,JSON.stringify(s));
          state.set(symbol,s);
          if(!reported||state.size%500===0&&cold.length){
            log('History loaded',state.size,'of',roster.symbols.length);
            reported=true;
          }
          await sleep(1);
        }
      }catch(e){
        if(once)throw e;
        log('History error',group[0],group.length,e.message);
        for(const symbol of group)failed.set(symbol,end+300);
        await sleep(1000);
      }
    }
  }
  if(once){await warm();return state.size}
  void warm().catch(e=>{log('History stopped',e.message);process.exit(1)});
  let last=0;
  while(true){
    await sleep(500);
    const end=now();
    if(last===end)continue;
    last=end;
    try{
      roster=await universe();
      const events=[];
      const ready=roster.symbols.filter(x=>state.has(x)&&state.get(x).next<end);
      let scanned=0,errors=0;
      const groups=[];
      for(let i=0;i<ready.length;i+=180)groups.push(ready.slice(i,i+180));
      async function run(){
        while(groups.length){
          const group=groups.shift();
          try{
            const start=Math.min(...group.map(s=>state.get(s).next));
            const data=await bars(group,'1Min',start,end);
            db.exec('BEGIN');
            try{
              for(const symbol of group){
                const s=state.get(symbol),rows=data.get(symbol);
                for(const e of ingest(s,rows,end))events.push({...e,symbol});
                if(end%900===0||events.at(-1)?.symbol===symbol)save.run(symbol,end,JSON.stringify(s));
                scanned++;
              }
            }finally{db.exec('COMMIT')}
          }catch(e){
            if(group.length>1&&/^HTTP (400|414|422)/.test(e.message)){
              groups.push(group.splice(0,Math.floor(group.length/2)),group);
            }else{errors+=group.length;log('Scan error',group[0],e.message)}
          }
        }
      }
      await Promise.all([run(),run(),run()]);
      log('1/5/15m',clock(end),'watch',roster.watch.size,'covered',scanned,'of',roster.symbols.length,'errors',errors,'events',events.length);
      const selected=queue.record(events,roster.watch,end);
      if(events.length)log('Qualified sweep alerts',selected,'of',events.length);
      await queue.flush(now());
    }catch(e){log('Alert cycle failed',e.message)}
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(e=>{console.error(e.message);process.exitCode=1});
