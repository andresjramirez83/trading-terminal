import type { CleanBar } from "../ChartTypes";

export interface ConsolidationRange {
  startIndex: number;
  confirmationIndex: number;
  endIndex: number;
  high: number;
  low: number;
  score: number;
  breakout?: "up" | "down";
}

export function detectConsolidationRanges(bars: CleanBar[]): ConsolidationRange[] {
  const windows = [20, 12, 8], baseline = 20, eps = 1e-9;
  const ranges: ConsolidationRange[] = [];
  let active: ConsolidationRange | undefined;
  let nextStart = 0;
  const tr = (i: number) => Math.max(bars[i].high-bars[i].low, i ? Math.abs(bars[i].high-bars[i-1].close) : 0, i ? Math.abs(bars[i].low-bars[i-1].close) : 0);
  for (let t = 0; t < bars.length - 1; t++) {
    if (active) {
      active.endIndex = t;
      if (bars[t].close > active.high + eps || bars[t].close < active.low - eps) {
        active.breakout = bars[t].close > active.high + eps ? "up" : "down";
        active = undefined;
        nextStart = t + 1;
      }
      continue;
    }
    for (const window of windows) {
    const start = t - window + 1;
    if (start < Math.max(8,nextStart)) continue;
    let high = -Infinity, low = Infinity, path = 0, recent = 0, overlaps = 0, prior = 0;
    const baseStart = Math.max(0,start-baseline);
    for (let j = baseStart; j < start; j++) prior += tr(j);
    prior /= start-baseStart;
    for (let j = start; j <= t; j++) {
      const b = bars[j];
      high = Math.max(high,b.open,b.close);
      low = Math.min(low,b.open,b.close);
      recent += tr(j);
      if (j === start) continue;
      const p = bars[j-1];
      path += Math.abs(b.close-p.close);
      const intersection = Math.min(b.high,p.high)-Math.max(b.low,p.low);
      const smaller = Math.min(b.high-b.low,p.high-p.low);
      if (smaller > eps && intersection >= 0.25*smaller) overlaps++;
    }
    recent /= window;
    if (prior <= eps || high-low <= eps) continue;
    const efficiency = path > eps ? Math.abs(bars[t].close-bars[start].close)/path : 0;
    const overlap = overlaps/(window-1);
    const narrow = high-low <= 4.5*prior;
    const slow = efficiency <= 0.30;
    const score = (slow?35:0)+(overlap>=0.60?25:0)+(recent<=0.85*prior?25:0)+(narrow?15:0);
    const span = high-low;
    const centers: number[] = [];
    let upperGroups = 0, lowerGroups = 0, maxBody = 0;
    for (let group = 0; group < 3; group++) {
      const from = start+Math.floor(group*window/3);
      const to = start+Math.floor((group+1)*window/3);
      let sum = 0, upper = false, lower = false;
      for (let j = from; j < to; j++) {
        const bar = bars[j];
        sum += bar.close;
        maxBody = Math.max(maxBody,Math.abs(bar.close-bar.open));
        if (Math.max(bar.open,bar.close) >= high-0.25*span) upper = true;
        if (Math.min(bar.open,bar.close) <= low+0.25*span) lower = true;
      }
      centers.push(sum/(to-from));
      if (upper) upperGroups++;
      if (lower) lowerGroups++;
    }
    const stable = Math.max(...centers)-Math.min(...centers) <= 0.35*span;
    const repeated = upperGroups >= 2 && lowerGroups >= 2;
    const noImpulse = maxBody <= 0.55*span;
    const mid = (high+low)/2;
    let smallMoves = 0;
    for (let j = start+1; j <= t; j++) {
      if (Math.abs(bars[j].close-bars[j-1].close) <= 0.25*span) smallMoves++;
    }
    const quiet = smallMoves/(window-1) >= 0.60;
    const tight = mid > eps && span/mid <= 0.075 && span <= 6*prior;
    const rangeQualified = slow && narrow && overlap >= 0.60 && stable && repeated && noImpulse && score >= 75;
    const compressionQualified = efficiency <= 0.30 && stable && tight && quiet && maxBody <= 0.65*span;
    if (!rangeQualified && !compressionQualified) continue;
    const finalScore = rangeQualified ? score : Math.max(75,score);
    active = {startIndex:start,confirmationIndex:t,endIndex:t,high,low,score:finalScore};
    ranges.push(active);
    break;
    }
  }
  return ranges;
}

