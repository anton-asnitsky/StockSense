import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ContractError } from './package-loader.mjs';

// Linux/amd64 is the hosted ubuntu-24.04 runner architecture. These are OCI
// manifest digests, not mutable tags or installer scripts.
export const SCANNERS = Object.freeze({
  syft: 'ghcr.io/anchore/syft@sha256:3eb5379ba7b409c3f4069b686110527af0c47df993fa5c10d13e7cf34f49b1aa',
  grype: 'ghcr.io/anchore/grype@sha256:e4a44ef45d285b829ce6efe2642980329661bd2d18eab5fc539138d4adaebbbe'
});
export const IMAGE_NAMES = Object.freeze(['validator', 'kiota']);
const HEX = /^sha256:[0-9a-f]{64}$/;
const ADVISORY = /^(?:CVE-\d{4}-\d{4,}|GHSA-[A-Za-z0-9]{4}(?:-[A-Za-z0-9]{4}){2})$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const EXCEPTION_FIELDS = new Set(['id', 'image', 'package', 'version', 'type', 'purl', 'severity',
  'fixState', 'owner', 'rationale', 'compensatingControl', 'approvalReference',
  'createdAt', 'expiresAt']);
const digest = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const fail = (code, message) => { throw new ContractError(code, 'BR6.5', message); };

