import test from 'node:test'
import assert from 'node:assert/strict'
import {battleShapes} from '../src/components/chart/vela/BattleShapes.ts'
import { registerHooks as registerEdges } from 'node:module'
const edgeResolver=registerEdges({resolve(s,c,next){return next(s==="./BattleEdges"?s+".ts":s,c)}})
const {bodyLines}=await import('../src/components/chart/vela/BodyBattle.ts')
edgeResolver.deregister()
const view={x:t=>t/1000,y:p=>p,width:1000}
test('body level appears only after confirmation and connects back to its origin',()=>{
 const rows=[[3,3.3,2.9,3.2],[3.235,3.88,3,3.73],[3.72,4.19,3.42,4.07],
 [4.07,4.1,3.44,3.6],[3.625,4.29,3.43,4.25],[4.2,4.3,3.72,4.1],[4,4,3.5,3.6]]
 .map(([open,high,low,close],time)=>({open,high,low,close,time}))
 assert.equal(bodyLines(rows,3).length,0)
 const active=battleShapes(view,bodyLines(rows,4)[0])
 assert.deepEqual(active.slice(0,2).map(l=>[l.from[0],l.to[0]]),[[1,4],[4,1000]])
 assert.ok(active.slice(0,2).every(l=>l.front&&l.stroke.dash==='dashed'))
 const old=battleShapes(view,bodyLines(rows,6)[0])
 assert.equal(old[1].to[0],6)
 assert.match(old[2].text,/3\.72-3\.73/)
})
test('full CPOP worker to drawing replay',{skip:process.env.ADALINE_WORKER_CHECK!=='1'},async()=>{
 const {build}=await import('esbuild')
 const {runInNewContext}=await import('node:vm')
 const bundle=await build({entryPoints:['src/components/chart/vela/VelaStudy.worker.ts'],bundle:true,platform:'browser',format:'iife',write:false})
 let output
 const self={postMessage:v=>output=v}
 runInNewContext(bundle.outputFiles[0].text,{self,console,performance,TextEncoder,TextDecoder,URL,setTimeout,clearTimeout})
 const rows=[]
 for(const day of ['29','30','31']){
   const date='2026-12-'+day
   const response=await fetch('http://127.0.0.1:8000/bars?symbol=CPOP&timeframe=5m&session=extended&date='+date+'&limit=5000',{signal:AbortSignal.timeout(20000)})
   assert.ok(response.ok)
   const data=await response.json()
   assert.equal(data.trading_date,date)
   for(const b of data.bars)rows.push({...b,time:b.time>1e11?b.time/1000:b.time})
 }
 rows.sort((a,b)=>a.time-b.time)
 const at=t=>Date.parse('2026-12-31T'+t+':00-08:00')
 for(const cutoff of ['08:55','16:55']){
   const bars=rows.filter(b=>b.time*1000<at(cutoff)).slice(-999)
   bars.push({...bars.at(-1),time:at(cutoff)/1000})
   self.onmessage({data:{id:1,bars,timeframe:'5m',visibility:{demandZones:true,battleZones:true,patterns:false},context:{}}})
   assert.ok(output.items,output.error)
   const lines=output.items.filter(l=>l.battleOrigin!=null)
   console.log('Battle worker PT',cutoff,lines.map(l=>l.p).join(','),output.warnings.join(','))
   if(cutoff==="16:55"){
     const legacy=lines.find(l=>l.p===2.38)
     assert.ok(legacy,"Expected the original CPOP battle at 2.38")
     const marks=battleShapes({...view,x:()=>40},legacy)
     assert.ok(marks.some(m=>m.kind==="line"&&m.stroke.color==="#38d5ff"&&m.stroke.width===2&&m.stroke.dash==="dashed"&&m.to[0]===view.width))
     assert.ok(marks.some(m=>m.kind==="text"&&m.text==="Battle $2.38"))
   }
   const body=lines.find(l=>l.p===3.72&&l.battleOrigin===at('08:20'))
   assert.ok(body,'Missing 08:20 body origin')
   assert.equal(body.t,at('08:50'))
   assert.deepEqual([body.lowerTarget,body.upperTarget],[3.66,3.85])
   const flip=lines.find(l=>l.p===3.2)
   assert.deepEqual([flip.lowerTarget,flip.upperTarget],[3,3.2601])
   console.log('Battle targets',cutoff,lines.map(l=>[l.lowerTarget,l.p,l.upperTarget].join('/')).join(' '))
   assert.equal(body.extend,cutoff==='08:55')
   assert.ok(lines.some(l=>l.p===3.2),'Missing 3.20 level')
   const shapes=battleShapes({...view,x:t=>(t-at('08:00'))/60000},body)
   assert.ok(shapes.some(l=>l.kind==='line'&&l.from[0]===20&&l.to[0]===50))
   assert.ok(shapes.some(l=>l.kind==='line'&&l.from[0]===50&&l.to[0]>=75))
 }
})

test('targets start at confirmation and stop with the battle line',()=>{
 const shapes=battleShapes({...view,y:p=>500-p*100},{t:10000,t2:600000,battleOrigin:1000,p:3.2,upperTarget:3.2601,lowerTarget:3})
 const targets=shapes.filter(s=>s.kind==='line'&&s.stroke.width===1&&!s.stroke.dash)
 assert.deepEqual(targets.map(s=>[s.from[0],s.to[0]]),[[10,600],[10,600]])
 assert.deepEqual(shapes.filter(s=>s.kind==='text').map(s=>s.text),['Upper target $3.2601','Lower target $3.00'])
})
test('nearest edges on each side exclude the center itself',async()=>{
 const {battleEdges}=await import('../src/components/chart/vela/BattleEdges.ts')
 assert.deepEqual(battleEdges([{open:4,close:4.2,low:3.97,high:4.3},{open:3.92,close:3.8,high:3.99,low:3.6}],4),
 {upperTarget:4.2,lowerTarget:3.99})
})
