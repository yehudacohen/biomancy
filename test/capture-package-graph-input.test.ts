import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureAndObservePackageGraph, capturePackageGraphInput } from '../src/capture-package-graph-input.ts';

const BUN_SHA = createHash('sha256').update(readFileSync(realpathSync(process.execPath))).digest('hex');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const owned = new Set<string>();
afterEach(() => { for (const dir of owned) rmSync(dir, { recursive: true, force: true }); owned.clear(); });
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'biomancy-capture-graph-'))); owned.add(root);
  mkdirSync(path.join(root, 'src'), { recursive: true });
  const importer = 'src/main.ts', source = 'import "@example/a"; export {};\n';
  writeFileSync(path.join(root, importer), source);
  const packages = ['a', 'b'].map((name) => {
    const directory = `packages/${name}`;
    const manifest = JSON.stringify({ name: `@example/${name}`, version: '1.0.0', type: 'module',
      exports: { '.': { import: './dist/index.js', types: './dist/index.d.ts' } },
      dependencies: name === 'a' ? { '@example/b': '1.0.0' } : {} });
    const js = `${name === 'a' ? 'import "@example/b"; ' : ''}throw new Error("module must not execute"); export const value = 1;\n`;
    const dts = 'export declare const value: number;\n';
    mkdirSync(path.join(root, directory, 'dist'), { recursive: true });
    writeFileSync(path.join(root, directory, 'package.json'), manifest);
    writeFileSync(path.join(root, directory, 'dist/index.js'), js);
    writeFileSync(path.join(root, directory, 'dist/index.d.ts'), dts);
    return { directory, files: ['dist/index.js', 'dist/index.d.ts'] };
  });
  const scope = path.join(root, 'node_modules/@example'); mkdirSync(scope, { recursive: true });
  for (const [index, pkg] of packages.entries()) {
    symlinkSync(path.relative(scope, path.join(root, pkg.directory)), path.join(scope, index ? 'b' : 'a'), 'dir');
  }
  const inventory = { root: '@example/a', packages };
  const request = { projectDir: root, inventoryJson: JSON.stringify(inventory) };
  const observedRequest = { ...request, bunPath: process.execPath, bunSha256: BUN_SHA,
    rootImporter: { path: importer, sha256: hash(source) } };
  return { root, inventory, request, observedRequest };
}

test('captures explicitly named package metadata, runtime and declaration bytes twice', () => {
  const f = fixture();
  let projectReads = 0, inventoryReads = 0;
  const request = { get projectDir() { projectReads++; return projectReads === 1 ? f.root : '/invalid'; },
    get inventoryJson() { inventoryReads++; return inventoryReads === 1 ? JSON.stringify(f.inventory) : '{}'; } };
  const result = capturePackageGraphInput(request), graph = JSON.parse(result.graphJson);
  expect(result.rootPackage).toBe('@example/a');
  expect(result.files).toHaveLength(6);
  expect(graph.packages[0].files['dist/index.d.ts']).toBe('export declare const value: number;\n');
  expect(result.files.find((item) => item.path === 'packages/a/dist/index.d.ts')?.sha256)
    .toBe(hash('export declare const value: number;\n'));
  expect(Object.isFrozen(result) && Object.isFrozen(result.files) && result.files.every(Object.isFrozen)).toBe(true);
  expect([projectReads, inventoryReads]).toEqual([1, 1]);
});

test('normalizes package and file order for identical captured inputs', () => {
  const f = fixture(), first = capturePackageGraphInput(f.request);
  const inventory = { root: f.inventory.root, packages: [...f.inventory.packages].reverse()
    .map((pkg) => ({ ...pkg, files: [...pkg.files].reverse() })) };
  const second = capturePackageGraphInput({ ...f.request, inventoryJson: JSON.stringify(inventory) });
  expect(second.digest).toBe(first.digest);
  expect(second.graphJson).toBe(first.graphJson);
});

test('refuses declaration content changes between the two scans', () => {
  const f = fixture(), declaration = path.join(f.root, 'packages/a/dist/index.d.ts');
  expect(() => capturePackageGraphInput(f.request, { afterFirstScan: () => writeFileSync(declaration, 'export {};\n') }))
    .toThrow(/changed during capture/);
});

