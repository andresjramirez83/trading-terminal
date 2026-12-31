type Bar={time:number;open:number;high:number;low:number;close:number};
type Candidate={t:number;p:number;p2:number;breakLow:number};
type Zone=Candidate & {confirmedAt:number;t2?:number};

// Native chart bars, in milliseconds. The final bar is still forming.
export function internalHighBoxes(bars:readonly Bar[],tf:string){
  const zones:Zone[]=[];
  let active:Zone[]=[];
  let pending:Candidate[]=[];
  let pullback:number|undefined;
  for(let i=1;i<bars.length-1;i++){
    const b=bars[i],prev=bars[i-1];
    active=active.filter(z=>{
      if(b.high<=z.p2)return true;
      z.t2=b.time;
      return false;
    });
    let winner:Candidate|undefined;
    const waiting:Candidate[]=[];
    for(const z of pending){
      if(b.high>z.p2)continue;
      if(b.close>=z.breakLow){waiting.push(z);continue;}
      if(!winner || z.p2>winner.p2)winner=z;
    }
    pending=waiting;
    if(winner){
      const z:Zone={...winner,confirmedAt:b.time};
      active.push(z);
      zones.push(z);
    }

    // Freeze the low of the pullback leading into the high. A declining
    // candle just before an impulse can be the base even on a higher low.
    if(i>=2){
      const base=bars[i-2];
      if(base.close<base.open && prev.close>prev.open && prev.low>=base.low)
        pullback=base.low;
      else if(i>=3 && base.low<=bars[i-3].low && base.low<prev.low)
        pullback=base.low;
    }
    if(pullback===undefined)continue;
    if(prev.close<pullback || b.close<pullback){pullback=undefined;continue;}
    if(b.high<=prev.high || b.close>=prev.high)continue;
    if(active.some(z=>b.high>=z.p && b.high<=z.p2))continue;
    if(pending.some(z=>z.breakLow===pullback && z.p2>=b.high))continue;
    pending.push({t:b.time,p:prev.high,p2:b.high,breakLow:pullback});
  }
  return zones.slice(-24).map(({t,p,p2,t2})=>({
    kind:"box" as const,t,p,p2,t2,extend:t2===undefined,
    color:"#d1d5db",fill:"#d1d5db2e",
    label:t2===undefined?tf+" IPH "+p.toFixed(4)+"–"+p2.toFixed(4):""
  }));
}
