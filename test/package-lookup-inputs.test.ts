import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { packageLookupCandidates, planPackageLookupInputs, type PackageLookupObservation } from '../src/package-lookup-inputs.ts';
import { verifyFreshBunResolution, type FreshBunResolutionRequest } from '../src/fresh-bun-resolution.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const bunSha = createHash('sha256').update(readFileSync(realpathSync(process.execPath))).digest('hex');
const specifier = '@example/dep';

test('enumerates every project-relative ancestor from nearest to root', () => {
  expect(packageLookupCandidates('src/features/main.ts', specifier)).toEqual([
    'src/features/node_modules/@example/dep', 'src/node_modules/@example/dep', 'node_modules/@example/dep',
  ]);
  expect(packageLookupCandidates('main.ts', specifier)).toEqual(['node_modules/@example/dep']);
});

test('requires exactly one observation per candidate and normalizes input order', () => {
  const importer = 'src/features/main.ts', candidates = packageLookupCandidates(importer, specifier);
  const observations: PackageLookupObservation[] = [
    { candidate: candidates[0], state: 'absent' },
    { candidate: candidates[1], state: 'present', canonicalPackageDir: 'packages/near', canonicalMetadataFile: 'packages/near/package.json', metadataSha256: sha('near') },
    { candidate: candidates[2], state: 'present', canonicalPackageDir: 'packages/top', canonicalMetadataFile: 'packages/top/package.json', metadataSha256: sha('top') },
  ];
  const plan = planPackageLookupInputs(importer, specifier, observations);
  expect(plan.format).toBe('biomancy.package-lookup-inputs/v1');
  expect(plan.scope).toBe('project-relative-ancestors-only');
  expect(plan.observations).toEqual(observations);
  expect(plan.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(Object.isFrozen(plan)).toBe(true);
  expect(Object.isFrozen(plan.observations)).toBe(true);
  expect(plan.observations.every(Object.isFrozen)).toBe(true);
  expect(planPackageLookupInputs(importer, specifier, [...observations].reverse())).toEqual(plan);
  expect(() => planPackageLookupInputs(importer, specifier, observations.slice(1))).toThrow(/Incomplete/);
  expect(() => planPackageLookupInputs(importer, specifier, [observations[0], observations[0], observations[2]])).toThrow(/Invalid/);
  const other = [...observations]; other[0] = { candidate: 'other/node_modules/@example/dep', state: 'absent' };
  expect(() => planPackageLookupInputs(importer, specifier, other)).toThrow(/candidates differ/);
});

test('records reported absence, metadata and canonical directory changes', () => {
  const importer = 'src/main.ts', candidates = packageLookupCandidates(importer, specifier);
  const absent: PackageLookupObservation[] = candidates.map((candidate) => ({ candidate, state: 'absent' }));
  const near: PackageLookupObservation[] = [
    { candidate: candidates[0], state: 'present', canonicalPackageDir: 'packages/near', canonicalMetadataFile: 'packages/near/package.json', metadataSha256: sha('one') },
    absent[1],
  ];
  const original = planPackageLookupInputs(importer, specifier, absent);
  const observed = planPackageLookupInputs(importer, specifier, near);
  expect(observed.digest).not.toBe(original.digest);
  expect(planPackageLookupInputs(importer, specifier, [{ ...near[0], metadataSha256: sha('two') } as PackageLookupObservation, absent[1]]).digest)
    .not.toBe(observed.digest);
  expect(planPackageLookupInputs(importer, specifier, [{ ...near[0], canonicalPackageDir: 'packages/other' } as PackageLookupObservation, absent[1]]).digest)
    .not.toBe(observed.digest);
  expect(planPackageLookupInputs(importer, specifier, [{ ...near[0], canonicalMetadataFile: 'packages/other/package.json' } as PackageLookupObservation, absent[1]]).digest)
    .not.toBe(observed.digest);
});

test('refuses malformed names, paths, observations and excessive depth', () => {
  for (const value of ['path', 'bun', '@example/dep/subpath', '@Example/dep', '@example/Dep']) {
    expect(() => packageLookupCandidates('src/main.ts', value)).toThrow(/Unsupported/);
  }
  for (const value of ['/src/main.ts', '../main.ts', 'src//main.ts', 'src/ümlaut.ts', 'a'.repeat(1020) + '/main.ts']) {
    expect(() => packageLookupCandidates(value, specifier)).toThrow(/Unsupported/);
  }
  expect(() => packageLookupCandidates(Array(65).fill('a').join('/') + '/main.ts', specifier)).toThrow(/exceeds limits/);
  const candidate = packageLookupCandidates('main.ts', specifier)[0];
  expect(() => planPackageLookupInputs('main.ts', specifier, [{ candidate, state: 'present', canonicalPackageDir: '../outside', canonicalMetadataFile: 'pkg/package.json', metadataSha256: sha('x') }])).toThrow(/Invalid present/);
  expect(() => planPackageLookupInputs('main.ts', specifier, [{ candidate, state: 'present', canonicalPackageDir: 'pkg', canonicalMetadataFile: 'pkg/package.json', metadataSha256: 'x' }])).toThrow(/Invalid present/);
  expect(() => planPackageLookupInputs('main.ts', specifier, [{ candidate, state: 'absent', extra: true } as any])).toThrow(/Invalid absent/);
});

test('reported nearer metadata changes even when Bun resolves the same canonical file', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-lookup-inputs-')));
  const importer = 'src/main.ts', top = 'node_modules/@example/dep', near = 'src/node_modules/@example/dep';
  await mkdir(path.join(root, 'src'), { recursive: true });
  const source = 'import { value } from "@example/dep"; export { value };\n';
  await writeFile(path.join(root, importer), source);
  await mkdir(path.join(root, top, 'dist'), { recursive: true });
  const topMetadata = JSON.stringify({ name: specifier, version: '0.1.0', type: 'module',
    exports: { '.': { import: './dist/index.js', types: './dist/index.d.ts' } } });
  const runtime = 'throw new Error("package code must not execute"); export const value = 1;\n';
  await writeFile(path.join(root, top, 'package.json'), topMetadata);
  await writeFile(path.join(root, top, 'dist/index.js'), runtime);
  await writeFile(path.join(root, top, 'dist/index.d.ts'), 'export declare const value: number;\n');
  await mkdir(path.join(root, near, 'dist'), { recursive: true });
  const nearby = JSON.parse(topMetadata); nearby.description = 'first';
  let nearMetadata = JSON.stringify(nearby);
  await writeFile(path.join(root, near, 'package.json'), nearMetadata);
  await symlink(path.relative(path.join(root, near, 'dist'), path.join(root, top, 'dist/index.js')),
    path.join(root, near, 'dist/index.js'), 'file');
  await writeFile(path.join(root, near, 'dist/index.d.ts'), 'export declare const value: number;\n');
  const request: FreshBunResolutionRequest = { projectDir: root, bunPath: process.execPath, bunSha256: bunSha, specifier,
    importer: { path: importer, sha256: sha(source) }, packageJson: { path: `${top}/package.json`, sha256: sha(topMetadata) },
    runtimeFile: { path: `${top}/dist/index.js`, sha256: sha(runtime) } };
  const candidates = packageLookupCandidates(importer, specifier);
  const observations = (metadata: string): PackageLookupObservation[] => [
    { candidate: candidates[0], state: 'present', canonicalPackageDir: near, canonicalMetadataFile: `${near}/package.json`, metadataSha256: sha(metadata) },
    { candidate: candidates[1], state: 'present', canonicalPackageDir: top, canonicalMetadataFile: `${top}/package.json`, metadataSha256: sha(topMetadata) },
  ];
  const witness1 = verifyFreshBunResolution(request), inputs1 = planPackageLookupInputs(importer, specifier, observations(nearMetadata));
  nearby.description = 'second'; nearMetadata = JSON.stringify(nearby);
  await writeFile(path.join(root, near, 'package.json'), nearMetadata);
  const witness2 = verifyFreshBunResolution(request), inputs2 = planPackageLookupInputs(importer, specifier, observations(nearMetadata));
  expect(witness2.digest).toBe(witness1.digest);
  expect(inputs2.digest).not.toBe(inputs1.digest);
});

