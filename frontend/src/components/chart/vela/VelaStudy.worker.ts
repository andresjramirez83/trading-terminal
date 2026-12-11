import { makeVelaStudies } from "./VelaStudyModel";
import type { CleanBar, StudyVisibility } from "../ChartTypes";
import type { VelaStudyContext } from "./VelaFeed";
self.onmessage=(e:MessageEvent<{id:number;bars:CleanBar[];visibility:StudyVisibility;timeframe:string;context:VelaStudyContext}>)=>{
 const {id,bars,visibility,timeframe,context}=e.data;
 try { const warnings:string[]=[];const items=makeVelaStudies(bars,visibility,timeframe,context,(name,error)=>warnings.push(`${name}: ${String(error)}`));self.postMessage({id,items,warnings}); }
 catch(error){ self.postMessage({id,error:error instanceof Error?error.message:String(error)}); }
};
