import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const modelina = createRequire(require.resolve('@asyncapi/modelina'));
const schemaEntry = modelina.resolve('typescript-json-schema');
const schema = createRequire(schemaEntry);
const glob = schema('glob');
const xml = modelina('fast-xml-parser');

test('ESLint cross-spawn preserves Node arguments and exit codes without a shell', () => {
  const eslint = createRequire(require.resolve('eslint'));
  assert.equal(eslint('cross-spawn/package.json').version, '7.1.1');
  const spawn = eslint('cross-spawn');
  const args = ['two words', 'café'];
  const options = { shell: false, timeout: 10000, windowsHide: true, encoding: 'utf8' };
  const result = spawn.sync(process.execPath,
    ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...args], options);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
  const failure = spawn.sync(process.execPath, ['-e', 'process.exit(7)'], options);
  assert.ifError(failure.error);
  assert.equal(failure.status, 7);
});

test('Secretlint package normalization resolves the reviewed semver and respects range boundaries', () => {
  const secretlint = createRequire(require.resolve('secretlint'));
  const readPkg = createRequire(secretlint.resolve('read-pkg'));
  const normalize = createRequire(readPkg.resolve('normalize-package-data'));
  assert.equal(normalize('semver/package.json').version, '7.8.6');
  const semver = normalize('semver');
  const range = '>=24.0.0 <25.0.0';
  assert.equal(semver.satisfies('24.24.0', range), true);
  assert.equal(semver.satisfies('24.0.0', range), true);
  assert.equal(semver.satisfies('25.0.0', range), false);
  assert.equal(semver.satisfies('23.9.0', range), false);
  assert.equal(semver.satisfies('24.1.0-beta.1', range), false);
  assert.equal(semver.valid('invalid'), null);
});

