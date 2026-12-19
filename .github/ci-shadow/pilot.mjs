import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

export const pins = [
  {
    "pr": 74,
    "base": "402ace3b195c291a756ed230a24a73199ef8349a",
    "head": "30ec8dda061a2a32ca240e951ccee24c4d014dee",
    "tree": "ba0e713a7c5007c23fb266bf6238aa76d5f78fa0",
    "merge": "aa98b7cbfb84a513b8c64ea3d56b77549ae072ef",
    "original": "71f5ed7489f7cea8e8b691c1406c2b554f5aebc6"
  },
  {
    "pr": 75,
    "base": "402ace3b195c291a756ed230a24a73199ef8349a",
    "head": "7825543cbeffe560af568103c9eca8959cfba239",
    "tree": "9509523293d8cb3af3f95421ac701cb7e29a6f1b",
    "merge": "6caaa5d833f3df3b17a59f46f3f5fcabe79217d2",
    "original": "388522548a369bdda2b835ec28e8219a258e4e18"
  },
  {
    "pr": 76,
    "base": "402ace3b195c291a756ed230a24a73199ef8349a",
    "head": "97257c402aec2b799dd0a9071e34b0f88aba8efe",
    "tree": "ba0e713a7c5007c23fb266bf6238aa76d5f78fa0",
    "merge": "d8737b75280699929634f850db27c7bccf84681b",
    "original": "6dd4c3bed5768af72104e1a52859adbfb41bf029"
  }
];
export const lanes = ['quality', 'unit', 'security'];
export const jobs = [
  "scope",
  "quality_p74",
  "unit_p74",
  "security_p74",
  "compat_p74",
  "canonical_p74",
  "consumers_p74",
  "integration_p74",
  "coverage_p74",
  "build_p74",
  "scan_p74",
  "sbom_p74",
  "guard_p74",
  "policy_p74",
  "quality_p75",
  "unit_p75",
  "security_p75",
  "compat_p75",
  "canonical_p75",
  "consumers_p75",
  "integration_p75",
  "coverage_p75",
  "build_p75",
  "scan_p75",
  "sbom_p75",
  "guard_p75",
  "policy_p75",
  "quality_p76",
  "unit_p76",
  "security_p76",
  "compat_p76",
  "canonical_p76",
  "consumers_p76",
  "integration_p76",
  "coverage_p76",
  "build_p76",
  "scan_p76",
  "sbom_p76",
  "guard_p76",
  "policy_p76"
];
const all = ['docs', ...lanes, 'policy', 'contracts', 'integration', 'images', 'sbom'];
const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args],
  {maxBuffer: 32 * 1024 * 1024, timeout: 60000});

export function inventory(sha) {
  assert.match(sha, /^[a-f0-9]{40}$/);
  const data = git('ls-tree', '-rz', '--full-tree', sha);
  assert(data.length && data.at(-1) === 0, 'empty or truncated tree');
  const entries = new Map();
  for (const raw of data.subarray(0, -1).toString('binary').split('\0')) {
    const at = raw.indexOf('\t');
    const meta = raw.slice(0, at);
    const path = new TextDecoder('utf8', {fatal:true, ignoreBOM:true})
      .decode(Buffer.from(raw.slice(at + 1), 'binary'));
    assert(at > 0 && /^100(644|755) blob [a-f0-9]{40}$/.test(meta), 'unsupported object');
    assert(path && !entries.has(path) && !/[\x00-\x1f\\]/.test(path), 'unsafe path');
    entries.set(path, meta);
  }
  return entries;
}

// A removed path still affects scope. Union both comparisons, including mode changes.
export function changes(base, head, merge) {
  for (const tree of [base,head,merge]) assert(tree instanceof Map && tree.size);
  const paths = new Set([...base.keys(), ...head.keys(), ...merge.keys()]);
  return [...paths].filter(p => base.get(p) !== head.get(p) || base.get(p) !== merge.get(p));
}

export function classify(paths) {
  assert(Array.isArray(paths) && paths.length, 'no change evidence');
  const required = new Set(['security','policy']);
  for (const path of paths) {
    assert(typeof path === 'string' && path && !path.startsWith('/') &&
      !path.split('/').some(x => !x || x === '.' || x === '..') && !/[\x00-\x1f\\]/.test(path));
    if (/^(README\.md|docs\/[a-zA-Z0-9_/-]+\.md)$/.test(path)) required.add('docs');
    else if (/^tools\/contracts\/test\/unit\/[\w-]+\.test\.mjs$/.test(path)) {
      for (const check of ['quality','unit','contracts','integration']) required.add(check);
    } else {
      for (const check of all) required.add(check);
    }
  }
  return [...required].sort();
}

export function verifyScope() {
  const base = inventory(pins[0].base);
  for (const p of pins) {
    const identity = git('show','-s','--format=%H %T %P',p.merge).toString().trim();
    assert.equal(identity, [p.merge,p.tree,p.base,p.head].join(' '));
    const paths = changes(base, inventory(p.head), inventory(p.merge));
    const checks = classify(paths);
    assert.deepEqual(checks, [...all].sort());
    console.log(JSON.stringify({pr:p.pr,tree:p.tree,paths:paths.length,checks}));
  }
  assert.equal(pins[0].tree,pins[2].tree);
  assert.equal(changes(inventory(pins[1].tree),inventory(pins[2].tree),inventory(pins[2].tree)).length,37);
}

// Exercise the proposed decision rules only with synthetic data. Never consume
// a candidate report as a source of authority or turn this into a live status.
export function simulate(required, expected, records, now) {
  if (!Array.isArray(required) || !required.length || !Array.isArray(records) ||
      records.length !== required.length || new Set(required).size !== required.length ||
      !Number.isSafeInteger(now) || !expected) return 'BLOCKED';
  const fields = ['candidate','workflow','event','run','attempt','issuer'];
  if (!fields.every(k => typeof expected[k] === 'string' && expected[k].length)) return 'BLOCKED';
  const ok = required.every(job => {
    const rows = records.filter(r => r?.job === job);
    const r = rows[0];
    return all.includes(job) && rows.length === 1 && r.status === 'success' &&
      fields.every(k => r[k] === expected[k]) && r.integrity === true &&
      r.revoked === false && Number.isSafeInteger(r.expires) && now < r.expires;
  });
  return ok ? 'SIMULATED_PASS' : 'BLOCKED';
}

export function summarize(results, attempt) {
  const known = jobs.every(id => Object.hasOwn(results,id)) &&
    Object.keys(results).length === jobs.length;
  return {merge:'BLOCKED', trialComplete:attempt === '1' && known && jobs.every(id => results[id] === 'success'),
    outcomes:jobs.map(id => [id, results[id] ?? 'missing'])};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'scope') verifyScope();
  else {
    assert.equal(process.argv[2],'summary');
    const result = summarize(JSON.parse(process.env.RESULTS), process.env.GITHUB_RUN_ATTEMPT);
    console.log(JSON.stringify(result));
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      '### Diagnostic only · Merge BLOCKED\n\nNo live authority. Diagnostic evidence only.\n\n' +
      result.outcomes.map(([id,s]) => '- ' + id + ' — ' + s).join('\n') + '\n');
    if (!result.trialComplete) process.exitCode = 1;
  }
}
