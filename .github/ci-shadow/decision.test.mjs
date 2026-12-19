import {test} from 'node:test'
import assert from 'node:assert/strict'
import {batches,decide,reconcile,jobsFor} from './decision.mjs'
const pulls=Array.from({length:19},(_,i)=>({pr:i+9000,merge:'c'.repeat(40)}))
const resultsFor=group=>Object.fromEntries(jobsFor(group).map(k=>[k,'success']))
test('previously unseen PRs span independent batches, cannot grant merge or release',()=>{
 const split=batches(pulls)
 assert.deepEqual(split.map(g=>g.length),[8,8,3])
 const parts=split.map(candidates=>({candidates,results:resultsFor(candidates),attempt:'1'}))
 const ok=reconcile(pulls,parts)
 assert.equal(ok.length,19)
 assert(ok.every(r=>r.technical==='PASS'&&!r.mergeEligible&&r.release==='BLOCKED'))
 assert.throws(()=>reconcile(pulls,parts.slice(1)))
 assert.throws(()=>reconcile(pulls,parts.toReversed()))
 assert.throws(()=>batches([...pulls,pulls[0]]))
 parts[1].results.sbom_p9008='failure'
 const bad=reconcile(pulls,parts)
 assert.deepEqual(bad.filter(r=>r.technical==='BLOCKED').map(r=>r.pr),[9008])
})
test('no missing controls, mixed attempts or extra conclusions',()=>{
 const group=pulls.slice(0,1), results=resultsFor(group)
 for(const k of Object.keys(results)){
  const copy={...results};delete copy[k]
  assert.equal(decide(group,copy,'1')[0].technical,'BLOCKED')
  for(const v of ['cancelled','failure','skipped','timeout','unavailable'])
   assert.equal(decide(group,{...results,[k]:v},'1')[0].technical,'BLOCKED')
 }
 assert.equal(decide(group,results,'2')[0].technical,'BLOCKED')
 assert.equal(decide(group,{...results,untrusted:'success'},'1')[0].technical,'BLOCKED')
})
