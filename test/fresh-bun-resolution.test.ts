import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { verifyFreshBunResolution, type FreshBunResolutionRequest } from '../src/fresh-bun-resolution.ts';

const bunSha = createHash('sha256').update(readFileSync(realpathSync(process.execPath))).digest('hex');
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
async function writePackage(directory: string, name: string, value: number) {
  await mkdir(path.join(directory, 'dist'), { recursive: true });
  const manifest = JSON.stringify({ name, version: '0.1.0', type: 'module',
    exports: { '.': { import: './dist/index.js', types: './dist/index.d.ts' } } });
  // This would fail the test if the resolver executed the package module.
  const runtime = `throw new Error("package code must not execute"); export const value = ${value};\n`;
  await writeFile(path.join(directory, 'package.json'), manifest);
  await writeFile(path.join(directory, 'dist/index.js'), runtime);
  await writeFile(path.join(directory, 'dist/index.d.ts'), 'export declare const value: number;\n');
  return { manifest, runtime };
}
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-fresh-bun-')));
  const importer = 'src/main.ts', packageJson = 'node_modules/@example/dep/package.json';
  const runtimeFile = 'node_modules/@example/dep/dist/index.js';
  await mkdir(path.join(root, 'src'), { recursive: true });
  const source = 'import { value } from "@example/dep"; export { value };\n';
  await writeFile(path.join(root, importer), source);
  const captured = await writePackage(path.join(root, 'node_modules/@example/dep'), '@example/dep', 1);
  const request: FreshBunResolutionRequest = { projectDir: root, bunPath: process.execPath, bunSha256: bunSha,
    specifier: '@example/dep', importer: { path: importer, sha256: sha(source) },
    packageJson: { path: packageJson, sha256: sha(captured.manifest) },
    runtimeFile: { path: runtimeFile, sha256: sha(captured.runtime) } };
  return { root, request, importer };
}

