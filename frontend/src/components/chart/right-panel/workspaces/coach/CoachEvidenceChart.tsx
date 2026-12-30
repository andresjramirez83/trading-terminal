import { barAt, clock, price, type ReviewBar, type Evidence } from "./CoachReviewModel";

type Fill = { label: string; time: number | null; price: number; color: string };
type Markup = Evidence & { number: number };
const markupColor=(f:Evidence)=>f.id==="bear"?"#f16b78":f.id==="bull"?"#36d7ac":f.tone==="warn"?"#efad65":f.tone==="good"?"#36d7ac":"#81b8ff";
type Level = { label: string; price: number; color: string };
export default function CoachEvidenceChart({bars, fills=[], levels=[], evidence, annotations=[], onAnnotation, compact=false}: {bars:ReviewBar[]; fills?:Fill[]; levels?:Level[]; evidence?:Evidence; annotations?:Markup[]; onAnnotation?:(id:string)=>void; compact?:boolean}) {
  if(!bars.length) return <div className="cr-chart-empty">No matching historical candles available.</div>;
  const events=annotations.map(f=>({...f,index:barAt(bars,f.time)})).filter(f=>f.index>=0);
  const groups=new Map<number,typeof events>();
  for(const f of events){const list=groups.get(f.index)??[];list.push(f);groups.set(f.index,list);}
  const w=compact?560:960,h=compact?244:events.length?510:420,left=15,right=w-103,top=events.length&&!compact?112:24,priceBottom=h-105,volTop=h-83,volBottom=h-28;
  const idx=barAt(bars,evidence?.time??null);
  const marks=fills.map(f=>({...f,index:barAt(bars,f.time)})).filter(f=>f.index>=0&&Number.isFinite(f.price)&&f.price>0);
  const visibleLevels=levels.filter(l=>Number.isFinite(l.price)&&l.price>0);
  const ep=idx>=0&&typeof evidence?.price==="number"&&evidence.price>0&&Number.isFinite(evidence.price)?evidence.price:null;
  const zone=idx>=0?evidence?.zone:undefined;
  const values=[...bars.flatMap(b=>[b.high,b.low]),...marks.map(m=>m.price),...visibleLevels.map(l=>l.price),...(ep!=null?[ep]:[]),...(zone?[zone.low,zone.high]:[]),...events.flatMap(f=>[...(typeof f.price==="number"&&Number.isFinite(f.price)&&f.price>0?[f.price]:[]),...(f.zone?[f.zone.low,f.zone.high]:[])])];
  const lo=Math.min(...values),hi=Math.max(...values),pad=Math.max((hi-lo)*.09,hi*.001,0.00005),min=lo-pad,max=hi+pad;
  const dx=(right-left)/bars.length, x=(i:number)=>left+(i+.5)*dx, y=(p:number)=>priceBottom-(p-min)/(max-min)*(priceBottom-top);
  const volumeMax=Math.max(1,...bars.map(b=>b.volume??0));
  const color=(b:ReviewBar)=>b.close>=b.open?"#2ac6a4":"#f16b78";
  const eventColor=evidence?.tone==="warn"?"#efad65":evidence?.tone==="good"?"#36d7ac":"#81b8ff";
  const grid=Array.from({length:5},(_,i)=>min+(max-min)*i/4);
  const ticks=[...new Set([0,Math.floor((bars.length-1)/3),Math.floor((bars.length-1)*2/3),bars.length-1])];
  // Keep leader labels in separate lanes; densely grouped findings share one callout.
  const laneEnds=[left-10,left-10,left-10,left-10];
  const callouts=[...groups.entries()].sort((a,b)=>a[0]-b[0]).map(([i,fs])=>{
    const first=fs.find(f=>f.id===evidence?.id)??fs[0];
    const full=`${fs.map(f=>f.number).join(", ")} · ${first.title}${fs.length>1?` +${fs.length-1}`:""}`;
    const label=full.length>43?full.slice(0,40)+"…":full;
    const width=Math.min(252,Math.max(36,label.length*5.8+14));
    let lx=Math.max(left,Math.min(right-width,x(i)-width/2));
    let lane=laneEnds.findIndex(e=>e+5<=lx);
    if(lane<0){lane=laneEnds.indexOf(Math.min(...laneEnds));lx=Math.max(lx,laneEnds[lane]+5);}
    const show=lx+width<=right;
    if(show)laneEnds[lane]=lx+width;
    return {i,fs,first,full,label,width,lx,lane,show};
  });
  return <svg className="cr-svg" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={evidence?`${evidence.title}: historical candles and volume` : "Historical candlestick chart with recorded trade levels"} xmlns="http://www.w3.org/2000/svg">
    <rect width={w} height={h} rx="9" fill="#101317"/>
    {grid.map(p=><g key={p}><line x1={left} x2={right} y1={y(p)} y2={y(p)} stroke="#293039" strokeWidth=".8"/><text x={right+7} y={y(p)+4} fontSize="11" fill="#a0aab7">{price(p)}</text></g>)}
    <line x1={left} x2={right} y1={volTop-6} y2={volTop-6} stroke="#303843"/>
    <text x={left} y={volTop+8} fontSize="10" fill="#97a4b3">Volume</text>
    {zone&&<g><rect x={left} y={y(zone.high)} width={right-left} height={Math.max(1,y(zone.low)-y(zone.high))} fill="#51bdab" fillOpacity=".13" stroke="#51bdab" strokeDasharray="4 3"/><text x={left+5} y={Math.min(priceBottom-2,y(zone.high)+12)} fontSize="10" fill="#82dbc8">Recorded zone</text></g>}
    {idx>=0&&<g><rect x={x(idx)-Math.max(dx/2,5)} y={top} width={Math.max(dx,10)} height={volBottom-top} fill={eventColor} fillOpacity=".12" stroke={eventColor} strokeDasharray="3 3"/><path d={`M${x(idx)-5},${top-10} L${x(idx)+5},${top-10} L${x(idx)},${top-2} Z`} fill={eventColor}/></g>}
    {events.filter(f=>f.zone&&f.id!==evidence?.id).map(f=><rect key={`zone-${f.id}`} x={Math.max(left,x(f.index)-dx*3)} y={y(f.zone!.high)} width={Math.min(right,x(f.index)+dx*5)-Math.max(left,x(f.index)-dx*3)} height={Math.max(1,y(f.zone!.low)-y(f.zone!.high))} fill={markupColor(f)} fillOpacity=".11" stroke={markupColor(f)} strokeDasharray="4 3"/>)}
    {bars.map((b,i)=><g key={b.time}>
      <title>{`${clock(b.time,true)} PT · O ${price(b.open)} H ${price(b.high)} L ${price(b.low)} C ${price(b.close)} · Volume ${b.volume?.toLocaleString()??"unavailable"}`}</title>
      <line x1={x(i)} x2={x(i)} y1={y(b.high)} y2={y(b.low)} stroke={color(b)} strokeWidth={dx<3?.7:1.25}/>
      <rect x={x(i)-Math.max(.5,dx*.32)} y={Math.min(y(b.open),y(b.close))} width={Math.max(1,dx*.64)} height={Math.max(1.4,Math.abs(y(b.open)-y(b.close)))} fill={color(b)}/>
      {b.volume!=null&&<rect x={x(i)-Math.max(.5,dx*.32)} y={volBottom-(b.volume/volumeMax)*(volBottom-volTop-10)} width={Math.max(1,dx*.64)} height={(b.volume/volumeMax)*(volBottom-volTop-10)} fill={idx===i&&evidence?.volume?eventColor:color(b)} opacity={idx===i?1:.55}/>}
    </g>)}
    {visibleLevels.map(l=><g key={l.label}><line x1={left} x2={right} y1={y(l.price)} y2={y(l.price)} stroke={l.color} strokeWidth="1.15" strokeDasharray="5 4"/><text x={right+7} y={y(l.price)+4} fontSize="10" fontWeight="700" fill={l.color} stroke="#101317" strokeWidth="3" paintOrder="stroke">{l.label} {price(l.price)}</text></g>)}
    {ep!=null&&<g><line x1={Math.max(left,x(idx)-dx*3)} x2={Math.min(right,x(idx)+dx*3)} y1={y(ep)} y2={y(ep)} stroke={eventColor} strokeWidth="2" strokeDasharray="3 2"/><circle cx={x(idx)} cy={y(ep)} r="4" fill="#101317" stroke={eventColor} strokeWidth="2"/><text x={Math.min(right-55,x(idx)+8)} y={Math.max(top+10,y(ep)-9)} fontSize="10" fontWeight="700" fill={eventColor} stroke="#101317" strokeWidth="3" paintOrder="stroke">{price(ep)}</text></g>}
    {marks.map((m,i)=><g key={m.label}><circle cx={x(m.index)} cy={y(m.price)} r="4.5" fill={m.color} stroke="#101317" strokeWidth="1.5"/><text x={Math.min(right-65,Math.max(left+3,x(m.index)+8))} y={Math.max(top+10,Math.min(priceBottom-2,y(m.price)+(i%2?16:-9)))} fontSize="11" fontWeight="700" fill={m.color} stroke="#101317" strokeWidth="3" paintOrder="stroke">{m.label} {price(m.price)}</text></g>)}
    {callouts.map(({i,fs,first,label,width,lx,lane,show})=>{
      const c=markupColor(first),b=bars[i],ax=x(i),ay=y(b.high),ly=8+lane*24;
      return <g key={`markup-${i}`}>
        <title>{fs.map(f=>`${f.number}. ${f.title}: ${f.text}`).join("\n")}</title>
        <line x1={ax} x2={ax} y1={top} y2={volBottom} stroke={c} opacity=".38" strokeDasharray="3 4"/>
        <ellipse cx={ax} cy={(y(b.low)+ay)/2} rx={Math.max(5,dx*.65)} ry={Math.max(5,(y(b.low)-ay)/2+3)} fill="none" stroke={c} strokeWidth="1.5"/>
        {fs.filter(f=>f.volume&&b.volume!=null).map(f=><rect key={f.id} x={ax-Math.max(3,dx*.5)} y={volBottom-(b.volume!/volumeMax)*(volBottom-volTop-10)-3} width={Math.max(6,dx)} height={(b.volume!/volumeMax)*(volBottom-volTop-10)+3} fill="none" stroke={markupColor(f)} strokeWidth="1.5"/>)}
        {fs.filter(f=>typeof f.price==="number"&&Number.isFinite(f.price)&&f.price>0).map(f=><g key={f.id}><line x1={Math.max(left,ax-dx*3)} x2={Math.min(right,ax+dx*5)} y1={y(f.price!)} y2={y(f.price!)} stroke={markupColor(f)} strokeDasharray="3 2"/><circle cx={ax} cy={y(f.price!)} r="3" fill={markupColor(f)}/></g>)}
        {show&&<g onClick={()=>onAnnotation?.(first.id)} style={{cursor:onAnnotation?"pointer":undefined}}><path d={`M${lx+width/2},${ly+18} L${ax},${top-5} L${ax},${ay-4}`} stroke={c} strokeWidth="1" fill="none" opacity=".8"/><rect x={lx} y={ly} width={width} height="19" rx="4" fill="#202830" stroke={c} strokeOpacity=".8"/><text x={lx+6} y={ly+13} fill={c} fontSize="10" fontWeight="650">{label}</text></g>}
        {!show&&<g onClick={()=>onAnnotation?.(first.id)} style={{cursor:onAnnotation?"pointer":undefined}}><circle cx={ax} cy={top-9} r="8" fill="#202830" stroke={c}/><text x={ax} y={top-6} textAnchor="middle" fill={c} fontSize="8">{first.number}</text></g>}
      </g>;
    })}
    {ticks.map(i=><text key={i} x={Math.min(right-33,Math.max(left+26,x(i)))} y={h-10} textAnchor="middle" fontSize="10" fill="#a0aab7">{clock(bars[i].time)}</text>)}
    <text x={w-25} y={h-10} textAnchor="end" fontSize="10" fill="#a0aab7">PT · 1m</text>
  </svg>;
}
