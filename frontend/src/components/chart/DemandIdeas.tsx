import {useEffect,useState,type ReactElement} from "react";
import {API_BASE} from "../../services/api";
import type {NamedStory} from "./vela/DemandStory";

const price=(n:number)=>"$"+Number(n.toFixed(4));
const clock=(time:number)=>new Date(time).toLocaleString("en-US",{timeZone:"America/Los_Angeles",month:"short",day:"numeric",hour:"numeric",minute:"2-digit"})+" PT";
const card={marginBottom:10,padding:12,background:"#101d25",color:"#dce6ef",border:"1px solid #304956",borderRadius:9,fontSize:12,lineHeight:1.55};

function ZoneReadout({idea}:{idea:NamedStory}){
  const {supply,internalDemand,demandReaction:d,equalLow}=idea;
  const last=supply?.reaction.latest;
  if(!supply&&!internalDemand&&!d&&equalLow==null)return null;
  return <div style={{borderLeft:"2px solid #45637b",paddingLeft:8,marginBlock:8}}>
    {idea.induction&&!idea.trap&&<div>{idea.tf} Buyers induced · {clock(idea.induction.time)}
      <div>Watching for a close below {price(idea.induction.level)}</div></div>}
    {[idea.trap,idea.lowerTrap].map(t=>t&&<div key={t.tf}>
      {t.inducedAt!=null&&<div>{t.tf} Buyers induced · {clock(t.inducedAt)}</div>}
      <div>{t.tf} {t.structure} ↓ · {t.level==null?"Historical break":"Buyer trap"} · {clock(t.time)}</div>
      {t.level!=null&&<small>Close {price(t.close)} below {price(t.level)} · Low {price(t.low)}</small>}
    </div>)}
    {d&&<div>Demand visits · {d.visits}{d.latest?" · "+d.latest.signal:""}
      {d.priorPeak!=null&&d.peak!=null&&<div>Reaction highs · {price(d.priorPeak)} → {price(d.peak)}</div>}</div>}
    {equalLow!=null&&<div style={{color:"#ffda77"}}>Equal lows · {price(equalLow)}</div>}
    {internalDemand&&<div style={{color:"#75dca7"}}>{internalDemand.internal?"Internal":"Reversal"} demand · {price(internalDemand.bottom)}–{price(internalDemand.top)}</div>}
    {supply&&<div style={{color:"#ffa8a8"}}>{supply.internal?"Internal supply":"Supply"} · {price(supply.bottom)}–{price(supply.top)}
      <div>{supply.reversal?"Higher red wick":"Last green candle"} · {supply.reaction.visits} visits</div>
      {last&&<div>Last test · {last.signal} · {Math.round(last.wick*100)}% upper wick · {Math.round(last.body*100)}% body</div>}
    </div>}
  </div>;
}

type QueueRow={symbol:string;tier:number;band:string;scanners:string[];burst:number};
type Observation={at:number;text:string};

