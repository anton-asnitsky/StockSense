import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFullPackage } from '../../src/full-package.mjs';
import { ALL_BOUNDARIES, canonicalJson, digest, loadPackage } from '../../src/package-loader.mjs';
import { verifyReleaseEvidence } from '../../src/release-evidence.mjs';

const id = 'U1-C01-C27-RELEASE';
const name = 'C01-C27 release verification requires complete owner evidence and U2 protected CI checks';
const repository = 'anton-asnitsky/StockSense';
const workflow = '.github/workflows/release-evidence.yml';
const ref = 'refs/heads/main';
const signer = repository + '/' + workflow + '@' + ref;
const issuer = 'https://token.actions.githubusercontent.com';
const encode = value => Buffer.from(canonicalJson(value));
const artifacts = ['candidate.bundle.json', 'candidate-evidence.json', 'sbom.cdx.json',
  'secret-scan.json', 'vulnerability-scan.json'];
const hash = value => digest(encode(value));
const imageKinds = ['validator', 'kiota'];

function requireProof(condition, reason) {
  if (!condition) throw new Error(reason);
}

// Input acquisition must be supplied by the separately approved trusted receiver.
// Offline tests use ephemeral keys and the same verifier without exposing a CLI
// trust-root option, production credentials, or any release-ready success path.
async function receive(root, input, trust) {
  requireProof(root && input && trust, 'LIVE_EVIDENCE_UNAVAILABLE');
  const { subjects, receipts, attestations } = input;
  const { snapshot, signingKey, workflowRevision, images, generation, revoked, now } = trust;
  requireProof(/^[a-f0-9]{40}$/.test(workflowRevision) && snapshot.now === now &&
    snapshot.revoked === revoked && snapshot.issued <= now && now < snapshot.expires, 'STALE_CONTEXT');
  requireProof(signingKey.type === 'public' && signingKey.asymmetricKeyType === 'ed25519' &&
    !revoked.has(digest(signingKey.export({type:'spki',format:'der'}))), 'REVOKED_SIGNER');
  requireProof(Object.keys(subjects).length === artifacts.length &&
    Object.keys(attestations).length === artifacts.length, 'SUBJECT_COUNT');
  for (const file of artifacts) {
    const bytes = subjects[file];
    const attestation = attestations[file];
    requireProof(Buffer.isBuffer(bytes) && digest(bytes) === snapshot.artifacts[file], 'SUBJECT_BYTES');
    const expected = { id, file, sha256: digest(bytes), repository, ref, workflow, workflowRevision,
      issuer, signer, runner:'github-hosted', revision:snapshot.revision, tree:snapshot.tree,
      pr:snapshot.pr, base:snapshot.base, head:snapshot.head, policy:snapshot.policy,
      run:snapshot.run, attempt:snapshot.attempt, issued:snapshot.issued, expires:snapshot.expires };
    requireProof(attestation && canonicalJson(attestation.body) === canonicalJson(expected) &&
      !revoked.has(hash(expected)) && verify(null, encode(expected), signingKey, attestation.signature),
    'ATTESTATION');
  }
  const read = file => {
    const obj = JSON.parse(subjects[file].toString('utf8'));
    requireProof(encode(obj).equals(subjects[file]), 'NON_CANONICAL');
    return obj;
  };
  const evidence = read('candidate-evidence.json');
  requireProof(evidence.releaseReady === false && evidence.packageDigest === snapshot.packageDigest &&
    evidence.source === snapshot.revision && evidence.coverage >= 80 && evidence.coverage <= 100 &&
    evidence.u2 === 'passed' && evidence.integration === 'passed' &&
    hash(evidence.generation) === hash(generation) && generation.length === 107 &&
    new Set(generation.map(g => g.path)).size === 107 &&
    generation.every(g => g.path && /^sha256:[a-f0-9]{64}$/.test(g.digest)), 'INCOMPLETE_EVIDENCE');
  for (const file of ['secret-scan.json','vulnerability-scan.json']) {
    const report = read(file);
    requireProof(report.kind === file && report.revision === snapshot.revision &&
      report.complete === true && report.outcome === 'passed' &&
      Array.isArray(report.findings) && !report.findings.length, 'SCAN_FAILURE');
  }
  const sbom = read('sbom.cdx.json');
  requireProof(sbom.bomFormat === 'CycloneDX' && sbom.specVersion === '1.6' &&
    sbom.components.length === imageKinds.length && evidence.images.length === imageKinds.length &&
    new Set(Object.values(images)).size === imageKinds.length, 'INCOMPLETE_SBOM');
  for (const kind of imageKinds) {
    const imageId = images[kind];
    const image = evidence.images.find(row => row.kind === kind);
    const component = sbom.components.find(row => row.name === kind);
    requireProof(/^sha256:[a-f0-9]{64}$/.test(imageId) && component?.type === 'container' &&
      component.version === imageId && image?.imageId === imageId && image.complete === true &&
      image.sbom === digest(subjects['sbom.cdx.json']) && image.outcome === 'passed' &&
      Array.isArray(image.findings) && !image.findings.length, 'IMAGE_FAILURE');
  }
  const bundle = read('candidate.bundle.json');
  const manifestBytes = await readFile(join(root,'manifest.json'));
  requireProof(bundle.packageDigest === digest(manifestBytes) && bundle.packageDigest === snapshot.packageDigest &&
    bundle.revision === snapshot.revision && canonicalJson(bundle.manifest) === canonicalJson(JSON.parse(manifestBytes)),
  'BUNDLE');
  const result = await verifyReleaseEvidence(root, receipts, snapshot);
  requireProof(result.releaseReady === false && result.verifiedReceipts === receipts.length, 'RECEIPTS');
  return { id, name, verifiedReceipts:result.verifiedReceipts, releaseReady:false };
}