export interface StructuralPattern extends ConsolidationRange {
  kind: string;
  upperStart: number;
  lowerStart: number;
  upperSlope: number;
  lowerSlope: number;
  tolerance: number;
  sweeps: {index:number;side:'up'|'down'}[];
}

export function patternBoundaryAt(p: StructuralPattern,i:number) {
  return {
    high:p.upperStart+p.upperSlope*(i-p.startIndex),
    low:p.lowerStart+p.lowerSlope*(i-p.startIndex)
  };
}

export function detectStructuralPatterns(
  bars:CleanBar[],
  source:'body'|'wick'|'hybrid'='hybrid'
):StructuralPattern[] {
  const result:StructuralPattern[]=[];
  const hi=bars.map(b=>source==='wick'?b.high:Math.max(b.open,b.close));
  const lo=bars.map(b=>source==='wick'?b.low:Math.min(b.open,b.close));
  const eps=1e-9;
  let active:StructuralPattern|undefined;
  let nextStart=0, outside=0, direction=0;

  for(let t=0;t<bars.length-1;t++) {
    if(active) {
      const edge=patternBoundaryAt(active,t);

      // Prevent expanding formations from growing indefinitely.
      if(active.kind==='EXPANDING RANGE') {
        const confirmed=patternBoundaryAt(
          active,active.confirmationIndex
        );

        const confirmedWidth=confirmed.high-confirmed.low;
        const currentWidth=edge.high-edge.low;

        const formationLength=
          active.confirmationIndex-active.startIndex+1;

        let stale=false;

        if(t-active.confirmationIndex>=formationLength) {
          let upperTouch=false;
          let lowerTouch=false;

          const from=Math.max(
            active.confirmationIndex,
            t-formationLength+1
          );

          for(let j=from;j<=t;j++) {
            const boundary=patternBoundaryAt(active,j);

            if(Math.abs(hi[j]-boundary.high)<=active.tolerance*2)
              upperTouch=true;

            if(Math.abs(lo[j]-boundary.low)<=active.tolerance*2)
              lowerTouch=true;
          }

          stale=!upperTouch || !lowerTouch;
        }

        const close=bars[t].close;
        const inside=
          close<=edge.high+active.tolerance/2 &&
          close>=edge.low-active.tolerance/2;

        if(inside && (
          currentWidth>confirmedWidth*1.5 || stale
        )) {
          active=undefined;
          nextStart=t;
          outside=0;
          direction=0;
          continue;
        }
      }

      if(edge.high-edge.low<=active.tolerance) {
        active=undefined;
        nextStart=t;
        outside=0;
        continue;
      }

      active.endIndex=t;
      active.high=Math.max(active.high,edge.high);
      active.low=Math.min(active.low,edge.low);

      const close=bars[t].close;

      if(source==='hybrid') {
        if(bars[t].high>edge.high+active.tolerance && close<=edge.high)
          active.sweeps.push({index:t,side:'up'});

        if(bars[t].low<edge.low-active.tolerance && close>=edge.low)
          active.sweeps.push({index:t,side:'down'});
      }

      const d=close>edge.high+active.tolerance/2?1:
        close<edge.low-active.tolerance/2?-1:0;

      outside=d===0?0:d===direction?outside+1:1;
      direction=d;

      if(d!==0 && (
        outside>=2 ||
        (d===1?close-edge.high:edge.low-close)>=2*active.tolerance
      )) {
        active.breakout=d===1?'up':'down';
        active=undefined;
        nextStart=t+1;
        outside=0;
      }

      continue;
    }

    const tr=bars.slice(Math.max(0,t-19),t+1)
      .map(b=>b.high-b.low).sort((a,b)=>a-b);

    const typical=tr[Math.floor(tr.length/2)]||0;
    if(typical<=eps) continue;

    const tol=Math.max(typical*.30,Math.abs(bars[t].close)*.001);

    for(const n of [48,32,20,12]) {
      const start=t-n+1;
      if(start<nextStart || start<0) continue;

      const highs:number[]=[],lows:number[]=[];

      for(let j=start+1;j<t;j++) {
        if(hi[j]>=hi[j-1] && hi[j]>hi[j+1]) highs.push(j);
        if(lo[j]<=lo[j-1] && lo[j]<lo[j+1]) lows.push(j);
      }

      const fit=(ids:number[],values:number[],upper:boolean)=>{
        let best:{
          base:number;
          slope:number;
          touches:number[];
          score:number
        }|undefined;

        const candidates=ids.slice(-6);

        for(let a=0;a<candidates.length;a++)
        for(let b=a+1;b<candidates.length;b++) {
          const x=candidates[a],z=candidates[b];

          if(z-x<Math.max(2,n*.25)) continue;

          const slope=(values[z]-values[x])/(z-x);
          const base=values[x]-slope*(x-start);

          const touches=ids.filter(i=>
            Math.abs(values[i]-base-slope*(i-start))<=tol
          );

          let violations=0;

          for(let j=start;j<=t;j++)
            if((upper?1:-1)*(values[j]-base-slope*(j-start))>tol)
              violations++;

          if(violations>n*.15) continue;

          const score=touches.length*3-violations*2+(z-x)/n;

          if(!best||score>best.score)
            best={base,slope,touches,score};
        }

        return best;
      };

      const u=fit(highs,hi,true);
      const l=fit(lows,lo,false);

      if(!u||!l) continue;

      const w0=u.base-l.base;
      const w1=w0+(u.slope-l.slope)*(n-1);

      if(Math.min(w0,w1)<Math.max(tol*2,typical*.65) ||
         Math.max(w0,w1)>typical*12) continue;

      const touches=[
        ...u.touches.map(i=>({i,side:1})),
        ...l.touches.map(i=>({i,side:-1}))
      ].sort((a,b)=>a.i-b.i);

      let turns=0;

      for(let j=1;j<touches.length;j++)
        if(touches[j].i!==touches[j-1].i &&
           touches[j].side!==touches[j-1].side)
          turns++;

      if(turns<3) continue;

      let inside=0;

      for(let j=start;j<=t;j++)
        if(bars[j].close<=u.base+u.slope*(j-start)+tol &&
           bars[j].close>=l.base+l.slope*(j-start)-tol)
          inside++;

      if(inside/n<.85 ||
         bars[t].close>u.base+u.slope*(n-1) ||
         bars[t].close<l.base+l.slope*(n-1)) continue;

      const du=u.slope*(n-1);
      const dl=l.slope*(n-1);
      const flat=Math.max(tol,w0*.08);

      const us=Math.abs(du)<=flat?0:Math.sign(du);
      const ls=Math.abs(dl)<=flat?0:Math.sign(dl);

      const converges=w1<w0*.8;
      const expands=w1>w0*1.2;

      let kind='';

      if(us===0&&ls===0)
        kind='CONSOLIDATION';
      else if(converges&&us===0&&ls===1)
        kind='ASCENDING TRIANGLE';
      else if(converges&&us===-1&&ls===0)
        kind='DESCENDING TRIANGLE';
      else if(converges&&us===-1&&ls===1)
        kind='SYMMETRICAL TRIANGLE';
      else if(converges&&us===ls&&us!==0)
        kind=us===1?'RISING WEDGE':'FALLING WEDGE';
      else if(expands&&us===1&&ls===-1)
        kind='EXPANDING RANGE';
      else if(!converges&&!expands&&us===ls&&us!==0) {
        const impulse=bars[start].close-
          bars[Math.max(0,start-Math.min(12,n))].close;

        kind=us===-1&&impulse>=3*typical?'POTENTIAL BULL FLAG':
          us===1&&impulse<=-3*typical?'POTENTIAL BEAR FLAG':
          us===1?'ASCENDING CHANNEL':'DESCENDING CHANNEL';
      }

      if(!kind) continue;

      // Meaningful pattern qualification.
      // Reject ordinary price movement and weak formations.
      if(
        kind==='ASCENDING CHANNEL' ||
        kind==='DESCENDING CHANNEL' ||
        kind==='EXPANDING RANGE'
      ) continue;

      const uniqueTouches=new Set(
        touches.map(touch=>touch.i)
      ).size;

      const strongCompression=
        converges && w1<=w0*.65;

      const reliableTouches=
        uniqueTouches>=5 && turns>=4;

      if(u.touches.length<2 || l.touches.length<2)
        continue;

      if(!reliableTouches && !(
        strongCompression &&
        uniqueTouches>=4 &&
        turns>=3
      )) continue;

      if(kind==='CONSOLIDATION') {
        const displacement=Math.abs(
          bars[t].close-bars[start].close
        );

        if(displacement>Math.max(w0,w1)*.65)
          continue;
      }

      if(kind.includes('FLAG')) {
        const impulseStart=
          Math.max(0,start-Math.min(12,n));

        const impulse=Math.abs(
          bars[start].close-bars[impulseStart].close
        );

        if(impulse<Math.max(
          typical*3,
          Math.max(w0,w1)*1.25
        )) continue;
      }

      active={
        kind,
        startIndex:start,
        confirmationIndex:t,
        endIndex:t,
        upperStart:u.base,
        lowerStart:l.base,
        upperSlope:u.slope,
        lowerSlope:l.slope,
        high:Math.max(u.base,u.base+du),
        low:Math.min(l.base,l.base+dl),
        tolerance:tol,
        score:Math.min(100,Math.round(
          inside/n*70+Math.min(30,touches.length*5)
        )),
        sweeps:[]
      };

      result.push(active);
      outside=0;
      direction=0;
      break;
    }
  }

  return result;
}


