import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { candidateTreeDigestFromGit, executionFingerprintFromGit,
  fetchImageLedger, readKiotaRuntimeEvidence, verifyBoundImageEvidence, PR_RECEIPT_SCHEMA } from '../../src/image-ledger.mjs';
import { SCANNERS, sha256, normalizeImageScan, retainRawImageScan } from '../../src/image-evidence.mjs';
import { component, rawProfile } from '../fixtures/kiota-match-identity/profile.mjs';
import { normalizeKiotaRuntimeManifest } from '../../src/kiota-runtime-manifest.mjs';
import { fetchPrLedgerAuthority } from '../../src/pr-ledger-authority.mjs';
import { fixture as prFixture } from '../fixtures/pr-ledger-authority/scenario.mjs';

const repository = 'owner/StockSense';
const mainSha = 'a'.repeat(40);
const revision = 'b'.repeat(40);
const treeSha = 'e'.repeat(40);
const candidateTreeDigest = candidateTreeDigestFromGit(Buffer.from(
  `100644 blob ${'1'.repeat(40)}\tsecurity/image-exceptions.json\0` +
  `100644 blob ${'2'.repeat(40)}\ttools/contracts/src/example.mjs\0`));
const executionTree = (...extra) => Buffer.from([
  `100644 blob ${'1'.repeat(40)}\tsecurity/image-exceptions.json`,
  `100644 blob ${'2'.repeat(40)}\ttools/contracts/src/image-ledger.mjs`,
  `100644 blob ${'3'.repeat(40)}\ttools/contracts/scripts/image-evidence.mjs`,
  `100644 blob ${'4'.repeat(40)}\ttools/contracts/Dockerfile.generator-kiota`,
  `100644 blob ${'5'.repeat(40)}\t.github/workflows/contracts-required.yml`,
  ...extra
].join('\0') + '\0');
const executionFingerprint = executionFingerprintFromGit(executionTree());
const runtimeManifestDigest = 'sha256:' + '7'.repeat(64);
const imageId = 'sha256:' + 'c'.repeat(64);
const now = new Date();
const finding = { id: 'CVE-2026-12345', severity: 'Medium', package: 'yaml',
  version: '2.8.3', type: 'npm', purl: 'pkg:npm/yaml@2.8.3',
  fixState: 'not-fixed', fixVersions: [] };
const exception = { id: finding.id, image: 'validator', package: finding.package,
  version: finding.version, type: finding.type, purl: finding.purl,
  severity: finding.severity, fixState: finding.fixState, owner: 'security owner',
  rationale: 'Current advisory accepted for this candidate',
  compensatingControl: 'Restricted execution', approvalReference: 'OWNER-42',
  createdAt: new Date(now.getTime() - 86_400_000).toISOString(),
  expiresAt: new Date(now.getTime() + 86_400_000).toISOString() };

