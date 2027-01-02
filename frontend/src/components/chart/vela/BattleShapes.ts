import type { Edges } from "./BattleEdges";
type BattleItem=Edges & {targetTime?:number;t:number;p:number;t2?:number;label?:string;extend?:boolean;battleOrigin?:number};
type View={x:(t:number)=>number;y:(p:number)=>number;width:number};
export function battleShapes(c:View,item:BattleItem):any[]{
  const x=c.x(item.t),y=c.y(item.p);
  const start=item.battleOrigin==null?x:c.x(item.battleOrigin);
  const end=item.extend?c.width:c.x(item.t2??item.t);
  if(!Number.isFinite(x)||!Number.isFinite(y)||!Number.isFinite(end)||end<0)return [];
  const out:any[]=[];
  const line=(a:number,b:number,color:string,width:number)=>{
    const left=Math.max(0,a),right=Math.min(c.width,b);
    if(right>left)out.push({kind:"line",from:[left,y],to:[right,y],stroke:{color,width,dash:"dashed"},hit:false,front:true});
  };
  if(Number.isFinite(start)&&start<x)line(start,x,"#6795ad",1);
  line(x,end,"#38d5ff",2);
  if(x<c.width&&item.label)out.push({kind:"text",at:[Math.max(0,Number.isFinite(start)?start:x)+3,y-5],
    text:item.label,color:"#67e8f9",size:11,baseline:"bottom",hit:false,front:true});
  function drawTargets(){
    const a=Math.max(0,c.x(item.targetTime??item.t)),b=Math.min(c.width,end);
    if(!Number.isFinite(a)||b<=a)return;
    const labels:number[]=[];
    for(const [name,price] of [["Upper",item.upperTarget],["Lower",item.lowerTarget]] as const){
      if(price==null || !Number.isFinite(price))continue;
      const py=c.y(price);
      if(!Number.isFinite(py))continue;
      out.push({kind:"line",from:[a,py],to:[b,py],stroke:{color:"#64cde6",width:1},hit:false,front:true});
      const amount=Number(price.toFixed(4)).toString().split(".");
      const value=amount[0]+"."+(amount[1]??"").padEnd(2,"0");
      const text=name+" target $"+value;
      const pos=py+(price>item.p?-3:3);
      if(b-a<text.length*6+10 || labels.some(q=>Math.abs(q-pos)<12))continue;
      if(b-a<220 && Math.abs(pos-y)<17)continue;
      labels.push(pos);
      out.push({kind:"text",at:[b-4,pos],text,color:"#99e8f7",size:10,align:"right",
        baseline:price>item.p?"bottom":"top",hit:false,front:true});
    }
  }
  drawTargets();
  return out;
}
