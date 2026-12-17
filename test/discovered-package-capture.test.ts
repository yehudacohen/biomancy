// Synthetic private files only: no resolver subprocess, package code, compiler, actor or network.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { capturePackageGraphInput } from '../src/capture-package-graph-input.ts';
import { planWorkspacePackages } from '../src/workspace-package-planner.ts';

const owned = new Set<string>();
afterEach(() => { for (const dir of owned) rmSync(dir, { recursive:true, force:true }); owned.clear(); });
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'biomancy-discovered-graph-'))); owned.add(root);
  for (const item of ['a', 'b']) {
    const dir = path.join(root, 'packages', item);
    mkdirSync(path.join(dir, 'dist'), { recursive:true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name:`@example/${item}`, version:'1.0.0', type:'module',
      exports:{ '.':{ import:'./dist/index.js', types:'./dist/index.d.ts' } },
      dependencies:item === 'a' ? { '@example/b':'1.0.0' } : {} }));
    writeFileSync(path.join(dir, 'dist/index.js'), item === 'a'
      ? 'import { value } from "@example/b"; export { value };\n'
      : 'throw new Error("package code must not execute"); export const value = 1;\n');
    writeFileSync(path.join(dir, 'dist/index.d.ts'), 'export declare const value: number;\n');
  }
  const map = path.join(root, 'packages/a/dist/index.js.map');
  writeFileSync(map, '{"version":3}');
  const dynamic = { root:'@example/a', packages:[{ directory:'packages/a', files:'discover-dist' },
    { directory:'packages/b', files:'discover-dist' }] };
  const explicit = { root:'@example/a', packages:[{ directory:'packages/a', files:['dist/index.d.ts','dist/index.js'] },
    { directory:'packages/b', files:['dist/index.d.ts','dist/index.js'] }] };
  const request = { projectDir:root, inventoryJson:JSON.stringify(dynamic) };
  return { root, map, dynamic, explicit, request };
}