test('fresh observations detect a nearer package even when the long-running resolver stays stale', async () => {
  const f = await fixture();
  await writeFile(path.join(f.root, 'bunfig.toml'), 'preload = ["./must-not-load.ts"]\n');
  await writeFile(path.join(f.root, 'must-not-load.ts'), 'throw new Error("project preload must not run");\n');
  await writeFile(path.join(f.root, '.env'), 'BIOMANCY_SYNTHETIC_SENTINEL=present\n');
  const env = { PATH: '/usr/bin:/bin', TMPDIR: '/tmp', LANG: 'C', TZ: 'UTC' };
  const code = 'process.stdout.write(process.env.BIOMANCY_SYNTHETIC_SENTINEL ?? "absent")';
  const withoutFence = spawnSync(process.execPath, ['--no-install', '--config=/dev/null', '--eval', code],
    { cwd: f.root, env, encoding: 'utf8', timeout: 5000 });
  const withFence = spawnSync(process.execPath, ['--no-install', '--no-env-file', '--config=/dev/null', '--eval', code],
    { cwd: f.root, env, encoding: 'utf8', timeout: 5000 });
  expect(withoutFence.status).toBe(0); expect(withoutFence.stdout).toBe('present');
  expect(withFence.status).toBe(0); expect(withFence.stdout).toBe('absent');
  const top = await realpath(path.join(f.root, f.request.runtimeFile.path));
  expect(await realpath(Bun.resolveSync(f.request.specifier, path.join(f.root, f.importer)))).toBe(top);
  const witness = verifyFreshBunResolution(f.request);
  expect(witness.format).toBe('biomancy.fresh-bun-resolution/v1');
  expect(witness.bunVersion).toBe(Bun.version);
  expect(witness.observations).toBe(2);
  expect(witness.resolverFlags).toEqual(['--no-install', '--no-env-file', '--config=/dev/null']);
  expect(witness.environmentPolicy).toBe('fixed-minimal/v1');
  expect(witness.runtimeFile.sha256).toBe(f.request.runtimeFile.sha256);
  expect(witness.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
  await writePackage(path.join(f.root, 'src/node_modules/@example/dep'), '@example/dep', 2);
  expect(await realpath(Bun.resolveSync(f.request.specifier, path.join(f.root, f.importer)))).toBe(top);
  expect(() => verifyFreshBunResolution(f.request)).toThrow(/Resolved runtime file differs/);
});

test('refuses invalid names, relative escapes and mismatched pinned bytes before resolution', async () => {
  const f = await fixture();
  expect(() => verifyFreshBunResolution({ ...f.request, specifier: 'path' })).toThrow(/Invalid fresh resolver request/);
  expect(() => verifyFreshBunResolution({ ...f.request, importer: { ...f.request.importer, path: '../outside.ts' } }))
    .toThrow(/Unsupported project-relative path/);
  expect(() => verifyFreshBunResolution({ ...f.request, importer: { ...f.request.importer, sha256: '0'.repeat(64) } }))
    .toThrow(/Pinned file differs/);
  await writeFile(path.join(f.root, f.request.runtimeFile.path), 'export const changed = true;\n');
  expect(() => verifyFreshBunResolution(f.request)).toThrow(/Pinned file differs/);
});

test('refuses a package file symlink that resolves outside the supplied project', async () => {
  const f = await fixture();
  const outside = await mkdtemp(path.join(tmpdir(), 'biomancy-fresh-outside-'));
  await writeFile(path.join(outside, 'package.json'), '{}');
  await symlink(outside, path.join(f.root, 'outside-link'), 'dir');
  expect(() => verifyFreshBunResolution({ ...f.request, packageJson: { path: 'outside-link/package.json', sha256: sha('{}') } }))
    .toThrow(/Pinned file escapes project/);
});

test('refuses unsupported package metadata without running a resolver child', async () => {
  const f = await fixture(), file = path.join(f.root, f.request.packageJson.path);
  const metadata = JSON.parse(await readFile(file, 'utf8'));
  metadata.exports['.'].types = './dist/other.d.ts';
  const changed = JSON.stringify(metadata); await writeFile(file, changed);
  expect(() => verifyFreshBunResolution({ ...f.request, packageJson: { ...f.request.packageJson, sha256: sha(changed) } }))
    .toThrow(/Unsupported selected package metadata/);
});

test('refuses a noncanonical symlink spelling for the importer', async () => {
  const f = await fixture();
  await symlink('src', path.join(f.root, 'linked-src'), 'dir');
  expect(() => verifyFreshBunResolution({ ...f.request, importer: { ...f.request.importer, path: 'linked-src/main.ts' } }))
    .toThrow(/Importer path must be canonical/);
});

test('fails a missing package without automatically installing it', async () => {
  const f = await fixture();
  const missingDir = path.join(f.root, 'packages/missing');
  const captured = await writePackage(missingDir, '@missing/dep', 4);
  const request: FreshBunResolutionRequest = { ...f.request, specifier: '@missing/dep',
    packageJson: { path: 'packages/missing/package.json', sha256: sha(captured.manifest) },
    runtimeFile: { path: 'packages/missing/dist/index.js', sha256: sha(captured.runtime) } };
  expect(() => verifyFreshBunResolution(request)).toThrow(/Fresh resolver failed/);
  await expect(readFile(path.join(f.root, 'node_modules/@missing/dep/package.json'))).rejects.toThrow();
});

test('refuses a named pipe as a pinned importer', async () => {
  const f = await fixture(), fifo = path.join(f.root, 'src/pipe.ts');
  execFileSync('/usr/bin/mkfifo', [fifo], { timeout: 5000 });
  expect(() => verifyFreshBunResolution({ ...f.request, importer: { path: 'src/pipe.ts', sha256: '0'.repeat(64) } }))
    .toThrow(/Unsupported pinned file/);
});

test('a canonical target match does not identify which package metadata Bun used', async () => {
  const f = await fixture(), nested = path.join(f.root, 'src/node_modules/@example/dep');
  await mkdir(path.join(nested, 'dist'), { recursive: true });
  const manifest = { name: '@example/dep', version: '0.1.0', type: 'module', description: 'first',
    exports: { '.': { import: './dist/index.js', types: './dist/index.d.ts' } } };
  await writeFile(path.join(nested, 'package.json'), JSON.stringify(manifest));
  await symlink(path.relative(path.join(nested, 'dist'), path.join(f.root, f.request.runtimeFile.path)),
    path.join(nested, 'dist/index.js'), 'file');
  await writeFile(path.join(nested, 'dist/index.d.ts'), 'export declare const value: number;\n');
  const first = verifyFreshBunResolution(f.request);
  manifest.description = 'second';
  await writeFile(path.join(nested, 'package.json'), JSON.stringify(manifest));
  const second = verifyFreshBunResolution(f.request);
  expect(second.digest).toBe(first.digest);
  expect(second.packageJson.sha256).toBe(f.request.packageJson.sha256);
});
