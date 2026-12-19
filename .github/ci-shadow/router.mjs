import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'

const repository = 'anton-asnitsky/StockSense'
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function sha(value) {
  assert.match(value, /^[a-f0-9]{40}$/)
  assert(!/^0+$/.test(value))
  return value
}
function number(value) {
  assert(Number.isSafeInteger(value) && value > 0)
  return value
}
export function protectedPath(path) {
  return /^(?:\.github|node_modules|tools\/contracts|scripts|security|\.npmrc|\.pnpmfile\.cjs|pnpm-workspace\.yaml)(?:\/|$)/i.test(path)
}

function objects(cwd) {
  const run = (...args) => new TextDecoder('utf-8',{fatal:true}).decode(
    execFileSync('git', ['--no-replace-objects',...args], {cwd,maxBuffer:32*1024*1024}))
  return revision => {
    assert.equal(run('cat-file','-t',revision).trim(),'commit')
    const [tree, parents] = run('show','-s','--format=%T%n%P',revision).split('\n')
    const rows = run('ls-tree','-rz',revision).split('\0')
    assert.equal(rows.pop(),'')
    const files = rows.map(row => {
      const tab = row.indexOf('\t')
      assert(tab>0)
      const [mode,type,id] = row.slice(0,tab).split(' ')
      return {mode,type,id,path:row.slice(tab+1)}
    })
    return {tree,parents:parents ? parents.split(' ') : [], files,complete:true}
  }
}
function inventory(object) {
  assert.equal(object.complete,true)
  sha(object.tree)
  const entries = new Map()
  for (const {path,type,id,mode} of object.files) {
    assert.equal(type,'blob')
    assert.match(mode,/^100(?:644|755)$/)
    assert(typeof path==='string' && path && !path.includes('\\') && !path.includes('\0'))
    assert(path.split('/').every(p=>p && p!=='.' && p!=='..'))
    assert(!entries.has(path))
    entries.set(path,mode+':'+sha(id))
  }
  return entries
}

// Metadata and object reader are supplied only by the independent coordinator.
// No event payload or PR-authored field is used as proof of authority.
function evaluate(input, read) {
  const {repository:repo,target,base,head,headRepo,merge,policy,harness} = input
  assert.equal(repo,repository)
  assert.equal(typeof target,'string')
  assert(target && !/[\x00-\x20\x7f]/.test(target))
  sha(base); sha(policy); sha(harness)
  const group = input.kind === 'merge_group'
  assert(group || input.kind === undefined || input.kind === 'pull_request')
  const members = group ? input.members : [input]
  assert(Array.isArray(members) && members.length>0)
  const seen = new Set()
  const identities = members.map(m=>{
    const n = number(m.number)
    assert(!seen.has(n)); seen.add(n)
    assert.match(m.headRepo,/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
    if(group) {
      assert.equal(m.base,base)
      assert.equal(m.target,target)
      assert.equal(m.repository,repo)
    }
    return [n,m.headRepo,sha(m.head)]
  })
  const fork = identities.some(([,source])=>source!==repo)
  const original = inventory(read(base))
  const changed = new Set()
  function compare(revision) {
    const obj = read(revision)
    const files = inventory(obj)
    for (const p of new Set([...original.keys(),...files.keys()])) {
      if (original.get(p)!==files.get(p)) changed.add(p)
    }
    return obj
  }
  for (const [,,revision] of identities) compare(revision)
  if (group) {
    assert.deepEqual(input.verifiedGroup,{repository:repo,target,base,merge:sha(merge),identities})
  }
  if (merge != null) {
    const obj = compare(sha(merge))
    assert.equal(obj.tree,sha(input.tree))
    if (!group) {
      assert.deepEqual(input.parents,[base,head])
      assert.deepEqual(obj.parents,input.parents)
    }
  }
  const changedPaths = [...changed].sort()
  const protectedPaths = changedPaths.filter(protectedPath)
  const requiresOwner = protectedPaths.length>0
  const mode = fork && input.runnerApproved !== true ? 'await-runner' :
    merge == null ? 'head-only' : 'full'
  const key = hash([repo,group?'queue':'pr',target,base,identities,merge,input.tree,policy,harness])
  return {key,changedPaths,protectedPaths,requiresOwner,mode,
    policyEligible:mode==='full' && !requiresOwner,mergeEligible:false,releaseReady:false}
}

export function route(input) {
  return evaluate(input,objects(input.cwd))
}

// Every event (even a replay), startup and periodic tick use a *fresh complete*
// inventory. Events never supply candidate facts. Failure invalidates prior work.
export function reconcile(previous,snapshot,resolve=route) {
  const active = new Map(), superseded = new Set(previous.keys())
  try {
    assert.equal(snapshot.complete,true)
    const ids = new Set()
    for (const input of snapshot.open) {
      const id = input.kind==='merge_group' ? 'group:'+input.merge : 'pr:'+input.number
      assert(!ids.has(id)); ids.add(id)
      const item = resolve(input)
      assert(!active.has(item.key))
      active.set(item.key,item)
      if (previous.get(item.key)?.mode===item.mode) superseded.delete(item.key)
    }
    return {active,superseded,blocked:false}
  } catch {
    return {active:new Map(),superseded:new Set(previous.keys()),blocked:true}
  }
}

// Offline exercise only. The independent fixture authority owns the receipt
// lookup and trusted clock. Never accept receipts from webhook or PR metadata.
export function simulatePolicy(item,authority,now) {
  if (item.mode!=='full') return false
  if (!item.requiresOwner) return true
  try {
    const receipt = authority.lookup(item.key)
    return receipt.key===item.key && receipt.owner===repository.split('/')[0] &&
      receipt.authenticated===true && receipt.explicit===true && receipt.revoked===false &&
      receipt.scope==='protected-paths' && receipt.change===hash(item.protectedPaths) &&
      receipt.controls===true && receipt.auditVerified===true &&
      [receipt.issued,now,receipt.expires].every(Number.isSafeInteger) &&
      receipt.issued<=now && now<receipt.expires
  } catch { return false }
}

export function simulateRoute(input,read) {
  return {...evaluate(input,read),simulation:true}
}
