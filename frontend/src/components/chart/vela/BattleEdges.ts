type Bar={open:number;close:number;high:number;low:number};
export type Edges={upperTarget?:number;lowerTarget?:number};
// Only the formation candles supplied by the caller are eligible.
export function battleEdges(rows:readonly Bar[],lo:number,hi=lo):Edges{
  let upper=Infinity,lower=-Infinity;
  for(const b of rows){
    const bottom=Math.min(b.open,b.close),top=Math.max(b.open,b.close);
    // A wick through the middle leaves the facing body edge on its own side.
    const above=b.low>hi?b.low:bottom>hi?bottom:top>hi?top:b.high;
    const below=b.high<lo?b.high:top<lo?top:bottom<lo?bottom:b.low;
    if(above>hi && Number.isFinite(above))upper=Math.min(upper,above);
    if(below<lo && Number.isFinite(below))lower=Math.max(lower,below);
  }
  return {upperTarget:Number.isFinite(upper)?upper:undefined,lowerTarget:Number.isFinite(lower)?lower:undefined};
}
