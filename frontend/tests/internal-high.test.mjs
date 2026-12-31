import test from "node:test";
import assert from "node:assert/strict";
import {internalHighBoxes} from "../src/components/chart/vela/InternalProtectedHigh.ts";

const sequence=[
 [ .855,1.02,.8332,.98 ],[ .9717,1,.896,.9634 ],
 [ .958,1.17,.9567,1.16 ],[1.16,1.19,1.06,1.0997],
 [1.1,1.1,1,1.08],[1.07,1.15,1.04,1.12],[1.12,1.13,1.06,1.09],
 [1.08,1.09,.9995,.9995],[.9995,1.06,.953,.9902],
 [.9906,1.02,.9646,.9801],[.9801,.9929,.9532,.9655],
 [.9654,1.0122,.96,1],[1,1.1,.9837,1.05],[1.05,1.16,.97,1.02],
 [1.03,1.06,1,1.02],[1.0202,1.05,.9603,.988],[.988,1.05,.96,.96],
 [.9598,.96,.6893,.8219],[.8225,.92,.82,.9146]
].map(([open,high,low,close],i)=>({time:i*900000,open,high,low,close}));
const show=rows=>internalHighBoxes(rows,"15m").filter(z=>z.t===3*900000);
test("VIVK sweep waits for a completed bearish break and draws from 1.17 to 1.19",()=>{
 assert.deepEqual(show(sequence.slice(0,-1)),[]);
 const [z]=show(sequence);
 assert.deepEqual([z.p,z.p2,z.extend,z.label],[1.17,1.19,true,"15m IPH 1.1700–1.1900"]);
 for(const close of [.896,.90]){
   const bars=structuredClone(sequence);
   bars[17].close=close;
   assert.deepEqual(show(bars),[]);
 }
});
test("equal high never sweeps and a sweep without a structural close waits",()=>{
 const rows=structuredClone(sequence);
 rows[3].high=1.17;
 assert.deepEqual(show(rows),[]);
 assert.deepEqual(show(sequence.slice(0,10)),[]);
});
test("retest preserves the high, a higher wick ends the original box without a label",()=>{
 const rows=structuredClone(sequence);
 rows.push({...rows.at(-1),high:1.19,time:19*900000},{...rows.at(-1),high:1.27,time:20*900000});
 assert.equal(show(rows)[0].extend,true);
 rows.push({...rows[18],time:21*900000});
 const [z]=show(rows);
 assert.deepEqual([z.t2,z.extend,z.label],[20*900000,false,""]);
});
