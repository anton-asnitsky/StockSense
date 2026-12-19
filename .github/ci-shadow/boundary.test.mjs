import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
const read=f=>readFileSync(new URL(f,import.meta.url),'utf8')
const rows=JSON.parse(read('batch.json'))
const checks=JSON.parse(read('reviewed-inputs.json'))
const inventories=JSON.parse(read('inventory.json'))
const workflow=read('../workflows/ci-parallel-shadow.yml')
const release=read('release-template.yml')
const obligation='C01-C27 release verification requires complete owner evidence and U2 protected CI checks'
const id='U1-C01-C27-RELEASE'
const count=(s,sub)=>s.split(sub).length-1
function verify(flow,template){
  assert.equal(count(template,'name: '+id),1)
  assert.equal(count(template,'node test/release/full-release.mjs --live'),1)
  assert(!template.includes('continue-on-error'))
  assert.equal(count(flow,'node test/release/full-release.mjs --live'),rows.length)
  for(const {pr,merge} of rows){
    const name='release_p'+pr
    assert.equal(count(flow,'\n  '+name+':'),1)
    assert.equal(count(flow,'needs.'+name+'.result'),1)
    const get=f=>execFileSync('git',['--no-replace-objects','show',merge+':'+f],{maxBuffer:8*1024*1024})
    const digest=f=>createHash('sha256').update(get(f)).digest('hex')
    for(const [f,h] of Object.entries(checks[merge]))assert.equal(digest(f),h,f)
    const receiver=get('tools/contracts/test/release/full-release.mjs').toString()
    assert.equal(count(receiver,obligation),1)
    assert.equal(count(receiver,id),1)
    const matches=inventories.filter(x=>Object.entries(x.files).every(([f,h])=>digest('tools/contracts/'+f)===h))
    assert.equal(matches.length,1)
    const tests=matches[0]
    assert(!JSON.stringify(tests).includes(obligation))
    assert(JSON.stringify(tests).includes('C01-C27 release evidence verifies offline and cannot authorize release'))
  }
}
test('exactly one required receiving job per candidate, preserving PR refusal coverage',()=>verify(workflow,release))
test('missing or duplicate release obligation is not a passing PR control',()=>{
  assert.throws(()=>verify(workflow,release+release))
  assert.throws(()=>verify(workflow,''))
  assert.throws(()=>verify(workflow.replace('release_p'+rows[0].pr+':','removed:'),release))
  assert.throws(()=>verify(workflow.replace('needs.release_p'+rows[0].pr+'.result',''),release))
})
