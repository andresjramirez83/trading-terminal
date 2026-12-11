import { buildFxAnalysisResult } from "../analysis/AnalysisEngine";
import { DEFAULT_FX_ANALYSIS_SETTINGS, type FxAnalysisToolId } from "../analysis/AnalysisTypes";
import type { CleanBar } from "../ChartTypes";
export const ADALINE_TOOLS=[
 {id:"adaline.support",label:"FX Support Prediction",fx:"supportPrediction"},
 {id:"adaline.resistance",label:"FX Resistance Prediction",fx:"resistancePrediction"},
 {id:"adaline.demand",label:"FX Demand Zone",fx:"demandZone"},
 {id:"adaline.structure",label:"Manual Market Structure",fx:null}
] as const;
export function registerAdalineTools(define:(d:any)=>unknown){
 for(const tool of ADALINE_TOOLS){
   if(tool.fx===null){define({type:tool.id,label:tool.label,group:"adaline-tools",anchors:{min:2,max:100},style:{lineColor:"#eab308",lineWidth:2},placementHint:"Click swing points; double-click or Enter to finish",shapes:(c:any)=>{const pts=c.points.filter((p:any)=>p&&p.every(Number.isFinite));return pts.length<2?[]:[{kind:"path",points:pts,stroke:{color:c.style.lineColor,width:c.style.lineWidth}},...pts.map((p:any)=>({kind:"marker",at:p,shape:"circle",size:5,fill:c.style.lineColor}))];}});continue;}
   const fx=tool.fx as Exclude<FxAnalysisToolId,"none">, defaults=DEFAULT_FX_ANALYSIS_SETTINGS[fx];
   define({type:tool.id,label:tool.label,group:"adaline-tools",anchors:1,style:{lineColor:defaults.color,lineWidth:defaults.lineWidth},props:{opacity:defaults.opacity},placementHint:"Click an OHLC candle",timeExtent:()=>"all",autoscale:false,
     shapes:(c:any)=>{const a=c.anchors[0];if(!a)return [];const step=Math.max(1000,Number(c.proj?.barMs??60000));const nearby=c.bars(a.time-step,a.time+step);if(!nearby?.length)return [];const b=nearby.reduce((best:any,v:any)=>Math.abs(v.time-a.time)<Math.abs(best.time-a.time)?v:best);const bar:CleanBar={time:b.time/1000 as CleanBar["time"],open:b.open,high:b.high,low:b.low,close:b.close,volume:b.volume??0};const color=c.style?.lineColor??defaults.color;const result=buildFxAnalysisResult(fx,bar,[bar],{...DEFAULT_FX_ANALYSIS_SETTINGS,[fx]:{...defaults,color,opacity:Number(c.props.opacity??defaults.opacity)}});if(!result)return [];const x=c.x(b.time),right=c.width,out:any[]=[];if(!Number.isFinite(x))return out;if(result.zone)out.push({kind:"rect",from:[x,c.y(result.zone.high)],to:[right,c.y(result.zone.low)],fill:result.zone.fillColor,stroke:{color,width:1}});for(const l of result.lines){const y=c.y(l.price);if(!Number.isFinite(y))continue;out.push({kind:"line",from:[x,y],to:[right,y],stroke:{color,width:c.style?.lineWidth??2}});out.push({kind:"text",at:[Math.max(2,x+3),y-2],text:l.title,color,size:11,baseline:"bottom",front:true});}return out;}
   });
 }
}
