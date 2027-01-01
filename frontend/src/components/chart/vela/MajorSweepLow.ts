type Bar = {time:number; low:number; high:number; close:number; volume:number};
type Sweep = {time:number; hits:readonly {high:boolean;price:number;label:string}[]};
type Low = {time:number; floor:number; top:number; reclaim:number; confirmedAt?:number};
export const majorLabel = "MAJOR SWEEP · SWING LOW SWEEP · NEW PROTECTED LOW";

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
    const hits=byTime.get(b.time)?.filter(h=>!h.high && h.price>b.low && h.price<=b.high);
    if(hits && hits.some(h=>/swing L$/i.test(h.label)) && new Set(hits.map(h=>h.price)).size>=2){
      const reclaim=Math.max(...hits.map(h=>h.price));
      // Use the highest swept session low as the upper edge when available.
      const sessions=hits.filter(h=>/^(PM|RTH|ON|AH) ?L$/i.test(h.label));
      const top=sessions.length?Math.max(...sessions.map(h=>h.price)):reclaim;
      levels.push({time:b.time,floor:b.low,top,reclaim});
    }
    for(const z of levels)if(z.confirmedAt===undefined && b.close>z.reclaim)z.confirmedAt=b.time;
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
