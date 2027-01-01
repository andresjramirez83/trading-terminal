type Bar = {time:number; low:number; high:number; close:number; volume:number};
type Sweep = {time:number; hits:readonly {high:boolean;price:number;label:string}[]};
type Low = {time:number; floor:number; top:number; reclaim:number; confirmedAt?:number};
export const majorLabel = "MAJOR SWEEP · SWING LOW SWEEP · NEW PROTECTED LOW";

export function advanceMajorLows(levels:Low[], b:Bar, marks:Sweep["hits"]) {
    const hits=marks.filter(h=>!h.high && h.price>b.low && h.price<=b.high);
    const swings=hits?.filter(h=>/swing L$/i.test(h.label));
    if(hits && swings?.length && new Set(hits.map(h=>h.price)).size>=2){
      const reclaim=Math.max(...hits.map(h=>h.price));
      // Anchor to the deepest swept swing wick. Other hits affect reclaim only.
      const top=Math.min(...swings.map(h=>h.price));
      levels.push({time:b.time,floor:b.low,top,reclaim});
    }
    for(const z of levels)if(z.confirmedAt===undefined && b.close>z.reclaim)z.confirmedAt=b.time;
}

// Sweep events already contain only first crossings of known levels.
// Keep the first wick fixed. A lower trade retires even a pending reclaim.
export function majorSweepLows(bars:readonly Bar[], events:readonly Sweep[]) {
  const byTime=new Map(events.map(e=>[e.time,e.hits] as const));
  let levels:Low[]=[];
  for(let i=0;i<bars.length;i++){
    const b=bars[i];
    if(!(b.volume>0))continue;
    levels=levels.filter(z=>b.low>=z.floor);
    if(i===bars.length-1)break;
    advanceMajorLows(levels,b,byTime.get(b.time)??[]);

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
