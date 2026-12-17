import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { capturePackageLookup, type CapturePackageLookupOptions } from '../src/capture-package-lookup.ts';

const specifier = '@example/dep';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function fixture(): CapturePackageLookupOptions {
  const projectDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'biomancy-lookup-capture-')));
  mkdirSync(path.join(projectDir, 'src'), { recursive: true });
  writeFileSync(path.join(projectDir, 'src/main.ts'), 'export {};\n');
  return { projectDir, importer: 'src/main.ts', specifier };
}
function packageDir(root: string, prefix = '') {
  const result = path.join(root, prefix, 'node_modules/@example/dep');
  mkdirSync(result, { recursive: true }); return result;
}

test('samples absent candidates twice and returns frozen partial evidence', () => {
  const f = fixture(), result = capturePackageLookup(f);
  expect(result.format).toBe('biomancy.captured-package-lookup/v1');
  expect(result.observations).toBe(2);
  expect(result.plan.observations.map((item) => item.state)).toEqual(['absent', 'absent']);
  expect(result.pathSamples.some((item) => item.state === 'absent')).toBe(true);
  expect(result.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(Object.isFrozen(result)).toBe(true); expect(Object.isFrozen(result.pathSamples)).toBe(true);
  expect(result.pathSamples.every(Object.isFrozen)).toBe(true);
});

test('records present metadata and changes when a nearer package appears or its metadata changes', () => {
  const f = fixture(), before = capturePackageLookup(f), top = packageDir(f.projectDir);
  const topMetadata = '{"name":"@example/dep","version":"0.1.0"}';
  writeFileSync(path.join(top, 'package.json'), topMetadata);
  const topOnly = capturePackageLookup(f);
  expect(topOnly.digest).not.toBe(before.digest);
  expect(topOnly.plan.observations[1]).toEqual({ candidate: 'node_modules/@example/dep', state: 'present',
    canonicalPackageDir: 'node_modules/@example/dep', canonicalMetadataFile: 'node_modules/@example/dep/package.json',
    metadataSha256: sha(topMetadata) });
  const near = packageDir(f.projectDir, 'src'), first = '{"name":"@example/dep","description":"one"}';
  writeFileSync(path.join(near, 'package.json'), first);
  const withNear = capturePackageLookup(f);
  expect(withNear.plan.observations[0].state).toBe('present');
  expect(withNear.digest).not.toBe(topOnly.digest);
  writeFileSync(path.join(near, 'package.json'), '{"name":"@example/dep","description":"two"}');
  expect(capturePackageLookup(f).digest).not.toBe(withNear.digest);
});

test('refuses a metadata-free candidate or a non-directory path', () => {
  const f = fixture(); packageDir(f.projectDir);
  expect(() => capturePackageLookup(f)).toThrow(/metadata is missing/);
  const other = fixture(); writeFileSync(path.join(other.projectDir, 'src/node_modules'), 'not a directory');
  expect(() => capturePackageLookup(other)).toThrow(/Unsupported package lookup directory/);
});

test('refuses package-directory and metadata symlinks outside the project', () => {
  const f = fixture(), outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'biomancy-lookup-outside-')));
  writeFileSync(path.join(outside, 'package.json'), '{}');
  mkdirSync(path.join(f.projectDir, 'src/node_modules/@example'), { recursive: true });
  symlinkSync(outside, path.join(f.projectDir, 'src/node_modules/@example/dep'), 'dir');
  expect(() => capturePackageLookup(f)).toThrow(/escapes project/);
  const other = fixture(), top = packageDir(other.projectDir);
  symlinkSync(path.join(outside, 'package.json'), path.join(top, 'package.json'), 'file');
  expect(() => capturePackageLookup(other)).toThrow(/escapes project/);
});

test('detects metadata changes and candidate appearance between sampled scans', () => {
  const f = fixture(), top = packageDir(f.projectDir);
  writeFileSync(path.join(top, 'package.json'), '{"description":"one"}');
  expect(() => capturePackageLookup(f, { afterFirstScan: () => writeFileSync(path.join(top, 'package.json'), '{"description":"two"}') }))
    .toThrow(/changed during observation/);
  const other = fixture();
  expect(() => capturePackageLookup(other, { afterFirstScan: () => {
    const near = packageDir(other.projectDir, 'src'); writeFileSync(path.join(near, 'package.json'), '{}');
  } })).toThrow(/changed during observation/);
});