function ScannerQueue({rows,open}:{rows:QueueRow[];open:(symbol:string,tf:string)=>void}){
  const [selected,select]=useState("");
  const [history,setHistory]=useState<Observation[]>([]);
  const [failed,setFailed]=useState(false);
  const [all,expand]=useState(false);
  useEffect(()=>{
    if(!selected)return;
    const controller=new AbortController();
    let timer=0;
    async function load(){
      try{
        const r=await fetch(API_BASE+"/demand-ideas/story?symbol="+encodeURIComponent(selected),
          {signal:controller.signal,cache:"no-store"});
        if(!r.ok)throw Error();
        const events=await r.json();
        if(!Array.isArray(events))throw Error();
        if(!controller.signal.aborted){setHistory(events);setFailed(false);}
      }catch{if(!controller.signal.aborted)setFailed(true);}
      finally{if(!controller.signal.aborted)timer=window.setTimeout(load,15000);}
    }
    void load();
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[selected]);
  if(!rows.length&&!selected)return null;
  return <div style={{marginBlock:9}}>
    <b>Scanner activity · {rows.length}</b>
    <div style={{maxHeight:210,overflowY:"auto"}}>
      {(all?rows:rows.slice(0,5)).map(r=><button type="button" key={r.symbol}
        aria-expanded={selected===r.symbol}
        onClick={()=>{setHistory([]);setFailed(false);select(selected===r.symbol?"":r.symbol);}}
        style={{display:"block",width:"100%",background:selected===r.symbol?"#203949":"transparent",
          border:0,borderTop:"1px solid #304956",textAlign:"left",color:"#deebf6",padding:"6px 2px",cursor:"pointer"}}>
        <b style={{color:r.tier<=2?"#67e9c3":"#adc7dc"}}>{r.tier===6?"…":"P"+r.tier} · {r.symbol}</b>
        {" · "+r.band+" · "+r.scanners.length+" scanners"}{r.burst>1&&" · "+r.burst+" in 5m"}
        <div style={{fontSize:11,color:"#adc7dc"}}>{r.scanners.map(s=>s.replace(/_/g," ")).join(" + ")||"Watchlist"}</div>
      </button>)}
    </div>
    {rows.length>5&&<button type="button" onClick={()=>expand(!all)}>{all?"Show top five":"Show all"}</button>}
    {selected&&<div style={{padding:8,background:"#0b161e"}}>
      <b>{selected} · Observed events</b>{" "}
      <button type="button" onClick={()=>open(selected,"5m")}>Open 5m</button>
      <div style={{maxHeight:230,overflowY:"auto"}}>
        {failed?"History unavailable":!history.length?"No observations loaded":history.slice().reverse().map((e,i)=>
          <div key={i} style={{paddingBlock:3}}><small style={{color:"#8fb4cc"}}>{clock(e.at)}</small> {e.text}</div>)}
      </div>
    </div>}
  </div>;
}

type Participation={at:number;text:string};
type DailyPlan={
  day:string;side:"Long"|"Short";entry:number;swing:number;extreme:number;
  swingDay:string;known:string;zoneDay?:string;priorDay:string;observed:number;
  targets:{id:number;price:number;label:string;strict?:boolean}[];
  stops:{price:number;label:string;risk:number;ratios:number[]}[];
  state?:string;checked?:number;confirmed?:number;other?:DailyPlan[];
  volume?:Participation;tape?:Participation;current50?:number;
  squeeze?:{top:number;bottom:number;origin:string;reference:number;ready:string;retest:string;
    entered?:number;crossed?:number;expired?:number;reaction?:string}[];
  marks?:{tap?:number;sweep?:number;rejection?:number}[];
};

function stage(p:DailyPlan){
  if(p.state==="Completed"&&p.squeeze?.some(z=>!z.crossed&&!z.expired))return "Completed · Squeeze watch";
  if(p.state==="Completed"||p.state==="Invalidated"||p.state?.includes("breached"))return p.state;
  return p.confirmed?"Confirmed":p.checked?"Watching":"Detected";
}

function DailyReview({plan:p}:{plan:DailyPlan}):ReactElement{
  const long=p.side==="Long", invalid=p.state==="Invalidated";
  return <div style={{borderLeft:"3px solid "+(invalid?"#aaa":long?"#59e2bf":"#ffab91"),paddingLeft:9,marginBlock:8}}>
    <strong>1D · {p.side} reversal · {stage(p)}</strong>
    <div>{p.day} · Swept {p.swingDay} {long?"low":"high"} {price(p.swing)} to {price(p.extreme)} and closed back {long?"above":"below"} at {price(p.entry)}.</div>
    <div>{invalid?"Sweep extreme broken. Original plan invalid.":p.state==="Completed"?"All mapped targets reached.":
      `Watch for a hold ${long?"above":"below"} ${price(p.entry)}. Losing ${price(p.swing)} weakens the idea. A move ${long?"below":"above"} ${price(p.extreme)} invalidates it.`}</div>
    <div>{long?"Support":"Resistance"} · {[p.entry,p.swing,p.extreme].map(price).join(" / ")}</div>
    {p.confirmed&&<div>5m close beyond T2 with body held · {clock(p.confirmed)}</div>}
    {p.zoneDay&&<small>Zone from {p.zoneDay}</small>}
    {p.targets.map((t,i)=>{
      const m=p.marks?.[i];
      return <div key={t.id}>T{t.id} · {t.label} {t.strict?(long?"> ":"< "):""}{price(t.price)}
        {t.id===4&&" · "+p.priorDay}
        {m?.sweep?" · Swept":m?.tap?t.strict?" · Tapped only":" · Tapped":""}
        {m?.rejection?" · Rejected":""}
      </div>;
    })}
    {p.squeeze?.map(z=><div key={z.origin} style={{marginBlock:7,borderLeft:"2px solid #fbbf24",paddingLeft:7}}>
      <strong>{z.expired?"Watch expired":z.crossed?"High swept":"Potential short squeeze"} · {price(z.bottom)}–{price(z.top)}</strong>
      <div>{z.origin} swept {price(z.reference)}. Retest rejected {z.retest}. Bearish structure confirmed by {z.ready}.</div>
      {z.crossed?<div>{clock(z.crossed)} · {z.reaction} {price(z.top)} on 5m.</div>:!z.expired&&
        <div>{z.entered?"Zone reached. ":""}Watch for a break above {price(z.top)} with rising volume and a close above. A close back below warns of rejection.</div>}
      <small>Possible stop orders above the high. Short covering unverified.</small>
    </div>)}
    {p.current50!=null&&<small>Latest closed 50 SMA {price(p.current50)} · original levels frozen</small>}
    {!p.targets.some(t=>t.id===1)&&<div>No confirmed opposing zone ahead.</div>}
    <div>{p.volume?p.volume.text+" · "+clock(p.volume.at):"No recorded volume expansion"}</div>
    <div>{p.tape?"Tape · "+p.tape.text+" · "+clock(p.tape.at):"No verified tape warning"}</div>
    <details><summary>Risk examples at {price(p.entry)} close</summary>
      <small>Buffered stops · risk per share · reward in R by target</small>
      {p.stops.map(s=><div key={s.label}>{s.label} {price(s.price)} · {price(s.risk)} risk
        <div>{s.ratios.map((v,i)=>"T"+p.targets[i].id+" "+v+"R").join(" · ")}</div></div>)}
      <small>Reference only. Recalculate at actual entry. A stop can trigger before invalidation.</small>
    </details>
    <small>Recorded {clock(p.observed)}{p.checked?" · Range checked "+clock(p.checked):" · No next-session range yet"}</small>
    {p.other?.map(q=><details key={q.day}><summary>{q.day} · {q.side} · {stage(q)}</summary><DailyReview plan={q}/></details>)}
  </div>;
}

export function IdeaList({open}:{open:(symbol:string,tf:string)=>void}){
  const [data,setData]=useState<{daily?:{day?:string;scanning?:boolean;scanned?:number;count:number;rows:(DailyPlan&{symbol:string})[]};ready:string[];queue?:QueueRow[];ideas:NamedStory[];radar?:{symbol:string;reasons:string[];asOf:number}[]}>();
  const [error,setError]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    let timer=0;
    async function refresh(){
      try{
        const r=await fetch(API_BASE+"/demand-ideas",{cache:"no-store",signal:controller.signal});
        if(!r.ok)throw Error();
        const payload=await r.json();
        if(!Array.isArray(payload.ideas)||!Array.isArray(payload.ready))throw Error();
        setData(payload);setError(false);
      }catch{if(!controller.signal.aborted)setError(true);}
      finally{if(!controller.signal.aborted)timer=window.setTimeout(refresh,15000);}
    }
    void refresh();
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[]);
  return <section style={card}>
    <strong>AI Trade Ideas</strong>
    <div style={{color:"#a6bccc"}}>{error?"Scanner unavailable":!data?"Checking scanner…":!data.ready.length?"Waiting for a fresh scan":data.ready.join(" · ")}</div>
    {!error&&data?.daily?.scanning&&<div>Daily scan in progress · {data.daily.scanned} processed</div>}
    {!error&&data?.daily?.day&&<div style={{marginBlock:9}}>
      <b>Priority · Daily reversals · {data.daily.day}</b>
      <div>{data.daily.rows.length} of {data.daily.count} active · before CSMA filtering</div>
      {data.daily.rows.map(p=><button key={p.symbol} type="button" onClick={()=>open(p.symbol,"1d")}
        style={{display:"block",background:"transparent",border:0,color:p.side==="Long"?"#59e2bf":"#ffab91",cursor:"pointer",padding:"4px 0"}}>
        {p.symbol} · {p.side} · {price(p.entry)} · {stage(p)}{p.state!=="Completed"&&p.squeeze?.some(z=>!z.crossed&&!z.expired)?" · Squeeze watch":""}
      </button>)}
    </div>}
    {!error&&data&&<ScannerQueue rows={data.queue??[]} open={open}/>}
    {!error && data && data.ready.length>0 && !data.ideas.length && <div>No recent intraday setups.</div>}
    {!error && data?.ideas.map(i=><button type="button" key={i.symbol} onClick={()=>open(i.symbol,i.tf)}
      style={{display:"block",width:"100%",textAlign:"left",padding:"8px 0",border:0,borderTop:"1px solid #304956",background:"transparent",color:"#e2edf5",cursor:"pointer"}}>
      <b>{i.symbol} · {i.tf}</b> <span style={{color:"#59e2bf"}}>{i.stage}</span>
      <div>{price((i.continuation??i).bottom)}–{price((i.continuation??i).top)} · {i.continuation?"Reclaimed":i.second?"Second base":"Demand"}</div>
      {i.headline&&<div>{i.headline}</div>}
      {i.tape&&<small>{i.tape} · </small>}
      <small>{clock(i.asOf)} · Open chart →</small>
    </button>)}
    {!error&&!!data?.radar?.length&&<details><summary>Radar · awaiting demand</summary>
      {data.radar.map(r=><button type="button" key={r.symbol} onClick={()=>open(r.symbol,"5m")}
        style={{display:"block",textAlign:"left",padding:7,color:"#bbd6e9",background:"transparent",border:0,cursor:"pointer"}}>
        <b>{r.symbol}</b> · {clock(r.asOf)}<br/>{r.reasons.join(" · ")}
      </button>)}
    </details>}
  </section>;
}

