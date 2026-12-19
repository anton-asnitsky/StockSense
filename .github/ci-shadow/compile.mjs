import assert from 'node:assert/strict'
import {jobsFor,batches,lanes} from './decision.mjs'
const run='${{ github.sha }}'
export function compile({branch,rows,templates,manifest,tests,release}){
  assert.match(branch,/^codex\/ci-all-pr-[a-z0-9-]+$/)
  assert.equal(batches(rows).length,1)
  const trusted=()=>structuredClone(templates.trusted)
  const job=(name,timeout,steps)=>({name,'runs-on':'ubuntu-24.04','timeout-minutes':timeout,steps})
  const scope=job('Discovery and policy simulations',10,[...trusted(),
    {name:'Exercise trusted routing, policy and evidence boundaries',run:'node --test .github/ci-shadow/*.test.mjs'},
    {name:'Verify discovered integration trees',run:'node .github/ci-shadow/decision.mjs scope'}])
  const jobs={scope}
  for(const row of rows){
    const {pr,base,head,merge,tree,original,target,headRepo}=row
    for(const sha of [base,head,merge,tree,original])assert.match(sha,/^[a-f0-9]{40}$/)
    assert(/^[\w.\/-]+$/.test(target)&&/^[\w.-]+\/[\w.-]+$/.test(headRepo))
    const expand=source=>JSON.parse(JSON.stringify(source).replace(/__(PR|BASE|HEAD|MERGE|TREE|ORIGINAL)__/g,(_,id)=>row[id.toLowerCase()]))
    const files=Object.entries(manifest[merge])
    assert(files.length>0)
    for(const [f,h] of files)assert(/^[a-zA-Z0-9_./-]+$/.test(f)&&!f.includes('..')&&!f.startsWith('/')&&/^[a-f0-9]{64}$/.test(h))
    for(const lane of lanes){
      const id=lane+'_p'+pr
      const j=expand(lane==='release'?release:templates.jobs[lane])
      if(['unit','integration','coverage'].includes(lane))j.steps.push(...expand(tests(row,lane)))
      if(['policy','guard'].includes(lane))j.steps.at(-1).env={...j.steps.at(-1).env,POLICY_TARGET:target,POLICY_HEAD_REPO:headRepo}
      const ci=j.steps.findIndex(s=>s.with?.ref===merge)
      assert(ci>=0&&j.steps[ci].with['fetch-depth']===0,id)
      const dir=j.steps[ci].with.path??'.'
      assert(['candidate','.'].includes(dir))
      j.steps.splice(ci+1,0,{name:'Check immutable source and trusted inputs','working-directory':'.',run:[
        'set -euo pipefail','cd '+dir,
        'test "$(git show -s --format="%H %T %P" HEAD)" = "'+[merge,tree,base,head].join(' ')+'"',
        'test "$(git show -s --format="%P" '+head+')" = "'+original+'"',
        'test "$(git merge-tree --write-tree '+base+' '+head+')" = "'+tree+'"',
        'sha256sum --strict --check - <<\\REVIEWED',
        ...files.map(([f,h])=>h+'  '+f),'REVIEWED'].join('\n')})
      assert(j.name.startsWith('P'+pr+' ') && !jobs[id])
      jobs[id]=j
    }
  }
  const ids=jobsFor(rows)
  assert.deepEqual(Object.keys(jobs),ids)
  jobs.summary={...job('Diagnostic decisions',5,[...trusted(),{name:'Report each decision independently',
    env:{RESULTS:JSON.stringify(Object.fromEntries(ids.map(k=>[k,'${{ needs.'+k+'.result }}'])))},
    run:'node .github/ci-shadow/decision.mjs summary'}]),needs:ids,if:'always()'}
  const flow={name:'Parallel PR checks and release boundary (diagnostic)',on:{push:{branches:[branch]}},
    permissions:{contents:'read'},defaults:{run:{shell:'bash'}},jobs}
  const names=new Set()
  for(const j of Object.values(jobs)){
    assert(!names.has(j.name));names.add(j.name)
    if(j.permissions)assert.deepEqual(j.permissions,flow.permissions)
    assert(j['runs-on']==='ubuntu-24.04'&&!j.environment&&j['timeout-minutes']<=60)
    for(const dep of [j.needs??[]].flat())assert(ids.includes(dep))
    for(const s of j.steps){
      if(s.uses)assert.match(s.uses,/@[a-f0-9]{40}$/)
      if(s.uses?.startsWith('actions/checkout'))assert.equal(s.with['persist-credentials'],false)
    }
  }
  assert(!/secrets\.|github\.token|continue-on-error|pull_request_target:|__(PR|HEAD|BASE|MERGE|TREE)__/.test(JSON.stringify(flow)))
  return flow
}
