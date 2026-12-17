import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { observePackageGraph, type ObservedPackageGraphRequest } from '../src/observed-package-graph.ts';

const bunSha = createHash('sha256').update(readFileSync(realpathSync(process.execPath))).digest('hex');
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const owned = new Set<string>();
afterEach(() => { for (const root of owned) rmSync(root, { recursive: true, force: true }); owned.clear(); });

function makePackage(name: string, directory: string, dependencies: Record<string, string> = {},
  js = 'throw new Error("module must not execute"); export const value = 1;\n',
  dts = 'export declare const value: number;\n') {
  return { directory, packageJson: JSON.stringify({ name, version: '1.0.0', type: 'module',
    exports: { '.': { import: './dist/index.js', types: './dist/index.d.ts' } }, dependencies }),
    files: { 'dist/index.js': js, 'dist/index.d.ts': dts } };
}
function writePackage(root: string, pkg: ReturnType<typeof makePackage>) {
  mkdirSync(path.join(root, pkg.directory, 'dist'), { recursive: true });
  writeFileSync(path.join(root, pkg.directory, 'package.json'), pkg.packageJson);
  for (const [name, content] of Object.entries(pkg.files)) writeFileSync(path.join(root, pkg.directory, name), content);
}
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'biomancy-observed-graph-'))); owned.add(root);
  mkdirSync(path.join(root, 'src'), { recursive: true });
  const importer = 'src/main.ts', source = 'import "@example/a"; export {};\n';
  writeFileSync(path.join(root, importer), source);
  const a = makePackage('@example/a', 'packages/a', { '@example/b': '1.0.0' },
    'import "@example/b"; import "@example/b"; throw new Error("module must not execute"); export const value = 1;\n');
  const b = makePackage('@example/b', 'packages/b');
  const packages = [a, b];
  const scope = path.join(root, 'node_modules/@example'); mkdirSync(scope, { recursive: true });
  for (const pkg of packages) {
    writePackage(root, pkg);
    const name = JSON.parse(pkg.packageJson).name.split('/')[1];
    symlinkSync(path.relative(scope, path.join(root, pkg.directory)), path.join(scope, name), 'dir');
  }
  const graph = { root: '@example/a', packages };
  const request: ObservedPackageGraphRequest = { projectDir: root, bunPath: process.execPath, bunSha256: bunSha,
    rootImporter: { path: importer, sha256: sha(source) }, capturedGraphJson: JSON.stringify(graph) };
  return { root, a, b, graph, request };
}
function configureSelfImports(f: ReturnType<typeof fixture>, suffixes: string[]) {
  const dependencies: Record<string, string> = { '@example/a': '1.0.0' };
  const scope = path.join(f.root, 'node_modules/@example');
  for (const suffix of suffixes) {
    const name = `@example/${suffix}`; dependencies[name] = '1.0.0';
    if (suffix !== 'b') {
      const pkg = makePackage(name, `packages/${suffix}`); f.graph.packages.push(pkg); writePackage(f.root, pkg);
      symlinkSync(path.relative(scope, path.join(f.root, pkg.directory)), path.join(scope, suffix), 'dir');
    }
  }
  const metadata = JSON.parse(f.a.packageJson); metadata.dependencies = dependencies; f.a.packageJson = JSON.stringify(metadata);
  f.a.files['dist/index.js'] = ['a', ...suffixes].map((name) => `import "@example/${name}";`).join(' ') +
    ' throw new Error("module must not execute"); export const value = 1;\n';
  writePackage(f.root, f.a);
  return { ...f.request, rootImporter: { path: 'packages/a/dist/index.js', sha256: sha(f.a.files['dist/index.js']) },
    capturedGraphJson: JSON.stringify(f.graph) };
}

