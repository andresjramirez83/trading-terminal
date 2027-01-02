import type { CleanBar } from "../ChartTypes";
import { buildCanonicalStructureSnapshot } from "../studies/StructureStudy";
import { chartDemandZones } from "../DemandZoneEngine";
import { protectionBoxes } from "./OriginalProtectedLow";
import { demandStory } from "./DemandStory";

// Use the same native data window, demand cutoff and closed-bar convention
// as the 5m chart. Never infer a smaller candle from the 15m OHLC.
export function fiveMinuteTrap(rows:CleanBar[],endMs:number){
  const closed=rows.filter(b=>Number(b.time)*1000+300000<=endMs).slice(-1499);
  const last=closed.at(-1);
  if(!last || closed.length<3)return;
  const bars=[...closed,{...last,time:(Number(last.time)+300) as CleanBar["time"],
    open:last.close,high:last.close,low:last.close,volume:0}];
  const bases=protectionBoxes(bars.map(b=>({...b,time:Number(b.time)*1000})),"5m");
  const window=bars.slice(-1000);
  const snap=buildCanonicalStructureSnapshot(window);
  const zones=chartDemandZones(window,snap,bases.length?Math.min(...bases.map(b=>b.t)):null);
  return demandStory(window,"5m",snap,zones.map(d=>d.zone))?.trap;
}
