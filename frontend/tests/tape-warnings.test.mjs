import assert from 'node:assert/strict'
import test from 'node:test'
import { readTape, soundTape } from '../src/services/tapeWarnings.ts'

const now = 1800000000
const sample = {type:'tape15',symbol:'AAA',end:now,state:'watching',warning:'early',
  close:10,volume:40000,ask:32000,bid:500,largestAsk:5000,multiple:4.5}

test('only fresh, same-symbol, completed and unseen tape snapshots pass', () => {
  assert.equal(readTape(sample, 'AAA', 0, now + 1), sample)
  assert.equal(readTape(sample, 'BBB', 0, now), null)
  assert.equal(readTape(sample, 'AAA', now, now), null)
  for (const changes of [{type:'bar'}, {end:now-15}, {end:now+15}, {end:now-1}, {warning:'buy'},
    {state:'thin'}, {volume:10}, {multiple:NaN}, {close:0}, {ask:0}]) {
    assert.equal(readTape({...sample,...changes},'AAA',0,now), null)
  }
  assert.ok(readTape({...sample,warning:null,state:'thin'},'AAA',0,now))
})

test('one early beep, two strong beeps, silence while audio is locked', () => {
  const played=[]
  const ctx={currentTime:1, state:'suspended',
    createGain:()=>({gain:{setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){}}),
    createOscillator:()=>({frequency:{},start(t){played.push([t,this.frequency.value])},stop(){},connect(){}})}
  soundTape(ctx,'early')
  assert.equal(played.length,0)
  ctx.state='running'
  soundTape(ctx,'early')
  assert.equal(played.length,1)
  soundTape(ctx,'strong')
  assert.equal(played.length,3)
  assert.notEqual(played[0][1],played[1][1])
  assert.ok(played[2][0]>played[1][0])
})