export type ReversalPatternKind = "HEAD AND SHOULDERS" | "INVERSE HEAD AND SHOULDERS" | "DOUBLE TOP" | "DOUBLE BOTTOM" | "TRIPLE TOP" | "TRIPLE BOTTOM";
export interface ReversalPivot { index:number; price:number; side:"high"|"low"; }
export interface ReversalPattern {
  kind:ReversalPatternKind; points:ReversalPivot[]; startIndex:number; confirmationIndex:number; endIndex:number;
  necklineStart:number; necklinePrice:number; necklineSlope:number; invalidationPrice:number; tolerance:number;
  expectedBreakout:"up"|"down"; status:"confirmed"|"breakout"|"invalidated"|"expired"; breakoutIndex?:number;
}
export function reversalNecklineAt(p:ReversalPattern,i:number):number { return p.necklinePrice+p.necklineSlope*(i-p.necklineStart); }
export function detectReversalPatterns(bars:CleanBar[]):ReversalPattern[] {
  const result:ReversalPattern[]=[]; const pivots:ReversalPivot[]=[]; const active:ReversalPattern[]=[]; const eps=1e-9;
  const advance=(p:ReversalPattern,t:number)=>{
    p.endIndex=t; const sign=p.expectedBreakout==="down"?1:-1; const close=bars[t].close;
    if(sign*(close-p.invalidationPrice)>p.tolerance) p.status="invalidated";
    else if(sign*(close-reversalNecklineAt(p,t)) < -p.tolerance){p.status="breakout";p.breakoutIndex=t;}
    else if(t-p.confirmationIndex>Math.max(12,p.confirmationIndex-p.startIndex)) p.status="expired";
  };
  for(let t=0;t<bars.length-1;t++){
    for(let k=active.length-1;k>=0;k--){advance(active[k],t);if(active[k].status!=="confirmed") active.splice(k,1);}
    if(t<4) continue;
    const j=t-2, v=bars[j].close;
    const high=v>=bars[j-2].close && v>=bars[j-1].close && v>bars[j+1].close && v>bars[j+2].close;
    const low=v<=bars[j-2].close && v<=bars[j-1].close && v<bars[j+1].close && v<bars[j+2].close;
    if(high===low) continue;
    const ranges=bars.slice(Math.max(0,j-19),j+1).map(b=>b.high-b.low).sort((a,b)=>a-b);
    const noise=Math.max(ranges[Math.floor(ranges.length/2)]||0,Math.abs(v)*.002,eps);
    const pivot:ReversalPivot={index:j,price:v,side:high?"high":"low"}; const prev=pivots[pivots.length-1];
    if(prev && prev.side===pivot.side){if(high?v<=prev.price:v>=prev.price) continue;pivots[pivots.length-1]=pivot;}
    else {if(prev && Math.abs(v-prev.price)<noise*.65) continue;pivots.push(pivot);}
    if(pivots.length>=5){
      const points=pivots.slice(-5);
      const [a,b,c,d,e]=points;
      const sign=high?1:-1;
      const span=e.index-a.index;
      const gaps=points.slice(1).map((p,i)=>p.index-points[i].index);
      const slope=(d.price-b.price)/(d.index-b.index);
      const neck=(i:number)=>b.price+slope*(i-b.index);
      const extremes=[a,c,e];
      const prices=extremes.map(p=>p.price);
      const depths=extremes.map(p=>sign*(p.price-neck(p.index)));
      const depth=Math.max(...depths);
      const similar=Math.max(...prices)-Math.min(...prices)<=Math.max(noise*.8,depth*.25);
      const balanced=Math.min(...gaps)>=2 && Math.max(...gaps)<=4*Math.min(...gaps);
      const necklineValid=Math.abs(d.price-b.price)<=Math.max(noise,depth*.35);
      const before=Math.max(0,a.index-Math.min(20,span));
      const priorTrend=sign*(a.price-bars[before].close)>=Math.max(noise*1.25,depth*.45);
      const kind:ReversalPatternKind=high?"TRIPLE TOP":"TRIPLE BOTTOM";
      if(a.side===pivot.side && span>=8 && span<=80 && a.index>=3 && balanced && similar && necklineValid && priorTrend && Math.min(...depths)>=noise*1.5 && depth>=noise*2 && !result.some(p=>p.kind===kind && p.startIndex===a.index) && !active.some(p=>p.kind===kind)){
        const pattern:ReversalPattern={kind,points,startIndex:a.index,confirmationIndex:t,endIndex:t,necklineStart:b.index,necklinePrice:b.price,necklineSlope:slope,invalidationPrice:high?Math.max(...prices):Math.min(...prices),tolerance:noise*.25,expectedBreakout:high?"down":"up",status:"confirmed"};
        advance(pattern,t);
        if(pattern.status!=="invalidated"){result.push(pattern);if(pattern.status==="confirmed") active.push(pattern);}
      }
    }
    for(const count of [5,3]){
      if(pivots.length<count) continue;
      const points=pivots.slice(-count), a=points[0], b=points[1], c=points[2], last=points[count-1];
      const sign=high?1:-1, span=last.index-a.index;
      if(a.side!==pivot.side || span<6 || span>80 || a.index<3) continue;
      const gaps=points.slice(1).map((p,i)=>p.index-points[i].index);
      if(Math.min(...gaps)<2 || Math.max(...gaps)>4*Math.min(...gaps)) continue;
      const neckSlope=count===5?(points[3].price-b.price)/(points[3].index-b.index):0;
      const neck=(i:number)=>b.price+neckSlope*(i-b.index);
      const depth=sign*(c.price-neck(c.index));
      const leftDepth=sign*(a.price-neck(a.index)), rightDepth=sign*(last.price-neck(last.index));
      if(Math.min(leftDepth,rightDepth)<1.5*noise || depth<2*noise) continue;
      if(Math.abs(a.price-last.price)>Math.max(.8*noise,.25*depth)) continue;
      if(count===5 && (sign*(c.price-a.price)<Math.max(.75*noise,.16*depth) || sign*(c.price-last.price)<Math.max(.75*noise,.16*depth) || Math.abs(points[3].price-b.price)>Math.max(noise,.35*depth))) continue;
      const before=Math.max(0,a.index-Math.min(20,span));
      if(sign*(a.price-bars[before].close)<Math.max(1.25*noise,.45*depth)) continue;
      const kind:ReversalPatternKind=count===5?(high?"HEAD AND SHOULDERS":"INVERSE HEAD AND SHOULDERS"):(high?"DOUBLE TOP":"DOUBLE BOTTOM");
      if(result.some(p=>p.kind===kind && p.startIndex===a.index) || active.some(p=>p.expectedBreakout===(high?"down":"up") && p.kind===kind)) continue;
      const p:ReversalPattern={kind,points,startIndex:a.index,confirmationIndex:t,endIndex:t,necklineStart:b.index,necklinePrice:b.price,necklineSlope:neckSlope,invalidationPrice:high?Math.max(...points.map(p=>p.price)):Math.min(...points.map(p=>p.price)),tolerance:noise*.25,expectedBreakout:high?"down":"up",status:"confirmed"};
      advance(p,t); if(p.status==="invalidated") continue; result.push(p);if(p.status==="confirmed") active.push(p);break;
    }
  }
  return result;
}