test('refuses a same-byte replacement with a different inode between scans', () => {
  const f = fixture(), declaration = path.join(f.root, 'packages/a/dist/index.d.ts');
  expect(() => capturePackageGraphInput(f.request, { afterFirstScan: () => {
    renameSync(declaration, path.join(f.root, 'packages/a/dist/original.keep'));
    writeFileSync(declaration, 'export declare const value: number;\n');
  } })).toThrow(/changed during capture/);
});

test('joins captured package and declaration bytes to existing runtime observations', () => {
  const f = fixture(), result = captureAndObservePackageGraph(f.observedRequest);
  expect(result.rootPackage).toBe('@example/a');
  expect(result.observedRuntimeEdges.map((edge) => edge.specifier)).toEqual(['@example/a', '@example/b']);
  expect(result.captureDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(result.observedGraphDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(result.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
});

test('refuses a changed declaration around the runtime observation', () => {
  const f = fixture(), declaration = path.join(f.root, 'packages/a/dist/index.d.ts');
  expect(() => captureAndObservePackageGraph(f.observedRequest, { afterObservation: () => writeFileSync(declaration, 'export {};\n') }))
    .toThrow(/changed around runtime observation/);
});

test('refuses a graph whose selected transitive file was omitted', () => {
  const f = fixture();
  f.inventory.packages[1].files = ['dist/index.js'];
  expect(() => captureAndObservePackageGraph({ ...f.observedRequest, inventoryJson: JSON.stringify(f.inventory) }))
    .toThrow(/Missing selected package file/);
});

test('refuses symlinked inputs even when they point to files within the project', () => {
  const f = fixture(), destination = path.join(f.root, 'packages/a/dist/alias.js');
  symlinkSync('index.js', destination, 'file'); f.inventory.packages[0].files.push('dist/alias.js');
  expect(() => capturePackageGraphInput({ ...f.request, inventoryJson: JSON.stringify(f.inventory) }))
    .toThrow(/path must be canonical/);
});

test('refuses oversized package inputs before reading them', () => {
  const f = fixture(), file = path.join(f.root, 'packages/a/dist/index.js');
  truncateSync(file, 2 * 1024 * 1024 + 1);
  expect(() => capturePackageGraphInput(f.request)).toThrow(/capture byte limit/);
});

test('refuses credential-like captured content without including it in the error', () => {
  const f = fixture(), file = path.join(f.root, 'packages/a/dist/index.js'), marker = 'sk-' + 'x'.repeat(20);
  writeFileSync(file, `export const value = "${marker}";\n`);
  let message = '';
  try { capturePackageGraphInput(f.request); } catch (error) { message = (error as Error).message; }
  expect(message).toMatch(/credential-like/);
  expect(message).not.toContain(marker);
});

test('refuses invalid, duplicate, protected and case-folded inventory paths before opening a project', () => {
  const f = fixture(), bad = (inventory: unknown) => ({ projectDir: '/nonexistent-package-graph-root', inventoryJson: JSON.stringify(inventory) });
  expect(() => capturePackageGraphInput(bad({ ...f.inventory, extra: true }))).toThrow(/Invalid graph inventory/);
  expect(() => capturePackageGraphInput(bad({ root: '@example/a', packages: [{ directory: '../outside', files: ['dist/index.js'] }] })))
    .toThrow(/Unsupported package graph path/);
  expect(() => capturePackageGraphInput(bad({ root: '@example/a', packages: [{ directory: 'packages/a', files: ['dist/index.js', 'dist/INDEX.js'] }] })))
    .toThrow(/case-folded graph input path/);
  expect(() => capturePackageGraphInput(bad({ root: '@example/a', packages: [{ directory: 'packages/a', files: ['dist/ENVIRONMENT-WATCH-CUSTODY.TEST.TS'] }] })))
    .toThrow(/Unsupported package graph path/);
  expect(() => capturePackageGraphInput(bad({ root: '@example/a', packages: [{ directory: 'packages/a',
    files: Array.from({ length: 128 }, (_, index) => `dist/file-${index}.js`) }] }))).toThrow(/file limit exceeded/);
});
