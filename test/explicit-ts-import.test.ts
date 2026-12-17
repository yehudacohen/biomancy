import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { captureSnapshot, verifySnapshot } from '../src/snapshot.ts';
import { buildComponent, SUPPORTED_TSRS_BANNER } from '../src/compiler.ts';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-explicit-ts-'));
  const projectDir = path.join(root, 'project'), destinationRoot = path.join(root, 'captured');
  await mkdir(path.join(projectDir, 'src/features/disclosure'), { recursive: true }); await mkdir(destinationRoot);
  await writeFile(path.join(projectDir, 'package.json'), '{"type":"module"}\n');
  const config = { compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler',
    types: [], allowImportingTsExtensions: true, noEmit: true } };
  await writeFile(path.join(projectDir, 'tsconfig.json'), JSON.stringify(config));
  await writeFile(path.join(projectDir, 'src/idempotency.ts'), 'export const value = 1; export type Item = number;\n');
  const entry = 'src/features/disclosure/main.ts';
  const original = '// café 🌊\nimport { value } from "../../idempotency.ts";\nexport { value as other } from "../../idempotency.ts";\ntype T = import("../../idempotency.ts").Item;\nexport default async (): Promise<T> => value;\n';
  await writeFile(path.join(projectDir, entry), original);
  return { root, projectDir, destinationRoot, config, entry, original };
}

test('lowers explicit .ts imports while retaining original source identity', async () => {
  const f = await fixture();
  const options: ts.CompilerOptions = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true, allowImportingTsExtensions: true };
  expect(ts.resolveModuleName('../../idempotency.ts', path.join(f.projectDir, f.entry), options, ts.sys)
    .resolvedModule?.resolvedFileName).toBe(path.join(f.projectDir, 'src/idempotency.ts'));
  const snapshot = await captureSnapshot(f); await verifySnapshot(snapshot);
  const rewritten = f.original.replaceAll('"../../idempotency.ts"', '"../../idempotency.js"');
  expect(await readFile(path.join(snapshot.projectDir, f.entry), 'utf8')).toBe(rewritten);
  expect(await readFile(path.join(snapshot.projectDir, '.biomancy/original-source', f.entry), 'utf8')).toBe(f.original);
  expect(snapshot.files.map((file) => file.path)).toEqual(['.biomancy/original-source/src/features/disclosure/main.ts',
    'package.json', 'src/features/disclosure/main.ts', 'src/idempotency.ts', 'tsconfig.json']);
  expect(ts.transpileModule(rewritten, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText)
    .toContain('from "../../idempotency.js"');
});

test('removes the input-only option when preparing the emitting compiler configuration', async () => {
  const f = await fixture(), snapshot = await captureSnapshot(f);
  const compilerDir = path.join(f.root, 'compiler'); await mkdir(compilerDir);
  const compilerPath = path.join(compilerDir, 'tsrs-test-double');
  const fake = `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '%s\\n' '${SUPPORTED_TSRS_BANNER}'; exit 0; fi\nif [ "$1" = "-p" ] && [ "$3" = "--listFilesOnly" ]; then /bin/cat "$2" >&2; exit 73; fi\nexit 74\n`;
  await writeFile(compilerPath, fake); await chmod(compilerPath, 0o700); await writeFile(path.join(compilerDir, 'lib.d.ts'), '');
  const error = await buildComponent({ projectDir: snapshot.projectDir, entry: f.entry, compilerPath, workDir: f.root })
    .then(() => undefined, (value) => value as Error);
  expect(error?.message).toContain('tsrs failed (exit 73):');
  const generated = JSON.parse(error!.message.slice(error!.message.indexOf('{')));
  expect(generated.compilerOptions.allowImportingTsExtensions).toBeUndefined();
  expect(generated.compilerOptions.noEmit).toBe(false);
  expect(generated.files).toEqual([path.join(snapshot.projectDir, f.entry)]);
});

test('requires explicit true and a non-emitting input configuration for .ts specifiers', async () => {
  const f = await fixture();
  for (const options of [
    { ...f.config.compilerOptions, allowImportingTsExtensions: false },
    { ...f.config.compilerOptions, allowImportingTsExtensions: undefined },
    { ...f.config.compilerOptions, noEmit: false },
    { ...f.config.compilerOptions, noEmit: undefined },
    { ...f.config.compilerOptions, allowImportingTsExtensions: 'true' },
  ]) {
    await writeFile(path.join(f.projectDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: options }));
    await expect(captureSnapshot(f)).rejects.toThrow(/Unsupported|unsupported|requires/i);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  }
});

for (const name of ['./foo.mts', './foo.cts', './foo.tsx', './foo.d.ts', './.hidden.ts', './dir/../foo.ts',
  '../../../../outside.ts', './foo.ts?raw', './foo.ts#fragment', '@/idempotency.ts']) {
  test(`refuses unsupported explicit import ${name}`, async () => {
    const f = await fixture();
    await writeFile(path.join(f.projectDir, f.entry), `import value from ${JSON.stringify(name)}; export default value;\n`);
    await expect(captureSnapshot(f)).rejects.toThrow();
    expect(await readdir(f.destinationRoot)).toEqual([]);
  });
}

test('keeps explicit .ts selection when a same-name .js sibling is not imported', async () => {
  const f = await fixture();
  await writeFile(path.join(f.projectDir, 'src/idempotency.js'), 'export const value = 2;\n');
  const snapshot = await captureSnapshot(f); await verifySnapshot(snapshot);
  expect(snapshot.files.map((file) => file.path)).toContain('src/idempotency.ts');
  expect(snapshot.files.map((file) => file.path)).not.toContain('src/idempotency.js');
});

test('refuses a competing .js module when the original source also imports it', async () => {
  const f = await fixture();
  await writeFile(path.join(f.projectDir, 'src/idempotency.js'), 'export const value = 2;\n');
  await writeFile(path.join(f.projectDir, f.entry), 'import "../../idempotency.ts"; import "../../idempotency.js";\n');
  await expect(captureSnapshot(f)).rejects.toThrow(/competing|conflict/i);
  expect(await readdir(f.destinationRoot)).toEqual([]);
});


test('preserves existing exact aliases whose names end in .ts without the new option', async () => {
  const f = await fixture();
  const { allowImportingTsExtensions, ...options } = f.config.compilerOptions;
  await writeFile(path.join(f.projectDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
    ...options, paths: { 'named.ts': ['./src/idempotency.ts'] },
  } }));
  const original = 'import { value } from "named.ts"; export default value;\n';
  await writeFile(path.join(f.projectDir, f.entry), original);
  const snapshot = await captureSnapshot(f); await verifySnapshot(snapshot);
  expect(await readFile(path.join(snapshot.projectDir, f.entry), 'utf8'))
    .toBe('import { value } from "../../idempotency.js"; export default value;\n');
  expect(await readFile(path.join(snapshot.projectDir, '.biomancy/original-source', f.entry), 'utf8')).toBe(original);
  expect(snapshot.files.map((file) => file.path)).toContain('src/idempotency.ts');
});