test('captures each observation field once before validation and freezing', () => {
  const candidate = 'node_modules/@example/dep';
  let names = 0, states = 0, directories = 0, files = 0, hashes = 0;
  const observation = {
    get candidate() { names++; return names === 1 ? candidate : '../invalid'; },
    get state() { states++; return states === 1 ? 'present' as const : 'absent' as const; },
    get canonicalPackageDir() { directories++; return directories === 1 ? 'packages/dep' : '../invalid'; },
    get canonicalMetadataFile() { files++; return files === 1 ? 'packages/dep/package.json' : '../invalid'; },
    get metadataSha256() { hashes++; return hashes === 1 ? sha('metadata') : 'invalid'; },
  };
  const plan = planPackageLookupInputs('main.ts', specifier, [observation]);
  expect(plan.observations).toEqual([{ candidate, state: 'present', canonicalPackageDir: 'packages/dep',
    canonicalMetadataFile: 'packages/dep/package.json', metadataSha256: sha('metadata') }]);
  expect([names, states, directories, files, hashes]).toEqual([1, 1, 1, 1, 1]);
});

test('rejects observation-array length changes during indexed capture', () => {
  const candidate = 'node_modules/@example/dep';
  const observations: PackageLookupObservation[] = [];
  const first = { get candidate() { observations.push({ candidate: 'other/node_modules/@example/dep', state: 'absent' }); return candidate; },
    state: 'absent' as const };
  observations.push(first);
  expect(() => planPackageLookupInputs('main.ts', specifier, observations)).toThrow(/observation array changed/);
});