type Assessment={
  daily?:DailyPlan;
  symbol:string;status:string;scanners:string[];band:string;frames:string[];since?:number;
  best?:{tf:string;at:number;stage:string;guide:string;bottom?:number;top?:number};
};

function ScannerAssessment({symbol}:{symbol:string}){
  const [data,setData]=useState<Assessment|null>(null);
  const [error,setError]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    let timer=0;
    async function refresh(){
      try{
        const response=await fetch(API_BASE+"/demand-ideas/assessment?symbol="+encodeURIComponent(symbol),
          {signal:controller.signal,cache:"no-store"});
        if(!response.ok)throw Error();
        const row=await response.json();
        if(!controller.signal.aborted){setData(row);setError(false);}
      }catch{if(!controller.signal.aborted)setError(true);}
      finally{if(!controller.signal.aborted)timer=window.setTimeout(refresh,10000);}
    }
    void refresh();
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[symbol]);
  if(error)return <small>Scanner assessment unavailable</small>;
  if(!data||data.symbol!==symbol.trim().toUpperCase())return null;
  const b=data.best;
  return <div style={{padding:9,marginBlock:8,background:"#0b161e",borderLeft:"2px solid #59e2bf"}}>
    <strong>{data.symbol} · {data.status}</strong>
    {data.daily&&<DailyReview plan={data.daily}/>}
    <div>50/200 · {data.band} {data.since&&" · Started "+clock(data.since)}</div>
    <div style={{color:"#adc7dc"}}>{data.scanners.map(s=>s.replace(/_/g," ")).join(" + ")}</div>
    {!!data.frames.length&&<div>Reviewed · {data.frames.join(" · ")}</div>}
    {b&&<><div>{b.tf} · {b.stage} · {clock(b.at)}</div>
      {b.bottom!=null&&b.top!=null&&<div>Demand {price(b.bottom)}–{price(b.top)}</div>}
      <div>{b.guide}</div></>}
  </div>;
}

