import type { CleanBar } from "./ChartTypes";
import type { LiquidityContextHistory } from "./LiveDataEngine";
export function aggregateLiquidityHistory(input:LiquidityContextHistory["bars"],timeframe:"4h"|"1d"|"1w",asOf:number):LiquidityContextHistory["bars"]{
  const formatter=new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
  const sorted=input.filter(item=>item.closedAt<=asOf&&item.bar.volume>0).slice().sort((a,b)=>Number(a.bar.time)-Number(b.bar.time));
  if(!sorted.length) return [];
  const coveredThrough=sorted[sorted.length-1].closedAt;
  const groups=new Map<number,{bar:CleanBar;closedAt:number}>();
  for(const item of sorted){
    const time=Number(item.bar.time);
    const parts=formatter.formatToParts(new Date(time*1000));
    const part=(name:string)=>Number(parts.find(p=>p.type===name)?.value);
    const hour=part("hour");
    if(hour<4||hour>=20||part("minute")!==0||part("second")!==0) continue;
    const weekday=new Date(Date.UTC(part("year"),part("month")-1,part("day"))).getUTCDay();
    if(weekday===0||weekday===6) continue;
    const dayStart=time-(hour-4)*3600;
    const start=timeframe==="4h"?time-(hour%4)*3600:timeframe==="1d"?dayStart:dayStart-(weekday-1)*86400;
    const end=start+(timeframe==="4h"?14400:timeframe==="1d"?57600:403200);
    // Daily liquidity is locked by the exchange session close, even if
    // there were no trades in the last hour (or no overnight trades yet).
    if(end>asOf||(timeframe!=="1d"&&end>coveredThrough)||item.closedAt>end) continue;
    const existing=groups.get(start);
    if(existing){
      existing.bar.high=Math.max(existing.bar.high,item.bar.high);
      existing.bar.low=Math.min(existing.bar.low,item.bar.low);
      existing.bar.close=item.bar.close;
      existing.bar.volume+=item.bar.volume;
    }else{
      groups.set(start,{bar:{...item.bar,time:start as CleanBar["time"]},closedAt:end});
    }
  }
  const results=[...groups.values()].sort((a,b)=>Number(a.bar.time)-Number(b.bar.time));
  return results.slice(1);
}

