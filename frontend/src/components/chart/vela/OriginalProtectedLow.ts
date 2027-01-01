type Bar = {time:number; high:number; low:number; close:number};
type Zone = {time:number; floor:number; ceiling:number; target:number; layer:"PL"|"IPL"};
const interval=15*60_000;

// The newest bucket can still change. Never confirm or retire on that bucket.
export function completedQuarters(bars:readonly Bar[]):Bar[] {
  if(!bars.length)return [];
  const start=Math.ceil(bars[0].time/interval)*interval;
  const end=Math.floor(bars[bars.length-1].time/interval)*interval;
  const out:Bar[]=[];
  for(const b of bars){
    if(b.time<start || b.time>=end)continue;
    const time=Math.floor(b.time/interval)*interval;
    const q=out.at(-1);
    if(q && q.time===time){
      q.high=Math.max(q.high,b.high);
      q.low=Math.min(q.low,b.low);
      q.close=b.close;
    }else out.push({time,high:b.high,low:b.low,close:b.close});
  }
  return out;
}

export function originalProtectedLows(closed:readonly Bar[], onConfirmed?:(zone:Zone)=>void){
  let pivot:number|undefined;
  let pivotHigh=-Infinity;
  let outer=-Infinity, inner=-Infinity;
  let pending:Zone[]=[];
  let active:Zone[]=[];
  for(let i=0;i<closed.length;i++){
    const b=closed[i],prev=closed[i-1];
    // A close through the base of the whole protected leg starts a new range.
    if(active.length && active[0].layer==="PL" && b.close<active[0].floor){
      outer=inner=-Infinity;
      pivot=undefined;
      pending=[];
    }
    active=active.filter(z=>b.close>=z.floor);


    // Compare completed wicks to the range *before* this candle. A minor
    // pullback must never lower the reference, including across midnight.
    const external=b.high>outer;
    // Each separate base waits for its own high. An older outside bar can
    // still be waiting for a major break while a later internal leg confirms.
    pending=pending.filter(z=>{
      if(b.close<z.floor)return false;
      if(b.high<=z.target || (!external && b.high<=inner))return true;
      const confirmed:Zone={...z,layer:external?"PL":"IPL"};
      active.push(confirmed);
      onConfirmed?.(confirmed);
      return false;
    });
    if(external){
      outer=b.high;
      inner=-Infinity;
    }else inner=Math.max(inner,b.high);

    if(i<2)continue;
    const prior=closed[i-2];
    if(prev.low<=prior.low && prev.low<b.low){
      pivot=prev.low;
      pivotHigh=prev.high;
    }
    pivotHigh=Math.max(pivotHigh,b.high);
    // Prefer a swept swing. During a stair-step pullback the final declining
    // candle can itself provide the liquidity even without a pivot.
    const swept=pivot!==undefined && b.low<pivot;
    const level=swept ? pivot : prev.low<prior.low && prev.close<prior.close ? prev.low : undefined;
    if(swept)pivot=undefined;
    if(level===undefined || b.low>=level || b.close<=level)continue;
    if(active.some(z=>b.low<=z.ceiling && level>=z.floor))continue;
    // A retest of the same pending area cannot move its origin.
    if(pending.some(z=>b.low<=z.ceiling && level>=z.floor))continue;
    pending.push({time:b.time,floor:b.low,ceiling:level,
      target:Math.max(inner,b.high,swept?pivotHigh:prev.high),layer:"IPL"});
  }
  return active;
}

function boxes(closed:readonly Bar[],tf:string){
  return originalProtectedLows(closed).slice(-6).map(z=>({
    kind:"box" as const,baseTf:tf,baseLayer:z.layer,t:z.time,p:z.floor,p2:z.ceiling,extend:true,
    color:"#d1d5db",fill:"#d1d5db2e",
    label:tf+" "+z.layer+" "+z.floor.toFixed(4)+"–"+z.ceiling.toFixed(4)
  }));
}

export function quarterBoxes(bars:readonly Bar[]){
  return boxes(completedQuarters(bars),"15m");
}

export function protectionBoxes(bars:readonly Bar[],tf:string){
  // The last native bar is still forming. Never manufacture higher timeframes
  // from daily or monthly timestamps.
  const native=boxes(bars.slice(0,-1),tf);
  if(!/^(1m|1min|1)$/.test(tf))return native;
  const references=quarterBoxes(bars);
  return [...references,...native.filter(n=>!references.some(r=>
    r.p===n.p && r.p2===n.p2))];
}



// Seller zones can survive a break of the bullish base that preceded them.
// Replay every confirmed base, without changing the visible protected lows.
export function sellerBaseHistory(bars:readonly Bar[],tf:string){
  const bases:{t:number;baseTf:string;baseLayer:Zone["layer"]}[]=[];
  originalProtectedLows(bars.slice(0,-1),z=>bases.push({t:z.time,baseTf:tf,baseLayer:z.layer}));
  return bases;
}
