import {buildCanonicalStructureSnapshot} from '../src/components/chart/studies/StructureStudy';
import {buildGapCampaignLiquidityBlocks} from '../src/components/chart/analysis/LiquiditySweepEngine';
import * as readline from 'node:readline';
const rl=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
for await(const line of rl){try {
 const q=JSON.parse(line), raw=q.bars, out=[];
 for(const sec of [60,300]) {
  const m=new Map<number,any>();for(const b of raw){const k=Math.floor(b.time/sec)*sec;if(k+sec>q.decision)continue;const a=m.get(k);if(a){a.high=Math.max(a.high,b.high);a.low=Math.min(a.low,b.low);a.close=b.close;a.volume+=b.volume;}else m.set(k,{...b,time:k});}
  const bars=[...m.values()].slice(-650);if(bars.length<5)continue;const last=bars[bars.length-1];const p=[...bars,{...last,time:last.time+sec,open:last.close,high:last.close,low:last.close,close:last.close,volume:0}];
  const s=buildCanonicalStructureSnapshot(p);const end=Math.min(s.asOfIndex,bars.length-1);
  const points=s.confirmedPoints.filter(x=>x.confirmationIndex<=end&&x.index<=end);
  const active=buildGapCampaignLiquidityBlocks(p,s).filter(x=>Math.max(x.confirmationIndex,x.structureConfirmationIndex??x.confirmationIndex)<=end&&x.zoneLow!=null&&x.zoneHigh!=null&&x.zoneHigh>x.zoneLow&&(x.zoneInvalidationIndex==null||x.zoneInvalidationIndex>end));
  const live=points.filter(x=>!bars.slice(x.index+1,end+1).some(b=>b.volume>0&&(x.side==='high'?b.high>x.wickPrice+1e-9:b.low<x.wickPrice-1e-9)));
  const high=live.filter(x=>x.side==='high'&&x.wickPrice>q.price).sort((a,b)=>a.wickPrice-b.wickPrice)[0];const low=live.filter(x=>x.side==='low'&&x.wickPrice<q.price).sort((a,b)=>b.wickPrice-a.wickPrice)[0];
  out.push({tf:sec===60?'1m':'5m',high:high?.wickPrice??null,low:low?.wickPrice??null,latest:points.slice(-8).map(x=>({side:x.side,label:x.label,layer:x.layer,price:x.wickPrice,time:bars[x.index]?.time})),blocks:active.map(x=>({side:x.side,layer:x.layer,role:x.legRole,low:x.zoneLow,high:x.zoneHigh,sweep:bars[x.sweepIndex]?.time})).slice(-30)});
 }
 console.log(JSON.stringify({out}));
}catch(e){console.log(JSON.stringify({error:String(e)}));}}