test('PR-tagged receipt binds live-authorized v2 ledger without claiming protected-main publication', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'stocksense-ledger-pr-'));
  try {
    const f = prFixture(); const { ledger, authority } = await fetchPrLedgerAuthority(f.input);
    const authorityNow = f.input.now();
    // Match the injected authority clock and the reader's default Date clock.
    // Node restores this case-scoped mock before the other image-ledger cases.
    t.mock.timers.enable({ apis: ['Date'], now: authorityNow });
    await evidenceFiles(directory, [], authorityNow);
    const args = { directory, imageIds: { validator: imageId, kiota: imageId }, ledger, authority,
      expectedRevision: f.input.sourceRevision, actualRevision: f.input.sourceRevision,
      candidateTreeDigest: f.input.candidateTreeDigest, executionFingerprint: f.input.executionFingerprint,
      runtimeManifestDigest: f.input.runtimeManifestDigest, now: authorityNow };
    const result = await verifyBoundImageEvidence(args);
    assert.equal(result.schema, PR_RECEIPT_SCHEMA);
    assert.equal(Object.hasOwn(result, 'mainSha'), false);
    assert.equal(result.authority.currentRunId, f.input.currentRunId);
    assert.deepEqual(result.images.map(row => row.findings), [0, 0]);
    await assert.rejects(verifyBoundImageEvidence({ ...args, authority: null }), /trusted ledger/);
    await assert.rejects(verifyBoundImageEvidence({ ...args, ledger: { ...ledger,
      schema: 'stocksense-image-exceptions-v1' } }), /closed v2/);
    await assert.rejects(verifyBoundImageEvidence({ ...args, ledger: { ...ledger, mainSha } }), /closed v2/);
    await assert.rejects(verifyBoundImageEvidence({ ...args, candidateTreeDigest: `sha256:${'f'.repeat(64)}` }),
      { code: 'PR_AUTH_BINDING' });
    await assert.rejects(verifyBoundImageEvidence({ ...args,
      authority: { ...authority, extra: true } }), { code: 'PR_AUTH_RECEIPT' });
    await evidenceFiles(directory, [finding], authorityNow);
    await assert.rejects(verifyBoundImageEvidence(args), { code: 'IMAGE_FINDINGS' });
    for (const changed of [{ ...finding, fixState: 'unknown' },
      { ...finding, severity: 'High', fixState: 'fixed', fixVersions: ['2.8.4'] }]) {
      await evidenceFiles(directory, [changed], authorityNow);
      await assert.rejects(verifyBoundImageEvidence(args),
        { code: changed.fixState === 'unknown' ? 'IMAGE_SCAN' : 'IMAGE_FINDINGS' });
    }
    // Fixture coherence must not turn off the production 120-hour/future DB guards.
    for (const databaseNow of [new Date(authorityNow.getTime() - 120 * 60 * 60 * 1000 - 1),
      new Date(authorityNow.getTime() + 1)]) {
      await evidenceFiles(directory, [], databaseNow);
      await assert.rejects(verifyBoundImageEvidence(args), { code: 'IMAGE_SCAN' });
    }
    await evidenceFiles(directory, [], authorityNow);
    const badRow = { executionFingerprint: `sha256:${'f'.repeat(64)}`,
      runtimeManifestDigest: `sha256:${'e'.repeat(64)}`, finding: { ...exception,
        createdAt: '2026-11-20T00:00:00.000Z', expiresAt: '2026-11-21T00:00:00.000Z' } };
    await assert.rejects(verifyBoundImageEvidence({ ...args,
      ledger: { ...ledger, exceptions: [badRow] } }), { code: 'IMAGE_EXCEPTION' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

function fakeGithub(ledger = { schema: 'stocksense-image-exceptions-v1', exceptions: [] }) {
  const bytes = Buffer.from(JSON.stringify(ledger));
  const blobSha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const calls = [];
  let moved = false;
  let refReads = 0;
  const request = async path => {
    calls.push(path);
    if (path.endsWith(`/git/commits/${revision}`)) return { sha: revision, tree: { sha: treeSha } };
    if (path.endsWith('/git/ref/heads/main')) return { ref: 'refs/heads/main',
      object: { type: 'commit', sha: moved && ++refReads > 1 ? 'f'.repeat(40) : mainSha } };
    if (path.endsWith(`/contents/security/image-exceptions.json?ref=${mainSha}`)) {
      return { type: 'file', path: 'security/image-exceptions.json', sha: blobSha, size: bytes.length };
    }
    if (path.endsWith(`/git/blobs/${blobSha}`)) return { sha: blobSha, size: bytes.length,
      encoding: 'base64', content: bytes.toString('base64') };
    throw new Error(`unexpected request ${path}`);
  };
  return { blobSha, calls, request, moveMain: () => { moved = true; } };
}

test('ledger comes from main path and exact immutable blob, with main checked twice', async () => {
  const api = fakeGithub();
  const ledger = await fetchImageLedger({ repository, token: 'read-only',
    candidateRevision: revision, candidateGitTreeSha: treeSha, request: api.request });
  assert.deepEqual(ledger, { mainSha, blobSha: api.blobSha, candidateGitTreeSha: treeSha,
    schema: 'stocksense-image-exceptions-v1', exceptions: [] });
  assert.equal(api.calls.filter(path => path.endsWith('/git/ref/heads/main')).length, 2);
  assert.ok(api.calls.some(path => path.includes(`?ref=${mainSha}`)));
  assert.ok(api.calls.every(path => !path.includes('/pulls/') && !path.includes('/heads/feat/')));
});

test('missing, moved, malformed and substituted main ledger fail closed', async () => {
  const api = fakeGithub();
  api.moveMain();
  const args = { repository, token: 'x', candidateRevision: revision,
    candidateGitTreeSha: treeSha };
  await assert.rejects(fetchImageLedger({ ...args, request: api.request }), /main moved/);
  await assert.rejects(fetchImageLedger({ ...args, token: '', request: api.request }), /token/);
  const bad = fakeGithub({ schema: 'wrong', exceptions: [] });
  await assert.rejects(fetchImageLedger({ ...args, request: bad.request }), /schema/);
  const good = fakeGithub();
  await assert.rejects(fetchImageLedger({ ...args,
    request: async path => {
      const result = await good.request(path);
      return path.includes('/git/blobs/') ? { ...result, content: Buffer.from('{}').toString('base64') } : result;
    } }), /blob size or encoding|blob SHA/);
  await assert.rejects(fetchImageLedger({ ...args,
    request: async path => {
      const result = await good.request(path);
      if (!path.includes('/git/blobs/')) return result;
      const altered = Buffer.from(result.content, 'base64');
      altered[0] ^= 1;
      return { ...result, content: altered.toString('base64') };
    } }), /blob SHA/);
  await assert.rejects(fetchImageLedger({ ...args,
    request: async path => path.includes('/contents/') ?
      Promise.reject(new Error('GitHub API unavailable (404)')) : good.request(path) }), /404/);
  await assert.rejects(fetchImageLedger({ ...args,
    request: async path => path.includes('/contents/') ? null : good.request(path) }), /regular file/);
  await assert.rejects(fetchImageLedger({ ...args, candidateGitTreeSha: 'f'.repeat(40),
    request: good.request }), /GitHub commit metadata/);
  const v2 = fakeGithub({ schema: 'stocksense-image-exceptions-v2', exceptions: [] });
  assert.equal((await fetchImageLedger({ ...args, request: v2.request })).schema,
    'stocksense-image-exceptions-v2');
});

test('whole candidate manifest changes on code edits but excludes only the ledger blob', () => {
  const file = `100644 blob ${'2'.repeat(40)}\ttools/contracts/src/example.mjs\0`;
  const first = candidateTreeDigestFromGit(Buffer.from(
    `100644 blob ${'1'.repeat(40)}\tsecurity/image-exceptions.json\0${file}`));
  const ledgerChanged = candidateTreeDigestFromGit(Buffer.from(
    `100644 blob ${'3'.repeat(40)}\tsecurity/image-exceptions.json\0${file}`));
  const codeChanged = candidateTreeDigestFromGit(Buffer.from(
    `100644 blob ${'1'.repeat(40)}\tsecurity/image-exceptions.json\0` +
    `100644 blob ${'4'.repeat(40)}\ttools/contracts/src/example.mjs\0`));
  assert.equal(first, ledgerChanged);
  assert.notEqual(first, codeChanged);
  for (const path of ['tools/contracts/Dockerfile.validator',
    '.github/workflows/contracts-required.yml']) {
    const before = candidateTreeDigestFromGit(Buffer.from(file +
      `100644 blob ${'5'.repeat(40)}\t${path}\0`));
    const after = candidateTreeDigestFromGit(Buffer.from(file +
      `100644 blob ${'6'.repeat(40)}\t${path}\0`));
    assert.notEqual(before, after, path);
  }
  assert.throws(() => candidateTreeDigestFromGit(Buffer.from('invalid\0')), /malformed/);
});

test('adding, modifying or removing the schema patch invalidates execution authority', () => {
  const path = 'tools/contracts/patches/typescript-json-schema@0.58.1.compatibility.patch';
  const withPatch = digit => executionFingerprintFromGit(
    executionTree(`100644 blob ${digit.repeat(40)}\t${path}`));
  assert.notEqual(executionFingerprint, withPatch('7'));
  assert.notEqual(withPatch('7'), withPatch('8'));
  assert.notEqual(withPatch('8'), executionFingerprintFromGit(executionTree()));
});

test('execution fingerprint permits ordinary sources but detects every protected addition', () => {
  assert.equal(executionFingerprint,
    executionFingerprintFromGit(executionTree(
      `100644 blob ${'6'.repeat(40)}\tdocs/ordinary-change.md`,
      `100644 blob ${'7'.repeat(40)}\tcontracts/openapi/c01.yaml`)));
  for (const path of [
    'tools/contracts/src/new-helper.mjs',
    'tools/contracts/arbitrary/build-input',
    'tools/contracts/Dockerfile.validator',
    '.github/workflows/new-gate.yml',
    'scripts/new-build-helper.ps1',
    'security/scan-policy.json',
    'node_modules/new-dependency/index.js'
  ]) {
    assert.notEqual(executionFingerprint,
      executionFingerprintFromGit(executionTree(`100644 blob ${'8'.repeat(40)}\t${path}`)), path);
  }
  assert.notEqual(executionFingerprint, executionFingerprintFromGit(Buffer.from(
    executionTree().toString('utf8').replace('2'.repeat(40), '9'.repeat(40)))));
  assert.throws(() => executionFingerprintFromGit(Buffer.from('bad\0')), /malformed/);
});

async function evidenceFiles(directory, validatorFindings = [finding], evidenceNow = now) {
  for (const name of ['validator', 'kiota']) {
    const purl = name === 'validator' ? finding.purl : 'pkg:nuget/Microsoft.OpenApi.Kiota@1.35.0';
    const sbom = { bomFormat: 'CycloneDX', specVersion: '1.6',
      metadata: { properties: [{ name: 'stocksense:imageId', value: imageId }] },
      components: [{ name: name === 'validator' ? 'yaml' : 'Microsoft.OpenApi.Kiota',
        version: name === 'validator' ? '2.8.3' : '1.35.0', purl }] };
    const sbomBytes = Buffer.from(JSON.stringify(sbom));
    await writeFile(join(directory, `${name}.cdx.json`), sbomBytes);
    const scan = { schema: 'stocksense-image-scan-v2', image: name, imageId,
      sbomDigest: sha256(sbomBytes), scanner: SCANNERS.grype, status: 'completed',
      database: { status: 'valid', schemaVersion: 'v6.1.9',
        source: 'https://grype.anchore.io/databases/v6/example', built: evidenceNow.toISOString() },
      findings: name === 'validator' ? validatorFindings : [] };
    await writeFile(join(directory, `${name}.scan.json`), JSON.stringify(scan));
  }
}

test('candidate revision, image IDs, retained scans and exact dispositions bind together', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stocksense-ledger-test-'));
  const ids = { validator: imageId, kiota: imageId };
  const binding = { directory, imageIds: ids, expectedRevision: revision,
    actualRevision: revision, candidateTreeDigest, now };
  try {
    await evidenceFiles(directory);
    const ledger = { mainSha, blobSha: 'd'.repeat(40), candidateGitTreeSha: treeSha,
      exceptions: [{ candidateTreeDigest, finding: exception }] };
    const result = await verifyBoundImageEvidence({ ...binding, ledger });
    assert.equal(result.candidateRevision, revision);
    assert.equal(result.candidateTreeDigest, candidateTreeDigest);
    assert.equal(result.mainSha, mainSha);
    assert.equal(result.images[0].disposed, 1);
    assert.match(result.images[0].scanDigest, /^sha256:[0-9a-f]{64}$/);
    await assert.rejects(verifyBoundImageEvidence({ ...binding, actualRevision: 'e'.repeat(40),
      ledger }), /candidate source revision/);
    await assert.rejects(verifyBoundImageEvidence({ ...binding, ledger: { ...ledger, exceptions: [] } }),
      error => error.code === 'IMAGE_FINDINGS');
    await assert.rejects(verifyBoundImageEvidence({ ...binding, ledger: { ...ledger,
      exceptions: [{ candidateTreeDigest: 'sha256:' + 'f'.repeat(64), finding: exception }] } }),
    /different candidate tree/);
    await assert.rejects(verifyBoundImageEvidence({ ...binding, ledger: { ...ledger,
      exceptions: [{ candidateTreeDigest,
        finding: { ...exception, expiresAt: new Date(now.getTime() - 1000).toISOString() } }] } }),
    error => error.code === 'IMAGE_EXCEPTION');
    await assert.rejects(verifyBoundImageEvidence({ ...binding, ledger: { ...ledger,
      exceptions: [{ candidateTreeDigest, finding: { ...exception, image: 'unknown' } }] } }),
    /unknown image/);
    await assert.rejects(verifyBoundImageEvidence({ ...binding,
      imageIds: { ...ids, validator: 'sha256:' + 'e'.repeat(64) }, ledger }));
    await evidenceFiles(directory, [{ ...finding, severity: 'High', fixState: 'fixed',
      fixVersions: ['2.8.4'] }]);
    await assert.rejects(verifyBoundImageEvidence({ ...binding, ledger: { ...ledger,
      exceptions: [{ candidateTreeDigest,
        finding: { ...exception, severity: 'High', fixState: 'fixed' } }] } }),
    error => error.code === 'IMAGE_FINDINGS');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('v2 ledger binds execution and runtime baselines without binding unrelated source bytes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stocksense-ledger-v2-test-'));
  const ids = { validator: imageId, kiota: imageId };
  const ledger = { schema: 'stocksense-image-exceptions-v2', mainSha,
    blobSha: 'd'.repeat(40), candidateGitTreeSha: treeSha,
    exceptions: [{ executionFingerprint, runtimeManifestDigest, finding: exception }] };
  const args = { directory, imageIds: ids, ledger, expectedRevision: revision,
    actualRevision: revision, candidateTreeDigest, executionFingerprint,
    runtimeManifestDigest, now };
  try {
    await evidenceFiles(directory);
    const result = await verifyBoundImageEvidence(args);
    assert.equal(result.images[0].disposed, 1);
    assert.equal(result.executionFingerprint, executionFingerprint);
    assert.equal(result.runtimeManifestDigest, runtimeManifestDigest);
    assert.equal(result.ledgerSchema, 'stocksense-image-exceptions-v2');
    const unrelatedTree = candidateTreeDigestFromGit(Buffer.from(
      `100644 blob ${'8'.repeat(40)}\tdocs/ordinary-change.md\0` +
      `100644 blob ${'2'.repeat(40)}\ttools/contracts/src/example.mjs\0`));
    assert.notEqual(unrelatedTree, candidateTreeDigest);
    await verifyBoundImageEvidence({ ...args, candidateTreeDigest: unrelatedTree });
    await assert.rejects(verifyBoundImageEvidence({ ...args,
      executionFingerprint: 'sha256:' + '8'.repeat(64) }), /execution baseline/);
    await assert.rejects(verifyBoundImageEvidence({ ...args,
      runtimeManifestDigest: 'sha256:' + '8'.repeat(64) }), /execution baseline/);
    await assert.rejects(verifyBoundImageEvidence({ ...args,
      runtimeManifestDigest: null }), /runtime manifest is missing/);
    await assert.rejects(verifyBoundImageEvidence({ ...args, ledger: { ...ledger,
      exceptions: [{ ...ledger.exceptions[0], unknown: true }] } }), /malformed/);
    await evidenceFiles(directory, [{ ...finding, severity: 'High', fixState: 'fixed',
      fixVersions: ['2.8.4'] }]);
    await assert.rejects(verifyBoundImageEvidence(args), error => error.code === 'IMAGE_FINDINGS');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

function v2Ledger(exceptions) {
  return { schema: 'stocksense-image-exceptions-v2', mainSha,
    blobSha: 'd'.repeat(40), candidateGitTreeSha: treeSha, exceptions };
}
const v2Row = (overrides = {}) => ({ executionFingerprint, runtimeManifestDigest,
  finding: { ...exception }, ...overrides });
const v2Binding = directory => ({ directory, imageIds: { validator: imageId, kiota: imageId },
  expectedRevision: revision, actualRevision: revision, candidateTreeDigest,
  executionFingerprint, runtimeManifestDigest, now });
const otherExecution = 'sha256:' + '8'.repeat(64);
const otherRuntime = 'sha256:' + '9'.repeat(64);

test('Kiota requires 45 independent v2 decisions and source-bound raw replay', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'kiota-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { sourceRevision, executionFingerprint: execution, runtimeManifestDigest: runtime,
    candidateTreeDigest: tree, now: clock } = prFixture().input;
  const instant = clock();
  t.mock.timers.enable({ apis: ['Date'], now: instant });
  await evidenceFiles(directory, [], instant);
  const path = suffix => join(directory, 'kiota.' + suffix + '.json');
  const inventory = JSON.parse(await readFile(path('cdx'), 'utf8'));
  inventory.components.push(component);
  const bytes = JSON.stringify(inventory);
  await writeFile(path('cdx'), bytes);
  const sbomDigest = sha256(bytes);
  const raw = rawProfile();
  const pkg = inventory.components[0];
  for (let i = 0; i < 28; i++) {
    raw.matches.push({ artifact: { ...pkg, type: 'dotnet' },
      vulnerability: { id: 'CVE-2026-' + (90000 + i), severity: 'Medium',
        fix: { state: 'not-fixed', versions: [] } } });
  }
  const db = { valid: true, built: instant.toISOString(), schemaVersion: 'v6.1.9',
    from: 'https://grype.anchore.io/databases/v6/example' };
  await retainRawImageScan(directory, { name: 'kiota', imageId, sbomDigest,
    revision: sourceRevision, scanText: JSON.stringify(raw), databaseText: JSON.stringify(db) });
  const scan = normalizeImageScan(raw, db, 'kiota', imageId, sbomDigest);
  await writeFile(path('scan'), JSON.stringify(scan));
  const rows = scan.findings.map(item => {
    const decision = { ...exception, ...item, image: 'kiota',
      createdAt: '2026-11-27T00:00:00Z', expiresAt: '2026-11-30T00:00:00Z' };
    delete decision.fixVersions;
    return { executionFingerprint: execution, runtimeManifestDigest: runtime, finding: decision };
  });
  const ledgerText = JSON.stringify({ schema: 'stocksense-image-exceptions-v2', exceptions: rows.toReversed() });
  assert.ok(Buffer.byteLength(ledgerText) < 1024 * 1024);
  const { ledger, authority } = await fetchPrLedgerAuthority(prFixture({ ledgerText }).input);
  const args = { ...v2Binding(directory), now: instant, expectedRevision: sourceRevision,
    actualRevision: sourceRevision, executionFingerprint: execution, runtimeManifestDigest: runtime,
    candidateTreeDigest: tree };
  const result = await verifyBoundImageEvidence({ ...args, ledger, authority });
  assert.deepEqual(result.images.map(row => [row.findings, row.disposed]), [[0, 0], [45, 45]]);
  const check = exceptions => verifyBoundImageEvidence({ ...args, ledger: v2Ledger(exceptions) });
  const collapsed = new Map(rows.map(row => [JSON.stringify([row.finding.id, row.finding.fixState]), row]));
  assert.equal(collapsed.size, 35);
  await assert.rejects(check([...collapsed.values()]), { code: 'IMAGE_EXCEPTION' });
  await assert.rejects(check(rows.slice(0, -1)), { code: 'IMAGE_FINDINGS' });
  await assert.rejects(check([...rows, { ...rows[0], executionFingerprint: otherExecution }]),
    { code: 'IMAGE_EXCEPTION' });
  await assert.rejects(check(rows.map(row => ({ ...row, runtimeManifestDigest: otherRuntime }))),
    /no matching execution baseline/);
  const legacy = { ...v2Ledger([]), schema: 'stocksense-image-exceptions-v1' };
  await assert.rejects(verifyBoundImageEvidence({ ...args, ledger: legacy }), /qualified matches/);
  await assert.rejects(verifyBoundImageEvidence({ ...args, ledger: { ...legacy,
    exceptions: rows.map(row => ({ candidateTreeDigest: tree, finding: row.finding })) } }), /ledger row/);

  // Swapping two valid namespaces keeps the multiset and all decisions intact.
  // The retained scanner order must still contradict the substituted scan.
  const swapped = { ...scan, findings: [...scan.findings] };
  [swapped.findings[0], swapped.findings[1]] = [swapped.findings[1], swapped.findings[0]];
  await writeFile(path('scan'), JSON.stringify(swapped));
  await assert.rejects(check(rows), { code: 'IMAGE_RAW' });
  await writeFile(path('scan'), JSON.stringify(scan));
  for (const suffix of ['grype-raw', 'grype-db-raw', 'grype-raw-receipt']) {
    const original = await readFile(path(suffix));
    await writeFile(path(suffix), '{}');
    await assert.rejects(check(rows), { code: 'IMAGE_RAW' });
    await writeFile(path(suffix), original);
  }
});

test('v2 selects exactly one of three approved pairs and retains whole-ledger provenance', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stocksense-ledger-groups-'));
  const groups = [v2Row(), v2Row({ executionFingerprint: otherExecution }),
    v2Row({ runtimeManifestDigest: otherRuntime })];
  const ledger = v2Ledger(groups);
  try {
    await evidenceFiles(directory);
    for (const group of groups) {
      const result = await verifyBoundImageEvidence({ ...v2Binding(directory), ledger,
        executionFingerprint: group.executionFingerprint,
        runtimeManifestDigest: group.runtimeManifestDigest });
      assert.equal(result.images[0].findings, 1);
      assert.equal(result.images[0].disposed, 1);
      assert.equal(result.images[1].disposed, 0);
      assert.equal(result.ledgerBlobSha, ledger.blobSha);
      assert.equal(result.executionFingerprint, group.executionFingerprint);
      assert.equal(result.runtimeManifestDigest, group.runtimeManifestDigest);
    }
    // Both values appear elsewhere, but there is no authority for this pair.
    await assert.rejects(verifyBoundImageEvidence({ ...v2Binding(directory), ledger,
      executionFingerprint: otherExecution, runtimeManifestDigest: otherRuntime }),
    /no matching execution baseline/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('v2 rejects invalid unrelated rows before reading any candidate evidence', async () => {
  const mutations = [
    { label: 'extra row field', row: { unknown: true } },
    { label: 'aliased execution field', row: { executionFingerprint: undefined, execution: otherExecution } },
    { label: 'unknown image', finding: { image: 'unknown' } },
    { label: 'extra finding field', finding: { unknown: true } },
    { label: 'missing owner', finding: { owner: '' } },
    { label: 'missing rationale', finding: { rationale: '' } },
    { label: 'missing control', finding: { compensatingControl: '' } },
    { label: 'missing approval', finding: { approvalReference: '' } },
    { label: 'wildcard identity', finding: { package: '*' } },
    { label: 'mismatched PURL', finding: { purl: 'pkg:npm/yaml@9.0.0' } },
    { label: 'unknown severity', finding: { severity: 'Unknown' } },
    { label: 'unknown fix state', finding: { fixState: 'unknown' } },
    { label: 'invalid timestamp', finding: { createdAt: 'yesterday' } },
    { label: 'nonexistent date', finding: { createdAt: '2026-02-30T00:00:00Z' } },
    { label: 'expired', finding: { expiresAt: new Date(now.getTime() - 1).toISOString() } },
    { label: 'future', finding: { createdAt: new Date(now.getTime() + 1).toISOString() } },
    { label: 'fixed High', finding: { severity: 'High', fixState: 'fixed' } },
    { label: 'fixed Critical', finding: { severity: 'Critical', fixState: 'fixed' } }
  ];
  for (const mutation of mutations) {
    const unrelated = v2Row({ executionFingerprint: otherExecution, ...mutation.row,
      finding: { ...exception, ...mutation.finding } });
    await assert.rejects(verifyBoundImageEvidence({ ...v2Binding('evidence-must-not-be-read'),
      ledger: v2Ledger([v2Row(), unrelated]) }),
    error => error.message.startsWith('Image ledger refused: ledger row') ||
      ['IMAGE_EXCEPTION', 'IMAGE_FINDINGS'].includes(error.code), mutation.label);
  }
});

test('v2 rejects duplicate dispositions in selected and unrelated baselines', async () => {
  for (const repeated of [v2Row(), v2Row({ executionFingerprint: otherExecution })]) {
    await assert.rejects(verifyBoundImageEvidence({ ...v2Binding('evidence-must-not-be-read'),
      ledger: v2Ledger([v2Row(), repeated, { ...repeated, finding: { ...repeated.finding } }]) }),
    error => error.code === 'IMAGE_EXCEPTION' && /duplicates/.test(error.message));
  }
});

test('v2 never borrows another baseline finding and rejects current finding drift', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stocksense-ledger-selection-'));
  try {
    await evidenceFiles(directory);
    // The current finding is approved only under the other fingerprint.
    const differentFinding = { ...exception, id: 'CVE-2026-99999' };
    await assert.rejects(verifyBoundImageEvidence({ ...v2Binding(directory),
      ledger: v2Ledger([v2Row({ finding: differentFinding }),
        v2Row({ executionFingerprint: otherExecution })]) }),
    error => error.code === 'IMAGE_EXCEPTION');
    for (const changes of [
      { id: 'CVE-2026-99999' },
      { package: 'other', purl: 'pkg:npm/other@2.8.3' },
      { version: '2.8.4', purl: 'pkg:npm/yaml@2.8.4' },
      { severity: 'Low' }, { fixState: 'wont-fix' }
    ]) {
      await assert.rejects(verifyBoundImageEvidence({ ...v2Binding(directory),
        ledger: v2Ledger([v2Row({ finding: { ...exception, ...changes } })]) }),
      error => error.code === 'IMAGE_EXCEPTION');
    }
    await assert.rejects(verifyBoundImageEvidence({ ...v2Binding(directory),
      ledger: v2Ledger([v2Row(), v2Row({ finding: differentFinding })]) }),
    error => error.code === 'IMAGE_EXCEPTION');
    await assert.rejects(verifyBoundImageEvidence({ ...v2Binding(directory), ledger: v2Ledger([]) }),
      error => error.code === 'IMAGE_FINDINGS');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('empty clean ledgers remain valid for v1 and v2; nonempty unmatched v2 fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stocksense-ledger-clean-'));
  try {
    await evidenceFiles(directory, []);
    for (const schema of ['stocksense-image-exceptions-v1', 'stocksense-image-exceptions-v2']) {
      const result = await verifyBoundImageEvidence({ ...v2Binding(directory),
        ledger: { ...v2Ledger([]), schema } });
      assert.ok(result.images.every(row => row.findings === 0 && row.disposed === 0));
    }
    await assert.rejects(verifyBoundImageEvidence({ ...v2Binding(directory),
      ledger: v2Ledger([v2Row({ executionFingerprint: otherExecution })]) }),
    /no matching execution baseline/);
    await assert.rejects(verifyBoundImageEvidence({ ...v2Binding(directory),
      ledger: v2Ledger([v2Row()]) }), error => error.code === 'IMAGE_EXCEPTION');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('v1 still refuses a ledger mixing candidate trees', async () => {
  await assert.rejects(verifyBoundImageEvidence({ ...v2Binding('evidence-must-not-be-read'),
    ledger: { ...v2Ledger([]), schema: 'stocksense-image-exceptions-v1', exceptions: [
      { candidateTreeDigest, finding: exception },
      { candidateTreeDigest: otherExecution, finding: exception }
    ] } }), /different candidate tree/);
});

test('retained runtime record must be canonical and bound to the exact SBOM and image ID', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stocksense-runtime-binding-test-'));
  const sbom = { bomFormat: 'CycloneDX', specVersion: '1.6',
    components: [{ type: 'library', name: 'Microsoft.OpenApi.Kiota', version: '1.35.0',
      purl: 'pkg:nuget/Microsoft.OpenApi.Kiota@1.35.0' }] };
  const sbomBytes = Buffer.from(JSON.stringify(sbom, null, 2) + '\n');
  const entries = [
    { path: 'rootfs', kind: 'directory', mode: 0o755 }
  ];
  const config = { Entrypoint: null, Cmd: null, Env: [], User: '65532', WorkingDir: '/' };
  const normalized = normalizeKiotaRuntimeManifest({ entries, config, sbom });
  const record = { imageId, sbomDigest: sha256(sbomBytes), ...normalized };
  try {
    await writeFile(join(directory, 'kiota.cdx.json'), sbomBytes);
    await writeFile(join(directory, 'kiota.runtime.json'), JSON.stringify(record, null, 2) + '\n');
    assert.equal(await readKiotaRuntimeEvidence(directory, imageId), normalized.digest);
    await assert.rejects(readKiotaRuntimeEvidence(directory, 'sha256:' + 'd'.repeat(64)),
      /disagrees with current image/);
    for (const changed of [
      { ...record, sbomDigest: 'sha256:' + 'd'.repeat(64) },
      { ...record, unreviewed: true },
      { ...record, entries: [...record.entries, { path: 'rootfs/new-tool',
        kind: 'file', mode: 0o755, size: 1, sha256: sha256(Buffer.from('x')) }] }
    ]) {
      await writeFile(join(directory, 'kiota.runtime.json'), JSON.stringify(changed, null, 2) + '\n');
      await assert.rejects(readKiotaRuntimeEvidence(directory, imageId),
        /canonical|disagrees/);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
