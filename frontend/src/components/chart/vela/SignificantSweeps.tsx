import { useState } from "react";
import type { VelaBar, VelaStudyContext } from "./VelaFeed";

type Clock = (ms:number) => {day:number; minute:number; early:boolean};
type Mark = {label:string; high:boolean; price:number; opposite?:number; until?:number};
type Level = Mark & {at:number; until:number; slot:string};
export type Sweep = {time:number; high:number; low:number; hits:Mark[]};
const minute=60_000, hour=60*minute;
const frames:Record<string,number>={"1H":60,"4H":240,"1D":1440,"1W":10080};
const validPrice=(x:number)=>Number.isFinite(x)&&x>0;
const past=(b:{high:number;low:number},l:Mark)=>l.high?b.high>l.price:b.low<l.price;

// The feed's reference bars use seconds. Vela and all sweep timestamps use ms.
// Build a timeline of levels that were knowable at each candle's open.
export function prepareSweeps(bars:readonly VelaBar[], tf:number, ctx:VelaStudyContext, clock:Clock):(bar:VelaBar)=>Sweep[] {
  const first=bars[0], last=bars.at(-1);
  if(!first||!last||!(tf>0)) return ()=>[];
  const levels=new Map<string,Level>();
  function add(at:number,slot:string,label:string,high:boolean,price:number,until=Infinity) {
    if(at>last!.time||!Number.isFinite(at)||!validPrice(price)||until<=first!.time) return;
    const side=slot+(high?":H":":L");
    levels.set(side+":"+at,{at,slot:side,label,high,price,until});
  }
  function pair(at:number,name:string,b:{high:number;low:number},until=Infinity) {
    const prefix=name==="1H"||name==="4H"?name+" ":name;
    add(at,name,prefix+"H",true,b.high,until);
    add(at,name,prefix+"L",false,b.low,until);
  }

  // Fill the five-minute gaps between context refreshes from the chart. Never
  // split a coarse candle across a boundary or use a truncated first period.
  type Bucket={end:number; high:number; low:number; until:number};
  const buckets=new Map<string,Bucket>();
  function include(name:string,b:VelaBar,start:number,end:number,until=Infinity) {
    if(start<first!.time||end>last!.time||b.time<start||b.time+tf*minute>end) return;
    const k=name+":"+start;
    const old=buckets.get(k);
    if(old) {old.high=Math.max(old.high,b.high);old.low=Math.min(old.low,b.low);}
    else buckets.set(k,{end,high:b.high,low:b.low,until});
  }
  if(tf<=240) for(const b of bars) {
    if(b.volume<=0) continue;
    const {minute:m,day,early}=clock(b.time);
    const midnight=b.time-m*minute;
    const weekday=(day+4)%7;
    if(tf<=60&&60%tf===0) {
      const start=Math.floor(b.time/hour)*hour;
      include("1H",b,start,start+hour);
    }
    if(weekday===0||weekday===6||m<60||m>=1020) continue;
    const open=midnight+60*minute, end=open+16*hour;
    if(tf<=30&&30%tf===0) {
      const bell=midnight+390*minute, close=midnight+(early?600:780)*minute;
      include("PM",b,open,bell,end);
      include("RTH",b,bell,close,end);
    }
    if(240%tf===0) {
      const start=open+Math.floor((m-60)/240)*4*hour;
      // A 4H bar in a different alignment cannot safely supply US day levels.
      if((m-60)%tf===0) {
        include("4H",b,start,start+4*hour);
        include("PD",b,open,end);
        const monday=open-(weekday-1)*24*hour;
        include("PW",b,monday,monday+112*hour);
      }
    }
  }
  for(const [key,r] of buckets) pair(r.end,key.split(":")[0]!,r,r.until);
  if(tf===1440||tf===10080) {
    for(let i=1;i<bars.length;i++) pair(bars[i]!.time,tf===1440?"PD":"PW",bars[i-1]!);
  }

  // Use the exchange history when present, including levels formed off screen.
  const hourly=ctx.historicalSourceBars?.["1H"]??[];
  for(const name of ["1H","4H"] as const) {
    if(tf>frames[name]!) continue;
    const history=ctx.historicalSourceBars?.[name]??[];
    const duration=frames[name]!*minute;
    for(const b of history) {
      const at=Number(b.time)*1000+duration;
      if(at>=first.time-duration) pair(at,name,b);
    }
  }
  for(const l of ctx.levels??[]) {
    const at=l.availableAt*1000, high=l.side==="buy-side";
    if(!l.side||l.premarketPartial) continue;
    const expires=l.expiresAt===undefined?Infinity:l.expiresAt*1000;
    if((l.source==="previous-day"&&tf<1440)||(l.source==="previous-week"&&tf<10080)) {
      const name=l.source==="previous-day"?"PD":"PW";
      add(at,name,name+(high?"H":"L"),high,l.price,expires);
    } else if(l.source==="session-high-low"&&tf<=30&&/^(PM|RTH) ?[HL]$/.test(l.label)) {
      const name=l.label.startsWith("PM")?"PM":"RTH";
      const stamp=clock(at);
      if(stamp.minute!==(name==="PM"?390:stamp.early?600:780)) continue;
      add(at,name,name+(high?"H":"L"),high,l.price,Math.min(expires,at+(1020-stamp.minute)*minute));
    } else if(l.source==="htf-swing") {
      const frame=l.label.split(" ")[0]!.toUpperCase();
      if(!(frames[frame]!>tf)) continue;
      // Confirmed major/external pivots remain distinct until their first take.
      add(at,frame+":"+l.price,frame+" swing "+(high?"H":"L"),high,l.price,expires);
    }
  }

  // The standard SMC swing is a 50-bar leg change, independent of the
  // five-bar internal structure. The confirmation bar must be finished.
  let rising=false;
  for(let i=50;i+1<bars.length;i++) {
    const pivot=bars[i-50]!;
    let high=true,low=true;
    for(let j=i-49;j<=i&&(high||low);j++) {
      if(bars[j]!.high>=pivot.high) high=false;
      if(bars[j]!.low<=pivot.low) low=false;
    }
    if(!high&&!low) continue;
    const next=!high;
    if(rising===next) continue;
    rising=next;
    const price=high?pivot.high:pivot.low;
    add(bars[i+1]!.time,"swing:"+price,"Swing "+(high?"H":"L"),high,price);
  }

  const timeline=[...levels.values()].sort((a,b)=>a.at-b.at);
  // Pair only levels published together. Keep the opposite edge even
  // after its own first breach. A new range expires the preceding one.
  const latest=new Map<string,Level>();
  for(const level of timeline) {
    if(!/^P[DW][HL]$/.test(level.label)) continue;
    const prior=latest.get(level.slot);
    if(prior) prior.until=Math.min(prior.until,level.at);
    latest.set(level.slot,level);
    const mate=levels.get(level.slot.slice(0,-1)+(level.high?"L":"H")+":"+level.at);
    if(mate) level.opposite=mate.price;
  }
  const active=new Map<string,Level>();
  const result:Sweep[]=[];
  let cursor=0;
  // Retire older levels against available pre-chart hourly data first.
  // Discard unverifiable history instead of calling a retest a first sweep.
  const lead=hourly.filter(b=>(Number(b.time)*1000+hour)<=first.time);
  const covered=lead.length?Number(lead[0]!.time)*1000:first.time;
  function activate(time:number) {
    while(cursor<timeline.length&&timeline[cursor]!.at<=time) {
      const level=timeline[cursor++]!;
      if(level.at>=covered) active.set(level.slot,level);
    }
  }
  // Lead crowded markers with longer periods, then session or swing levels.
  const priority=(m:Mark)=>/^(PW|1W)/.test(m.label)?0:/^(PD|1D)/.test(m.label)?1:
    /^(PM|RTH)/.test(m.label)?2:/swing/i.test(m.label)?3:m.label.startsWith("4H")?4:5;
  function scan(time:number,b:{low:number;high:number},record:boolean,live=false) {
    const hits:Mark[]=[];
    for(const [key,l] of active) {
      if(time>=l.until) {if(!live) active.delete(key);continue;}
      if(!past(b,l)) continue;
      if(!live) active.delete(key);
      // Passing completely over a level in a gap consumes it without a wick.
      if(record&&b.low<=l.price&&b.high>=l.price)
        hits.push({label:l.label,price:l.price,high:l.high,...(l.opposite===undefined?{}:{opposite:l.opposite,until:l.until})});
    }
    return hits.sort((a,b)=>priority(a)-priority(b));
  }
  for(const b of lead) {
    const time=Number(b.time)*1000;
    activate(time);
    scan(time,b,false);
  }
  const displayStart=Math.max(0,bars.length-1000);
  for(let i=0;i<bars.length-1;i++) {
    const b=bars[i]!;
    activate(b.time);
    if(!(b.volume>0)) continue;
    const hits=scan(b.time,b,i>=displayStart);
    if(hits.length) result.push({time:b.time,high:b.high,low:b.low,hits});
  }
  result.reverse();
  activate(last.time);
  // Recheck only the live candle as its wick changes. Never consume the
  // active set until that candle has moved into completed history.
  return b=>{
    const hits=b.volume>0?scan(b.time,b,true,true):[];
    return hits.length?[{time:b.time,high:b.high,low:b.low,hits},...result]:result;
  };
}