export function StoryCard({symbol,idea,show,toggle,replay}:{symbol?:string;idea?:NamedStory;show:boolean;toggle:()=>void;replay:boolean}){
  const [saved,setSaved]=useState<NamedStory>();
  const sym=idea?.symbol,tf=idea?.tf,at=idea?.asOf;
  useEffect(()=>{
    if(!sym||replay)return;
    const c=new AbortController();
    const refresh=()=>fetch(API_BASE+"/demand-ideas/history?symbol="+encodeURIComponent(sym),{signal:c.signal,cache:"no-store"})
      .then(r=>r.json()).then((rows:NamedStory[])=>setSaved(rows.find(x=>x.tf===tf&&x.asOf===at))).catch(()=>{});
    void refresh();
    const retry=window.setTimeout(refresh,25000);
    return ()=>{c.abort();window.clearTimeout(retry);};
  },[sym,tf,at,replay]);
  const context=!replay&&saved&&saved.symbol===sym&&saved.tf===tf&&saved.asOf===at&&saved.origin===idea?.origin?saved:undefined;
  return <section style={card}>
    <label style={{display:"flex",justifyContent:"space-between"}}><strong>Adaline · Trade idea{replay?" · Replay":""}</strong>
      <span><input type="checkbox" checked={show} onChange={toggle}/> Mark chart</span></label>
    {!replay&&symbol&&<ScannerAssessment key={symbol} symbol={symbol}/>}
    {!idea?<div>No separate demand setup on this timeframe.</div>:<>
      <div style={{color:"#a6bccc"}}>{idea.symbol} · {idea.tf} · {clock(idea.asOf)}</div>
      <div style={{fontSize:15,color:"#59e2bf",marginTop:7}}>{idea.stage} · {price(idea.price)}</div>
      {context?.headline&&<p>Recent news · {context.headline}</p>}
      {context?.csma&&<div>{context.csma}</div>}
      <div>{context?.tape?"Last five minutes · "+context.tape:"No verified tape warning available"}</div>
      <b>{price(idea.bottom)}–{price(idea.top)}</b>
      <p>{idea.second?"Earlier demand held on a retest. A new high confirmed the next base.":"A higher wick confirmed the last red candle as demand."}
      {idea.buyerTrap&&!idea.trap?" "+idea.tf+" downside break after bullish BOS.":""}
      {idea.defended?" A retest of the protected high closed below the zone.":""}</p>
      <ZoneReadout idea={idea}/>
      {idea.bodyBattle && <div style={{color:"#38bdf8"}}>
        Body battle {price(idea.bodyBattle.low)} to {price(idea.bodyBattle.high)}
        <div>{idea.bodyBattle.hit?"Retested. Watch whether support holds.":"Potential pullback target. Watch for a retest."}</div>
        {idea.bodyBattle.reboundHigh!=null && <div>High after test {price(idea.bodyBattle.reboundHigh)}</div>}
      </div>}
      {idea.battle && <div style={{color:"#38bdf8"}}>
        Battle level {price(idea.battle.price)} / {idea.battle.state}
        <div>Earlier resistance {price(idea.battle.resistance)} / support {price(idea.battle.support)}</div>
        {idea.battle.near && !idea.battle.hit && <div>Near the line without touching it</div>}
        {idea.battle.peak!=null && <div>Subsequent high {price(idea.battle.peak)}</div>}
        <div>{idea.battle.lost?"Support gave way. Check the demand floor.":idea.battle.near?
          "Watch whether the bounce clears the prior high.":"Watch for a possible bounce on a return to this level."}</div>
      </div>}
      {idea.equal.map(p=><div key={p.time}>Equal highs · {price(p.level)} {p.inside?"inside protected zone":""} · {p.swept?"swept":"open"}</div>)}
      {idea.continuation&&<p>Secondary watch · {price(idea.continuation.bottom)}–{price(idea.continuation.top)}. A close below this band cancels the reclaim.</p>}
      {idea.targets.map((t,i)=><div key={t.origin} style={{color:t.hit?"#a6bccc":"#ffda77"}}>
        T{i+1} · {price(t.low)}–{price(t.high)} · {t.hit?"Swept":"Overhead"}
      </div>)}
      {!idea.targets.length && <div>No confirmed overhead target yet.</div>}
      <p style={{marginBottom:4}}><b>Watch next</b> · {idea.guide}</p>
      <div style={{color:"#ffaaa7"}}>Demand fails on a {idea.tf} close below {price(idea.bottom)}.</div>
      <small>Closed candles · Levels for review only</small>
    </>}
  </section>;
}

