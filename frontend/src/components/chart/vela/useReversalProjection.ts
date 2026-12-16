import {useEffect,useState} from "react";
import {fetchBars,fetchReversalTradeFlow} from "../../../services/api";
import type {VelaFeed} from "./VelaFeed";
import {reversalSession,reversalRange,type ReversalBar,type FlowMinute,type ReversalFlow} from "./ReversalProjectionStudy";
// Source is always the same extended-session 1m API, not the selected chart interval.
// A small per-symbol cache lets switching intervals reuse completed trade summaries.
type Cached={bars:ReversalBar[];checked:number;first:number;loaded:number;minutes:FlowMinute[]};
const cache=new Map<string,Cached>();
function clean(rows:unknown,cut:number):ReversalBar[]{
 if(!Array.isArray(rows))throw Error("No minute data");
 const map=new Map<number,ReversalBar>();
 for(const r of rows){
  const raw=Number(r?.time),time=raw>1e10?raw/1000:raw;
  const b={time,open:Number(r?.open),high:Number(r?.high),low:Number(r?.low),close:Number(r?.close),volume:Number(r?.volume)};
  if(time%60===0&&time+60<=cut&&Object.values(b).every(Number.isFinite)&&b.volume>0&&b.low>0&&b.high>=b.low)map.set(time,b);
 }
 return reversalSession([...map.values()]);
}
export function useReversalProjection(feed:VelaFeed,symbol:string,timeframe:string,enabled:boolean){
 const [status,setStatus]=useState("");
 useEffect(()=>{
  if(!enabled){setStatus("");return;}
  const key=symbol.trim().toUpperCase();const prior=cache.get(key);
  let dead=false,busy=false,first=prior?.first??0,loaded=prior?.loaded??0,minutes=prior?.minutes.slice()??[];
  let bars=prior?.bars??[],checked=prior?.checked??0,retryAt=0,lastCheck=0;
  const ctl=new AbortController();
  const remember=()=>{cache.delete(key);cache.set(key,{bars,checked,first,loaded,minutes:minutes.slice()});while(cache.size>8){const k=cache.keys().next().value;if(k===undefined)break;cache.delete(k);}};
  const publish=(state:ReversalFlow["state"])=>{if(!dead){remember();feed.updateContext(symbol,timeframe,{reversalBars:bars,reversalFlow:{start:first,end:loaded,minutes:minutes.slice(),state}});}};
  const work=async()=>{
   if(dead||busy||Date.now()<retryAt||Date.now()-lastCheck<5000)return;
   if(!feed.snapshot(symbol,timeframe).length)return;
   lastCheck=Date.now();busy=true;
   try{
    // Wait ten seconds after minute close; never use an unfinished source candle.
    const cut=Math.floor((Date.now()/1000-10)/60)*60;
    if(checked!==cut||!bars.length){
     setStatus("Loading 1m candles…");
     const res=await fetchBars(symbol,"1m",{lookback:"2d",limit:3000,session:"extended",signal:ctl.signal,forceRefresh:true});
     if(dead)return;
     const next=clean(Array.isArray(res)?res:res?.bars,cut);
     if(!next.length)throw Error("No completed 1m candles");
     bars=next;checked=cut;
    }
    const range=reversalRange(bars);
    if(!range){first=0;loaded=0;minutes=[];publish("ready");setStatus("1m source · no displacement");return;}
    const end=Math.min(range.end,cut);
    if(first!==range.start||loaded>end){first=range.start;loaded=first;minutes=[];}
    publish(loaded>=end?"ready":"loading");
    if(loaded>=end){setStatus("1m source · SIP tick-rule");return;}
    setStatus("Loading 1m SIP trade flow…");
    while(!dead&&loaded<end){
     const stop=Math.min(loaded+1800,end);const r=await fetchReversalTradeFlow(symbol,loaded,stop,ctl.signal);
     if(dead)return;if(r.start!==loaded||r.end!==stop||!Array.isArray(r.minutes))throw Error("Incomplete trade flow");
     minutes.push(...r.minutes);loaded=stop;publish(loaded>=end?"ready":"loading");
    }
    if(!dead)setStatus("1m source · SIP tick-rule");
   }catch{if(!dead){publish("unavailable");setStatus("1m/SIP unavailable · partial history only");retryAt=Date.now()+60000;}}
   finally{busy=false;}
  };
  const off=feed.subscribe(symbol,timeframe,kind=>{if(kind!=="context")void work();});
  const timer=window.setInterval(()=>void work(),15000);void work();
  return()=>{dead=true;ctl.abort();off();window.clearInterval(timer);};
 },[feed,symbol,timeframe,enabled]);
 return status;
}
