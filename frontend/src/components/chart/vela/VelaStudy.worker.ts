import type { Story } from "./DemandStory";
import type { SwingHigh } from "./InternalProtectedHigh";
import { makeVelaStudies } from "./VelaStudyModel";
import type { CleanBar, StudyVisibility } from "../ChartTypes";
import type { VelaStudyContext } from "./VelaFeed";
self.onmessage=(e:MessageEvent<{id:number;bars:CleanBar[];visibility:StudyVisibility;timeframe:string;context:VelaStudyContext}>)=>{
 const {id,bars,visibility,timeframe,context}=e.data;
 try { let story:Story|undefined;let highs:SwingHigh[]=[];const warnings:string[]=[];const items=makeVelaStudies(bars,visibility,timeframe,context,(name,error)=>warnings.push(`${name}: ${String(error)}`),points=>{highs=points;},value=>{story=value;});self.postMessage({id,items,warnings,highs,story}); }
 catch(error){ self.postMessage({id,error:error instanceof Error?error.message:String(error)}); }
};
