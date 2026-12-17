// Private synthetic inputs only; no resolver child, compiler, package execution or network.
import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureAndObservePackageGraph, capturePackageGraphInput } from '../src/capture-package-graph-input.ts';

const owned = new Set<string>();
afterEach(() => { for (const dir of owned) rmSync(dir, { recursive: true, force: true }); owned.clear(); });
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'biomancy-type-root-capture-'))); owned.add(root);
  const a = path.join(root, 'packages/a'), types = path.join(root, 'node_modules/@types/node');
  mkdirSync(path.join(a, 'dist'), { recursive: true }); mkdirSync(path.join(types, 'nested'), { recursive: true });
  writeFileSync(path.join(a, 'package.json'), '{}'); writeFileSync(path.join(a, 'dist/index.d.ts'), 'export {};');
  writeFileSync(path.join(types, 'package.json'), '{}'); writeFileSync(path.join(types, 'index.d.ts'), 'export {};');
  writeFileSync(path.join(types, 'nested/helper.d.ts'), 'export type Helper = number;');
  writeFileSync(path.join(types, 'README.md'), 'ignored readme'); writeFileSync(path.join(types, 'LICENSE'), 'ignored license');
  const inventory = { root: '@example/a', packages: [
    { directory: 'packages/a', files: 'discover-dist' },
    { directory: 'node_modules/@types/node', files: 'discover-type-root' },
  ] };
  return { root, a, types, inventory, request: { projectDir: root, inventoryJson: JSON.stringify(inventory) } };
}
function addFiles(directory: string, count: number) {
  for (let index = 0; index < count; index++) writeFileSync(path.join(directory, `f${String(index).padStart(3, '0')}.d.ts`), 'export {};');
}

test('captures root declarations and metadata while only observing permitted root documents', () => {
  const f = fixture(), first = capturePackageGraphInput(f.request), graph = JSON.parse(first.graphJson);
  const pkg = graph.packages.find((value: { directory: string }) => value.directory === 'node_modules/@types/node');
  expect(Object.keys(pkg.files)).toEqual(['index.d.ts', 'nested/helper.d.ts']);
  expect(first.files).toHaveLength(5);
  expect(first.namespaceDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(capturePackageGraphInput(f.request)).toEqual(first);
  writeFileSync(path.join(f.types, 'README.md'), 'different ignored readme');
  const second = capturePackageGraphInput(f.request);
  expect(second.graphJson).toBe(first.graphJson);
  expect(second.namespaceDigest).not.toBe(first.namespaceDigest);
  expect(second.digest).not.toBe(first.digest);
});

test('refuses new competing files and same-byte documentation replacements between scans', () => {
  const files = fixture();
  expect(() => capturePackageGraphInput(files.request, { afterFirstScan: () =>
    writeFileSync(path.join(files.types, 'nested/helper.ts'), 'export type Helper = string;') })).toThrow(/changed during capture/);
  const docs = fixture(), readme = path.join(docs.types, 'README.md');
  expect(() => capturePackageGraphInput(docs.request, { afterFirstScan: () => {
    renameSync(readme, path.join(docs.root, 'node_modules/@types/saved-readme'));
    writeFileSync(readme, 'ignored readme');
  } })).toThrow(/changed during capture/);
});

test('rejects unsupported or linked package-root entries before reading package contents', () => {
  for (const kind of ['json', 'nested-package', 'node-modules', 'secret', 'symlink', 'document-directory']) {
    const f = fixture();
    if (kind === 'json') writeFileSync(path.join(f.types, 'other.json'), '{}');
    if (kind === 'nested-package') writeFileSync(path.join(f.types, 'nested/package.json'), '{}');
    if (kind === 'node-modules') mkdirSync(path.join(f.types, 'node_modules'));
    if (kind === 'secret') writeFileSync(path.join(f.types, 'credentials.d.ts'), 'ignored');
    if (kind === 'symlink') { unlinkSync(path.join(f.types, 'README.md')); symlinkSync('index.d.ts', path.join(f.types, 'README.md')); }
    if (kind === 'document-directory') { unlinkSync(path.join(f.types, 'README.md')); mkdirSync(path.join(f.types, 'README.md')); }
    writeFileSync(path.join(f.a, 'package.json'), 'sk-' + 'x'.repeat(20));
    expect(() => capturePackageGraphInput(f.request)).toThrow(/unsupported|Unsupported|Secret-like|unavailable|not a regular file/);
  }
});

test('enforces the extended union limit including the optional importer before contents', () => {
  const overflow = fixture(); addFiles(overflow.types, 508); // 513 selected files including package metadata.
  writeFileSync(path.join(overflow.a, 'package.json'), 'sk-' + 'x'.repeat(20));
  expect(() => capturePackageGraphInput(overflow.request)).toThrow(/file limit exceeded/);
  const full = fixture(); addFiles(full.types, 507); // Exactly 512 selected files.
  expect(capturePackageGraphInput(full.request).files).toHaveLength(512);
  const source = 'import "@example/a";\n'; writeFileSync(path.join(full.root, 'entry.ts'), source);
  writeFileSync(path.join(full.a, 'package.json'), 'sk-' + 'x'.repeat(20));
  expect(() => capturePackageGraphInput({ ...full.request, rootReference: {
    path: 'entry.ts', sha256: createHash('sha256').update(source).digest('hex'),
  } })).toThrow(/file limit exceeded/);
});

test('retains per-file and aggregate byte limits for type-root inputs', () => {
  const oversized = fixture();
  writeFileSync(path.join(oversized.types, 'index.d.ts'), 'x'.repeat(2 * 1024 * 1024 + 1));
  expect(() => capturePackageGraphInput(oversized.request)).toThrow(/capture byte limit/);
  const aggregate = fixture();
  for (let index = 0; index < 3; index++) {
    writeFileSync(path.join(aggregate.types, `large${index}.d.ts`), 'x'.repeat(1400 * 1024));
  }
  expect(() => capturePackageGraphInput(aggregate.request)).toThrow(/capture byte limit/);
});

test('does not admit explicit root paths or invoke runtime observation for this marker', () => {
  const f = fixture();
  f.inventory.packages[0].files = ['index.d.ts'] as unknown as string;
  expect(() => capturePackageGraphInput({ projectDir: f.root, inventoryJson: JSON.stringify(f.inventory) }))
    .toThrow(/Unsupported package graph input/);
  expect(() => captureAndObservePackageGraph({ ...f.request, bunPath: '/unused', bunSha256: 'x',
    rootImporter: { path: 'entry.ts', sha256: 'x' } })).toThrow(/Type-root discovery is unsupported for runtime observation/);
});