async function diagnostic() {
  const projectRoot = fileURLToPath(new URL('../../../../',import.meta.url));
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

    const source = manifest.sourceRevision;
    const profile = JSON.parse(await readFile(join(root,'governance/generation-profile.json'),'utf8'));
    const generation = profile.consumers.flatMap(c => Object.entries(c.expectedOutputs)
      .map(([path,digest]) => ({path:c.consumerId + '/' + path,digest})));
    const images = {validator:hash('validator'),kiota:hash('kiota')};
    const sbom = {bomFormat:'CycloneDX',specVersion:'1.6',components:imageKinds.map(kind =>
      ({name:kind,type:'container',version:images[kind]}))};
    const documents = {
      'candidate.bundle.json':{manifest,packageDigest:manifestDigest,revision:source},
      'candidate-evidence.json':{releaseReady:false,packageDigest:manifestDigest,source,coverage:91,
        u2:'passed',integration:'passed',generation,images:imageKinds.map(kind =>
          ({kind,imageId:images[kind],complete:true,outcome:'passed',sbom:hash(sbom),findings:[]}))},
      'sbom.cdx.json':sbom,
      ...Object.fromEntries(['secret-scan.json','vulnerability-scan.json'].map(kind =>
        [kind,{kind,revision:source,complete:true,outcome:'passed',findings:[]}]))
    };
    const { publicKey: signingKey, privateKey } = generateKeyPairSync('ed25519');
    const workflowRevision = 'a'.repeat(40);
    const roleKeys = new Map([...roles].map(role => [role,generateKeyPairSync('ed25519')]));
    function fixture(data) {
      const subjects = Object.fromEntries(artifacts.map(file=>[file,encode(data[file])]));
      const binding = {revision:source,tree:'1'.repeat(40),base:'2'.repeat(40),head:'3'.repeat(40),
        pr:1,run:2,attempt:1,packageDigest:manifestDigest,issued:100,expires:110,
        catalogue:hash(catalogue),policy:hash('isolated'),artifacts:Object.fromEntries(
          artifacts.map(file=>[file,digest(subjects[file])]))};
      const attestations = {};
      for (const file of artifacts) {
        const body = {id,file,sha256:digest(subjects[file]),repository,ref,workflow,workflowRevision,
          issuer,signer,runner:'github-hosted',revision:source,tree:binding.tree,pr:1,base:binding.base,
          head:binding.head,policy:binding.policy,run:2,attempt:1,issued:100,expires:110};
        attestations[file] = {body,signature:sign(null,encode(body),privateKey)};
      }
      const receipts = [...roles].map(check=>{
        const body = {schema:'stocksense-release-proof-v1', repository,workflow,ref,runner:'github-hosted',
          ...binding,check,outcome:'passed'};
        return {body,signature:sign(null,encode(body),roleKeys.get(check).privateKey).toString('base64')};
      });
      const revoked = new Set();
      const keys = new Map([...roleKeys].map(([role,key])=>[role,key.publicKey]));
      const snapshot = {...binding,revoked,keys,now:105};
      return [{subjects,attestations,receipts},{snapshot,images,generation,workflowRevision,signingKey,revoked,now:105}];
    }
    const [input,trust] = fixture(documents);
    const proof = await receive(root,input,trust);
    assert.equal(proof.verifiedReceipts,roles.size);
    assert.equal(proof.releaseReady,false);
    const deny = (changed,reason) => assert.rejects(receive(root,changed,trust),{message:reason});
    await assert.rejects(receive(root,input,null),{message:'LIVE_EVIDENCE_UNAVAILABLE'});
    for (const file of artifacts) {
      await deny({...input,subjects:{...input.subjects,[file]:Buffer.from('changed')}},'SUBJECT_BYTES');
      const altered = {...input.attestations};
      delete altered[file];
      await deny({...input,attestations:altered},'SUBJECT_COUNT');
    }
    const file = artifacts[0];
    const att = input.attestations[file];
    for (const key of Object.keys(att.body)) {
      const bad = {...att,body:{...att.body,[key]:'changed'}};
      await deny({...input,attestations:{...input.attestations,[file]:bad}},'ATTESTATION');
    }
    await deny({...input,attestations:{...input.attestations,[file]:{...att,signature:Buffer.alloc(64)}}},'ATTESTATION');
    trust.revoked.add(hash(att.body));
    await deny(input,'ATTESTATION');
    trust.revoked.clear();
    await assert.rejects(receive(root,input,{...trust,now:110}),{message:'STALE_CONTEXT'});
    // Resign the defective fixtures to prove validation goes beyond signatures.
    for (const [change,reason] of [
      [d=>d['candidate.bundle.json'].revision='wrong','BUNDLE'],
      [d=>d['secret-scan.json'].complete=false,'SCAN_FAILURE'],
      [d=>d['vulnerability-scan.json'].findings.push('x'),'SCAN_FAILURE'],
      [d=>d['sbom.cdx.json'].components.pop(),'INCOMPLETE_SBOM'],
      [d=>d['candidate-evidence.json'].images[0].findings.push('x'),'IMAGE_FAILURE'],
      [d=>d['candidate-evidence.json'].images[1].imageId=hash('wrong'),'IMAGE_FAILURE'],
      [d=>d['candidate-evidence.json'].generation.pop(),'INCOMPLETE_EVIDENCE'],
      [d=>d['candidate-evidence.json'].u2='failed','INCOMPLETE_EVIDENCE'],
      [d=>d['candidate-evidence.json'].integration='failed','INCOMPLETE_EVIDENCE'],
      [d=>delete d['candidate-evidence.json'].coverage,'INCOMPLETE_EVIDENCE']
    ]) {
      const changed = JSON.parse(JSON.stringify(documents));
      change(changed);
      await assert.rejects(receive(root,...fixture(changed)),{message:reason});
    }
    for (const receipt of input.receipts) {
      await assert.rejects(receive(root,{...input,receipts:input.receipts.filter(r=>r!==receipt)},trust),
        {code:'RELEASE_MISSING'});
    }
    console.log(JSON.stringify({...proof,synthetic:'verified',live:'BLOCKED'}));
  } finally {
    await rm(root,{recursive:true,force:true});
  }
}

// The inert release template never takes candidate-controlled trust material.
if (process.argv.length===3 && process.argv[2]==='--diagnostic') {
  await diagnostic();
} else {
  try {
    await receive(null,null,null);
    throw new Error('Missing evidence accepted');
  } catch (error) {
    if (error.message !== 'LIVE_EVIDENCE_UNAVAILABLE') throw error;
    console.log(JSON.stringify({id,name,live:'BLOCKED',reason:error.message,releaseReady:false}));
    process.exitCode=1;
  }
}