export function IdeaReview({symbol,trades}:{symbol:string;trades:readonly {symbol:string;entryTimestamp?:string;entry:number}[]}){
  const [rows,setRows]=useState<NamedStory[]>();
  const [error,setError]=useState(false);
  useEffect(()=>{
    const c=new AbortController();
    fetch(API_BASE+"/demand-ideas/history?symbol="+encodeURIComponent(symbol),{signal:c.signal,cache:"no-store"})
      .then(async r=>{if(!r.ok)throw Error();const data=await r.json();if(!Array.isArray(data))throw Error();setRows(data);})
      .catch(()=>{if(!c.signal.aborted)setError(true);});
    return ()=>c.abort();
  },[symbol]);
  const seen=new Set<string>();
  return <details style={card}>
    <summary>Adaline review · {symbol}</summary>
    <p>First recorded observations by setup and stage. Unmatched ideas may include open trades or incomplete journal data.</p>
    {error?"History unavailable":!rows?"Loading…":!rows.length?"No recorded ideas yet.":null}
    {rows&&[...rows].reverse().filter(r=>{
      const key=[r.tf,r.origin,r.stage,r.continuation?.top].join("/");
      if(seen.has(key))return false;
      seen.add(key);return true;
    }).reverse().slice(0,30).map(r=>{
      const at=r.observed??r.asOf;
      const band=r.continuation??r;
      const match=trades.find(t=>t.symbol===symbol&&t.entry>=band.bottom&&t.entry<=band.top&&
        Date.parse(t.entryTimestamp??"")>=at&&Date.parse(t.entryTimestamp??"")<at+3600000);
      return <div key={r.tf+"-"+r.asOf} style={{paddingBlock:8,borderTop:"1px solid #304956"}}>
        <small>{clock(at)} · {r.tf}</small>
        <div><b>{r.stage}</b> · {price(band.bottom)}–{price(band.top)}</div>
        <div>{r.guide}</div>
        <ZoneReadout idea={r}/>
        <div>{match?"Journal entry in range within 1h at "+price(match.entry):"No matching closed trade within 1h"}</div>
        {r.targets.map(t=><small key={t.origin}> {price(t.high)} {t.hit?"swept":"open at observation"} </small>)}
      </div>;
    })}
  </details>;
}
