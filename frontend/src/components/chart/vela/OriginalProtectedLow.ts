type Bar = {time:number; high:number; low:number; close:number};
type Zone = {time:number; floor:number; ceiling:number; target:number};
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

export function originalProtectedLows(closed:readonly Bar[]){
  let pivot:number|undefined;
  let high=-Infinity;
  let pending:Zone[]=[];
  let active:Zone[]=[];
  for(let i=0;i<closed.length;i++){
    const b=closed[i],prev=closed[i-1];
    active=active.filter(z=>b.close>=z.floor);
    const overlaps=(low:number,top:number)=>active.some(z=>low<=z.ceiling && top>=z.floor);
    pending=pending.filter(z=>{
      if(b.close<z.floor || overlaps(z.floor,z.ceiling))return false;
      if(b.close<=z.target)return true;
      active.push(z);
      return false;
    });
    // A local low may have several equal prints. Only a strict undercut consumes it.
    if(i>=2 && prev.low<=closed[i-2].low && prev.low<b.low){
      pivot=prev.low;
      high=prev.high;
    }
    high=Math.max(high,b.high);
    if(pivot===undefined || b.low>=pivot)continue;
    const ceiling=pivot;
    pivot=undefined;
    if(b.close<=ceiling || overlaps(b.low,ceiling))continue;
    pending.push({time:b.time,floor:b.low,ceiling,target:high});
  }
  return active;
}

export function quarterBoxes(bars:readonly Bar[]){
  return originalProtectedLows(completedQuarters(bars)).slice(-6).map(z=>({
    kind:"box" as const,t:z.time,p:z.floor,p2:z.ceiling,extend:true,
    color:"#d1d5db",fill:"#d1d5db2e",
    label:"15m PL "+z.floor.toFixed(4)+"–"+z.ceiling.toFixed(4)
  }));
}
