import {protectedPath} from "./router.mjs"
// Never request credentials or synthesize approval for any real PR.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [mode, number, baseSha, headSha, merge] = process.argv.slice(2)
assert.match(number, /^[1-9][0-9]*$/)
assert(Number.isSafeInteger(Number(number)))
const target = process.argv[7] ?? process.env.POLICY_TARGET
const headRepo = process.argv[8] ?? process.env.POLICY_HEAD_REPO
assert(target && headRepo)
for (const sha of [baseSha, headSha, merge]) assert.match(sha, /^[a-f0-9]{40}$/)
const git = (...args) => execFileSync('git', args, {maxBuffer: 8388608, cwd:mode === 'base' ? '../candidate' : '.'})
const line = (...args) => git(...args).toString().trim()
const split = bytes => {
  const paths = new TextDecoder('utf-8', {fatal:true}).decode(bytes).split('\0')
  assert.equal(paths.pop(), '')
  return paths
}
assert.equal(line('show', '-s', '--format=%P', merge), baseSha + ' ' + headSha)
if (mode === 'base') {
  assert.equal(execFileSync('git', ['rev-parse','HEAD'], {encoding:'utf8'}).trim(), baseSha)
  const {evaluatePublicPr} = await import(pathToFileURL(resolve('.github/scripts/public-pr-policy.mjs')))
  const repository = 'anton-asnitsky/StockSense'
  const repo = {full_name: repository}
  const pull = {base:{repo, sha:baseSha, ref:target}, head:{repo:{full_name:headRepo}, sha:headSha}}
  const event = {number:Number(number), pull_request:pull}
  function tree(sha) {
    const entries = split(git('ls-tree', '-rzt', sha)).map(row => {
      const tab = row.indexOf('\t')
      assert(tab > 0)
      const [mode, type, sha] = row.slice(0, tab).split(' ')
      return {mode, type, sha, path:row.slice(tab + 1)}
    })
    return {tree:entries, truncated:false}
  }
  const input = {event, repository, baseSha, pull, baseTree:tree(baseSha), headTree:tree(headSha)}
  const changed = split(git('diff','--no-renames','--name-only','-z',baseSha,headSha))
  if (!changed.some(protectedPath)) assert.equal(evaluatePublicPr(input).ownerApproved,false)
  else assert.throws(() => evaluatePublicPr(input), /^Error: Protected CI paths changed without exact-head owner approval:/)
} else {
  assert.equal(mode, 'workflow')
  assert.equal(line('rev-parse', 'HEAD'), merge)
  const changed = split(git('diff', '--no-renames', '--name-only', '-z', baseSha, merge))
  function check(...args) {
    const result = spawnSync(process.execPath, ['tools/contracts/scripts/check-ci-policy.mjs',
      '.github/workflows', ...args], {encoding:'utf8'})
    if (result.error) throw result.error
    return result
  }
  const staticCheck = check()
  assert.equal(staticCheck.status, 0, staticCheck.stdout + staticCheck.stderr)
  const result = check('--changed', ...changed)
  const changedGithub = changed.some(p=>p.toLowerCase().startsWith('.github/'))
  const changedWorkflow = changed.some(p=>p.startsWith('.github/workflows/'))
  const expected = staticCheck.stdout.trim().split(/\r?\n/).map(row=>row.split(':')[0])
    .filter(name=>name==='public-pr-policy.yml' ? changedGithub : changedWorkflow)
  if (changedGithub) assert(expected.length>0)
  assert.equal(result.status, expected.length ? 1 : 0)
  if (expected.length) assert.deepEqual(
    result.stdout.trim().split(/\r?\n/).map(row=>row.split(' ').slice(0,2).join(' ')),
    expected.map(name=>name+': CI_WORKFLOW_CHANGE/BR6.7'))
}
console.log('Static checks complete. No live authority. Merge BLOCKED.')
