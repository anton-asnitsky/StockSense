import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {reconcile} from './inventory.mjs'
const manifests=JSON.parse(readFileSync(new URL('./inventory.json',import.meta.url)))
function counts(n){
  return ['tests '+n,'pass '+n,'fail 0','skipped 0','cancelled 0','todo 0'].map(x=>'ℹ '+x).join('\n')
}
test('reviewed variants bind all children to files, including duplicate names and raw URLs',()=>{
  const lengths=new Set()
  for(const m of manifests){
    const all=[...m.unit,...m.integration]
    lengths.add(all.length)
    assert(all.every(([file])=>Object.hasOwn(m.files,file)))
    assert(all.some(row=>row.at(-1).startsWith('https://')))
    const events=all.map(row=>({row,ok:true}))
    const check=rows=>reconcile('coverage',all,[...rows,{lines:80}],counts(all.length))
    check(events)
    assert.throws(()=>check(events.slice(1)))
    assert.throws(()=>check([...events,events[0]]))
    assert.throws(()=>check(events.map(e=>e.row.at(-1).startsWith('https://')?{...e,row:[...e.row.slice(0,-1),'***']}:e)))
  }
  assert(lengths.size>1)
})
test('suite renaming, file swaps, failed events, coverage and count mismatches all deny',()=>{
  const rows=[['a','parent','same'],['a','parent','same'],['b','same']]
  const events=rows.map(row=>({row,ok:true}))
  const check=(first,lines=80,n=3)=>reconcile('coverage',rows,[first,...events.slice(1),{lines}],counts(n))
  check(events[0])
  for(const row of [['b','parent','same'],['a','removed','same'],['a','parent','new'],['b','same']]){
    assert.throws(()=>check({row,ok:true}))
  }
  assert.throws(()=>check({...events[0],ok:false}))
  assert.throws(()=>check(events[0],79))
  assert.throws(()=>check(events[0],80,2))
})
