import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { captureSnapshot } from '../src/snapshot.ts';
import { declarationDigest, validateClosure } from '../src/compiler.ts';
import { sourceCurrentness } from '../src/source-current.ts';

const encoded = (s: string) => Buffer.from(s).toString('base64');
const jsFiles = (imported: string) => ({
  'src/entry.js': encoded(`import { value } from ${JSON.stringify(imported)}; export default value;`),
  'src/%61.js': encoded('export const value = 1;'),
  'src/helper.js': encoded('export const value = 2;'),
});
const declarations = (imported: string) => ({
  'src/entry.d.ts': encoded(`export type { Value } from ${JSON.stringify(imported)};`),
  'src/%61.d.ts': encoded('export type Value = number;'),
  'src/helper.d.ts': encoded('export type Value = string;'),
});

async function fixture(workspace = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-import-url-'));
  const projectDir = path.join(root, 'project'), destinationRoot = path.join(root, 'snapshots');
  const source = workspace ? 'packages/kernel/src' : 'src';
  await mkdir(path.join(projectDir, source), { recursive: true });
  await mkdir(destinationRoot);
  await writeFile(path.join(projectDir, 'package.json'), '{"type":"module"}');
  await writeFile(path.join(projectDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
    module: 'ESNext', moduleResolution: 'Bundler', types: [],
  } }));
  if (workspace) await writeFile(path.join(projectDir, 'packages/kernel/package.json'), '{"type":"module"}');
  await writeFile(path.join(projectDir, source, '%61.ts'), 'export const value = 1;');
  await writeFile(path.join(projectDir, source, 'helper.ts'), 'export const value = 2;');
  const entry = `${source}/entry.ts`;
  await writeFile(path.join(projectDir, entry), 'import { value } from "./helper.js"; export default value;');
  return { root, projectDir, destinationRoot, entry, allowWorkspaceSource: workspace };
}
async function clean(root: string) {
  async function writable(directory: string): Promise<void> {
    await chmod(directory, 0o700);
    for (const child of await readdir(directory, { withFileTypes: true })) {
      if (child.isDirectory()) await writable(path.join(directory, child.name));
    }
  }
  await writable(root);
  await rm(root, { recursive: true, force: true });
}

test('file URL decoding can differ from the lexical import path', () => {
  const entry = pathToFileURL(path.join(tmpdir(), 'artifact', 'src', 'entry.js'));
  expect(fileURLToPath(new URL('./%61.js', entry)))
    .toBe(path.join(tmpdir(), 'artifact', 'src', 'a.js'));
  expect(Object.hasOwn(jsFiles('./%61.js'), 'src/a.js')).toBe(false);
  expect(fileURLToPath(new URL('./%2e%2e/%2e%2e/outside.js', entry)))
    .toBe(path.join(tmpdir(), 'outside.js'));
});

for (const workspace of [false, true]) {
  test(`snapshot rejects percent signs in module specifiers (${workspace ? 'workspace' : 'root'})`, async () => {
    const f = await fixture(workspace);
    try {
      for (const source of [
        'import { value } from "./%61.js"; export default value;',
        'export { value } from "./%61.js";',
        'type T = import("./%61.js").Value; export type { T };',
        'import "./%2e%2e/%2e%2e/outside.js";',
        'import "./%2Fhidden.js";',
        'import "./%25.js";',
        'import "./\\x2561.js";',
      ]) {
        await writeFile(path.join(f.projectDir, f.entry), source);
        await expect(captureSnapshot(f)).rejects.toThrow('Unsupported import path');
        expect(await readdir(f.destinationRoot)).toEqual([]);
      }
    } finally { await clean(f.root); }
  });
}

test('the actual currentness guard refuses an encoded import before its caller can proceed', async () => {
  const f = await fixture(true);
  try {
    const snapshot = await captureSnapshot(f);
    const entries = { kernel: f.entry };
    const check = sourceCurrentness({ ...f, entries, captured: new Map([['kernel', snapshot]]) });
    let effects = 0;
    await check(); effects++;
    await writeFile(path.join(f.projectDir, f.entry), 'import "./%61.js"; export default 1;');
    await expect((async () => { await check(); effects++; })()).rejects.toThrow('Unsupported import path');
    expect(effects).toBe(1);
  } finally { await clean(f.root); }
});

test('compiler checks reject encoded emitted imports and declarations but accept ordinary paths', () => {
  for (const specifier of ['./%61.js', './%2e%2e/outside.js', './%2Fhidden.js', './%25.js', './invalid%.js']) {
    expect(() => validateClosure(jsFiles(specifier))).toThrow('Percent signs in import specifiers');
    expect(() => declarationDigest('src/entry.js', declarations(specifier))).toThrow('Percent signs in import specifiers');
  }
  for (const javascript of [
    'import "./\\x2561.js";',
    'export { value } from "./%61.js";',
    'export * from "./%61.js";',
  ]) {
    expect(() => validateClosure({ 'src/entry.js': encoded(javascript) })).toThrow('Percent signs in import specifiers');
  }
  for (const declaration of [
    'import type { Value } from "./%61.js"; export type { Value };',
    'export type { Value } from "./\\x2561.js";',
    'export type T = import("./%61.js").Value;',
  ]) {
    expect(() => declarationDigest('src/entry.js', { 'src/entry.d.ts': encoded(declaration) }))
      .toThrow('Percent signs in import specifiers');
  }
  expect(() => validateClosure(jsFiles('./helper.js'))).not.toThrow();
  expect(declarationDigest('src/entry.js', declarations('./helper.js'))).toMatch(/^sha256:/);
  expect(() => validateClosure({ 'src/entry.js': encoded('export default "%";') })).not.toThrow();
});

test('reachable module declarations are refused instead of silently omitting augmentation edges', () => {
  const augmentation = 'export {}; declare module "./%61.js" { export interface Value { n: number } }';
  for (const declaration of [augmentation, 'export {}; declare module "./helper.js" {}',
    'declare module "some-package" {}', 'export declare namespace Model { type T = number }',
    'export {}; declare global { interface Object { synthetic: number } }']) {
    expect(() => declarationDigest('src/entry.js', { 'src/entry.d.ts': encoded(declaration) }))
      .toThrow('Module declarations are unsupported');
  }
  expect(() => declarationDigest('src/entry.js', {
    'src/entry.d.ts': encoded('export type { Value } from "./helper.js";'),
    'src/helper.d.ts': encoded('export declare namespace Model { type T = number }'),
  })).toThrow('Module declarations are unsupported');
  const ordinary = { 'src/entry.d.ts': encoded('export type { Value } from "./helper.js";'),
    'src/helper.d.ts': encoded('export interface Value { n: number }') };
  const changed = { ...ordinary, 'src/helper.d.ts': encoded('export interface Value { n: string }') };
  expect(declarationDigest('src/entry.js', changed)).not.toBe(declarationDigest('src/entry.js', ordinary));
});