test('ignores a custom array iterator and captures bounded indexed elements', () => {
  const candidate = 'node_modules/@example/dep';
  const observations: PackageLookupObservation[] = [{ candidate, state: 'absent' }];
  let iterated = false;
  Object.defineProperty(observations, Symbol.iterator, { value: function* () {
    iterated = true;
    yield { candidate, state: 'absent' };
    yield { candidate: 'other/node_modules/@example/dep', state: 'absent' };
  } });
  const plan = planPackageLookupInputs('main.ts', specifier, observations);
  expect(iterated).toBe(false);
  expect(plan.observations).toEqual([{ candidate, state: 'absent' }]);
});

test('rejects comma-containing own keys that mimic multiple required fields', () => {
  const candidate = 'node_modules/@example/dep';
  const absent = Object.create({ candidate, state: 'absent' });
  absent['candidate,state'] = 'extra';
  expect(() => planPackageLookupInputs('main.ts', specifier, [absent])).toThrow(/Invalid absent/);
  const present = Object.create({ candidate, state: 'present', canonicalPackageDir: 'packages/dep',
    canonicalMetadataFile: 'packages/dep/package.json', metadataSha256: sha('metadata') });
  present['candidate,canonicalMetadataFile,canonicalPackageDir,metadataSha256,state'] = 'extra';
  expect(() => planPackageLookupInputs('main.ts', specifier, [present])).toThrow(/Invalid present/);
});

test('rejects hidden or symbol properties rather than silently discarding them', () => {
  const candidate = 'node_modules/@example/dep';
  const hidden = { candidate, state: 'absent' as const };
  Object.defineProperty(hidden, 'extra', { value: true, enumerable: false });
  expect(() => planPackageLookupInputs('main.ts', specifier, [hidden])).toThrow(/Invalid absent/);
  const symbol = { candidate, state: 'absent' as const };
  Object.defineProperty(symbol, Symbol('extra'), { value: true });
  expect(() => planPackageLookupInputs('main.ts', specifier, [symbol])).toThrow(/Invalid package lookup observation/);
});
