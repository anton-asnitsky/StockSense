import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { buildEvidenceRecord, REQUIRED_GATES } from '../../src/evidence.mjs';

const projectRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const sample = join(projectRoot, 'contracts/samples/walking-skeleton');
const cli = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));

function run(root) {
  try {
    return { exitCode: 0, body: JSON.parse(execFileSync(process.execPath, [cli, 'validate', root], { encoding: 'utf8' })) };
  } catch (error) {
    return { exitCode: error.status, body: JSON.parse(error.stdout) };
  }
}

async function withCopy(change, check) {
  const root = await mkdtemp(join(tmpdir(), 'stocksense-release-'));
  try { await cp(sample, root, { recursive: true }); await change(root); await check(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

const editManifest = async (root, edit) => {
  const path = join(root, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  edit(manifest);
  await writeFile(path, JSON.stringify(manifest, null, 2) + '\n');
};

test('a partial package claiming release status is refused on coverage', async () => {
  await withCopy(
    root => editManifest(root, manifest => { manifest.manifestStatus = 'release'; }),
    root => {
      const result = run(root);
      assert.equal(result.exitCode, 1);
      // Coverage is the first guard: this sample carries C01 alone, and a
      // release requires C01-C27. RELEASE_EVIDENCE_REQUIRED sits behind it for
      // a package that does reach full coverage.
      assert.equal(result.body.code, 'INCOMPLETE_RELEASE');
      assert.equal(result.body.ruleId, 'BR1.1');
    }
  );
});

test('the candidate result never reports release readiness', () => {
  const result = run(sample);
  assert.equal(result.exitCode, 0);
  assert.equal(result.body.releaseReady, false);
  assert.match(result.body.validationLevel, /^candidate-/);
  assert.ok(result.body.limitations.length > 0);
});

test('release evidence construction rejects protected nested findings before receipt creation', () => {
  const check = {
    checkId: 'canonical-validation', outcome: 'passed', reason: 'synthetic', expectedResult: 'clean',
    actualResult: 'clean', startedAt: '2026-09-29T10:00:00Z', completedAt: '2026-09-29T10:01:00Z',
    limitations: []
  };
  const gates = Object.fromEntries(REQUIRED_GATES.map(name => [name, { ...check, reportDigest: 'sha256:' + 'a'.repeat(64) }]));
  for (const input of [
    { checks: [{ ...check, findings: [{ fullPrompt: 'synthetic:blocked' }] }] },
    { checks: [{ ...check, fullPromptText: 'synthetic:blocked' }] },
    { artifacts: [{ artifactId: 'supplierSourceContent.txt', contentDigest: 'sha256:' + 'b'.repeat(64) }] },
    { gates: { ...gates, sbom: { ...gates.sbom, actualResult: 'client_secret=abcdefghijklmnop' } } },
    { gates: { ...gates, sbom: { ...gates.sbom, supplierSourceContentText: 'synthetic:blocked' } } }
  ]) {
    assert.throws(() => buildEvidenceRecord({
      revision: 'b'.repeat(40), packageDigest: 'sha256:' + 'c'.repeat(64), checks: [check], gates,
      ...input
    }), error => error.code === 'PROTECTED_CONTENT' && error.ruleId === 'NFR6.1');
  }
});

test('release evidence rejects unlisted fields instead of constructing a passing receipt', () => {
  const check = {
    checkId: 'canonical-validation', outcome: 'passed', reason: 'synthetic', expectedResult: 'clean',
    actualResult: 'clean', startedAt: '2026-09-29T10:00:00Z', completedAt: '2026-09-29T10:01:00Z', limitations: []
  };
  const gates = Object.fromEntries(REQUIRED_GATES.map(name => [name, { ...check, reportDigest: 'sha256:' + 'a'.repeat(64) }]));
  assert.throws(() => buildEvidenceRecord({
    revision: 'b'.repeat(40), packageDigest: 'sha256:' + 'c'.repeat(64),
    checks: [check], gates, diagnosticBlob: 'synthetic:arbitrary'
  }), error => error.code === 'EVIDENCE_FIELD' && error.ruleId === 'BR6.1');
});

import { generateKeyPairSync, sign } from 'node:crypto';
import { buildFullPackage } from '../../src/full-package.mjs';
import { ALL_BOUNDARIES, canonicalJson, digest, loadPackage } from '../../src/package-loader.mjs';
import { verifyReleaseEvidence } from '../../src/release-evidence.mjs';

test('C01-C27 release evidence verifies offline and cannot authorize release', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stocksense-release-proof-'));
  try {
    const { manifest } = await buildFullPackage(projectRoot, root);
    assert.ok(manifest);
    manifest.manifestStatus = 'release';
    for (const kind of ['compatibility-assessment', 'validation-run', 'evidence-record', 'generated-output-manifest']) {
      const document = 'governance/' + kind + '.json';
      const bytes = Buffer.from(canonicalJson({ kind, syntheticOnly: true, boundaries: ALL_BOUNDARIES }));
      await writeFile(join(root, document), bytes, { flag: 'wx' });
      manifest.governedArtifacts.push({ kind, document, contentDigest: digest(bytes), owner: 'U1 Contracts',
        boundaryIds: ALL_BOUNDARIES, sourceRevision: manifest.sourceRevision, semanticVersion: '1.0.0' });
      for (const row of manifest.boundaryCoverage) row.sidecars.push(document);
    }
    await writeFile(join(root, 'manifest.json'), canonicalJson(manifest));
    const { entries, manifestDigest } = await loadPackage(root);
    const catalogue = entries.filter(entry => entry.artifactKind !== 'sidecar');
    const roles = new Set(['U2 protected-base PR policy', 'generation', 'image-inventory',
      'compatibility', 'validation', 'secret-scan', 'vulnerability-scan', 'sbom', 'provenance']);
    for (const entry of catalogue) {
      for (const id of entry.boundaryIds) roles.add('conformance/' + id + '/' + entry.semanticOwner);
    }
    const artifacts = Object.fromEntries(['candidate.bundle.json', 'candidate-evidence.json', 'sbom.cdx.json',
      'secret-scan.json', 'vulnerability-scan.json'].map(name => [name, digest(Buffer.from('fixture/' + name))]));
    const binding = { revision: manifest.sourceRevision, tree: '1'.repeat(40), base: '2'.repeat(40),
      head: '3'.repeat(40), pr: 1, run: 2, attempt: 1, packageDigest: manifestDigest, artifacts,
      issued: 100, expires: 110, policy: digest(Buffer.from('offline')),
      catalogue: digest(Buffer.from(canonicalJson(catalogue))) };
    const keys = new Map();
    const receipts = [...roles].map(check => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      keys.set(check, publicKey);
      const body = { schema: 'stocksense-release-proof-v1', repository: 'anton-asnitsky/StockSense',
        workflow: '.github/workflows/release-evidence.yml', ref: 'refs/heads/main', runner: 'github-hosted',
        ...binding, check, outcome: 'passed' };
      const signature = sign(null, Buffer.from(canonicalJson(body)), privateKey).toString('base64');
      return { body, signature };
    });
    const trust = { ...binding, keys, now: 105, revoked: new Set() };
    const verify = (rows, changes = {}) => verifyReleaseEvidence(root, rows, { ...trust, ...changes });
    assert.deepEqual(await verify(receipts), {
      verifiedReceipts: roles.size, packageDigest: manifestDigest, releaseReady: false
    });
    const [first, ...rest] = receipts;
    for (const id of ALL_BOUNDARIES) {
      const missing = receipts.findIndex(row => row.body.check.startsWith('conformance/' + id + '/'));
      assert.notEqual(missing, -1);
      await assert.rejects(verify(receipts.filter((_, i) => i !== missing)), { code: 'RELEASE_MISSING' });
    }
    await assert.rejects(verify(rest), { code: 'RELEASE_MISSING' });
    await assert.rejects(verify([rest[0], ...rest]), { code: 'RELEASE_UNEXPECTED' });
    for (const changes of [{ outcome: 'failed' }, { runner: 'self-hosted' }, { repository: 'other' },
      { workflow: 'foreign' }, { ref: 'other' }, { revision: 'f'.repeat(40) }, { tree: 'd'.repeat(40) },
      { artifacts: { ...artifacts, 'sbom.cdx.json': digest(Buffer.from('substitution')) } }]) {
      await assert.rejects(verify([{ ...first, body: { ...first.body, ...changes } }, ...rest]),
        { code: 'RELEASE_BINDING' });
    }
    for (const changes of [{ attempt: 2 }, { run: 3 }, { head: 'e'.repeat(40) }]) {
      await assert.rejects(verify(receipts, changes), { code: 'RELEASE_BINDING' });
    }
    for (const changes of [{ now: 110 }, { now: 99 }, { packageDigest: digest(Buffer.from('wrong')) }]) {
      await assert.rejects(verify(receipts, changes), { code: 'RELEASE_CONTEXT' });
    }
    const incomplete = { ...artifacts };
    delete incomplete['sbom.cdx.json'];
    await assert.rejects(verify(receipts, { artifacts: incomplete }), { code: 'RELEASE_ARTIFACTS' });
    await assert.rejects(verify([{ body: first.body }, ...rest]), { code: 'RELEASE_UNEXPECTED' });
    await assert.rejects(verify([{ ...first, signature: rest[0].signature }, ...rest]), { code: 'RELEASE_SIGNATURE' });
    await assert.rejects(verify(receipts, { keys: new Map() }), { code: 'RELEASE_AUTHORITY' });
    const substitute = new Map(keys).set(first.body.check, generateKeyPairSync('ed25519').publicKey);
    await assert.rejects(verify(receipts, { keys: substitute }), { code: 'RELEASE_SIGNATURE' });
    const revoked = new Set([digest(Buffer.from(canonicalJson(first.body)))]);
    await assert.rejects(verify(receipts, { revoked }), { code: 'RELEASE_REVOKED' });
    const failedScan = receipts.map(row => row.body.check === 'vulnerability-scan' ?
      { ...row, body: { ...row.body, outcome: 'failed' } } : row);
    await assert.rejects(verify(failedScan), { code: 'RELEASE_BINDING' });
    const production = run(root);
    assert.equal(production.exitCode, 1);
    assert.equal(production.body.code, 'RELEASE_EVIDENCE_REQUIRED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The offline verifier covers signed receipts. It cannot stand in for protected
// acquisition and verification of real artifact bytes, owner evidence and U2.
test.todo('C01-C27 release verification requires complete owner evidence and U2 protected CI checks');
