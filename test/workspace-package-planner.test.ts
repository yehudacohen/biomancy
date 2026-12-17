import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { planWorkspacePackages, type CapturedWorkspacePackage } from '../src/workspace-package-planner.ts';

function pkg(name: string, dependencies: Record<string, string> = {}, js = 'export const value = 1;\n',
  declaration = 'export declare const value: number;\n'): CapturedWorkspacePackage {
  return { packageJson: JSON.stringify({ name, version: '0.1.0', type: 'module',
    exports: { '.': { import: './dist/index.js', types: './dist/index.d.ts' },
      './other': { import: './dist/other.js', types: './dist/other.d.ts' } }, dependencies }),
    files: { 'dist/index.js': js, 'dist/index.d.ts': declaration } };
}
function fixtures(): CapturedWorkspacePackage[] {
  return [pkg('@example/agentic-source-contracts', { '@example/semantic-contracts': '0.1.0' },
    'import { value } from "@example/semantic-contracts"; export * from "./more.js"; export const result = value;\n',
    'import type { Item } from "@example/semantic-contracts"; export * from "./more.js"; export declare const result: Item;\n'),
    pkg('@example/semantic-contracts', {}, 'export const value = 1;\n', 'export type Item = number;\n'),
    pkg('@other/independent')].map((item, index) => index ? item : ({ ...item, files: { ...item.files,
      'dist/more.js': 'export const more = 2;\n', 'dist/more.d.ts': 'export declare const more: number;\n' } }));
}
function mutate(items: CapturedWorkspacePackage[], index: number, change: (item: any) => void): CapturedWorkspacePackage[] {
  const copy = structuredClone(items) as any[];
  change(copy[index]);
  return copy;
}
function metadata(item: any, change: (value: any) => void) {
  const value = JSON.parse(item.packageJson); change(value); item.packageJson = JSON.stringify(value);
}
function root(plan: ReturnType<typeof planWorkspacePackages>, name: string) {
  return plan.roots.find((item) => item.packageName === name)!;
}
const actor = '@example/agentic-source-contracts', semantic = '@example/semantic-contracts', unrelated = '@other/independent';

