import type { CleanBar } from "../ChartTypes";

// Experimental frozen 15-minute mirror, matching the research ratios.
export type AdaptiveMirrorZone = { start: number; end: number; low: number; high: number; active: boolean };
const et = new Intl.DateTimeFormat("en-CA", {timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
export function adaptiveMirrorZone(input: readonly CleanBar[]): AdaptiveMirrorZone | undefined {
  const rows = input.filter(b => [Number(b.time),b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite) && Math.min(b.open,b.high,b.low,b.close,b.volume)>0 && b.high>=b.low).map(b=>{
    const time=Number(b.time); const p=et.formatToParts(time*1000); const get=(k:string)=>p.find(x=>x.type===k)?.value??"";
    return {...b,time,day:`${get("year")}-${get("month")}-${get("day")}`,minute:Number(get("hour"))*60+Number(get("minute"))};
  }).filter(b=>b.minute>=240&&b.minute<1200).sort((a,b)=>a.time-b.time);
  let reference=0, referenceTime=0, regularClose=0, regularTime=0, day="", pv=0, vol=0;
  let anchor=-1, anchorRef=0, attempted=false, zone:AdaptiveMirrorZone|undefined, peak=0;
  for(let i=0;i<rows.length;i++){
    const b=rows[i];
    if(b.day!==day){
      if(zone?.active){zone.active=false;}
      day=b.day;pv=0;vol=0;anchor=-1;attempted=false;
      reference=regularClose;referenceTime=regularTime;
    }
    if(b.minute>=960&&regularTime>referenceTime){
      reference=regularClose;referenceTime=regularTime;anchor=-1;attempted=false;
      if(zone?.active)zone.active=false;
    }
    if(b.minute>=945&&b.minute<960){regularClose=b.close;regularTime=b.time;}
    pv+=(b.high+b.low+b.close)/3*b.volume;vol+=b.volume;
    if(!attempted&&anchor<0&&reference>0&&b.time-referenceTime<=7*86400&&b.close>=1.15*reference&&anchorRef!==referenceTime){
      anchor=i;anchorRef=referenceTime;
    }
    if(anchor>=0&&!attempted&&b.time>=rows[anchor].time+14*60){
      attempted=true;
      const w=rows.slice(anchor,i+1).filter(x=>x.time<rows[anchor].time+900);
      if(w.length<3)continue;
      const wick=Math.max(...w.map(x=>x.high)),body=Math.max(...w.map(x=>Math.max(x.open,x.close))),center=(pv-(b.time>=rows[anchor].time+900?(b.high+b.low+b.close)/3*b.volume:0))/(vol-(b.time>=rows[anchor].time+900?b.volume:0));
      if(body<w[0].open*1.05||body<=center||wick<=center)continue;
      const exp=100*(wick/center-1);
      if(exp>=50)continue;
      const [wr,br]=exp<10?[.516,.673]:exp<25?[.263,.490]:[-.312,-.378];
      const a=center-wr*(wick-center),c=center-br*(body-center);
      const low=Math.min(a,c),high=Math.max(a,c);
      if(low<=0||!Number.isFinite(high))continue;
      peak=wick;const start=Math.max(rows[anchor].time+900,b.time+60);zone={start,end:start+60,low,high,active:true};
    }else if(zone?.active&&anchor>=0&&attempted){
      if(b.time>rows[anchor].time+120*60||b.high>peak){zone.active=false;zone.end=Math.max(zone.start+60,Math.min(b.time,rows[anchor].time+120*60));}
      else zone.end=Math.max(zone.start+60,b.time+60);
    }
  }
  return zone;
}