// Preserve the scanner's exact output before interpreting any finding. A
// rejected finding must still be diagnosable from the retained CI artifact.
export async function retainRawImageScan(directory, { name, imageId, sbomDigest,
  revision, scanText, databaseText }) {
  if (!IMAGE_NAMES.includes(name) || !HEX.test(imageId ?? '') ||
      !HEX.test(sbomDigest ?? '') || !/^[0-9a-f]{40}$/.test(revision ?? '') ||
      typeof scanText !== 'string' || typeof databaseText !== 'string') {
    fail('IMAGE_RAW', 'Raw image scan binding is incomplete');
  }
  const scanBytes = Buffer.from(scanText, 'utf8');
  const databaseBytes = Buffer.from(databaseText, 'utf8');
  if (!scanBytes.length || scanBytes.length > 64 * 1024 * 1024 ||
      !databaseBytes.length || databaseBytes.length > 1024 * 1024) {
    fail('IMAGE_RAW', 'Raw image scan exceeds the evidence budget');
  }
  const receipt = { schema: 'stocksense-image-raw-v1', image: name, imageId,
    sbomDigest, scanner: SCANNERS.grype, sourceRevision: revision,
    scanDigest: digest(scanBytes), databaseDigest: digest(databaseBytes) };
  await writeFile(join(directory, `${name}.grype-raw.json`), scanBytes);
  await writeFile(join(directory, `${name}.grype-db-raw.json`), databaseBytes);
  await writeFile(join(directory, `${name}.grype-raw-receipt.json`),
    JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}

/** @param {{name: string, imageId: string, sbomDigest: string, revision: string, scanDigest?: string}} binding */
export async function verifyRawImageScan(directory, binding) {
  const { name, imageId, sbomDigest, revision, scanDigest } = binding;
  if (!IMAGE_NAMES.includes(name) || !HEX.test(imageId ?? '') ||
      !HEX.test(sbomDigest ?? '') || !/^[0-9a-f]{40}$/.test(revision ?? '')) {
    fail('IMAGE_RAW', 'Raw image scan binding is incomplete');
  }
  let scanBytes = Buffer.alloc(0), databaseBytes = Buffer.alloc(0), receipt;
  try {
    [scanBytes, databaseBytes, receipt] = await Promise.all([
      readFile(join(directory, `${name}.grype-raw.json`)),
      readFile(join(directory, `${name}.grype-db-raw.json`)),
      readFile(join(directory, `${name}.grype-raw-receipt.json`))
        .then(bytes => JSON.parse(bytes.toString('utf8')))
    ]);
  } catch { fail('IMAGE_RAW', 'Raw image scan or receipt is missing or malformed'); }
  if (receipt?.schema !== 'stocksense-image-raw-v1' || receipt.image !== name ||
      receipt.imageId !== imageId || receipt.sbomDigest !== sbomDigest ||
      receipt.scanner !== SCANNERS.grype || receipt.sourceRevision !== revision ||
      receipt.scanDigest !== digest(scanBytes) ||
      receipt.databaseDigest !== digest(databaseBytes) ||
      !scanBytes.length || !databaseBytes.length ||
      scanBytes.length > 64 * 1024 * 1024 || databaseBytes.length > 1024 * 1024) {
    fail('IMAGE_RAW', 'Raw image scan does not match its source-bound receipt');
  }
  let normalized, raw, db;
  try {
    const bytes = await readFile(join(directory, `${name}.scan.json`));
    if (scanDigest !== undefined && digest(bytes) !== scanDigest) {
      fail('IMAGE_RAW', 'Inspected scan changed before raw verification');
    }
    normalized = JSON.parse(bytes.toString('utf8'));
    raw = JSON.parse(scanBytes.toString('utf8'));
    db = JSON.parse(databaseBytes.toString('utf8'));
  } catch { fail('IMAGE_RAW', 'Retained image scan reports are missing or malformed'); }
  if (!isDeepStrictEqual(normalized, normalizeImageScan(raw, db, name, imageId, sbomDigest))) {
    fail('IMAGE_RAW', 'Normalized image scan differs from the source-bound raw evidence');
  }
  return receipt;
}

// Syft identifies one source package. Grype searches several release namespaces
// for it. A search namespace identifies evidence, never an applicability decision.
const GCC_VERSION = '14.2.0-4ubuntu2~24.04.2';
const GCC_PURL = `pkg:deb/ubuntu/gcc-14@${GCC_VERSION}?distro=ubuntu`;
const GCC_REF = GCC_PURL + '&package-id=98b235bf49a4d25e';
const NOBLE = 'ubuntu:distro:ubuntu:24.04';
const FIX_RELEASE = 'ubuntu:distro:ubuntu:26.04';
const GCC_FIX = '14.3.0-14ubuntu1.1';
const GCC_PROFILE = new Map();
for (const id of ['CVE-2026-114690', 'CVE-2026-114691', 'CVE-2026-115455',
  'CVE-2026-115456', 'CVE-2026-125709', 'CVE-2026-102010']) {
  for (const namespace of [NOBLE, FIX_RELEASE, 'ubuntu:distro:ubuntu:26.10']) {
    if (id === 'CVE-2026-102010' && namespace === NOBLE) continue;
    const fixed = id === 'CVE-2026-102010' && namespace === FIX_RELEASE;
    GCC_PROFILE.set(JSON.stringify([id, namespace]), {
      artifactId: GCC_REF, reportedNamespace: NOBLE, searchedNamespace: namespace,
      versionConstraint: fixed ? `< ${GCC_FIX} (deb)` : 'none (unknown)',
      fixVersions: fixed ? [GCC_FIX] : []
    });
  }
}

const reservedGcc = (name, purl, ref) =>
  name === 'gcc-14' || purl === GCC_PURL || ref === GCC_REF;

function rawContext(match) {
  const { artifact, vulnerability, matchDetails } = match;
  if (!reservedGcc(artifact?.name, artifact?.purl, artifact?.id)) return {};
  const detail = matchDetails?.[0];
  const namespace = detail?.searchedBy?.namespace;
  const fixed = vulnerability?.fix?.state === 'fixed';
  const expectedDetail = {
    type: 'exact-direct-match', matcher: 'dpkg-matcher',
    searchedBy: { distro: { type: 'ubuntu', version: '' },
      package: { name: 'gcc-14', version: GCC_VERSION }, namespace },
    found: { vulnerabilityID: vulnerability?.id, versionConstraint: detail?.found?.versionConstraint },
    ...(fixed ? { fix: { suggestedVersion: GCC_FIX } } : {})
  };
  const expectedFix = fixed
    ? { versions: [GCC_FIX], state: 'fixed',
      available: [{ version: GCC_FIX, date: '2026-12-11', kind: 'advisory' }] }
    : { versions: [], state: 'not-fixed' };
  if (!isDeepStrictEqual(matchDetails, [expectedDetail]) ||
      !isDeepStrictEqual(vulnerability?.fix, expectedFix)) {
    fail('IMAGE_SCAN', 'Kiota gcc-14 raw match details or fix metadata changed');
  }
  return { matchContext: { artifactId: artifact.id, reportedNamespace: vulnerability.namespace,
    searchedNamespace: namespace, versionConstraint: detail.found.versionConstraint,
    fixVersions: [...vulnerability.fix.versions] } };
}

// A subset, repeated namespace or changed fix requires fresh review. The same
// checks apply independently to each execution/runtime group in the ledger.
function checkGccProfile(rows, image, exceptions = false) {
  const code = exceptions ? 'IMAGE_EXCEPTION' : 'IMAGE_SCAN';
  const seen = new Set();
  for (const row of rows) {
    const context = row.matchContext;
    if (!reservedGcc(row.package, row.purl, context?.artifactId) && !Object.hasOwn(row, 'matchContext')) continue;
    const key = JSON.stringify([row.id, context?.searchedNamespace]);
    const expected = GCC_PROFILE.get(key);
    if ((exceptions ? row.image : image) !== 'kiota' || row.package !== 'gcc-14' ||
        row.type !== 'deb' || row.version !== GCC_VERSION || row.purl !== GCC_PURL ||
        row.severity !== 'Medium' || !expected || !isDeepStrictEqual(context, expected) ||
        row.fixState !== (expected.fixVersions.length ? 'fixed' : 'not-fixed') ||
        (!exceptions && !isDeepStrictEqual(row.fixVersions, expected.fixVersions)) || seen.has(key)) {
      fail(code, 'Kiota gcc-14 match identity is ambiguous or differs from the reviewed profile');
    }
    seen.add(key);
  }
  if (seen.size && seen.size !== GCC_PROFILE.size) fail(code, 'Incomplete Kiota gcc-14 match profile');
}

export function normalizeImageScan(raw, db, name, imageId, sbomDigest) {
  if (!Array.isArray(raw?.matches) || (raw.ignoredMatches !== undefined &&
      (!Array.isArray(raw.ignoredMatches) || raw.ignoredMatches.length !== 0))) {
    fail('IMAGE_SCAN', 'Grype scan returned incomplete or suppressed matches');
  }
  const report = { schema: 'stocksense-image-scan-v2', image: name, imageId, sbomDigest,
    scanner: SCANNERS.grype, status: 'completed',
    database: { built: db.built, source: db.from, schemaVersion: db.schemaVersion,
      status: db.valid === true && !db.error ? 'valid' : 'invalid' },
    findings: raw.matches.map(match => ({ id: match.vulnerability?.id,
      severity: match.vulnerability?.severity, package: match.artifact?.name,
      version: match.artifact?.version, type: match.artifact?.type,
      purl: match.artifact?.purl ?? null,
      // Grype reports some unresolved CPE matches with an explicit empty state.
      // Preserve them as unknown; missing/malformed fix metadata still fails
      // inspection, and unknown remains ineligible for disposition.
      fixState: match.vulnerability?.fix?.state === '' &&
        Array.isArray(match.vulnerability.fix.versions) && match.vulnerability.fix.versions.length === 0
        ? 'unknown' : match.vulnerability?.fix?.state,
      fixVersions: match.vulnerability?.fix?.versions, ...rawContext(match) })) };
  checkGccProfile(report.findings, name);
  return report;
}
const exactText = (value, limit = 512) => typeof value === 'string' && value.length > 0 &&
  value.length <= limit && value === value.trim() && !/[\x00-\x1f\x7f*]/.test(value);
const exactIdentityText = (value, limit) => exactText(value, limit) && !value.includes('?');
const PURL = /^pkg:([a-z][a-z0-9.+-]*)\/([^?#]+)(?:\?([^#]+))?(?:#(.+))?$/;
const safePurlPart = value => value.length > 0 && !/[\s/?#*%\x00-\x1f\x7f]/.test(value);

function purlMatches(record) {
  if (!exactText(record.purl, 2048) || !exactIdentityText(record.package, 256) ||
      !exactIdentityText(record.version, 256)) return false;
  const match = PURL.exec(record.purl);
  if (!match) return false;
  const [, type, path, qualifiers, subpath] = match;
  // Only the observed Node binary identity is supported, with one canonical
  // spelling. Do not admit arbitrary generic packages, namespaces or aliases.
  if (record.type === 'binary') {
    return type === 'generic' && record.package === 'node' &&
      /^\d+\.\d+\.\d+$/.test(record.version) &&
      record.purl === `pkg:generic/node@${record.version}`;
  }
  if ({ apk: 'apk', deb: 'deb', npm: 'npm', dotnet: 'nuget' }[record.type] !== type) return false;
  const versionAt = path.lastIndexOf('@');
  if (versionAt < 1 || versionAt === path.length - 1) return false;
  try {
    // Decode each path segment separately so an encoded slash cannot invent a namespace.
    const segments = path.slice(0, versionAt).split('/').map(decodeURIComponent);
    const version = decodeURIComponent(path.slice(versionAt + 1));
    if (!segments.every(safePurlPart) || !safePurlPart(version) ||
        qualifiers !== undefined && !decodeURIComponent(qualifiers) ||
        subpath !== undefined && !decodeURIComponent(subpath)) return false;
    const packageName = type === 'npm' && segments.length === 2 && segments[0].startsWith('@')
      ? segments.join('/') : (segments.at(-1) ?? '');
    if (type === 'npm' && segments.length !== (segments[0].startsWith('@') ? 2 : 1)) return false;
    if (type === 'nuget' && segments.length !== 1) return false;
    if (type === 'apk' && segments.length !== 2) return false;
    const agrees = type === 'nuget'
      ? packageName.toLowerCase() === record.package.toLowerCase()
      : packageName === record.package;
    return agrees && version === record.version;
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }
}
function identity(record, image) {
  const key = [record.id, image, record.package, record.version, record.type,
    record.purl, record.fixState, record.severity];
  const context = record.matchContext;
  if (context) key.push(context.artifactId, context.reportedNamespace,
    context.searchedNamespace, context.versionConstraint, context.fixVersions);
  return JSON.stringify(key);
}

function utcTime(value) {
  if (typeof value !== 'string' || !UTC.test(value)) return NaN;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return NaN;
  const canonical = new Date(time).toISOString();
  return canonical === value || canonical.replace('.000Z', 'Z') === value ? time : NaN;
}

/** Validate one baseline's records without inventing a scan for another baseline.
 * The returned identities are not approval evidence; current scans must still match.
 * @param {{now?: Date}} [options]
 */
export function validateImageExceptions(exceptions, options = {}) {
  const { now = new Date() } = options;
  if (!Array.isArray(exceptions) || !(now instanceof Date) || !Number.isFinite(now.getTime())) {
    fail('IMAGE_EXCEPTION', 'Image disposition input is invalid');
  }
  const identities = new Set();
  for (const exception of exceptions) {
    if (!exception || typeof exception !== 'object' || Array.isArray(exception) ||
        Object.keys(exception).length !== EXCEPTION_FIELDS.size + Number(Object.hasOwn(exception, 'matchContext')) ||
        Object.keys(exception).some(field => field !== 'matchContext' && !EXCEPTION_FIELDS.has(field)) ||
        !ADVISORY.test(exception.id ?? '') || !IMAGE_NAMES.includes(exception.image) ||
        !exactIdentityText(exception.package, 256) || !exactIdentityText(exception.version, 256) ||
        !exactIdentityText(exception.type, 128) || !purlMatches(exception) ||
        !['Negligible', 'Low', 'Medium', 'High', 'Critical'].includes(exception.severity) ||
        !['fixed', 'not-fixed', 'wont-fix'].includes(exception.fixState) ||
        ['owner', 'rationale', 'compensatingControl', 'approvalReference']
          .some(field => !exactText(exception[field]))) {
      fail('IMAGE_EXCEPTION', 'Image exception is malformed or broad');
    }
    const created = utcTime(exception.createdAt);
    const expires = utcTime(exception.expiresAt);
    if (!Number.isFinite(created) || !Number.isFinite(expires) ||
        created > now.getTime() || expires <= now.getTime() || created >= expires) {
      fail('IMAGE_EXCEPTION', 'Image exception is future, expired or has invalid times');
    }
    if (exception.fixState === 'fixed' && ['High', 'Critical'].includes(exception.severity)) {
      fail('IMAGE_FINDINGS', 'A fixed High or Critical image finding blocks the gate');
    }
    const key = identity(exception, exception.image);
    if (identities.has(key)) {
      fail('IMAGE_EXCEPTION', 'Image exception is unmatched or duplicates a disposition');
    }
    identities.add(key);
  }
  checkGccProfile(exceptions, undefined, true);
  return identities;
}

/** Validate current scan findings against candidate records; approval provenance is caller-owned.
 * @param {{image?: string, imageId?: string, sbomDigest?: string, now?: Date}} [options]
 */
export function verifyImageDispositions(report, exceptions, options = {}) {
  const { image, imageId, sbomDigest, now = new Date() } = options;
  if (typeof image !== 'string' || !IMAGE_NAMES.includes(image) || !Array.isArray(exceptions)) {
    fail('IMAGE_EXCEPTION', 'Image disposition input is invalid');
  }
  const findings = inspectImageScan(report, image, imageId, sbomDigest, now);
  const current = new Map();
  for (const finding of findings) {
    if (!finding || !ADVISORY.test(finding.id ?? '') ||
        !['Negligible', 'Low', 'Medium', 'High', 'Critical'].includes(finding.severity) ||
        !exactIdentityText(finding.package, 256) || !exactIdentityText(finding.version, 256) ||
        !exactIdentityText(finding.type, 128) || !purlMatches(finding) ||
        !['fixed', 'not-fixed', 'wont-fix'].includes(finding.fixState)) {
      fail('IMAGE_SCAN', 'Image finding cannot be identified or safely disposed');
    }
    const key = identity(finding, image);
    if (current.has(key)) fail('IMAGE_SCAN', 'Duplicate or ambiguous current image finding');
    current.set(key, finding);
    if (finding.fixState === 'fixed' && ['High', 'Critical'].includes(finding.severity)) {
      fail('IMAGE_FINDINGS', 'A fixed High or Critical image finding blocks the gate');
    }
  }
  const disposed = validateImageExceptions(exceptions, { now });
  for (const key of disposed) {
    if (!current.has(key)) {
      fail('IMAGE_EXCEPTION', 'Image exception is unmatched or duplicates a disposition');
    }
  }
  if (disposed.size !== current.size) {
    fail('IMAGE_FINDINGS', 'Current image findings lack a permitted disposition');
  }
  return { findings: current.size, disposed: disposed.size };
}

export function inspectImageSbom(document, name, imageId) {
  if (!document || document.bomFormat !== 'CycloneDX' || !/^1\.[456]$/.test(document.specVersion) ||
      !Array.isArray(document.components) || document.components.length === 0) {
    fail('IMAGE_SBOM', `${name} image inventory is absent or malformed`);
  }
  const props = document.metadata?.properties;
  if (!Array.isArray(props) || !props.some(p => p.name === 'stocksense:imageId' && p.value === imageId)) {
    fail('IMAGE_STALE', `${name} inventory is not bound to the built image ID`);
  }
  const packages = document.components.filter(c => typeof c.name === 'string' && c.name &&
    typeof c.version === 'string' && c.version && typeof c.purl === 'string');
  if (!packages.length || name === 'kiota' && !packages.some(c => c.purl.startsWith('pkg:nuget/')) ||
      name === 'validator' && !packages.some(c => c.purl.startsWith('pkg:npm/'))) {
    fail('IMAGE_SBOM', `${name} inventory lacks its expected package ecosystem`);
  }
  return packages;
}

export function inspectImageScan(report, name, imageId, sbomDigest, now = new Date()) {
  if (!HEX.test(imageId ?? '') || !HEX.test(sbomDigest ?? '') ||
      !(now instanceof Date) || !Number.isFinite(now.getTime()) ||
      !report || report.schema !== 'stocksense-image-scan-v2' || report.image !== name ||
      report.imageId !== imageId || report.sbomDigest !== sbomDigest ||
      report.scanner !== SCANNERS.grype || report.status !== 'completed' ||
      !Array.isArray(report.findings) || report.database?.status !== 'valid' ||
      !/^v?6\.\d+\.\d+$/.test(report.database?.schemaVersion ?? '') ||
      typeof report.database?.source !== 'string' ||
      !report.database.source.startsWith('https://grype.anchore.io/databases/') ||
      !Number.isFinite(Date.parse(report.database?.built))) {
    fail('IMAGE_SCAN', `${name} scan is missing, stale or incomplete`);
  }
  const age = now.getTime() - Date.parse(report.database.built);
  if (age < 0 || age > 120 * 60 * 60 * 1000) fail('IMAGE_SCAN', `${name} vulnerability database is stale`);
  for (const finding of report.findings) {
    if (!finding || !ADVISORY.test(finding.id) ||
        !/^(?:Unknown|Negligible|Low|Medium|High|Critical)$/.test(finding.severity) ||
        !finding.package || !finding.version || !finding.type || !purlMatches(finding) ||
        !['fixed', 'not-fixed', 'wont-fix', 'unknown'].includes(finding.fixState) ||
        !Array.isArray(finding.fixVersions) ||
        finding.fixVersions.some(version => typeof version !== 'string' || !version.trim()) ||
        (finding.fixState === 'fixed') !== (finding.fixVersions.length > 0)) {
      fail('IMAGE_SCAN', `${name} scan has an incomplete finding`);
    }
  }
  checkGccProfile(report.findings, name);
  return report.findings;
}

export async function readImageEvidence(directory, imageIds, { requireClean = true } = {}) {
  const components = [];
  const records = [];
  for (const name of IMAGE_NAMES) {
    const imageId = imageIds[name];
    if (!HEX.test(imageId ?? '')) fail('IMAGE_STALE', `Missing exact ${name} image ID`);
    let sbomBytes = Buffer.alloc(0), scanBytes = Buffer.alloc(0);
    try {
      [sbomBytes, scanBytes] = await Promise.all([
        readFile(join(directory, `${name}.cdx.json`)), readFile(join(directory, `${name}.scan.json`))
      ]);
    } catch { fail('IMAGE_MISSING', `Missing ${name} image inventory or scan`); }
    let sbom, scan;
    try { sbom = JSON.parse(sbomBytes.toString('utf8')); scan = JSON.parse(scanBytes.toString('utf8')); }
    catch { fail('IMAGE_FORMAT', `Invalid ${name} image evidence JSON`); }
    const packages = inspectImageSbom(sbom, name, imageId);
    const sbomDigest = digest(sbomBytes);
    const findings = inspectImageScan(scan, name, imageId, sbomDigest);
    const gcc = sbom.components.filter(c => reservedGcc(c.name, c.purl, c['bom-ref']));
    const qualified = findings.some(finding => Object.hasOwn(finding, 'matchContext'));
    if (gcc.length || qualified) {
      if (name !== 'kiota' || gcc.length !== 1 || gcc[0].name !== 'gcc-14' ||
          gcc[0].version !== GCC_VERSION || gcc[0].purl !== GCC_PURL || gcc[0]['bom-ref'] !== GCC_REF) {
        fail('IMAGE_SBOM', 'Kiota gcc-14 requires a unique exact inventory component');
      }
      if (!qualified) fail('IMAGE_SCAN', 'Kiota gcc-14 inventory lacks its required matches');
    }
    const inventory = new Set(packages.map(component => JSON.stringify([component.purl, component.version])));
    if (findings.some(finding => !inventory.has(JSON.stringify([finding.purl, finding.version])))) {
      fail('IMAGE_SBOM', `${name} finding is absent from its bound image inventory`);
    }
    for (const finding of findings.filter(finding => finding.type === 'binary')) {
      const matches = packages.filter(component => component.purl === finding.purl);
      if (matches.length !== 1 || matches[0].name !== finding.package ||
          matches[0].version !== finding.version) {
        fail('IMAGE_SBOM', `${name} binary finding has no unique exact inventory identity`);
      }
    }
    records.push({ name, imageId, sbomDigest, scanDigest: digest(scanBytes), packages: packages.length,
      findings: findings.length });
    for (const component of sbom.components) {
      components.push({ ...component,
        'bom-ref': `stocksense:image:${name}:${imageId}:${component['bom-ref'] ?? component.purl ?? components.length}`,
        properties: [...(component.properties ?? []),
          { name: 'stocksense:image', value: name }, { name: 'stocksense:imageId', value: imageId }] });
    }
  }
  if (requireClean && records.some(record => record.findings)) {
    fail('IMAGE_FINDINGS', 'Image vulnerability findings require disposition before the gate can pass');
  }
  return { components, records };
}

export const sha256 = digest;
