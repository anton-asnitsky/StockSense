import assert from 'node:assert/strict'
import test from 'node:test'
import {createHash} from 'node:crypto'
import {simulateRoute,simulatePolicy,reconcile} from './router.mjs'

const id=n=>String(n).repeat(40)
const repository='anton-asnitsky/StockSense'
const item={repository,target:'release/next',base:id(1),head:id(2),headRepo:repository,
  number:81572,merge:id(3),tree:id(4),parents:[id(1),id(2)],policy:id(5),harness:id(6)}
const file=(path,mode='100644')=>({path,mode,id:id(7),type:'blob'})
const source=(path='readme.md')=>revision=>({
  tree:id(4),complete:true,parents:item.parents,files:revision===item.base?[file('docs/old')]:[file(path)]
})
const run=(i=item,reader=source())=>simulateRoute(i,reader)
test('documentation, bot, draft and arbitrary target still require full checks',()=>{
  const clean=run({...item,draft:true,author:'dependabot[bot]'})
  assert.deepEqual(clean.changedPaths,['docs/old','readme.md'])
  assert.equal(clean.mode,'full')
  assert.equal(simulatePolicy(clean,null,90),true)
  assert.equal(clean.releaseReady,false)
  assert.equal(clean.mergeEligible,false)
  assert.notEqual(run({...item,number:1}).key,clean.key)
  assert.notEqual(run({...item,target:'preview'}).key,clean.key)
  assert.notEqual(run({...item,harness:id(9)}).key,clean.key)
})
test('fork needs runner clearance, conflict gives only head feedback',()=>{
  const fork={...item,headRepo:'external/fork'}
  assert.equal(run(fork).mode,'await-runner')
  assert.equal(run({...fork,runnerApproved:true}).mode,'full')
  const conflict=run({...item,merge:null,tree:null})
  assert.equal(conflict.mode,'head-only')
  assert.equal(simulatePolicy(conflict,null,1),false)
})
test('incomplete inventory, stale parents, altered revision and unsupported entries deny',()=>{
  for(const update of [{base:id(8)},{head:id(9)},{tree:id(9)},{repository:'other/repo'},
    {parents:[item.head,item.base]},{number:0}]) assert.throws(()=>run({...item,...update}))
  for(const update of [{complete:false},{files:[file('x','120000')]},{files:[file('x'),file('x')]}])
    assert.throws(()=>run(item,rev=>({...source()(rev),...update})))
})
test('rename from protected root and mode-only changes cannot evade consent',()=>{
  const name='scripts/run'
  const renamed=run(item,r=>({...source()(r),files:[file(r===item.base?name:'doc')]}))
  assert.deepEqual(renamed.protectedPaths,[name])
  const mode=run(item,r=>({...source()(r),files:[file(name,r===item.base?'100644':'100755')]}))
  assert.deepEqual(mode.protectedPaths,[name])
})
test('consent is exact, revocable, audited and never a release or merge decision',()=>{
  const protectedItem=run(item,source('.github/workflows/test.yml'))
  assert.equal(protectedItem.requiresOwner,true)
  const receipt={scope:'protected-paths',key:protectedItem.key,owner:'anton-asnitsky',
    authenticated:true,explicit:true,revoked:false,issued:1,expires:10,auditVerified:true,
    controls:true,change:createHash('sha256').update(JSON.stringify(protectedItem.protectedPaths)).digest('hex')}
  const check=(delta={},now=5)=>simulatePolicy(protectedItem,{lookup:()=>({...receipt,...delta})},now)
  assert(check())
  assert(!check({},10))
  assert(!check({},0))
  for(const bad of [{key:run().key+'x'},{owner:'other'},{revoked:true},{authenticated:false},
    {controls:false},{change:'other'},{explicit:false},{auditVerified:false},{scope:'release'}]) assert(!check(bad))
  assert(!simulatePolicy(protectedItem,null,5))
  assert(!simulatePolicy(protectedItem,{lookup(){throw Error('outage')}},5))
  assert(!protectedItem.mergeEligible && !protectedItem.releaseReady)
})
test('queue membership must be independently bound, without assuming two parents',()=>{
  const second={...item,number:7,head:id(9)}
  const identities=[item,second].map(m=>[m.number,m.headRepo,m.head])
  const group={...item,kind:'merge_group',members:[item,second],verifiedGroup:{
    repository,target:item.target,base:item.base,merge:item.merge,identities}}
  const reader=r=>({...source()(r),parents:[item.base,id(9),item.head]})
  assert.equal(run(group,reader).mode,'full')
  assert.throws(()=>run({...group,members:[second,item]},reader))
  assert.throws(()=>run({...group,merge:id(9)},reader))
  assert.throws(()=>run({...group,members:[item,item]},reader))
})
test('startup, replay, draft, force push, base update, closure, reopening, retarget and outages',()=>{
  const sync=(prev,open,complete=true)=>reconcile(prev,{open,complete},
    m=>run(m,r=>({...source()(r),parents:m.parents})))
  let current=sync(new Map(),[item,{...item,number:27}]).active
  assert.equal(current.size,2)
  assert.equal(sync(current,[item,{...item,number:27}]).superseded.size,0)
  for (const update of [{draft:true},{head:id(9),merge:id(8),parents:[item.base,id(9)]},
    {base:id(9),merge:id(7),parents:[id(9),item.head]},{target:'other'}]) {
    const next=sync(current,[{...item,...update}])
    assert(next.superseded.size>0)
    assert.equal(next.active.size,1)
    current=next.active
  }
  const closed=sync(current,[])
  assert.equal(closed.superseded.size,1)
  assert.equal(sync(closed.active,[item]).active.size,1)
  assert(sync(current,[],false).blocked)
  assert(sync(current,[item,item]).blocked)
})