const ink=(high:boolean)=>high?"#fda4af":"#6ee7b7";
const priceText=(p:number)=>p.toFixed(4).replace(/(\.\d\d)0+$/,"$1").replace(/(\.\d{3})0$/,"$1");
const when=new Intl.DateTimeFormat("en-US",{timeZone:"America/Los_Angeles",month:"short",day:"numeric",hour:"numeric",minute:"2-digit",hourCycle:"h12"});
const titleFor=(hits:Mark[])=>Array.from(new Set(hits.map(h=>h.label.replace(/ H$/," High").replace(/ L$/," Low")))).join(" · ");

// Always keep the small wick chevron. Drop overlapping captions first at low zoom.
export function sweepShapes(c:any, events:readonly Sweep[]=[]) {
  const out:any[]=[], taken:{x:number;y:number;half:number}[]=[];
  const height=Number(c.height??c.view?.height);
  for(const event of events) {
    const x=c.x(event.time);
    if(!Number.isFinite(x)||x<0||x>c.width) continue;
    for(const high of [true,false]) {
      const hits=event.hits.filter(h=>h.high===high);
      if(!hits.length) continue;
      const color=ink(high), d=high?-1:1, y=c.y(high?event.high:event.low);
      if(!Number.isFinite(y)||y<0||y>height) continue;
      out.push({kind:"path",points:[[x-3,y+9*d],[x,y+5*d],[x+3,y+9*d]],
        stroke:{color,width:1.7},hit:false,front:true});
      const names=Array.from(new Set(hits.map(h=>h.label)));
      const text=hits.length>1?names[0]+" +"+(hits.length-1):names[0]!;
      const half=text.length*3.2+4;
      const cy=y+d*18;
      if(cy<6||cy>height-6||x<half||x>c.width-half||
          taken.some(p=>Math.abs(p.x-x)<p.half+half&&Math.abs(p.y-cy)<14)) continue;
      taken.push({x,y:cy,half});
      out.push({kind:"text",at:[x,cy+5],text,color,size:10,align:"center",baseline:"bottom",hit:false,front:true});
    }
  }
  return out;
}

