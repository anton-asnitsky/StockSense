// These diagnostics require *refusal* on all three protected workflow diffs.
// Never request credentials or synthesize approval for any real PR.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [mode, number, baseSha, headSha, merge] = process.argv.slice(2)
assert.match(number, /^(74|75|76)$/)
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
  const pull = {base:{repo, sha:baseSha, ref:'bolt/u1-candidate-ready'}, head:{repo, sha:headSha}}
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
  assert.throws(() => evaluatePublicPr(input), /^Error: Protected CI paths changed without exact-head owner approval:/)
} else {
  assert.equal(mode, 'workflow')
  assert.equal(line('rev-parse', 'HEAD'), merge)
  const changed = split(git('diff', '--no-renames', '--name-only', '-z', baseSha, merge))
  assert.deepEqual(changed.filter(p => p.toLowerCase().startsWith('.github/')), [
    '.github/workflows/contracts-required.yml', '.github/workflows/release-evidence.yml'
  ])
  function check(...args) {
    const result = spawnSync(process.execPath, ['tools/contracts/scripts/check-ci-policy.mjs',
      '.github/workflows', ...args], {encoding:'utf8'})
    if (result.error) throw result.error
    return result
  }
  const staticCheck = check()
  assert.equal(staticCheck.status, 0, staticCheck.stdout + staticCheck.stderr)
  const refusal = check('--changed', ...changed)
  assert.equal(refusal.status, 1)
  assert.deepEqual(refusal.stdout.trim().split(/\r?\n/).map(row => row.split(' ').slice(0,2).join(' ')), [
    'contracts-required.yml: CI_WORKFLOW_CHANGE/BR6.7',
    'public-pr-policy.yml: CI_WORKFLOW_CHANGE/BR6.7',
    'release-evidence.yml: CI_WORKFLOW_CHANGE/BR6.7'
  ])
}
console.log('Default denial confirmed. No live authority. Merge BLOCKED.')