export interface PatternLockCandidate<T>{pattern:T;family:string;start:number;finish:number;level:number;tolerance:number;low:number;high:number;quality:number;releaseAt:number;breakoutAt?:number;} export function selectChronologicalPatternLocks<T>(candidates:PatternLockCandidate<T>[]):PatternLockCandidate<T>[]{const selected:PatternLockCandidate<T>[]=[];const ranked=[...candidates].sort((a,b)=>a.finish-b.finish||Number(b.breakoutAt===b.finish)-Number(a.breakoutAt===a.finish)||b.quality-a.quality||a.start-b.start||a.family.localeCompare(b.family));for(const item of ranked){if(item.releaseAt<=item.finish)continue;const duplicate=selected.some(other=>{if(other.releaseAt<=item.finish)return false;const overlap=Math.max(0,Math.min(item.finish,other.finish)-Math.max(item.start,other.start)+1);const sa=item.finish-item.start+1,sb=other.finish-other.start+1,span=Math.max(sa,sb);const priceOverlap=Math.max(0,Math.min(item.high,other.high)-Math.max(item.low,other.low));const da=item.high-item.low,db=other.high-other.low;const priceSpan=Math.max(1e-9,da,db);const priceTolerance=Math.max(item.tolerance,other.tolerance,Math.abs(item.level)*.003,1e-9);if(item.family===other.family){if(overlap/span>=.8&&Math.abs(item.level-other.level)<=priceTolerance)return true;if(item.family.startsWith("rounded:")&&overlap/Math.min(sa,sb)>=.65&&priceOverlap/Math.max(1e-9,Math.min(da,db))>=.60&&(Math.abs(item.level-other.level)<=Math.max(item.tolerance*4,other.tolerance*4,Math.min(da,db)*.35)||overlap/span>=.80))return true;}return overlap/span>=.75&&priceOverlap/priceSpan>=.65;});if(!duplicate)selected.push(item);}return selected;}

