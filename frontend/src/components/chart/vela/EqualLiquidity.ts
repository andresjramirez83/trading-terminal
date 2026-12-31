type Candle={time:number;high:number;low:number;close:number};
type Pair={first:number;last:number;level:number;high:boolean;taken:boolean;reclaim?:{time:number;price:number}};

// Same 50-bar pairing window as the default SMC study. Keep confirmed
// pairs until swept, even after the original matching window has passed.
export function equalLiquidity(closed:readonly Candle[]){
  const result:Pair[]=[];
  for(const high of [false,true]){
    const stack:(Pair & {index:number})[]=[];
    const history:Pair[]=[];
    for(let i=0;i<closed.length;i++){
      const b=closed[i],level=high?b.high:b.low;
      while(stack.length && (high?level>stack[stack.length-1].level:level<stack[stack.length-1].level)){
        const pair=stack.pop()!;
        if(pair.first!==pair.last){
          pair.taken=true;
          if(high?b.close<pair.level:b.close>pair.level){
            pair.reclaim={time:b.time,price:level};
          }
          history.push(pair);
        }
      }
      if(b.high<=b.low)continue;
      const prev=stack.at(-1);
      if(prev && prev.level===level){
        if(prev.first===prev.last && i-prev.index>50)prev.first=b.time;
        prev.last=b.time;
        prev.index=i;
      }else stack.push({index:i,first:b.time,last:b.time,level,high,taken:false});
    }
    result.push(...history.slice(-64),...stack.filter(p=>p.first!==p.last).slice(-114));
  }
  return result;
}

type View={x:(time:number)=>number;y:(price:number)=>number;width:number};
export function liquidityShapes(c:View,pairs:readonly Pair[],live?:Candle,markersOnly=false){
  const out:any[]=[];
  const marked=new Set<string>();
  for(const pair of pairs){
    // Project the reclaim independently of the original pair's viewport.
    if(pair.reclaim){
      const key=pair.reclaim.time+"-"+pair.high;
      const x=c.x(pair.reclaim.time),y=c.y(pair.reclaim.price);
      if(Number.isFinite(x)&&Number.isFinite(y)&&x>=0&&x<=c.width&&!marked.has(key)){
        marked.add(key);
        out.push({kind:"path",points:[[x,y-4],[x+4,y],[x,y+4],[x-4,y]],closed:true,
          fill:"#fcd34d",stroke:{color:"#171b21",width:1},hit:false,front:true});
      }
    }
    if(markersOnly)continue;
    const left=c.x(pair.first),right=c.x(pair.last),y=c.y(pair.level);
    if(![left,right,y].every(Number.isFinite)||right<0||left>c.width)continue;
    // Use actual dots so short adjacent wick pairs have visible endpoints.
    const steps=Math.max(1,Math.floor((right-left)/5));
    const dx=(right-left)/steps;
    const start=dx>0?Math.max(0,Math.ceil(-left/dx)):0;
    for(let i=start;i<=steps && left+i*dx<=c.width;i++){
      const x=left+i*dx;
      out.push({kind:"rect",from:[x-1,y-1],to:[x+1,y+1],fill:"#fff33d",stroke:{color:"#fff33d",width:1},hit:false,front:true});
    }
    if(pair.taken || (live && (pair.high?live.high>pair.level:live.low<pair.level)))continue;
    out.push({kind:"text",at:[(left+right)/2,y+(pair.high?-4:4)],text:"Liquidity",
      color:"#fde68a",size:9,align:"center",baseline:pair.high?"bottom":"top",hit:false,front:true});
  }
  return out;
}
