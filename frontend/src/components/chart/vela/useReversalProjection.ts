import {useEffect,useState} from "react";
import {fetchReversalTradeFlow} from "../../../services/api";
import type {VelaFeed} from "./VelaFeed";
import {reversalSession,reversalRange,type FlowMinute,type ReversalFlow} from "./ReversalProjectionStudy";
// One request at a time, only while the study is on. Historical data loads in bounded chunks.
export function useReversalProjection(feed:VelaFeed,symbol:string,timeframe:string,enabled:boolean){
 const [status,setStatus]=useState("");
 useEffect(()=>{
  if(!enabled||!["1m","1min"].includes(timeframe.toLowerCase())){setStatus(enabled?"1m only":"");return;}
  let dead=false,busy=false,first=0,loaded=0,minutes:FlowMinute[]=[];let retryAt=0,lastCheck=0;const ctl=new AbortController();
  const publish=(state:ReversalFlow["state"])=>{if(!dead)feed.updateContext(symbol,timeframe,{reversalFlow:{start:first,end:loaded,minutes:minutes.slice(),state}});};
  const work=async()=>{
   if(dead||busy||Date.now()<retryAt||Date.now()-lastCheck<5000)return;lastCheck=Date.now();const raw=feed.snapshot(symbol,timeframe);if(raw.length<3)return;
   const bars=reversalSession(raw.slice(0,-1).map(x=>({...x,time:x.time/1000})));const range=reversalRange(bars);
   if(!range){setStatus("No displacement");return;}
   // Wait 10s after a minute closes to reduce incomplete SIP prints; never request future data.
   const end=Math.min(range.end,Math.floor((Date.now()/1000-10)/60)*60);if(end<=range.start)return;
   if(first!==range.start){first=range.start;loaded=first;minutes=[];publish("loading");}
   if(loaded>=end){setStatus("SIP tick-rule · 15m projection");return;}
   busy=true;setStatus("Loading SIP trade flow…");
   try{
    // Chunking protects the chart API from a single huge all-day trade request.
    while(!dead&&loaded<end){const stop=Math.min(loaded+1800,end);const r=await fetchReversalTradeFlow(symbol,loaded,stop,ctl.signal);if(dead)return;if(r.start!==loaded||r.end!==stop||!Array.isArray(r.minutes))throw Error("Incomplete trade flow");minutes.push(...r.minutes);loaded=stop;}
    if(!dead){publish("ready");setStatus("SIP tick-rule · 15m projection");}
   }catch{if(!dead){publish("unavailable");setStatus("SIP unavailable · partial history only");retryAt=Date.now()+60000;}}
   finally{busy=false;}
  };
  const off=feed.subscribe(symbol,timeframe,kind=>{if(kind!=="context")void work();});const timer=window.setInterval(()=>void work(),15000);void work();
  return()=>{dead=true;ctl.abort();off();window.clearInterval(timer);};
 },[feed,symbol,timeframe,enabled]);
 return status;
}
