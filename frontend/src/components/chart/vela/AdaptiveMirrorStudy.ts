import type { CleanBar } from "../ChartTypes";

// Experimental ratios are unchanged. Only completed, traded 1m bars are used.
export type AdaptiveMirrorZone = { start:number; end:number; low:number; high:number; active:boolean; day:string; reason:string };
export type AdaptiveMirrorResult = { zone?:AdaptiveMirrorZone; status:string; reference:number; maxGap:number; bars:number; asOf:number; day:string };
const et = new Intl.DateTimeFormat("en-CA", {timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
export function adaptiveMirrorResult(input:readonly CleanBar[]):AdaptiveMirrorResult {
  const rows=[...new Map(input.filter(b=>[Number(b.time),b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite)&&Math.min(b.open,b.high,b.low,b.close,b.volume)>0&&b.high>=b.low).map(b=>[Number(b.time),b])).values()].map(b=>{
    const time=Number(b.time), p=et.formatToParts(time*1000), get=(k:string)=>p.find(x=>x.type===k)?.value??"";
    return {...b,time,day:`${get("year")}-${get("month")}-${get("day")}`,minute:Number(get("hour"))*60+Number(get("minute"))};
  }).filter(b=>b.minute>=240&&b.minute<1200).sort((a,b)=>a.time-b.time);
  let reference=0,referenceTime=0,regularClose=0,regularTime=0,day="",pv=0,vol=0;
  let anchor=-1,anchorRef=0,attempted=false,zone:AdaptiveMirrorZone|undefined,peak=0,maxGap=-Infinity,status="no eligible 1m bars";
  let gapPV=0,gapVol=0,wick=0,body=0,count=0;
  const retire=(reason:string,at:number)=>{if(zone?.active){zone.active=false;zone.reason=reason;zone.end=Math.max(zone.start,Math.min(zone.end,at));}};
  const reset=()=>{anchor=-1;attempted=false;maxGap=-Infinity;gapPV=0;gapVol=0;wick=0;body=0;count=0;status=reference>0?"waiting for 15% gap":"prior RTH close missing";};
  for(let i=0;i<rows.length;i++){
    const b=rows[i];
    if(b.day!==day){retire("session ended",rows[i-1]?.time+60||b.time);day=b.day;pv=0;vol=0;reference=regularClose;referenceTime=regularTime;reset();}
    if(b.minute>=960&&regularTime>referenceTime){retire("RTH ended",b.time);reference=regularClose;referenceTime=regularTime;reset();}
    if(b.minute>=945&&b.minute<960){regularClose=b.close;regularTime=b.time;}
    if(reference>0&&b.time-referenceTime>7*86400){reference=0;status="prior RTH close stale";}
    if(reference>0)maxGap=Math.max(maxGap,100*(b.close/reference-1));
    pv+=(b.high+b.low+b.close)/3*b.volume;vol+=b.volume;
    if(!attempted&&anchor<0&&reference>0&&b.close>=1.15*reference&&anchorRef!==referenceTime){anchor=i;anchorRef=referenceTime;status="collecting 15m expansion";}
    if(anchor<0||attempted){
      if(zone?.active&&anchor>=0&&attempted){
        if(b.time>=rows[anchor].time+7200){retire("120m expired",rows[anchor].time+7200);status="120m expired";}
        else if(b.high>peak){retire("new high",b.time);status="new high";}
        else zone.end=b.time+60;
      }
      continue;
    }
    const cutoff=rows[anchor].time+900;
    if(b.time<cutoff){wick=Math.max(wick,b.high);body=Math.max(body,b.open,b.close);gapPV=pv;gapVol=vol;count++;}
    if(b.time+60<cutoff)continue;
    attempted=true;
    if(count<3){status="fewer than 3 traded bars in 15m";continue;}
    const center=gapPV/gapVol;
    if(!Number.isFinite(center)||center<=0){status="VWAP unavailable";continue;}
    if(body<rows[anchor].open*1.05){status="15m body expansion below 5%";continue;}
    if(body<=center||wick<=center){status="15m high not above VWAP";continue;}
    const exp=100*(wick/center-1);
    if(exp>=50){status=`${exp.toFixed(1)}% expansion outside model (<50%)`;continue;}
    const [wr,br]=exp<10?[.516,.673]:exp<25?[.263,.490]:[-.312,-.378];
    const a=center-wr*(wick-center),c=center-br*(body-center),low=Math.min(a,c),high=Math.max(a,c);
    if(low<=0||!Number.isFinite(high)){status="invalid projected price";continue;}
    peak=wick;
    // If the first trade after the window arrives late, do not issue a retroactive zone.
    const start=Math.max(cutoff,b.time+60);
    if(start>=rows[anchor].time+7200){status="15m window discovered after expiration";continue;}
    if(b.time>=cutoff&&b.high>peak){status="new high before projection could issue";continue;}
    zone={start,end:start,low,high,active:true,day,reason:"active"};status=`active (${exp.toFixed(1)}% expansion)`;
  }
  if(anchor<0&&reference>0&&Number.isFinite(maxGap))status=`no 15% gap (max ${maxGap.toFixed(1)}%)`;
  const asOf=rows.length?rows[rows.length-1].time+60:0;
  return {zone,status,reference,maxGap:Number.isFinite(maxGap)?maxGap:0,bars:rows.length,asOf,day};
}
export function adaptiveMirrorZone(input:readonly CleanBar[]):AdaptiveMirrorZone|undefined {return adaptiveMirrorResult(input).zone;}
