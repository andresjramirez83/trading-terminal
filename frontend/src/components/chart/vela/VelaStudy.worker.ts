import { withFiveMinuteTrap, type Story } from "./DemandStory";
import { fiveMinuteTrap } from "./FiveMinuteTrap";
import type { SwingHigh } from "./InternalProtectedHigh";
import { makeVelaStudies } from "./VelaStudyModel";
import type { CleanBar, StudyVisibility } from "../ChartTypes";
import type { VelaStudyContext } from "./VelaFeed";
// This worker belongs to one chart, symbol and timeframe.
let sourceEnd=0;
let source:ReturnType<typeof fiveMinuteTrap>;
type Request={id:number;bars:CleanBar[];fiveMinuteBars?:CleanBar[];visibility:StudyVisibility;timeframe:string;context:VelaStudyContext};
self.onmessage=(e:MessageEvent<Request>)=>{
  const {id,bars,visibility,timeframe,context,fiveMinuteBars}=e.data;
  try {
    const result:{story?:Story;highs:SwingHigh[]}={highs:[]};
    const warnings:string[]=[];
    const items=makeVelaStudies(bars,visibility,timeframe,context,
      (name,error)=>warnings.push(name+": "+String(error)),
      points=>{result.highs=points;},value=>{result.story=value;});
    if(timeframe==="15m" && fiveMinuteBars?.length && bars.length>=2){
      sourceEnd=Number(bars[bars.length-2].time)*1000+900000;
      source=undefined;
      try {source=fiveMinuteTrap(fiveMinuteBars,sourceEnd);}
      catch(error){warnings.push("5m trap unavailable "+String(error));}
    }
    if(result.story && timeframe==="15m" && sourceEnd===result.story.asOf){
      result.story=withFiveMinuteTrap(result.story,bars,source);
    }
    self.postMessage({id,items,warnings,...result});
  }catch(error){self.postMessage({id,error:error instanceof Error?error.message:String(error)});}
};
