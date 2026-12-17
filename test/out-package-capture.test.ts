// Only synthetic, private files: no real resolver, compiler, package execution or network.
import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureAndObservePackageGraph, capturePackageGraphInput } from '../src/capture-package-graph-input.ts';

const owned = new Set<string>();
afterEach(() => { for (const dir of owned) rmSync(dir, { recursive: true, force: true }); owned.clear(); });
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'biomancy-out-capture-'))); owned.add(root);
  for (const [dir, tree] of [['packages/a', 'dist'], ['node_modules/b', 'out']]) {
    mkdirSync(path.join(root, dir, tree), { recursive: true });
    writeFileSync(path.join(root, dir, 'package.json'), '{}');
    writeFileSync(path.join(root, dir, tree, 'index.js'), 'throw new Error("not executed");\n');
  }
  const inventory = { root: '@example/a', packages: [
    { directory: 'packages/a', files: 'discover-dist' },
    { directory: 'node_modules/b', files: 'discover-out' },
  ] };
  const request = { projectDir: root, inventoryJson: JSON.stringify(inventory) };
  return { root, inventory, request, out: path.join(root, 'node_modules/b/out') };
}
function addFiles(directory: string, count: number) {
  for (let index = 0; index < count; index++) {
    writeFileSync(path.join(directory, `f${String(index).padStart(3, '0')}.d.ts`), 'export {};\n');
  }
}

test('captures an explicit out tree alongside dist without executing its modules', () => {
  const f = fixture();
  writeFileSync(path.join(f.out, 'index.d.ts'), 'export declare const value: string;\n');
  writeFileSync(path.join(f.out, 'index.js.map'), 'ignored');
  const result = capturePackageGraphInput(f.request), graph = JSON.parse(result.graphJson);
  const captured = graph.packages.find((pkg: { directory: string }) => pkg.directory === 'node_modules/b');
  expect(Object.keys(captured.files)).toEqual(['out/index.d.ts', 'out/index.js']);
  expect(result.files).toHaveLength(5);
  expect(result.namespaceDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(capturePackageGraphInput(f.request)).toEqual(result);
});

test('out discovery permits a larger bounded input without raising the legacy dist limit', () => {
  const f = fixture(); addFiles(f.out, 130);
  expect(capturePackageGraphInput(f.request).files).toHaveLength(134);
  const legacy = fixture();
  const dist = path.join(legacy.root, 'packages/a/dist'); addFiles(dist, 126);
  mkdirSync(path.join(legacy.root, 'node_modules/b/dist'));
  writeFileSync(path.join(legacy.root, 'node_modules/b/dist/index.js'), 'export {};');
  legacy.inventory.packages[1].files = 'discover-dist';
  writeFileSync(path.join(legacy.root, 'packages/a/package.json'), 'sk-' + 'x'.repeat(20));
  expect(() => capturePackageGraphInput({ projectDir: legacy.root, inventoryJson: JSON.stringify(legacy.inventory) }))
    .toThrow(/file limit exceeded/);
});

test('the larger aggregate limit and optional importer are checked before reading content', () => {
  const tooMany = fixture(); addFiles(tooMany.out, 509); // 513 selected files including metadata.
  writeFileSync(path.join(tooMany.root, 'packages/a/package.json'), 'sk-' + 'x'.repeat(20));
  expect(() => capturePackageGraphInput(tooMany.request)).toThrow(/file limit exceeded/);
  const full = fixture(); addFiles(full.out, 508); // Exactly 512 selected files.
  expect(capturePackageGraphInput(full.request).files).toHaveLength(512);
  const source = 'import "@example/a";\n', name = 'entry.ts';
  writeFileSync(path.join(full.root, name), source);
  writeFileSync(path.join(full.root, 'packages/a/package.json'), 'sk-' + 'x'.repeat(20));
  expect(() => capturePackageGraphInput({ ...full.request, rootReference: {
    path: name, sha256: createHash('sha256').update(source).digest('hex'),
  } })).toThrow(/file limit exceeded/);
});

test('new competing sources and same-byte map replacements between scans are refused', () => {
  const competing = fixture();
  expect(() => capturePackageGraphInput(competing.request, { afterFirstScan: () =>
    writeFileSync(path.join(competing.out, 'index.ts'), 'export const value = 2;') }))
    .toThrow(/changed during capture/);
  const maps = fixture(), map = path.join(maps.out, 'index.js.map');
  writeFileSync(map, 'ignored');
  expect(() => capturePackageGraphInput(maps.request, { afterFirstScan: () => {
    renameSync(map, path.join(maps.root, 'node_modules/b/saved.map'));
    writeFileSync(map, 'ignored');
  } })).toThrow(/changed during capture/);
});

test('out discovery rejects unsupported or linked entries before consuming package content', () => {
  for (const kind of ['unsupported', 'symlink']) {
    const f = fixture();
    if (kind === 'unsupported') writeFileSync(path.join(f.out, 'other.cjs'), 'ignored');
    else symlinkSync('index.js', path.join(f.out, 'alias.js'));
    writeFileSync(path.join(f.root, 'packages/a/package.json'), 'sk-' + 'x'.repeat(20));
    expect(() => capturePackageGraphInput(f.request)).toThrow(/unsupported|Unsupported|unavailable/);
  }
});

test('out files cannot be smuggled in explicit lists or passed to runtime observation', () => {
  const f = fixture();
  f.inventory.packages[0].files = ['out/index.js'] as unknown as string;
  expect(() => capturePackageGraphInput({ projectDir: f.root, inventoryJson: JSON.stringify(f.inventory) }))
    .toThrow(/Unsupported package graph input/);
  expect(() => captureAndObservePackageGraph({ ...f.request, bunPath: '/unused', bunSha256: 'x',
    rootImporter: { path: 'entry.ts', sha256: 'x' } })).toThrow(/unsupported for runtime observation/);
});
