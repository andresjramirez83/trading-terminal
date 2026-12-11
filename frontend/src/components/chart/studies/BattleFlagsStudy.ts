import type {CleanBar} from "../ChartTypes";
import type {buildCanonicalStructureSnapshot} from "./StructureStudy";
export interface BattleFlag {index:number;confirmationIndex:number;side:"bull"|"bear";referencePrice:number;wickPrice:number;kind:"capture"|"sweep"|"developing-sweep";}
export function detectBattleFlags(bars:readonly CleanBar[],snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>,structuralTakeovers=false):BattleFlag[]{
 const eps=1e-9,last=Math.min(bars.length-1,snapshot.asOfIndex);
 const flags=new Map<number,BattleFlag>();
 const add=(f:BattleFlag)=>{const anchor=points.find(p=>p.index===f.index);if(!anchor)return;f={...f,confirmationIndex:Math.max(f.confirmationIndex,anchor.confirmationIndex)};if(f.confirmationIndex>last)return;const old=flags.get(f.index);if(!old||(old.side==="bull"&&f.side==="bear")||(old.side===f.side&&f.referencePrice>old.referencePrice))flags.set(f.index,f);};
 const points=snapshot.confirmedPoints.filter(p=>p.side==="high"&&p.layer==="major"&&["TH","mH","mHH","mLH"].includes(p.label)&&p.confirmationIndex<=last);
 for(const p of points){
  for(let i=p.confirmationIndex+1;i<=last;i++){
   const b=bars[i];if(b.volume<=0||b.high<=p.wickPrice+eps)continue;
   if(b.close>p.wickPrice+eps)break;
   if(b.close<p.wickPrice-eps){add({index:i,confirmationIndex:i,side:"bear",referencePrice:p.wickPrice,wickPrice:b.high,kind:"sweep"});break;}
  }
 }
 for(const e of snapshot.breaks){
  if(e.side!=="high"||e.layer!=="major"||!["BOS","mBOS"].includes(e.label)||e.index>last)continue;
  const p=points.find(x=>x.index===e.referenceIndex&&x.confirmationIndex<=e.index);
  const b=bars[e.index];if(!p||!b||b.volume<=0||b.close<=p.wickPrice+eps)continue;
  add({index:e.index,confirmationIndex:e.index,side:"bull",referencePrice:p.wickPrice,wickPrice:b.high,kind:"capture"});
 }
 for(const p of points){
  const i=p.index,b=bars[i];let j=i-1;while(j>=0&&bars[j].volume<=0)j--;let k=j-1;while(k>=0&&bars[k].volume<=0)k--;
  if(!b||b.volume<=0||k<0)continue;
  const prev=bars[j];
  if(prev.close<=prev.open||prev.close<=bars[k].high+eps||b.high<=prev.high+eps||b.close>=prev.high-eps)continue;
  add({index:i,confirmationIndex:p.confirmationIndex,side:"bear",referencePrice:prev.high,wickPrice:b.high,kind:"developing-sweep"});
 }
 if(structuralTakeovers){const turns=snapshot.breaks.filter(e=>e.layer==="major"&&e.label==="mCHoCH"&&e.index<=last).sort((a,b)=>a.index-b.index);for(const e of turns.filter(e=>e.side==="low")){const start=turns.filter(x=>x.side==="high"&&x.index<e.index).at(-1)?.index??-1;const p=points.filter(x=>x.index>=start&&x.index<e.index&&x.confirmationIndex<=e.index).sort((a,b)=>b.wickPrice-a.wickPrice||b.index-a.index)[0];if(p&&flags.get(p.index)?.side!=="bear")add({index:p.index,confirmationIndex:e.index,side:"bear",referencePrice:p.wickPrice,wickPrice:p.wickPrice,kind:"capture"});}}return [...flags.values()].sort((a,b)=>a.index-b.index);
}

export function detectBattleOwnershipFlags(bars:readonly CleanBar[],snapshot:ReturnType<typeof buildCanonicalStructureSnapshot>,structuralTakeovers=false):BattleFlag[]{
 const last=Math.min(bars.length-1,snapshot.asOfIndex),eps=1e-9;
 const events=detectBattleFlags(bars,snapshot,structuralTakeovers);
 const result=new Map<number,BattleFlag>();
 for(const p of snapshot.confirmedPoints){
  if(p.layer!=="major"||p.side!=="high"||!["TH","mH","mHH","mLH"].includes(p.label)||p.confirmationIndex>last||!bars[p.index])continue;
  const captured=events.find(e=>e.index===p.index&&e.side==="bear");
  if(captured){result.set(p.index,captured);continue;}
  let flag:BattleFlag={index:p.index,confirmationIndex:p.confirmationIndex,side:"bull",referencePrice:p.wickPrice,wickPrice:p.wickPrice,kind:"capture"};
  for(let i=p.index+1;i<=last;i++){
   const b=bars[i];if(!b||b.volume<=0||b.high<=p.wickPrice+eps)continue;
   if(b.close>p.wickPrice+eps)break;
   if(b.close<p.wickPrice-eps){flag={...flag,side:"bear",kind:"sweep",confirmationIndex:Math.max(i,p.confirmationIndex)};break;}
  }
  result.set(p.index,flag);
 }
 return [...result.values()].sort((a,b)=>a.index-b.index);
}