test('plans separate runtime and declaration closures through relative and package imports', () => {
  const plan = planWorkspacePackages(fixtures(), [unrelated, actor]);
  expect(plan.format).toBe('biomancy.workspace-package-plan/v1');
  expect(plan.roots.map((item) => item.packageName)).toEqual([unrelated, actor].sort());
  const selected = root(plan, actor);
  expect(selected.packages.map((item) => item.name)).toEqual([actor, semantic]);
  expect(selected.modules.map((item) => item.id)).toEqual([
    `${actor}|declaration|dist/index.d.ts`, `${actor}|declaration|dist/more.d.ts`,
    `${actor}|runtime|dist/index.js`, `${actor}|runtime|dist/more.js`,
    `${semantic}|declaration|dist/index.d.ts`, `${semantic}|runtime|dist/index.js`,
  ]);
  expect(selected.modules.find((item) => item.id === `${actor}|runtime|dist/index.js`)?.imports.map((item) => item.specifier))
    .toEqual([semantic, './more.js']);
  expect(selected.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(planWorkspacePackages([...fixtures()].reverse(), [actor, unrelated])).toEqual(plan);
});

test('changes only the reachable root identities when a dependency or its declaration changes', () => {
  const input = fixtures(), initial = planWorkspacePackages(input, [actor, unrelated]);
  for (const name of ['dist/index.js', 'dist/index.d.ts']) {
    const changed = mutate(input, 1, (item) => { item.files[name] += '\n// changed\n'; });
    const next = planWorkspacePackages(changed, [actor, unrelated]);
    expect(root(next, actor).digest).not.toBe(root(initial, actor).digest);
    expect(root(next, unrelated).digest).toBe(root(initial, unrelated).digest);
  }
  const changedMetadata = mutate(input, 1, (item) => metadata(item, (value) => { value.description = 'changed'; }));
  expect(root(planWorkspacePackages(changedMetadata, [actor]), actor).digest).not.toBe(root(initial, actor).digest);
  const unused = mutate(input, 1, (item) => { item.files['dist/unused.js'] = 'export const unused = 4;'; });
  expect(root(planWorkspacePackages(unused, [actor]), actor).digest).toBe(root(initial, actor).digest);
});

test('handles a cycle without dropping either package from the selected closure', () => {
  const a = pkg('@a/one', { '@b/two': '0.1.0' }, 'export * from "@b/two";\n');
  const b = pkg('@b/two', { '@a/one': '0.1.0' }, 'export * from "@a/one";\n');
  const plan = planWorkspacePackages([a, b], ['@a/one']);
  expect(plan.roots[0].packages.map((item) => item.name)).toEqual(['@a/one', '@b/two']);
  expect(plan.roots[0].modules).toHaveLength(4);
});

test('accepts a workspace wildcard only for an explicitly supplied matching package', () => {
  const workspace = mutate(fixtures(), 0, (item) => metadata(item, (value) => {
    value.dependencies[semantic] = 'workspace:*';
  }));
  expect(root(planWorkspacePackages(workspace, [actor]), actor).packages).toHaveLength(2);
  expect(() => planWorkspacePackages([workspace[0]], [actor])).toThrow(/Missing captured package/);
});

for (const [label, edit, message] of [
  ['undeclared dependency', (i: any) => metadata(i, (p) => { delete p.dependencies[semantic]; }), /Undeclared package import/],
  ['range dependency', (i: any) => metadata(i, (p) => { p.dependencies[semantic] = '^0.1.0'; }), /Unpinned package dependency/],
  ['wrong dependency version', (i: any) => metadata(i, (p) => { p.dependencies[semantic] = '1.0.0'; }), /Unpinned package dependency/],
  ['unsupported conditions', (i: any) => metadata(i, (p) => { p.exports['.'].default = './dist/index.js'; }), /Unsupported package root exports/],
  ['mixed root and top-level conditions', (i: any) => metadata(i, (p) => { p.exports.default = './dist/index.js'; }), /Unsupported package export map/],
  ['invalid export subpath', (i: any) => metadata(i, (p) => { p.exports['./../outside'] = './dist/index.js'; }), /Unsupported package export map/],
  ['ArkType-style export conditions', (i: any) => metadata(i, (p) => { p.exports['.'] = { 'ark-ts': './index.ts', default: './out/index.js' }; }), /Unsupported package root exports/],
  ['divergent declaration target', (i: any) => metadata(i, (p) => { p.exports['.'].types = './dist/other.d.ts'; }), /Divergent runtime and declaration exports/],
  ['browser mapping', (i: any) => metadata(i, (p) => { p.browser = {}; }), /Unsupported package metadata/],
  ['package imports mapping', (i: any) => metadata(i, (p) => { p.imports = {}; }), /Unsupported package metadata/],
  ['escaping export', (i: any) => metadata(i, (p) => { p.exports['.'].import = './../outside.js'; }), /Unsupported package file path/],
  ['missing declaration', (i: any) => { delete i.files['dist/index.d.ts']; }, /Missing selected package file/],
  ['competing TypeScript source', (i: any) => { i.files['dist/index.ts'] = 'export const value = 2;'; }, /Competing TypeScript source/],
  ['case-folded TypeScript competitor', (i: any) => { i.files['dist/INDEX.tsx'] = 'export const value = 2;'; }, /Competing TypeScript source/],
  ['nested package metadata', (i: any) => { i.files['dist/package.json'] = '{"type":"commonjs"}'; }, /Nested package metadata/],
  ['case-folded file collision', (i: any) => { i.files['dist/INDEX.js'] = ''; }, /Conflicting package file paths/],
  ['ambient module declaration', (i: any) => { i.files['dist/index.d.ts'] = 'declare module "x" { export const y: number; }'; }, /Unsupported dynamic package syntax/],
  ['dynamic import', (i: any) => { i.files['dist/index.js'] = 'export const p = import("./more.js");'; }, /Unsupported dynamic package syntax/],
  ['commonjs', (i: any) => { i.files['dist/index.js'] = 'const x = require("./more.js");'; }, /Unsupported dynamic package syntax/],
  ['import meta', (i: any) => { i.files['dist/index.js'] = 'export const x = import.meta.url;'; }, /Unsupported dynamic package syntax/],
  ['package subpath', (i: any) => { i.files['dist/index.js'] = 'import "@example/semantic-contracts/other";'; }, /Unsupported bare package import/],
  ['relative traversal', (i: any) => { i.files['dist/index.js'] = 'export * from "../../outside.js";'; }, /Unsupported package file path|escapes dist/],
  ['directory fallback', (i: any) => { i.files['dist/index.js'] = 'export * from "./more";'; }, /Unsupported package-relative import/],
  ['reference directive', (i: any) => { i.files['dist/index.d.ts'] = '/// <reference types="node" />\nexport {};'; }, /Unsupported package syntax or reference/],
  ['malformed source', (i: any) => { i.files['dist/index.js'] = 'export const = ;'; }, /Unsupported package JavaScript syntax/],
  ['TypeScript syntax in runtime JavaScript', (i: any) => { i.files['dist/index.js'] = 'export const result: number = 1;'; }, /Unsupported package JavaScript syntax/],
] as const) {
  test(`refuses ${label}`, () => {
    expect(() => planWorkspacePackages(mutate(fixtures(), 0, edit), [actor])).toThrow(message);
  });
}

test('rejects duplicate package identities and missing roots', () => {
  const items = fixtures();
  expect(() => planWorkspacePackages([...items, items[0]], [actor])).toThrow(/Duplicate package name/);
  expect(() => planWorkspacePackages(items, ['@missing/root'])).toThrow(/Missing captured package/);
  expect(() => planWorkspacePackages(items, [actor, actor])).toThrow(/Invalid package plan inputs/);
});

test('the planned synthetic root matches separately resolved declaration and runtime files', async () => {
  const inputs = [pkg('@example/agentic-source-contracts', { '@example/semantic-contracts': '0.1.0' },
    'import { value } from "@example/semantic-contracts"; export const result = value + 1;\n',
    'export declare const result: number;\n'),
    pkg('@example/semantic-contracts', {}, 'export const value = 7;\n', 'export declare const value: number;\n')];
  const rootDir = await mkdtemp(path.join(tmpdir(), 'biomancy-package-plan-'));
  const scope = path.join(rootDir, 'node_modules/@example'); await mkdir(scope, { recursive: true });
  for (const input of inputs) {
    const parsed = JSON.parse(input.packageJson), name = parsed.name.split('/')[1];
    const dir = path.join(rootDir, 'packages', name); await mkdir(path.join(dir, 'dist'), { recursive: true });
    await writeFile(path.join(dir, 'package.json'), input.packageJson);
    for (const [file, content] of Object.entries(input.files)) await writeFile(path.join(dir, file), content);
    await symlink(path.relative(scope, dir), path.join(scope, name), 'dir');
  }
  const entry = path.join(rootDir, 'main.ts');
  await writeFile(entry, 'import { result } from "@example/agentic-source-contracts"; export { result };\n');
  const resolved = ts.resolveModuleName(actor, entry, { module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys).resolvedModule;
  const plan = planWorkspacePackages(inputs, [actor]);
  expect(plan.roots[0].modules.some((item) => item.id === `${actor}|declaration|dist/index.d.ts`)).toBe(true);
  expect(await realpath(resolved!.resolvedFileName)).toBe(await realpath(path.join(rootDir, 'packages/agentic-source-contracts/dist/index.d.ts')));
  const probe = path.join(rootDir, 'probe.mjs'); await writeFile(probe, `export { result } from "${actor}";\n`);
  expect((await import(pathToFileURL(probe).href)).result).toBe(8);
  expect(await readFile(path.join(rootDir, 'packages/agentic-source-contracts/dist/index.js'), 'utf8'))
    .toContain(semantic);
});

test('a declaration import type follows its own declaration closure', () => {
  const input = mutate(fixtures(), 0, (item) => {
    item.files['dist/index.d.ts'] = 'export type Item = import("./more.js").Item;\n';
    item.files['dist/more.d.ts'] = 'export type Item = number;\n';
  });
  const nodes = root(planWorkspacePackages(input, [actor]), actor).modules;
  const declaration = nodes.find((item) => item.id === `${actor}|declaration|dist/index.d.ts`)!;
  expect(declaration.imports).toEqual([{ specifier: './more.js', targets: [`${actor}|declaration|dist/more.d.ts`] }]);
  expect(nodes.some((item) => item.id === `${actor}|declaration|dist/more.d.ts`)).toBe(true);
});

test('accepts matching root export targets regardless of their condition order', () => {
  const input = mutate(fixtures(), 0, (item) => metadata(item, (value) => {
    value.exports['.'] = { types: './dist/index.d.ts', import: './dist/index.js' };
  }));
  expect(root(planWorkspacePackages(input, [actor]), actor).modules.map((item) => item.id))
    .toContain(`${actor}|declaration|dist/index.d.ts`);
});

test('unrelated package changes do not affect a selected root', () => {
  const input = fixtures(), before = root(planWorkspacePackages(input, [actor]), actor).digest;
  const next = mutate(input, 2, (item) => { item.files['dist/index.js'] = 'export const value = 99;'; });
  expect(root(planWorkspacePackages(next, [actor]), actor).digest).toBe(before);
});

test('refuses oversized or invalid captured inputs before planning', () => {
  const input = fixtures();
  const oversized = mutate(input, 1, (item) => { item.files['dist/index.js'] = 'x'.repeat(2 * 1024 * 1024 + 1); });
  expect(() => planWorkspacePackages(oversized, [actor])).toThrow(/Unsupported package file content/);
  const badUtf8 = mutate(input, 1, (item) => { item.files['dist/index.js'] = '\ud800'; });
  expect(() => planWorkspacePackages(badUtf8, [actor])).toThrow(/Unsupported package file content/);
  const tooMany = mutate(input, 1, (item) => {
    for (let index = 0; index < 1024; index++) item.files[`dist/unused-${index}.js`] = '';
  });
  expect(() => planWorkspacePackages(tooMany, [actor])).toThrow(/Invalid captured package/);
  const invalidJson = mutate(input, 1, (item) => { item.packageJson = '{'; });
  expect(() => planWorkspacePackages(invalidJson, [actor])).toThrow(/Package metadata must be JSON/);
});

test('refuses competing sources that TypeScript resolves before a declaration', async () => {
  for (const extension of ['.ts', '.tsx']) {
    const rootDir = await mkdtemp(path.join(tmpdir(), 'biomancy-package-competitor-'));
    const directory = path.join(rootDir, 'node_modules/@example/semantic-contracts');
    await mkdir(path.join(directory, 'dist'), { recursive: true });
    const input = pkg(semantic);
    await writeFile(path.join(directory, 'package.json'), input.packageJson);
    for (const [name, content] of Object.entries(input.files)) await writeFile(path.join(directory, name), content);
    const competitor = path.join(directory, 'dist/index' + extension);
    await writeFile(competitor, 'export const value = 99;\n');
    const entry = path.join(rootDir, 'main.ts'); await writeFile(entry, `import { value } from "${semantic}";\n`);
    const resolved = ts.resolveModuleName(semantic, entry, { module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve }, ts.sys).resolvedModule;
    expect(await realpath(resolved!.resolvedFileName)).toBe(await realpath(competitor));
    const withCompetitor = { ...input, files: { ...input.files, ['dist/index' + extension]: 'export const value = 99;\n' } };
    expect(() => planWorkspacePackages([withCompetitor], [semantic])).toThrow(/Competing TypeScript source/);
  }
});

test('rejects prerelease and build versions outside the numeric subset', () => {
  for (const version of ['1.0.0-..', '1.0.0-alpha..beta', '1.0.0-01', '1.0.0-alpha', '1.0.0+build']) {
    const input = mutate(fixtures(), 0, (item) => metadata(item, (value) => { value.version = version; }));
    expect(() => planWorkspacePackages(input, [actor])).toThrow(/Unsupported package metadata/);
  }
});

test('stops reading file values before the shared input budget is exceeded', () => {
  const huge = 'x'.repeat(2 * 1024 * 1024);
  const files: Record<string, string> = Object.create(null);
  let reads = 0;
  for (let index = 0; index < 1024; index++) {
    Object.defineProperty(files, `dist/unused-${index}.js`, { enumerable: true, get() {
      reads++;
      if (reads > 8) throw new Error('unbounded file-value traversal');
      return huge;
    } });
  }
  const input = { ...pkg('@test/large'), files };
  expect(() => planWorkspacePackages([input], ['@test/large'])).toThrow(/Package inputs exceed limits/);
  expect(reads).toBeLessThanOrEqual(8);
});

test('rejects a nearer nested package that can override a separately supplied dependency', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'biomancy-nearer-package-'));
  const scope = path.join(rootDir, 'node_modules/@example'); await mkdir(scope, { recursive: true });
  const rootPackage = pkg('@example/root', { '@example/dep': '0.1.0' },
    'import { value } from "@example/dep"; export const result = value;\n', 'export declare const result: number;\n');
  const topDependency = pkg('@example/dep', {}, 'export const value = 1;\n');
  const nestedDependency = pkg('@example/dep', {}, 'export const value = 7;\n');
  const projectPackage = path.join(rootDir, 'packages/root');
  const top = path.join(rootDir, 'node_modules/@example/dep'), nested = path.join(projectPackage, 'node_modules/@example/dep');
  for (const [directory, captured] of [[projectPackage, rootPackage], [top, topDependency], [nested, nestedDependency]] as const) {
    await mkdir(path.join(directory, 'dist'), { recursive: true });
    await writeFile(path.join(directory, 'package.json'), captured.packageJson);
    for (const [file, content] of Object.entries(captured.files)) await writeFile(path.join(directory, file), content);
  }
  await symlink(path.relative(scope, projectPackage), path.join(scope, 'root'), 'dir');
  const probe = path.join(rootDir, 'probe.mjs'); await writeFile(probe, 'export { result } from "@example/root";\n');
  expect((await import(pathToFileURL(probe).href)).result).toBe(7);
  const capturedRoot = { ...rootPackage, files: { ...rootPackage.files,
    'node_modules/@example/dep/package.json': nestedDependency.packageJson,
    'node_modules/@example/dep/dist/index.js': nestedDependency.files['dist/index.js'],
    'node_modules/@example/dep/dist/index.d.ts': nestedDependency.files['dist/index.d.ts'] } };
  expect(() => planWorkspacePackages([capturedRoot, topDependency], ['@example/root'])).toThrow(/Nested node_modules/);
});

test('rejects nested package metadata even when it is outside the initially selected paths', () => {
  const input = mutate(fixtures(), 0, (item) => { item.files['dist/unused/package.json'] = '{"type":"commonjs"}'; });
  expect(() => planWorkspacePackages(input, [actor])).toThrow(/Nested package metadata/);
});

test('refuses unscoped builtins and packages as roots or imported dependencies', () => {
  for (const name of ['path', 'fs', 'crypto', 'bun', 'arktype']) {
    const dependency = pkg(name);
    expect(() => planWorkspacePackages([dependency], [name])).toThrow(/Invalid package plan inputs/);
    const rootPackage = pkg('@example/root', { [name]: '0.1.0' }, `import "${name}";\n`);
    expect(() => planWorkspacePackages([rootPackage, dependency], ['@example/root'])).toThrow(/Unsupported bare package import/);
  }
});

test('rejects an unscoped nested node_modules namespace even when no selected path enters it', () => {
  const input = mutate(fixtures(), 0, (item) => { item.files['node_modules/dep/dist/index.js'] = 'export const value = 9;'; });
  expect(() => planWorkspacePackages(input, [actor])).toThrow(/Nested node_modules/);
});