test('the lockfile has no remaining affected development resolutions', async () => {
  const lock = await readFile(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8');
  assert.doesNotMatch(lock, /^  (?:cross-spawn@7\.0\.6|semver@7\.8\.5):$/m);
});

test('actual Modelina dependency closure resolves the reviewed parents and fixes', () => {
  assert.equal(modelina('typescript-json-schema/package.json').version, '0.58.1');
  assert.equal(schema('glob/package.json').version, '14.0.6');
  assert.equal(typeof glob.sync, 'function');
  assert.equal(typeof xml.XMLValidator.validate, 'function');
});

test('glob and both ESLint callers resolve the reviewed minimatch release', () => {
  const eslint = createRequire(require.resolve('eslint'));
  const configArray = createRequire(eslint.resolve('@eslint/config-array'));
  const globParent = createRequire(schema.resolve('glob'));
  for (const parent of [globParent, eslint, configArray]) {
    assert.equal(parent('minimatch/package.json').version, '11.0.10');
    assert.equal(parent.resolve('minimatch'), globParent.resolve('minimatch'));
  }
});

test('minimatch keeps later default matches case-sensitive across callers', () => {
  const entry = createRequire(schema.resolve('glob')).resolve('minimatch');
  // Each process starts with an empty matcher cache. In the second process
  // the later caller must see the same defaults as the untouched control.
  const code = `
    const assert = require('node:assert/strict');
    const { minimatch } = require(process.argv[1]);
    const pattern = 'ticket*.ts';
    const defaults = () => minimatch('TICKET1.TS', pattern);
    if (process.argv[2] === 'prime') {
      const options = { ['__proto__']: { nocase: true } };
      assert.ok(Object.prototype.propertyIsEnumerable.call(options, '__proto__'));
      minimatch('ticket1.ts', pattern, options);
      assert.equal(Object.getPrototypeOf(options), Object.prototype);
      assert.equal(Object.prototype.nocase, undefined);
    }
    const actual = defaults();
    assert.equal(actual, false);
    assert.equal(minimatch('ORDER1.TS', 'order*.ts'), false);
    assert.equal(minimatch('TICKET1.TS', pattern, { nocase: true }), true);
    process.stdout.write(JSON.stringify(actual));`;
  function probe(mode) {
    const result = spawnSync(process.execPath, ['-e', code, entry, mode], {
      encoding: 'utf8', timeout: 5000, windowsHide: true, maxBuffer: 65536
    });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const control = probe('control');
  assert.equal(control, false);
  assert.equal(probe('prime'), control);
});

test('parent glob path preserves ordinary, no-match, brace and recursive results', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stocksense-glob-'));
  try {
    await mkdir(join(root, 'nested'));
    for (const path of ['a.ts', 'b.ts', 'nested/c.ts']) await writeFile(join(root, path), '');
    // Raw glob 14 traversal differs from glob 7. Verify membership and
    // multiplicity here. The caller's ordered output is checked below.
    const matches = (pattern, expected) => {
      const actual = glob.sync(pattern, { cwd: root }).map(p => p.replaceAll('\\', '/'));
      assert.equal(actual.length, expected.length);
      assert.deepEqual(new Set(actual), new Set(expected));
    };
    matches('*.ts', ['a.ts', 'b.ts']);
    assert.deepEqual(glob.sync('missing*.ts', { cwd: root }), []);
    matches('{a,b}.ts', ['a.ts', 'b.ts']);
    matches('**/*.ts', ['a.ts', 'b.ts', 'nested/c.ts']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('installed CLI and Modelina reproduce the six legacy glob 7 schema byte streams', async () => {
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(hash(await readFile(schemaEntry)), 'a4f70989d272f4d09ca305930441ceebb69cbf387f079a68aafc985f6f0c8867');
  const cli = modelina.resolve('typescript-json-schema/bin/typescript-json-schema');
  assert.equal(createRequire(cli).resolve('../dist/typescript-json-schema.js'), schemaEntry);
  const root = await mkdtemp(join(tmpdir(), 'stocksense-multifile-'));
  try {
    await mkdir(join(root, 'nested'));
    const files = {
      'a.ts': 'export interface Alpha { first:string; }',
      'b.ts': 'export interface Beta { second:number; }',
      'nested/c.ts': 'export interface Nested { enabled:boolean; }',
      'Zeta.ts': 'export interface Zeta { z:string; }',
      'alpha-lower.ts': 'export interface Lower { lower:number; }',
      'Éclair.ts': 'export interface Eclair { e:string; }',
      'écho.ts': 'export interface Echo { echo:number; }',
      'Ångstrom.ts': 'export interface Angstrom { angstrom:boolean; }',
      'entry.ts': "import {Alpha} from './a';import {Beta} from './b';import {Nested} from './nested/c';export interface Order { alpha:Alpha;beta:Beta;nested:Nested; }export interface Envelope { value:Order;tags:string[]; }",
      'tsconfig.json': JSON.stringify({ compilerOptions: { types: [], skipLibCheck: true }, include: ['**/*.ts'] })
    };
    for (const [name, source] of Object.entries(files)) await writeFile(join(root, name), source);
    const absolute = name => join(root, name).replaceAll('\\', '/');
    const all = '30b5738f679a8341e9db22729f5405b048994fa7e9712896aec2cbe82d5dcb4a';
    const named = 'a2b8d1123e51c05631943c2af2786a59350e2395a7c632f8c7954c63b71124f5';
    for (const [pattern, type] of [
      ['*.ts', '*'], ['*.ts', 'Order'], ['**/*.ts', '*'], ['tsconfig.json', '*'], ['tsconfig.json', 'Order']
    ]) {
      const out = join(root, 'out.json');
      const args = [cli, absolute(pattern), type, '--skipLibCheck', '--required', '--out', out];
      if (pattern === 'tsconfig.json') args.push('--include', absolute('**/*.ts'));
      const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true });
      assert.equal(result.error, undefined, result.error?.message);
      assert.equal(result.status, 0, result.stderr);
      const bytes = await readFile(out);
      assert.ok(Object.keys(JSON.parse(bytes.toString()).definitions).length > 0);
      assert.equal(hash(bytes), type === '*' ? all : named, pattern + ' ' + type);
      await rm(out);
    }
    const processor = require.resolve('@asyncapi/modelina').replace(/index\.js$/, 'processors/TypeScriptInputProcessor.js');
    // Match the captured fixture cwd so the compiler does not discover
    // unrelated host @types packages from the test runner's directory.
    const code = `const { TypeScriptInputProcessor } = require(process.argv[1]);
      const output = new TypeScriptInputProcessor().generateJSONSchema(process.argv[2], '*',
        { skipLibCheck: true, compilerOptions: { types: [], skipLibCheck: true } });
      process.stdout.write(JSON.stringify(output));`;
    const result = spawnSync(process.execPath, ['-e', code, processor, absolute('entry.ts')],
      { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(hash(result.stdout), 'dc870e7c1e4de6cc96c36b4bdc5a3a7272fe716d798cd75597822b9a80cac2fe');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('absolute ignore stays effective when root and cwd contain literal braces', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stocksense-glob-ignore-'));
  try {
    const root = join(directory, 'root{7,8}'); await mkdir(root);
    await writeFile(join(root, 'keep.ts'), ''); await writeFile(join(root, 'skip.ts'), '');
    assert.deepEqual(glob.sync('*.ts', { cwd: root, root, ignore: ['/skip.ts'] }), ['keep.ts']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

for (const configBranch of [false, true]) {
  test(`actual schema parent executes ${configBranch ? 'tsconfig include' : 'file-pattern'} glob branch`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'stocksense-schema-parent-'));
    try {
      await writeFile(join(root, 'ticket.ts'), 'export interface Ticket { name: string; quantity: number; }');
      await writeFile(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { types: [], skipLibCheck: true }, files: ['ticket.ts'] }));
      const out = join(root, 'schema.json');
      const pattern = join(root, configBranch ? 'tsconfig.json' : '*.ts').replaceAll('\\', '/');
      const args = { ...modelina('typescript-json-schema').getDefaultArgs(), out, skipLibCheck: true,
        required: true, include: configBranch ? [join(root, 'ticket.ts').replaceAll('\\', '/')] : undefined };
      const code = `const s=require(${JSON.stringify(schemaEntry)});s.exec(${JSON.stringify(pattern)},'Ticket',${JSON.stringify(args)}).catch(e=>{console.error(e);process.exitCode=1;});`;
      const result = spawnSync(process.execPath, ['-e', code], { cwd: root, encoding: 'utf8', timeout: 30000,
        windowsHide: true, maxBuffer: 1048576 });
      assert.equal(result.error, undefined, result.error?.message);
      assert.equal(result.status, 0, result.stderr);
      const generated = JSON.parse(await readFile(out, 'utf8'));
      assert.equal(generated.properties.name.type, 'string');
      assert.equal(generated.properties.quantity.type, 'number');
      assert.deepEqual(generated.required.sort(), ['name', 'quantity']);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test('patched XML validator handles bounded whitespace attack without quadratic stalling', () => {
  const entry = modelina.resolve('fast-xml-parser');
  const code = `const x=require(${JSON.stringify(entry)});const input='<a '+' '.repeat(200000)+'=>';if(x.XMLValidator.validate(input)===true)process.exit(2);try{x.XMLParser&&new x.XMLParser().parse(input,true);process.exit(3);}catch{}`;
  const result = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 5000,
    windowsHide: true, maxBuffer: 1048576 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
});
