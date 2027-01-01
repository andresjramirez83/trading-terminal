type Bar = {time:number; low:number; high:number; close:number; volume:number};
type Sweep = {time:number; hits:readonly {high:boolean;price:number;label:string}[]};
type Low = {time:number; floor:number; top:number; originTime?:number; reclaim:number; confirmedAt?:number};
export const majorLabel = "MAJOR SWEEP · SWING LOW SWEEP · NEW PROTECTED LOW";

type Wick = {time:number; low:number};
type WickBook = {last?:Wick; falling?:boolean; pivots:Wick[]};

// Track local troughs on this timeframe independently of the alert labels.
// Equal retests leave the first wick intact. A gap consumes a pivot silently.
function crossedLow(book:WickBook,b:Bar){
  const {last,pivots}=book;
  if(last && last.low<b.low && book.falling && pivots.at(-1)?.low!==last.low)pivots.push(last);
  if(!last || last.low!==b.low){
    book.falling=!!last && b.low<last.low;
    book.last={time:b.time,low:b.low};
  }
  let swept:Wick|undefined;
  while(pivots.length && pivots[pivots.length-1]!.low>b.low){
    const wick=pivots.pop()!;
    if(wick.low<=b.high)swept=wick;
  }
  return swept;
}

export function advanceMajorLows(levels:Low[], b:Bar, marks:Sweep["hits"], book:WickBook) {
    const wick=crossedLow(book,b);
    const hits=marks.filter(h=>!h.high && h.price>b.low && h.price<=b.high);
    const swings=hits?.filter(h=>/swing L$/i.test(h.label));
    if(hits && swings?.length && new Set(hits.map(h=>h.price)).size>=2){
      const reclaim=Math.max(...hits.map(h=>h.price));
      // A higher-timeframe swing can be outside the loaded chart history.
      const swing=Math.min(...swings.map(h=>h.price));
      const anchor=wick && wick.low<=swing ? wick : undefined;
      levels.push({time:b.time,floor:b.low,top:anchor?.low??swing,reclaim,
        ...(anchor?{originTime:anchor.time}:{})});
    }
    for(const z of levels)if(z.confirmedAt===undefined && b.close>z.reclaim)z.confirmedAt=b.time;
}

// Sweep events already contain only first crossings of known levels.
// Keep the first wick fixed. A lower trade retires even a pending reclaim.
export function majorSweepLows(bars:readonly Bar[], events:readonly Sweep[]) {
  const byTime=new Map(events.map(e=>[e.time,e.hits] as const));
  let levels:Low[]=[];
  const book:WickBook={pivots:[]};
  for(let i=0;i<bars.length;i++){
    const b=bars[i];
    if(!(b.volume>0))continue;
    levels=levels.filter(z=>b.low>=z.floor);
    if(i===bars.length-1)break;
    advanceMajorLows(levels,b,byTime.get(b.time)??[],book);
  }
  return levels.filter(z=>z.confirmedAt!==undefined);
}

export function newMajorSweep(previous:number|undefined, bars:readonly Bar[], levels:readonly Low[]) {
  return previous!==undefined && bars.at(-2)?.time===previous &&
    levels.some(z=>z.confirmedAt===previous);
}

export function soundMajorSweep(){
  try {
    const ctx=new AudioContext();
    const t=ctx.currentTime;
    for(const [i,hz] of [620,930].entries()){
      const osc=ctx.createOscillator(), gain=ctx.createGain(), at=t+i*.16;
      osc.frequency.value=hz;
      gain.gain.setValueAtTime(0,at);
      gain.gain.linearRampToValueAtTime(.085,at+.012);
      gain.gain.exponentialRampToValueAtTime(.0001,at+.32);
      osc.connect(gain).connect(ctx.destination);
      osc.start(at);osc.stop(at+.34);
    }
    window.setTimeout(()=>void ctx.close().catch(()=>{}),800);
  }catch{ /* The chart still displays the zone without browser audio. */ }
}

// Shared 15m confirmations are visual only. Preserve the exact sweep timestamp
// for invalidation and use the containing candle only for the drawing.
export function visibleMajorLows(native:readonly Low[], shared:readonly Low[], bars:readonly Bar[], minutes:number) {
  if(!bars.length||!shared.length)return native.slice();
  const projected:Low[]=[];
  for(const z of shared){
    if(bars.some(b=>b.time>z.time&&b.volume>0&&b.low<z.floor))continue;
    let i=bars.length-1;
    while(i>0&&bars[i]!.time>z.time)i--;
    if(minutes<15){
      // Pin to the sub-candle that actually made the sweep wick.
      const match=bars.findIndex(b=>b.time>=z.time&&b.time<z.time+900000&&b.volume>0&&b.low===z.floor);
      if(match>=0)i=match;
    }
    const time=bars[i]!.time;
    let draw={...z,time};
    const sweep=bars[i]!;
    const local=native.find(n=>n.time===time && n.floor===z.floor && n.originTime!==undefined);
    const aligned=minutes<15 ? time>=z.time && time<z.time+900000
      : time<=z.time && z.time-time<minutes*60000;
    if(local)draw={...local,time};
    else if(minutes!==15 && aligned && sweep.volume>0 && sweep.low===z.floor){
      // Resolve the old low using the displayed candles, including sub-candles.
      // Find the lowest intact wick of the run above the sweep floor.
      // Stop at the preceding touch or lower trade, never cross into an older run.
      let prior:Bar|undefined;
      let bounced=false;
      for(let j=i-1;j>=0;j--){
        const b=bars[j]!;
        if(!(b.volume>0))continue;
        if(b.low<=sweep.low)break;
        if(!prior || b.low<prior.low){
          bounced=!!prior;
          prior=b;
        }else if(b.low===prior.low)prior=b;
      }
      if(prior && bounced && prior.low<=sweep.high){
        draw={...draw,top:prior.low,originTime:prior.time};
      }
    }
    if(!projected.some(p=>p.floor===z.floor&&p.time===time))projected.push(draw);
  }
  return [...projected,...native.filter(n=>!projected.some(p=>p.floor===n.floor&&p.time===n.time))];
}
