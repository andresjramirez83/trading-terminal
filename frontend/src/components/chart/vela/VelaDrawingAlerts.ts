import { API_BASE } from "../../../services/api";
import type { ChartAlertDraft } from "../ChartAlertDialog";

type Point={time:number;price:number};
export type VelaAlertGeometry={
  id:string;
  type:"horizontal"|"trendline"|"rectangle"|"fibonacci";
  nativeType:string;
  price?:number;
  p1?:Point;
  p2?:Point;
  style?:{extendLeft:boolean;extendRight:boolean};
};
const names:Record<string,string>={hline:"Horizontal Line",hray:"Horizontal Ray",trendline:"Trendline",ray:"Ray",extendedline:"Extended Line",box:"Box Zone",fibretracement:"Fibonacci Retracement"};
const point=(value:any):Point|null=>{
  if(!value||value.time==null||value.price==null)return null;
  const time=Number(value.time),price=Number(value.price);
  return Number.isFinite(time)&&time>0&&Number.isFinite(price)&&price>0?{time,price}:null;
};

// The stored representation is separate from the native Vela drawing document.
// Never store automatic study overlays, execution drawings, or study-pane objects.
export function velaAlertGeometry(d:any):VelaAlertGeometry|null{
  if(!d||d.paneId!=="price"||typeof d.id!=="string"||!d.id||!names[d.type])return null;
  const a=point(d.anchors?.[0]),b=point(d.anchors?.[1]);
  if(!a)return null;
  const id="vela:"+d.id,nativeType=String(d.type);
  if(nativeType==="hline")return {id,type:"horizontal",nativeType,price:a.price};
  if(nativeType==="hray"){
    return {id,type:"trendline",nativeType,p1:a,p2:{time:a.time+60000,price:a.price},style:{extendLeft:false,extendRight:true}};
  }
  if(!b)return null;
  if(nativeType==="fibretracement")return {id,type:"fibonacci",nativeType,p1:a,p2:b};
  if(nativeType==="box"){
    const extend=d.props?.extend;
    return {id,type:"rectangle",nativeType,p1:a,p2:b,style:{
      extendLeft:d.style?.extendLeft===true||extend==="left"||extend==="both",
      extendRight:d.style?.extendRight===true||d.props?.extendRight===true||extend===true||extend==="right"||extend==="both"
    }};
  }
  if(a.time===b.time)return null; // no defined time slope for a vertical line
  const ascending=a.time<b.time;
  const extendFirst=nativeType==="extendedline"||d.style?.extendLeft===true;
  const extendSecond=nativeType==="extendedline"||nativeType==="ray"||d.style?.extendRight===true;
  return {id,type:"trendline",nativeType,p1:a,p2:b,style:{
    extendLeft:ascending?extendFirst:extendSecond,extendRight:ascending?extendSecond:extendFirst
  }};
}

export function velaAlertDraft(symbol:string,timeframe:string,g:VelaAlertGeometry):ChartAlertDraft{
  const base:ChartAlertDraft={symbol:symbol.toUpperCase(),timeframe,sourceType:g.type,sourceId:g.id,sourceLabel:names[g.nativeType]??g.type};
  if(g.type==="horizontal")return {...base,price:g.price};
  if(g.type==="rectangle"&&g.p1&&g.p2)return {...base,zoneLow:Math.min(g.p1.price,g.p2.price),zoneHigh:Math.max(g.p1.price,g.p2.price)};
  if(g.type==="fibonacci"&&g.p1&&g.p2)return {...base,fibStartPrice:g.p1.price,fibEndPrice:g.p2.price,fibDefaultLevel:0.618,fibDefaultZoneA:0.5,fibDefaultZoneB:0.618};
  return base;
}

const endpoint=(symbol:string)=>`${API_BASE}/chart/drawings/${encodeURIComponent(symbol.toUpperCase())}/vela-alerts`;
async function checked(response:Response){
  if(!response.ok)throw Error("Chart alert drawing sync failed (HTTP "+response.status+")");
  return response.json();
}
export async function loadVelaAlertGeometries(symbol:string):Promise<VelaAlertGeometry[]>{
  const data=await checked(await fetch(endpoint(symbol),{cache:"no-store"}));
  return (Array.isArray(data.drawings)?data.drawings:[]).filter((g:any)=>typeof g?.id==="string"&&g.id.startsWith("vela:"));
}
export async function saveVelaAlertGeometry(symbol:string,item:VelaAlertGeometry){
  await checked(await fetch(endpoint(symbol)+"/upsert",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({item})}));
}
export async function removeVelaAlertGeometry(symbol:string,id:string){
  await checked(await fetch(endpoint(symbol)+"/remove",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id})}));
}
