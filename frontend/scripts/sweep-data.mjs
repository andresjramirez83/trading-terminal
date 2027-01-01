import {setTimeout as sleep} from 'node:timers/promises';
const env=process.env;
const mode=env.APCA_API_KEY_ID_LIVE&&env.APCA_API_SECRET_KEY_LIVE?'LIVE':'PAPER';
const headers={'APCA-API-KEY-ID':env['APCA_API_KEY_ID_'+mode],'APCA-API-SECRET-KEY':env['APCA_API_SECRET_KEY_'+mode]};
const feed=env.ALPACA_STOCK_FEED||'sip',night=env.ALPACA_OVERNIGHT_FEED||'boats';
const extended=!/^(0|false|off|no)$/i.test(env.ALPACA_EXTENDED_INCLUDE_OVERNIGHT||'true');
const eastern=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'numeric',hourCycle:'h23'});
const local=path=>json('http://127.0.0.1:8000'+path);
async function json(url,opts={}){
  const res=await fetch(url,{...opts,signal:AbortSignal.timeout(15000)});
  if(!res.ok)throw Error('HTTP '+res.status+' '+new URL(url).pathname);
  return res.json();
}
export function list(manual,custom,selected,scanner,assets){
  const watch=new Set([...manual.symbols,...custom.watchlists.flatMap(x=>x.symbols),...selected.selected_symbols,
    ...Object.values(scanner.all_data??{}).flatMap(x=>(x?.rows??[]).map(row=>row.symbol))].filter(Boolean).map(x=>x.trim().toUpperCase()));
  return {watch,symbols:[...new Set([...watch,...assets.map(a=>a.symbol)])]};
}
let assets=[],updated=0;
export async function universe(){
  if(!headers['APCA-API-SECRET-KEY']||!headers['APCA-API-KEY-ID'])throw Error('Missing Alpaca credentials');
  const [manual,custom,status,scanner]=await Promise.all(['/app-state/alpaca/manual-watchlist','/app-state/alpaca/user-watchlists','/backend-alerts/status','/scanner/cache'].map(local));
  if(!status.config?.notify_phone)throw Error('Backend phone notifications disabled');
  if(!env.PUSHOVER_APP_TOKEN||!env.PUSHOVER_USER_KEY)throw Error('Missing Pushover configuration');
  if(Date.now()-updated>21600000){
    const data=await json('https://'+(mode==='LIVE'?'api':'paper-api')+'.alpaca.markets/v2/assets?status=active&asset_class=us_equity',{headers});
    if(!Array.isArray(data)||!data.length)throw Error('Empty assets');
    assets=data;updated=Date.now();
  }
  return list(manual,custom,status,scanner,assets);
}
export async function phone(title,message,send=json){
  const body=new URLSearchParams({token:env.PUSHOVER_APP_TOKEN,user:env.PUSHOVER_USER_KEY,title,message,
    priority:title.includes('MAJOR')?'1':'0'});
  const result=await send('https://api.pushover.net/1/messages.json',{method:'POST',body});
  if(result.status!==1)throw Error('Push not accepted');
}
export async function bars(symbols,tf,start,end,request=json){
  const result=new Map(symbols.map(s=>[s,new Map()]));
  const feeds=new Set();
  for(let t=start;t<end;t+=3600){
    const h=Number(eastern.format(t*1000));
    feeds.add(extended&&(h>=20||h<4)?night:feed);
  }
  if(extended&&Math.floor(start/3600)!==Math.floor((end-1)/3600)){feeds.add(feed);feeds.add(night)}
  for(const f of feeds){
    const q=new URLSearchParams({symbols:symbols.join(','),timeframe:tf,start:new Date(start*1000).toISOString(),
      end:new Date(end*1000-1).toISOString(),limit:'10000',sort:'asc',adjustment:'all',feed:f});
    for(;;){
      let page;
      for(let attempt=0;;attempt++){
        try{page=await request('https://data.alpaca.markets/v2/stocks/bars?'+q,{headers});break}
        catch(e){
          if(attempt>=2||!/^HTTP (429|5)/.test(e.message))throw e;
          await sleep(1500*2**attempt);
        }
      }
      if(!page.bars)throw Error('Missing bars');
      for(const [symbol,rows] of Object.entries(page.bars)){
        for(const r of rows){
          const time=Date.parse(r.t)/1000;
          if(time>=start&&time<end&&r.v>0&&r.l>0&&r.h>=r.l)
            result.get(symbol)?.set(time,{time,low:r.l,high:r.h,open:r.o,close:r.c,volume:r.v,vwap:r.vw});
        }
      }
      if(!page.next_page_token)break;
      q.set('page_token',page.next_page_token);
    }
  }
  return new Map([...result].map(([s,m])=>[s,[...m.values()].sort((a,b)=>a.time-b.time)]));
}
