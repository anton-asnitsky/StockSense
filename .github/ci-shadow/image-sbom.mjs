// Diagnostic inventory only. No authority token or production receipt is used.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const load = name => import(pathToFileURL(resolve('trusted/tools/contracts/src', name + '.mjs')));
const { buildSbom } = await load('sbom');
const { readImageEvidence, verifyRawImageScan, sha256, SCANNERS } = await load('image-evidence');
const { readKiotaRuntimeEvidence } = await load('image-ledger');
const { collectKiotaRuntimeManifest } = await load('kiota-runtime-manifest');
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const revision = execFileSync('git', ['-C', 'candidate', 'rev-parse', 'HEAD'], {encoding:'utf8'}).trim();
assert.equal(revision, process.argv[2]);
const ids = { validator: process.env.STOCKSENSE_STANDARDS_IMAGE, kiota: process.env.STOCKSENSE_KIOTA_IMAGE };
const { components, records } = await readImageEvidence('inventory', ids, { requireClean: false });
assert.deepEqual(records.map(r => r.name).sort(), ['kiota','validator']);
for (const record of records) {
  await verifyRawImageScan('inventory', { ...record, revision });
  console.log(record);
}
const runtime = await readKiotaRuntimeEvidence('inventory', ids.kiota);
const sbom = await json('inventory/kiota.cdx.json');
const observed = await collectKiotaRuntimeManifest({ imageId: ids.kiota, sbom });
assert.deepEqual(await json('inventory/kiota.runtime.json'),
  { ...observed, imageId: ids.kiota, sbomDigest: sha256(await readFile('inventory/kiota.cdx.json')) });

// Only the independently pinned module runs. Its recipe data is checked against the merge tree.
const { name, version } = await json('candidate/tools/contracts/package.json');
const { document } = await buildSbom(resolve('candidate/tools/contracts/pnpm-lock.yaml'),
  { name, version, generator: 'stocksense-shadow-only' });
document.components.push(...components);
const lock = await json('candidate/tools/contracts/test/consumer/packages.lock.json');
const sdk = await json('candidate/tools/contracts/test/consumer/global.json');
assert.equal(sdk.sdk.version,'10.0.405');
const sdkDigest='d97ec65b2aa644215bf7954983929c7df708af88ee8a96ca4e2cbfc76c7a627d';
document.components.push({type:'container',name:'consumer-dotnet-sdk',version:sdk.sdk.version,
  'bom-ref':'stocksense:consumer:sdk:'+sdkDigest,hashes:[{alg:'SHA-256',content:sdkDigest}]});
const deps = Object.entries(lock.dependencies['net10.0']);
assert.equal(deps.length,7);
for (const [name,dep] of deps) {
  const purl='pkg:nuget/'+name+'@'+dep.resolved;
  const content=Buffer.from(dep.contentHash,'base64').toString('hex');
  assert.equal(content.length,128);
  document.components.push({type:'library',name,version:dep.resolved,purl,'bom-ref':purl,
    hashes:[{alg:'SHA-512',content}],properties:[{name:'stocksense:pinSource',value:'consumer/packages.lock.json'}]});
}

for (const { name, imageId } of records) {
  document.components.push({ type:'container', name:name + '-image', version:'local-build',
    'bom-ref':'stocksense:tool:' + name + '-image:local-build',
    hashes:[{ alg:'SHA-256', content:imageId.slice(7) }],
    properties:[{ name:'stocksense:pinSource', value:'diagnostic CI build' }] });
}
for (const [key, name, version] of [['syft','syft-image-scanner','v1.54.1'],
                                    ['grype','grype-vulnerability-scanner','v0.120.1']]) {
  document.components.push({ type:'container', name, version,
    'bom-ref':'stocksense:tool:' + name + ':' + version,
    hashes:[{ alg:'SHA-256', content:SCANNERS[key].split('@sha256:')[1] }],
    properties:[{ name:'stocksense:pinSource', value:'image-evidence.mjs' }] });
}
document.metadata.properties.push(
  { name:'stocksense:diagnostic', value:'BLOCKED - no production ledger authority' },
  { name:'stocksense:candidateRevision', value:revision },
  { name:'stocksense:runtimeManifestDigest', value:String(runtime) },
  ...records.flatMap(r => ['imageId','sbomDigest','scanDigest','findings'].map(key =>
    ({ name:'stocksense:' + r.name + ':' + key, value:String(r[key]) }))));
const bytes = JSON.stringify(document, null, 2) + '\n';
await writeFile('diagnostic.cdx.json', bytes, {flag:'wx'});
console.log('Independent diagnostic inventory', sha256(bytes), document.components.length,
  'components. Production SBOM and ledger verification BLOCKED.');
