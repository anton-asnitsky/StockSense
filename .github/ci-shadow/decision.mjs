import assert from 'node:assert/strict'
import {readFileSync,appendFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {resolve} from 'node:path'
import {execFileSync} from 'node:child_process'
import {route} from './router.mjs'
const read = name=>JSON.parse(readFileSync(new URL(name,import.meta.url)))
export const lanes=['quality','unit','security','compat','canonical','consumers','integration','coverage','build','scan','sbom','guard','policy','release']
export function batches(pulls,size=8){
  assert(Array.isArray(pulls)&&pulls.length&&Number.isSafeInteger(size)&&size>0&&size<=8)
  assert.equal(new Set(pulls.map(p=>p.pr)).size,pulls.length)
  for(const p of pulls)assert(Number.isSafeInteger(p.pr)&&p.pr>0)
  return Array.from({length:Math.ceil(pulls.length/size)},(_,i)=>pulls.slice(i*size,i*size+size))
}
export const jobsFor=pulls=>['scope',...pulls.flatMap(p=>lanes.map(k=>k+'_p'+p.pr))]
export function decide(pulls,results,attempt){
  batches(pulls)
  const ids=jobsFor(pulls)
  const complete=attempt==='1'&&Object.keys(results).length===ids.length&&ids.every(k=>Object.hasOwn(results,k))
  return pulls.map(({pr,merge})=>{
    const failed=lanes.filter(k=>results[k+'_p'+pr]!=='success')
    if(results.scope!=='success')failed.push('scope')
    return {pr,merge,complete,failed,technical:complete&&!failed.length?'PASS':'BLOCKED',
      policy:'NO LIVE AUTHORITY',release:'BLOCKED',mergeEligible:false}
  })
}
export function reconcile(pulls,parts){
  const planned=batches(pulls)
  assert.equal(parts.length,planned.length)
  return planned.flatMap((group,i)=>{
    assert.deepEqual(parts[i].candidates,group)
    return decide(group,parts[i].results,parts[i].attempt)
  })
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const rows=read('./batch.json')
  assert.equal(batches(rows).length,1)
  if(process.argv[2]==='scope'){
    for(const p of rows){
      const git=(...args)=>execFileSync('git',['--no-replace-objects',...args],{encoding:'utf8'}).trim()
      assert.equal(git('show','-s','--format=%H %T %P',p.merge),[p.merge,p.tree,p.base,p.head].join(' '))
      assert.equal(git('rev-parse',p.head+'^'),p.original)
      assert.equal(git('merge-tree','--write-tree',p.base,p.head),p.tree)
      const outcome=route({...p,number:p.pr,parents:[p.base,p.head],cwd:process.cwd(),
        policy:git('rev-parse',p.base+':.github/scripts/public-pr-policy.mjs'),harness:git('rev-parse','HEAD')})
      assert.equal(outcome.mode,'full')
      assert.equal(outcome.mergeEligible,false)
      console.log(JSON.stringify({pr:p.pr,merge:p.merge,scope:outcome.mode,requiresOwner:outcome.requiresOwner,key:outcome.key}))
    }
  }else{
    assert.equal(process.argv[2],'summary')
    const data=decide(rows,JSON.parse(process.env.RESULTS),process.env.GITHUB_RUN_ATTEMPT)
    for(const row of data)console.log(JSON.stringify(row))
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,'### Diagnostic only · No merge or release authority\n\n'+
      data.map(p=>'PR #'+p.pr+' — '+p.technical+' · Failed or incomplete lanes '+(p.failed.join(', ')||'none')+' · Live release blocked').join('\n\n')+'\n')
    if(data.some(p=>p.technical!=='PASS'))process.exitCode=1
  }
}
