import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { observeSampledPackageResolution } from '../src/sampled-package-resolution.ts';
import type { FreshBunResolutionRequest } from '../src/fresh-bun-resolution.ts';

const bunSha = createHash('sha256').update(readFileSync(realpathSync(process.execPath))).digest('hex');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'biomancy-sampled-resolution-')));
  mkdirSync(path.join(root, 'src'), { recursive: true });
  const importer = 'src/main.ts', source = 'import { value } from "@example/dep"; export { value };\n';
  writeFileSync(path.join(root, importer), source);
  const pkg = 'node_modules/@example/dep'; mkdirSync(path.join(root, pkg, 'dist'), { recursive: true });
  const metadata = JSON.stringify({ name: '@example/dep', version: '0.1.0', type: 'module',
    exports: { '.': { import: './dist/index.js', types: './dist/index.d.ts' } } });
  const runtime = 'throw new Error("package code must not execute"); export const value = 1;\n';
  writeFileSync(path.join(root, pkg, 'package.json'), metadata);
  writeFileSync(path.join(root, pkg, 'dist/index.js'), runtime);
  writeFileSync(path.join(root, pkg, 'dist/index.d.ts'), 'export declare const value: number;\n');
  const request: FreshBunResolutionRequest = { projectDir: root, bunPath: process.execPath, bunSha256: bunSha,
    specifier: '@example/dep', importer: { path: importer, sha256: sha(source) },
    packageJson: { path: `${pkg}/package.json`, sha256: sha(metadata) },
    runtimeFile: { path: `${pkg}/dist/index.js`, sha256: sha(runtime) } };
  return { root, pkg, metadata, request };
}
function addNearAlias(root: string, pkg: string) {
  const scope = path.join(root, 'src/node_modules/@example'); mkdirSync(scope, { recursive: true });
  symlinkSync(path.relative(scope, path.join(root, pkg)), path.join(scope, 'dep'), 'dir');
}

test('joins a single captured candidate with fresh Bun observations', () => {
  const f = fixture();
  let projectReads = 0, pinReads = 0, shaReads = 0;
  const request = { ...f.request,
    get projectDir() { projectReads++; return projectReads === 1 ? f.root : '/invalid'; },
    importer: { get path() { pinReads++; return pinReads === 1 ? f.request.importer.path : '../invalid'; },
      get sha256() { shaReads++; return shaReads === 1 ? f.request.importer.sha256 : '0'.repeat(64); } } };
  const result = observeSampledPackageResolution(request);
  expect(result.format).toBe('biomancy.sampled-package-resolution/v1');
  expect(result.scope).toBe('project-relative-neutral-bun-only');
  expect(result.importer).toBe('src/main.ts');
  expect(result.packageMetadataPath).toBe(`${f.pkg}/package.json`);
  expect(result.runtimeFileSha256).toBe(f.request.runtimeFile.sha256);
  expect(result.lookupDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(result.bunWitnessDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(result.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(Object.isFrozen(result)).toBe(true);
  expect([projectReads, pinReads, shaReads]).toEqual([1, 1, 1]);
});

test('refuses multiple project-relative candidates even if both point to the same package', () => {
  const f = fixture(); addNearAlias(f.root, f.pkg);
  expect(() => observeSampledPackageResolution(f.request)).toThrow(/exactly one project-relative package candidate/);
});

test('observes a supplied specifier without proving it occurs in the importer', () => {
  const f = fixture(), source = 'export {};\n';
  writeFileSync(path.join(f.root, f.request.importer.path), source);
  const request = { ...f.request, importer: { ...f.request.importer, sha256: sha(source) } };
  expect(observeSampledPackageResolution(request).specifier).toBe('@example/dep');
});

test('refuses a candidate that appears after the Bun observations', () => {
  const f = fixture();
  expect(() => observeSampledPackageResolution(f.request, { afterBunObservation: () => addNearAlias(f.root, f.pkg) }))
    .toThrow(/lookup changed around Bun observation/);
});

test('refuses a candidate that appears between the first capture and the Bun observations', () => {
  const f = fixture();
  expect(() => observeSampledPackageResolution(f.request, { afterFirstCapture: () => addNearAlias(f.root, f.pkg) }))
    .toThrow(/lookup changed around Bun observation/);
});

test('refuses changed package metadata after the Bun observations', () => {
  const f = fixture();
  expect(() => observeSampledPackageResolution(f.request, { afterBunObservation: () => {
    writeFileSync(path.join(f.root, f.pkg, 'package.json'), f.metadata + ' ');
  } })).toThrow(/lookup changed around Bun observation/);
});

test('refuses no candidate or a caller metadata hash that differs from the sample', () => {
  const f = fixture(), empty = realpathSync(mkdtempSync(path.join(tmpdir(), 'biomancy-sampled-empty-')));
  mkdirSync(path.join(empty, 'src'), { recursive: true });
  expect(() => observeSampledPackageResolution({ ...f.request, projectDir: empty })).toThrow(/exactly one project-relative package candidate/);
  expect(() => observeSampledPackageResolution({ ...f.request, packageJson: { ...f.request.packageJson, sha256: '0'.repeat(64) } }))
    .toThrow(/Sampled package metadata differs/);
});

test('refuses package metadata that is a symlink to a different directory', () => {
  const f = fixture(), moved = path.join(f.root, 'metadata-store'); mkdirSync(moved);
  // Replace the metadata only inside this owned synthetic fixture.
  const metadataPath = path.join(f.root, f.pkg, 'package.json');
  const alternate = path.join(moved, 'metadata.json'); writeFileSync(alternate, f.metadata);
  // Rename preserves the original in the fixture while allowing a symlink at its former name.
  renameSync(metadataPath, path.join(moved, 'original.json'));
  symlinkSync(path.relative(path.join(f.root, f.pkg), alternate), metadataPath, 'file');
  expect(() => observeSampledPackageResolution(f.request)).toThrow(/Sampled package metadata differs/);
});