test('refuses a named pipe or oversized metadata file', () => {
  const f = fixture(), top = packageDir(f.projectDir);
  execFileSync('/usr/bin/mkfifo', [path.join(top, 'package.json')], { timeout: 5000 });
  expect(() => capturePackageLookup(f)).toThrow(/Unsupported package metadata file/);
  const other = fixture(), otherTop = packageDir(other.projectDir);
  writeFileSync(path.join(otherTop, 'package.json'), 'x'.repeat(2 * 1024 * 1024 + 1));
  expect(() => capturePackageLookup(other)).toThrow(/Unsupported package metadata file/);
});

test('samples request fields once rather than rereading changing getters', () => {
  const f = fixture(); let roots = 0, importers = 0, specifiers = 0;
  const options = { get projectDir() { roots++; return roots === 1 ? f.projectDir : '/invalid'; },
    get importer() { importers++; return importers === 1 ? f.importer : '../invalid'; },
    get specifier() { specifiers++; return specifiers === 1 ? f.specifier : 'path'; } };
  const result = capturePackageLookup(options);
  expect(result.plan.specifier).toBe(specifier);
  expect([roots, importers, specifiers]).toEqual([1, 1, 1]);
});

test('records a workspace-style package symlink that resolves inside the project', () => {
  const f = fixture(), pkg = path.join(f.projectDir, 'packages/dep'), scope = path.join(f.projectDir, 'node_modules/@example');
  mkdirSync(pkg, { recursive: true }); mkdirSync(scope, { recursive: true });
  const metadata = '{"name":"@example/dep","version":"0.1.0"}';
  writeFileSync(path.join(pkg, 'package.json'), metadata);
  symlinkSync(path.relative(scope, pkg), path.join(scope, 'dep'), 'dir');
  const result = capturePackageLookup(f);
  expect(result.plan.observations[1]).toEqual({ candidate: 'node_modules/@example/dep', state: 'present',
    canonicalPackageDir: 'packages/dep', canonicalMetadataFile: 'packages/dep/package.json', metadataSha256: sha(metadata) });
  expect(result.pathSamples.some((sample) => sample.candidate === 'node_modules/@example/dep' && sample.canonical === 'packages/dep')).toBe(true);
});

test('detects a metadata symlink target replaced by a different inode with identical bytes', () => {
  const f = fixture(), top = packageDir(f.projectDir), store = path.join(f.projectDir, 'metadata-store');
  mkdirSync(store, { recursive: true });
  const target = path.join(store, 'metadata.json'), replacement = path.join(store, 'replacement.json');
  writeFileSync(target, '{"name":"@example/dep"}');
  symlinkSync(path.relative(top, target), path.join(top, 'package.json'), 'file');
  expect(() => capturePackageLookup(f, { afterFirstScan: () => {
    writeFileSync(replacement, '{"name":"@example/dep"}'); renameSync(replacement, target);
  } })).toThrow(/changed during observation/);
});

test('refuses a candidate namespace exceeding the path-step limit before the test hook', () => {
  const f = fixture(), depth = Array(32).fill('a').join('/');
  mkdirSync(path.join(f.projectDir, depth), { recursive: true });
  let hookCalls = 0;
  expect(() => capturePackageLookup({ ...f, importer: `${depth}/main.ts` }, { afterFirstScan: () => { hookCalls++; } }))
    .toThrow(/observation exceeds limits/);
  expect(hookCalls).toBe(0);
});

test('detects a metadata target parent replaced while the same file inode remains', () => {
  const f = fixture(), top = packageDir(f.projectDir), store = path.join(f.projectDir, 'metadata-store');
  const inner = path.join(store, 'inner'), other = path.join(store, 'other'), moved = path.join(store, 'moved');
  mkdirSync(inner, { recursive: true }); mkdirSync(other, { recursive: true });
  const target = path.join(inner, 'metadata.json'); writeFileSync(target, '{"name":"@example/dep"}');
  linkSync(target, path.join(other, 'metadata.json'));
  symlinkSync(path.relative(top, target), path.join(top, 'package.json'), 'file');
  expect(() => capturePackageLookup(f, { afterFirstScan: () => { renameSync(inner, moved); renameSync(other, inner); } }))
    .toThrow(/changed during observation/);
});

test('records a changed project-root identity even when candidates remain absent', () => {
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), 'biomancy-lookup-root-')));
  const root = path.join(parent, 'project'), moved = path.join(parent, 'old-project');
  mkdirSync(root); const options = { projectDir: root, importer: 'main.ts', specifier };
  const first = capturePackageLookup(options);
  renameSync(root, moved); mkdirSync(root);
  const second = capturePackageLookup(options);
  expect(second.digest).not.toBe(first.digest);
});
