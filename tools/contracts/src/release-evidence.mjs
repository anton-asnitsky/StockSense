import { verify } from 'node:crypto';
import { ALL_BOUNDARIES, ContractError, canonicalJson, digest, loadPackage } from './package-loader.mjs';
import { LIMITS } from './preflight.mjs';

const reject = code => { throw new ContractError(code, 'BR6.7', 'Incomplete or invalid release proof'); };
const sha = /^sha256:[0-9a-f]{64}$/;
const commit = /^[0-9a-f]{40}$/;
const exact = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  canonicalJson(Object.keys(value).sort()) === canonicalJson([...names].sort());

const subjects = ['candidate.bundle.json', 'candidate-evidence.json', 'sbom.cdx.json',
  'secret-scan.json', 'vulnerability-scan.json'];
const checks = ['U2 protected-base PR policy', 'generation', 'image-inventory', 'compatibility',
  'validation', 'secret-scan', 'vulnerability-scan', 'sbom', 'provenance'];

// The protected caller, never the envelope, supplies the independent snapshot.
// It must have verified the hosted artifact bytes and signer via verifyHostedSubject,
// resolved owner keys from outside the checkout and re-read current policy, revocations,
// run identity and subject digests. These detached receipts do not replace that work.
// There is intentionally no CLI authority adapter or release capability here.
export async function verifyReleaseEvidence(root, receipts, trust) {
  const { entries, manifest, manifestDigest } = await loadPackage(root, {
    sourceByteLimit: LIMITS.sourceBytes, packageByteLimit: LIMITS.packageBytes
  });
  if (manifest.manifestStatus !== 'release' || manifestDigest !== trust?.packageDigest ||
    manifest.sourceRevision !== trust.revision || !commit.test(trust.revision) ||
    !commit.test(trust.tree) || !commit.test(trust.base) || !commit.test(trust.head) ||
    !Number.isSafeInteger(trust.pr) || trust.pr < 1 ||
    !Number.isSafeInteger(trust.run) || trust.run < 1 ||
    !Number.isSafeInteger(trust.attempt) || trust.attempt < 1 ||
    !sha.test(trust.policy) || !sha.test(trust.catalogue) ||
    !Number.isSafeInteger(trust.now) || !Number.isSafeInteger(trust.issued) ||
    !Number.isSafeInteger(trust.expires) || trust.issued > trust.now || trust.expires <= trust.now ||
    !(trust.revoked instanceof Set) || !(trust.keys instanceof Map)) reject('RELEASE_CONTEXT');
  if (!exact(trust.artifacts, subjects) || subjects.some(s => !sha.test(trust.artifacts[s]))) {
    reject('RELEASE_ARTIFACTS');
  }
  const required = new Set(checks);
  const catalogue = entries.filter(e => e.artifactKind !== 'sidecar');
  if (digest(Buffer.from(canonicalJson(catalogue))) !== trust.catalogue) reject('RELEASE_CATALOGUE');
  for (const id of ALL_BOUNDARIES) {
    if (!entries.some(e => e.kind === 'generated-output-manifest' && e.boundaryIds.includes(id))) {
      reject('RELEASE_GENERATION');
    }
    for (const entry of catalogue.filter(e => e.boundaryIds.includes(id))) {
      required.add('conformance/' + id + '/' + entry.semanticOwner);
    }
  }
  if (!Array.isArray(receipts) || receipts.length !== required.size) reject('RELEASE_MISSING');
  const { revision, tree, base, head, pr, run, attempt, packageDigest, artifacts, issued, expires, policy } = trust;
  const expected = { schema: 'stocksense-release-proof-v1', repository: 'anton-asnitsky/StockSense',
    workflow: '.github/workflows/release-evidence.yml', ref: 'refs/heads/main', runner: 'github-hosted',
    revision, tree, base, head, pr, run, attempt, packageDigest, artifacts, issued, expires, policy,
    catalogue: trust.catalogue, outcome: 'passed' };
  for (const receipt of receipts) {
    if (!exact(receipt, ['body', 'signature']) || typeof receipt.body?.check !== 'string' ||
      !required.delete(receipt.body.check)) reject('RELEASE_UNEXPECTED');
    const { check } = receipt.body;
    if (canonicalJson(receipt.body) !== canonicalJson({ ...expected, check })) reject('RELEASE_BINDING');
    const key = trust.keys.get(check);
    if (key?.type !== 'public' || key.asymmetricKeyType !== 'ed25519') reject('RELEASE_AUTHORITY');
    const bytes = Buffer.from(canonicalJson(receipt.body));
    if (trust.revoked.has(digest(bytes)) ||
      trust.revoked.has(digest(key.export({ type: 'spki', format: 'der' })))) reject('RELEASE_REVOKED');
    if (typeof receipt.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(receipt.signature) ||
      Buffer.from(receipt.signature, 'base64').toString('base64') !== receipt.signature ||
      !verify(null, bytes, key, Buffer.from(receipt.signature, 'base64'))) reject('RELEASE_SIGNATURE');
  }
  if (required.size) reject('RELEASE_MISSING');
  return Object.freeze({ verifiedReceipts: receipts.length, packageDigest, releaseReady: false });
}