export type RoundedPatternKind="ROUNDING BOTTOM"|"ROUNDING TOP"|"CUP AND HANDLE"|"INVERSE CUP AND HANDLE";
export interface RoundedPattern {
  kind:RoundedPatternKind; startIndex:number; rimIndex:number; confirmationIndex:number; endIndex:number;
  direction:"up"|"down"; rimPrice:number; depth:number; tolerance:number;
  curve:{index:number;price:number}[];
  handle?:{index:number;price:number;confirmationIndex:number};
  status:"confirmed"|"breakout"|"invalidated"|"expired"; breakoutIndex?:number;
}
export function detectRoundedPatterns(bars:CleanBar[],retainCandidates=false):RoundedPattern[]{
  const result:RoundedPattern[]=[];
  const active:{pattern:RoundedPattern;reached:number;extreme:number;extremeIndex:number}[]=[];
  const anchors:{index:number;sign:number;price:number}[]=[];
  const sums:number[]=[0];
  for(const b of bars) sums.push(sums[sums.length-1]+b.close);
  const body=(i:number,sign:number)=>Math.max(sign*bars[i].open,sign*bars[i].close);
  for(let t=0;t<bars.length-1;t++){
    for(let k=active.length-1;k>=0;k--){
      const state=active[k],p=state.pattern,sign=p.direction==="up"?1:-1;
      const close=sign*bars[t].close,rim=sign*p.rimPrice;
      p.endIndex=t;
      if(close>rim+p.tolerance){p.status="breakout";p.breakoutIndex=t;}
      else if(close<rim-p.depth-p.tolerance){p.status="invalidated";}
      else if(t-p.confirmationIndex>Math.max(32,Math.round((p.rimIndex-p.startIndex)*.85))){p.status="expired";}
      else if(state.reached<0){
        if(close>=rim-p.depth*.1){state.reached=t;state.extreme=close;state.extremeIndex=t;}
      } else {
        if(close<state.extreme){state.extreme=close;state.extremeIndex=t;}
        const pullback=rim-state.extreme;
        if(p.handle && pullback>p.depth*.5){p.handle=undefined;p.kind=sign===1?"ROUNDING BOTTOM":"ROUNDING TOP";}
        if(!p.handle && t-state.reached>=3 && state.extremeIndex>state.reached && t>state.extremeIndex && pullback>=p.depth*.12 && pullback<=p.depth*.5 && close-state.extreme>=p.depth*.06){
          p.handle={index:state.extremeIndex,price:sign*state.extreme,confirmationIndex:t};
          p.kind=sign===1?"CUP AND HANDLE":"INVERSE CUP AND HANDLE";
        }
      }
      if(p.status!=="confirmed") active.splice(k,1);
    }
    if(t>=8){
      const j=t-4;
      for(const sign of [1,-1] as const){
        const price=body(j,sign);let valid=true;
        for(let d=1;d<=4;d++){if(body(j-d,sign)>price || body(j+d,sign)>=price){valid=false;break;}}
        if(valid) anchors.push({index:j,sign,price});
      }
    }
    while(anchors.length && t-anchors[0].index>320) anchors.shift();
    if(t<48) continue;
    const ranges=bars.slice(Math.max(0,t-19),t+1).map(b=>b.high-b.low).sort((a,b)=>a-b);
    const noise=Math.max(ranges[Math.floor(ranges.length/2)]||0,Math.abs(bars[t].close)*.002,1e-9);
    for(const sign of [1,-1] as const){
      const direction=sign===1?"up":"down";
      let best:RoundedPattern|undefined;let bestScore=-Infinity;
      for(const anchor of anchors){
        if(anchor.sign!==sign) continue;
        const start=anchor.index,n=t-start,rim=anchor.price;
        if(n<48 || n>320) continue;
        const means:number[]=[];const curve:{index:number;price:number}[]=[];
        for(let j=0;j<12;j++){
          const a=start+Math.floor(j*n/12),b=start+Math.floor((j+1)*n/12);
          const value=sign*(sums[b]-sums[a])/(b-a);
          means.push(value);curve.push({index:Math.floor((a+b-1)/2),price:sign*value});
        }
        const bottom=Math.min(...means.slice(2,10)),depth=rim-bottom;
        if(depth<Math.max(noise*3.5,Math.abs(rim)*.04)) continue;
        const bi=means.indexOf(bottom);
        if(bi<2 || bi>9) continue;
        if(means[0]<bottom+depth*.4) continue;
        const base=means.filter(v=>v<=bottom+depth*.32).length;
        if(base<3 || !means.some((v,j)=>j>0 && v<=bottom+depth*.32 && means[j-1]<=bottom+depth*.32)) continue;
        if(means[11]<bottom+depth*.22) continue;
        const close=sign*bars[t].close;
        const previous=sign*bars[t-1].close;
        if(close<bottom+depth*.68) continue;
        let floor=Infinity;
        for(let j=start;j<t;j++) floor=Math.min(floor,sign*bars[j].open,sign*bars[j].close);
        const actualDepth=rim-floor;
        const tolerance=Math.max(noise*.18,actualDepth*.018);
        const broken=close>rim+tolerance;
        if(broken && previous>rim+tolerance) continue;
        if(result.some(p=>p.direction===direction && Math.abs(p.rimPrice-sign*rim)<=Math.max(tolerance,p.tolerance)*2 && (Math.abs(p.startIndex-start)<=12 || Math.max(0,Math.min(t,p.rimIndex)-Math.max(start,p.startIndex))>=.8*Math.max(n,p.rimIndex-p.startIndex)))) continue;
        const score=(broken?2:0)+n/320+Math.min(1,(close-bottom)/depth)+base/12;
        if(score<=bestScore) continue;
        bestScore=score;
        best={kind:sign===1?"ROUNDING BOTTOM":"ROUNDING TOP",startIndex:start,rimIndex:t,confirmationIndex:t,endIndex:t,direction,rimPrice:sign*rim,depth:actualDepth,tolerance,curve,status:broken?"breakout":"confirmed"};
        if(broken) best.breakoutIndex=t;
      }
      if(best){
        result.push(best);
        if(best.status==="confirmed"){
          const close=sign*bars[t].close;
          active.push({pattern:best,reached:close>=sign*best.rimPrice-best.depth*.1?t:-1,extreme:close,extremeIndex:t});
        }
      }
    }
  }
  if(retainCandidates)return result; const quality=(p:RoundedPattern):number=>{const sign=p.direction==="up"?1:-1;const v=p.curve.map(c=>sign*c.price);if(v.length<3)return 0;const bottom=Math.min(...v),bi=v.indexOf(bottom);const scale=Math.max(...v)-bottom;if(bi===0||bi===v.length-1||scale<=0)return 0;let error=0,violations=0;for(let j=0;j<v.length;j++){const left=j<=bi;const u=left?(bi-j)/bi:(j-bi)/(v.length-1-bi);const expected=bottom+((left?v[0]:v[v.length-1])-bottom)*u*u;error+=Math.abs(v[j]-expected)/scale;if(j>0){violations+=Math.max(0,j<=bi?v[j]-v[j-1]:v[j-1]-v[j])/scale;}}const fit=Math.max(0,1-error/v.length);const smooth=Math.max(0,1-violations);const rim=sign*p.rimPrice;const rimFit=Math.max(0,1-(Math.abs(rim-v[0])+Math.max(0,rim-sign*bars[p.rimIndex].close))/(2*Math.max(p.depth,1e-9)));return fit*.55+smooth*.25+rimFit*.20+(p.handle?.confirmationIndex!==undefined?.04:0);}; const rank=(p:RoundedPattern)=>p.status==="breakout"?2:p.status==="confirmed"?1:0; const redundant=(a:RoundedPattern,b:RoundedPattern)=>{if(a.direction!==b.direction)return false;const sa=Math.max(1,a.rimIndex-a.startIndex),sb=Math.max(1,b.rimIndex-b.startIndex);const overlap=Math.max(0,Math.min(a.rimIndex,b.rimIndex)-Math.max(a.startIndex,b.startIndex));if(overlap/Math.min(sa,sb)<.65)return false;const sign=a.direction==="up"?1:-1;const ra=sign*a.rimPrice,rb=sign*b.rimPrice;const priceOverlap=Math.max(0,Math.min(ra,rb)-Math.max(ra-a.depth,rb-b.depth));if(priceOverlap/Math.max(1e-9,Math.min(a.depth,b.depth))<.60)return false;return Math.abs(ra-rb)<=Math.max(a.tolerance*4,b.tolerance*4,Math.min(a.depth,b.depth)*.35)||overlap/Math.max(sa,sb)>=.80||(a.breakoutIndex!==undefined&&b.breakoutIndex!==undefined&&Math.abs(a.breakoutIndex-b.breakoutIndex)<=8);}; const ranked=result.map(pattern=>({pattern,score:quality(pattern)})).sort((a,b)=>rank(b.pattern)-rank(a.pattern)||(a.pattern.status==="breakout"&&b.pattern.status==="breakout"?(a.pattern.breakoutIndex??Infinity)-(b.pattern.breakoutIndex??Infinity):0)||b.score-a.score||a.pattern.confirmationIndex-b.pattern.confirmationIndex);const selected:RoundedPattern[]=[];for(const candidate of ranked){if(!selected.some(p=>redundant(p,candidate.pattern)))selected.push(candidate.pattern);}return selected.sort((a,b)=>a.confirmationIndex-b.confirmationIndex);
}