export function SweepList({events,locate}:{events:readonly Sweep[];locate:(time:number)=>void}) {
  const [open,setOpen]=useState(true);
  return <section aria-label="Significant sweeps" style={{position:"absolute",left:52,top:"min(194px, 55%)",zIndex:9,
    width:open?"min(198px, 48%)":"auto",background:"rgba(14,19,27,.94)",color:"#e2e8f0",border:"1px solid #364152",
    borderRadius:6,overflow:"hidden",fontSize:11,fontVariantNumeric:"tabular-nums"}}>
    <button type="button" aria-expanded={open} onClick={()=>setOpen(v=>!v)}
      style={{display:"flex",alignItems:"center",gap:8,width:"100%",border:0,background:"#1d2733",color:"inherit",padding:"6px 9px",fontSize:11,cursor:"pointer"}}>
      <strong>Sweeps</strong><span style={{color:"#afc4d9"}}>{events.length}</span>
      <span style={{marginLeft:"auto",color:"#a7bacf"}}>{open?"PT  ▴":"▾"}</span>
    </button>
    {open&&<div style={{maxHeight:"min(190px, 23vh)",overflowY:"auto",overscrollBehavior:"contain"}} onWheel={e=>e.stopPropagation()}>
      {!events.length&&<div style={{padding:"7px 9px",color:"#b3c0cf"}}>No significant sweeps</div>}
      {events.map(e=><button key={e.time} type="button" onClick={()=>locate(e.time)}
        title={"Locate candle · "+when.format(e.time)+" PT\n"+e.hits.map(h=>h.label+" "+priceText(h.price)).join("\n")}
        style={{display:"block",width:"100%",background:"transparent",color:"inherit",border:0,borderTop:"1px solid #2d3744",
          textAlign:"left",padding:"5px 9px",fontSize:11,cursor:"pointer"}}>
        <span style={{display:"block",fontSize:10,color:"#a9b8cd",marginBottom:2}}>{when.format(e.time)}</span>
        {[true,false].map(high=>{
          const hits=e.hits.filter(h=>h.high===high);
          if(!hits.length) return null;
          const prices=Array.from(new Set(hits.map(h=>h.price)));
          return <span key={String(high)} style={{display:"block",color:ink(high)}}>
            {prices.map(p=><span key={p} style={{display:"flex",gap:6,justifyContent:"space-between"}}>
              <span>{titleFor(hits.filter(h=>h.price===p))}</span><b>{priceText(p)}</b>
            </span>)}
          </span>;
        })}
      </button>)}
    </div>}
  </section>;
}
