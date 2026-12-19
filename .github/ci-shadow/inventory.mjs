import {readFileSync, readdirSync,lstatSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
const sha=s=>createHash('sha256').update(s).digest('hex')
const read=f=>readFileSync(f,'utf8')
const sorted=rows=>rows.map(r=>JSON.stringify(r)).sort()
const scripts=['unit','integration']
export function review(lane) {
  assert([...scripts,'coverage'].includes(lane))
  const files={}
  const pkg=JSON.parse(read('package.json'))
  for(const kind of scripts){
    const dir='test/'+kind
    const paths=readdirSync(dir,{recursive:true}).filter(f=>/\.([cm]?js|tsx?)$/.test(f)).map(f=>dir+'/'+f).sort()
    const script=pkg.scripts['test:'+kind]
    const args=script.split(' ')
    assert.deepEqual(args.splice(0,kind==='unit'?2:3),kind==='unit'?['node','--test']:['node','--test','--test-concurrency=1'])
    assert.deepEqual(args.sort(),paths)
    for(const f of paths){
      assert(lstatSync(f).isFile())
      files[f]=sha(readFileSync(f))
    }
  }
  const registered=JSON.parse(read(new URL('./inventory.json',import.meta.url)))
  const matches=registered.filter(m=>isDeepStrictEqual(files,m.files))
  assert.equal(matches.length,1,'Unknown or ambiguous reviewed test source inventory')
  const [manifest]=matches
  for (const key of ['test:unit','test:integration','test:coverage']) assert.equal(pkg.scripts[key],manifest.scripts[key])
  return lane==='coverage'?scripts.flatMap(k=>manifest[k]):manifest[lane]
}
export function reconcile(lane,expected,events,log){
  const actual=[],coverage=[]
  for(const e of events){
    if('lines' in e){coverage.push(e.lines);continue}
    assert.equal(e.ok,true)
    actual.push(e.row)
  }
  assert.deepEqual(sorted(actual),sorted(expected))
  assert(actual.length>0)
  assert.equal(coverage.length,lane==='coverage'?1:0)
  for(const lines of coverage)assert(Number.isFinite(lines)&&lines>=80&&lines<=100)
  const labels={tests:expected.length,pass:expected.length,fail:0,skipped:0,cancelled:0,todo:0}
  for (const [k,v] of Object.entries(labels)) {
    const counts=log.split(/\r?\n/).filter(l=>l.startsWith('ℹ '+k+' '))
    assert.deepEqual(counts,['ℹ '+k+' '+v])
  }
  return sha(JSON.stringify(sorted(actual)))
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [mode,lane,events,log]=process.argv.slice(2)
  const expected=review(lane)
  if(mode==='verify'){
    const digest=reconcile(lane,expected,read(events).trim().split('\n').map(l=>JSON.parse(l)),read(log))
    console.log('Verified test inventory',expected.length,digest)
  }else assert.equal(mode,'pre')
}