test('joins the root and each distinct runtime package import to sampled resolution', () => {
  const f = fixture();
  let graphReads = 0, projectReads = 0, importerPathReads = 0, importerHashReads = 0;
  const request = { ...f.request,
    get projectDir() { projectReads++; return projectReads === 1 ? f.root : '/invalid'; },
    get capturedGraphJson() { graphReads++; return graphReads === 1 ? JSON.stringify(f.graph) : '{}'; },
    rootImporter: { get path() { importerPathReads++; return importerPathReads === 1 ? f.request.rootImporter.path : '../invalid'; },
      get sha256() { importerHashReads++; return importerHashReads === 1 ? f.request.rootImporter.sha256 : '0'.repeat(64); } } };
  const result = observePackageGraph(request);
  expect(result.rootPackage).toBe('@example/a');
  expect(result.scope).toBe('caller-captured-graph-with-partial-bun-runtime-observations');
  expect(result.observedRuntimeEdges.map((edge) => [edge.importer, edge.specifier, edge.runtimeFilePath])).toEqual([
    ['src/main.ts', '@example/a', 'packages/a/dist/index.js'],
    ['packages/a/dist/index.js', '@example/b', 'packages/b/dist/index.js'],
  ]);
  expect(result.planDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(result.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(Object.isFrozen(result) && Object.isFrozen(result.observedRuntimeEdges) &&
    result.observedRuntimeEdges.every(Object.isFrozen)).toBe(true);
  expect([graphReads, projectReads, importerPathReads, importerHashReads]).toEqual([1, 1, 1, 1]);
});

test('refuses a captured runtime dependency whose bytes differ on disk', () => {
  const f = fixture();
  f.b.files['dist/index.js'] += '// changed only in captured graph\n';
  expect(() => observePackageGraph({ ...f.request, capturedGraphJson: JSON.stringify(f.graph) })).toThrow(/Pinned file differs/);
});

test('refuses a nearer same-name package at an internal runtime import site', () => {
  const f = fixture(), shadow = makePackage('@example/b', 'packages/a/node_modules/@example/b');
  writePackage(f.root, shadow);
  expect(() => observePackageGraph(f.request)).toThrow(/exactly one project-relative package candidate/);
});

test('refuses a dependency metadata hash that differs from the sampled package', () => {
  const f = fixture(), metadata = JSON.parse(f.b.packageJson);
  metadata.description = 'only changed in captured graph'; f.b.packageJson = JSON.stringify(metadata);
  expect(() => observePackageGraph({ ...f.request, capturedGraphJson: JSON.stringify(f.graph) }))
    .toThrow(/Sampled package metadata differs/);
});

test('does not claim a declaration-only import was observed as a runtime edge', () => {
  const f = fixture();
  f.a.files['dist/index.js'] = 'throw new Error("module must not execute"); export const value = 1;\n';
  f.a.files['dist/index.d.ts'] = 'export type Item = import("@example/b").value;\n';
  writePackage(f.root, f.a);
  const result = observePackageGraph({ ...f.request, capturedGraphJson: JSON.stringify(f.graph) });
  expect(result.observedRuntimeEdges.map((edge) => edge.specifier)).toEqual(['@example/a']);
});

test('does not claim captured declaration bytes were sampled from disk', () => {
  const f = fixture();
  f.a.files['dist/index.d.ts'] = 'export declare const different: string;\n';
  const result = observePackageGraph({ ...f.request, capturedGraphJson: JSON.stringify(f.graph) });
  expect(result.observedRuntimeEdges).toHaveLength(2);
});

test('refuses an excessive number of distinct runtime package import sites before observation', () => {
  const f = fixture(), dependencies: Record<string, string> = {};
  const imports: string[] = [];
  for (const suffix of ['b', 'c', 'd', 'e']) {
    const name = `@example/${suffix}`; dependencies[name] = '1.0.0'; imports.push(`import "${name}";`);
    if (suffix !== 'b') f.graph.packages.push(makePackage(name, `packages/${suffix}`));
  }
  const meta = JSON.parse(f.a.packageJson); meta.dependencies = dependencies; f.a.packageJson = JSON.stringify(meta);
  f.a.files['dist/index.js'] = `${imports.join(' ')} export const value = 1;\n`;
  expect(() => observePackageGraph({ ...f.request, capturedGraphJson: JSON.stringify(f.graph) })).toThrow(/edge limit exceeded/);
});

test('deduplicates the root when the same runtime module imports itself', () => {
  const f = fixture(), request = configureSelfImports(f, ['b']);
  expect(observePackageGraph(request).observedRuntimeEdges.map((edge) => [edge.importer, edge.specifier])).toEqual([
    ['packages/a/dist/index.js', '@example/a'], ['packages/a/dist/index.js', '@example/b'],
  ]);
});

test('accepts four distinct sites when the root also imports itself', () => {
  const f = fixture(), request = configureSelfImports(f, ['b', 'c', 'd']);
  const edges = observePackageGraph(request).observedRuntimeEdges;
  expect(edges).toHaveLength(4);
  expect(edges.map((edge) => edge.specifier)).toEqual(['@example/a', '@example/b', '@example/c', '@example/d']);
});

test('rejects conflicting importer hashes before coalescing a self-import', () => {
  const f = fixture(), request = configureSelfImports(f, ['b']);
  expect(() => observePackageGraph({ ...request, rootImporter: { ...request.rootImporter, sha256: '0'.repeat(64) } }))
    .toThrow(/Conflicting captured path hashes/);
});

test('rejects a root importer that disagrees with a selected runtime module without bare imports', () => {
  const f = fixture(), files = f.a.files as Record<string, string>;
  files['dist/index.js'] = 'import "./helper.js"; export const value = 1;\n';
  files['dist/helper.js'] = 'export const planned = 1;\n'; writePackage(f.root, f.a);
  const actual = 'export const actual = 2;\n', helper = 'packages/a/dist/helper.js';
  writeFileSync(path.join(f.root, helper), actual);
  expect(() => observePackageGraph({ ...f.request, rootImporter: { path: helper, sha256: sha(actual) },
    capturedGraphJson: JSON.stringify(f.graph) })).toThrow(/Conflicting captured path hashes/);
});

test('rejects a root importer that disagrees with a selected declaration path', () => {
  const f = fixture(), actual = 'export declare const actual: string;\n', declaration = 'packages/a/dist/index.d.ts';
  writeFileSync(path.join(f.root, declaration), actual);
  expect(() => observePackageGraph({ ...f.request, rootImporter: { path: declaration, sha256: sha(actual) } }))
    .toThrow(/Conflicting captured path hashes/);
});

test('rejects a root importer that disagrees with selected package metadata', () => {
  const f = fixture(), actual = f.b.packageJson, meta = JSON.parse(actual);
  meta.description = 'changed only in captured graph'; f.b.packageJson = JSON.stringify(meta);
  f.a.files['dist/index.js'] = 'export const value = 1;\n';
  f.a.files['dist/index.d.ts'] = 'export type Item = import("@example/b").value;\n'; writePackage(f.root, f.a);
  expect(() => observePackageGraph({ ...f.request, rootImporter: { path: 'packages/b/package.json', sha256: sha(actual) },
    capturedGraphJson: JSON.stringify(f.graph) })).toThrow(/Conflicting captured path hashes/);
});

test('rejects two selected modules with conflicting pins for the same project path', () => {
  const f = fixture(), files = f.a.files as Record<string, string>;
  files['dist/index.js'] = 'import "@example/b"; import "./dist/index.js"; export const value = 1;\n';
  files['dist/dist/index.js'] = 'export const planned = 1;\n';
  f.b.directory = 'packages/a/dist'; f.b.files['dist/index.js'] = 'export const different = 2;\n';
  expect(() => observePackageGraph({ ...f.request, capturedGraphJson: JSON.stringify(f.graph) }))
    .toThrow(/Conflicting captured path hashes/);
});

test('refuses case-variant root importer paths with either matching or different hashes', () => {
  for (const sameBytes of [true, false]) {
    const f = fixture(), files = f.a.files as Record<string, string>, planned = 'export const planned = 1;\n';
    files['dist/index.js'] = 'import "./helper.js"; export const value = 1;\n';
    files['dist/helper.js'] = planned;
    const actual = sameBytes ? planned : 'export const actual = 2;\n';
    writeFileSync(path.join(f.root, 'packages/a/dist/index.js'), files['dist/index.js']);
    writeFileSync(path.join(f.root, 'packages/a/dist/Helper.js'), actual);
    const rootHash = sha(actual);
    expect(() => observePackageGraph({ ...f.request, rootImporter: { path: 'packages/a/dist/Helper.js', sha256: rootHash },
      capturedGraphJson: JSON.stringify(f.graph) })).toThrow(/Case-folded captured path collision/);
  }
});

test('refuses case-variant selected module paths even when their hashes match', () => {
  const f = fixture(), files = f.a.files as Record<string, string>;
  files['dist/index.js'] = 'import "@example/b"; import "./dist/index.js"; export const value = 1;\n';
  files['dist/dist/index.js'] = f.b.files['dist/index.js'];
  f.b.directory = 'packages/A/dist';
  expect(() => observePackageGraph({ ...f.request, capturedGraphJson: JSON.stringify(f.graph) }))
    .toThrow(/Case-folded captured path collision/);
});

test('changes the observed digest for a reachable edit while ignoring an unchanged-site unrelated file', () => {
  const f = fixture(), files = f.b.files as Record<string, string>, unused = path.join(f.root, f.b.directory, 'dist/unused.js');
  files['dist/unused.js'] = 'export const unused = 1;\n'; writeFileSync(unused, files['dist/unused.js']);
  const observe = () => observePackageGraph({ ...f.request, capturedGraphJson: JSON.stringify(f.graph) });
  const initial = observe();
  files['dist/unused.js'] = 'export const unused = 2;\n'; writeFileSync(unused, files['dist/unused.js']);
  const unrelated = observe();
  expect(unrelated.planDigest).toBe(initial.planDigest);
  expect(unrelated.digest).toBe(initial.digest);
  files['dist/index.js'] += '// valid reachable edit\n';
  writeFileSync(path.join(f.root, f.b.directory, 'dist/index.js'), files['dist/index.js']);
  const relevant = observe();
  expect(relevant.planDigest).not.toBe(initial.planDigest);
  expect(relevant.digest).not.toBe(initial.digest);
});

test('rejects malformed graph envelopes and duplicate package directories', () => {
  const f = fixture();
  expect(() => observePackageGraph({ ...f.request, capturedGraphJson: '{' })).toThrow(/Invalid captured graph JSON/);
  expect(() => observePackageGraph({ ...f.request, capturedGraphJson: JSON.stringify({ ...f.graph, ignored: true }) }))
    .toThrow(/Invalid captured graph/);
  f.b.directory = f.a.directory.toUpperCase();
  expect(() => observePackageGraph({ ...f.request, capturedGraphJson: JSON.stringify(f.graph) })).toThrow(/Duplicate package directory/);
});