test('discovered package inputs feed the existing planner without executing package code', () => {
  const f=fixture(), result=capturePackageGraphInput(f.request), graph=JSON.parse(result.graphJson);
  expect(result.files).toHaveLength(6);
  expect(result.namespaceDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(graph.packages[0].files['dist/index.js.map']).toBeUndefined();
  const plan=planWorkspacePackages(graph.packages.map((pkg: { packageJson:string; files:Record<string,string> }) =>
    ({ packageJson:pkg.packageJson, files:pkg.files })), ['@example/a']);
  expect(plan.roots[0].packages.map((pkg) => pkg.name)).toEqual(['@example/a','@example/b']);
  expect(plan.roots[0].modules.some((item) => item.packageName === '@example/b')).toBe(true);
  expect(capturePackageGraphInput(f.request).digest).toBe(result.digest);
});

test('explicit-file requests retain their output shape and stable digest', () => {
  const f=fixture(), request={ projectDir:f.root, inventoryJson:JSON.stringify(f.explicit) };
  const current=capturePackageGraphInput(request);
  expect(current.files).toHaveLength(6);
  expect(current.namespaceDigest).toBeUndefined();
  expect(capturePackageGraphInput(request)).toEqual(current);
});

test('discovery and explicit files may be combined without losing captured inputs', () => {
  const f=fixture();
  const mixed={ root:f.dynamic.root, packages:[f.dynamic.packages[0],f.explicit.packages[1]] };
  const result=capturePackageGraphInput({ projectDir:f.root, inventoryJson:JSON.stringify(mixed) });
  expect(result.files).toHaveLength(6);
  expect(result.namespaceDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(capturePackageGraphInput({ projectDir:f.root, inventoryJson:JSON.stringify(mixed) }).digest).toBe(result.digest);
});

test('new competing source between scans is refused', () => {
  const f=fixture();
  expect(() => capturePackageGraphInput(f.request, { afterFirstScan:() =>
    writeFileSync(path.join(f.root, 'packages/a/dist/index.ts'), 'export const value = 2;') }))
    .toThrow(/changed during capture/);
});

test('a map change or a new map between scans changes the sampled namespace', () => {
  const f=fixture();
  expect(() => capturePackageGraphInput(f.request, { afterFirstScan:() => writeFileSync(f.map, '{"version":300}') }))
    .toThrow(/changed during capture/);
  const prior=capturePackageGraphInput(f.request);
  writeFileSync(path.join(f.root, 'packages/a/dist/new.js.map'), 'ignored contents');
  const next=capturePackageGraphInput(f.request);
  expect(next.graphJson).toBe(prior.graphJson);
  expect(next.namespaceDigest).not.toBe(prior.namespaceDigest);
  expect(next.digest).not.toBe(prior.digest);
});

test('same-byte replacement of an ignored map between scans is refused', () => {
  const f=fixture();
  expect(() => capturePackageGraphInput(f.request, { afterFirstScan:() => {
    renameSync(f.map,path.join(f.root,'packages/a/saved.map'));
    writeFileSync(f.map,'{"version":3}');
  } })).toThrow(/changed during capture/);
});

test('changed declaration content between scans is refused', () => {
  const f=fixture();
  expect(() => capturePackageGraphInput(f.request, { afterFirstScan:() =>
    writeFileSync(path.join(f.root, 'packages/a/dist/index.d.ts'), 'export declare const value: string;') }))
    .toThrow(/changed during capture/);
});

test('unsupported files and nested metadata fail before package content is consumed', () => {
  for (const name of ['other.cjs','package.json','node_modules']) {
    const f=fixture(), extra=path.join(f.root,'packages/a/dist',name);
    if (name === 'node_modules') mkdirSync(extra); else writeFileSync(extra,'not loaded');
    // If metadata is read first, the existing credential-content check fails
    // with a different error. This marker is synthetic and never a real key.
    writeFileSync(path.join(f.root,'packages/a/package.json'), 'sk-'+'x'.repeat(20));
    expect(() => capturePackageGraphInput(f.request)).toThrow(/unsupported|Unsupported/);
  }
});

test('secret-like discovered names are refused without exposing the name', () => {
  const f=fixture(), marker='credentials.js';
  writeFileSync(path.join(f.root,'packages/a/dist',marker),'export const value = 1;');
  let message='';
  try { capturePackageGraphInput(f.request); } catch (error) { message=(error as Error).message; }
  expect(message).toMatch(/Secret-like package namespace/);
  expect(message).not.toContain(marker);
});

test('symlinked files and directories are refused even when they stay inside the project', () => {
  for (const kind of ['file','directory']) {
    const f=fixture(), dir=path.join(f.root,'packages/a/dist');
    if (kind === 'file') symlinkSync('index.js',path.join(dir,'alias.js'));
    else { mkdirSync(path.join(dir,'sub')); symlinkSync('sub',path.join(dir,'alias')); }
    expect(() => capturePackageGraphInput(f.request)).toThrow(/entry is unavailable/);
  }
});

test('a file replaced by a symlink between scans is refused', () => {
  const f=fixture(), file=path.join(f.root,'packages/a/dist/index.js');
  expect(() => capturePackageGraphInput(f.request, { afterFirstScan:() => {
    const saved=path.join(f.root,'packages/a/saved.js');
    renameSync(file,saved);
    symlinkSync(saved,file);
  } })).toThrow(/entry is unavailable/);
});

test('the expanded aggregate file limit is enforced before reading package metadata', () => {
  const f=fixture(), dir=path.join(f.root,'packages/a/dist');
  writeFileSync(path.join(f.root,'packages/a/package.json'), 'sk-'+'x'.repeat(20));
  for (let i=0;i<126;i++) writeFileSync(path.join(dir,`f${String(i).padStart(3,'0')}.js`),'export {};');
  expect(() => capturePackageGraphInput(f.request)).toThrow(/file limit exceeded/);
});

test('invalid discovery markers remain rejected before accessing the project', () => {
  const inventory={ root:'@example/a', packages:[{ directory:'packages/a', files:'other' }] };
  expect(() => capturePackageGraphInput({ projectDir:'/private/tmp/nonexistent-synthetic-graph', inventoryJson:JSON.stringify(inventory) }))
    .toThrow(/Invalid graph inventory package/);
});
