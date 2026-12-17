import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureSnapshot } from '../src/snapshot.ts';
import { buildComponent, SUPPORTED_TSRS_BANNER } from '../src/compiler.ts';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-config-compat-'));
  const projectDir = path.join(root, 'project');
  const destinationRoot = path.join(root, 'snapshots');
  const compilerDir = path.join(root, 'compiler');
  await mkdir(path.join(projectDir, 'src'), { recursive: true });
  await mkdir(destinationRoot); await mkdir(compilerDir);
  await writeFile(path.join(projectDir, 'package.json'), '{"type":"module"}\n');
  await writeFile(path.join(projectDir, 'src/main.ts'), 'export default 1;\n');
  const config = { compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler',
    lib: ['ES2022', 'DOM'], strict: true, noEmit: true, noUnusedLocals: true, noUnusedParameters: true,
    verbatimModuleSyntax: true, noFallthroughCasesInSwitch: true, noUncheckedSideEffectImports: true,
    skipLibCheck: true, types: [] }, include: ['src/**/*.ts', 'test/**/*.ts'] };
  const configFile = path.join(projectDir, 'tsconfig.json');
  await writeFile(configFile, JSON.stringify(config));
  // This fake exits at the first input-list request after exposing the generated
  // configuration. It never compiles source or writes a component artifact.
  const compilerPath = path.join(compilerDir, 'tsrs-test-double');
  const fake = `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '%s\\n' '${SUPPORTED_TSRS_BANNER}'; exit 0; fi\nif [ "$1" = "-p" ] && [ "$3" = "--listFilesOnly" ]; then /bin/cat "$2" >&2; exit 73; fi\nexit 74\n`;
  await writeFile(compilerPath, fake); await chmod(compilerPath, 0o700);
  await writeFile(path.join(compilerDir, 'lib.d.ts'), '');
  return { root, projectDir, destinationRoot, compilerPath, config, configFile, entry: 'src/main.ts' };
}

test('captures supported monorepo workspace settings with explicit empty or omitted ambient types', async () => {
  const f = await fixture();
  const result = await captureSnapshot(f);
  expect(await readFile(path.join(result.projectDir, 'tsconfig.json'), 'utf8')).toBe(JSON.stringify(f.config));
  const same = await captureSnapshot(f);
  expect(same.snapshotId).toBe(result.snapshotId);
  const missingTypes = { ...f.config, compilerOptions: { ...f.config.compilerOptions } };
  delete (missingTypes.compilerOptions as { types?: string[] }).types;
  await writeFile(f.configFile, JSON.stringify(missingTypes));
  const withoutTypes = await captureSnapshot(f);
  expect(withoutTypes.snapshotId).not.toBe(result.snapshotId);
});

test('preserves typecheck options while forcing emission into its owned temporary output', async () => {
  const f = await fixture();
  const error = await buildComponent({ projectDir: f.projectDir, entry: f.entry,
    compilerPath: f.compilerPath, workDir: f.root }).then(() => undefined, (value) => value as Error);
  expect(error?.message).toContain('tsrs failed (exit 73):');
  const generated = JSON.parse(error!.message.slice(error!.message.indexOf('{')));
  expect(generated.compilerOptions.moduleResolution).toBe('bundler');
  expect(generated.compilerOptions.noUnusedLocals).toBe(true);
  expect(generated.compilerOptions.noUnusedParameters).toBe(true);
  expect(generated.compilerOptions.verbatimModuleSyntax).toBe(true);
  expect(generated.compilerOptions.noFallthroughCasesInSwitch).toBe(true);
  expect(generated.compilerOptions.noUncheckedSideEffectImports).toBe(true);
  expect(generated.compilerOptions.types).toEqual([]);
  expect(generated.compilerOptions.noEmit).toBe(false);
  expect(generated.compilerOptions.noEmitOnError).toBe(true);
  expect(generated.compilerOptions.rootDir).toBe(await realpath(f.projectDir));
  expect(path.relative(await realpath(f.root), generated.compilerOptions.outDir).startsWith('..')).toBe(false);
});

test('preserves explicit false diagnostic flags in the snapshot and generated configuration', async () => {
  const f = await fixture();
  const options = { ...f.config.compilerOptions, noFallthroughCasesInSwitch: false, noUncheckedSideEffectImports: false };
  await writeFile(f.configFile, JSON.stringify({ ...f.config, compilerOptions: options }));
  const snapshot = await captureSnapshot(f);
  const captured = JSON.parse(await readFile(path.join(snapshot.projectDir, 'tsconfig.json'), 'utf8'));
  expect(captured.compilerOptions.noFallthroughCasesInSwitch).toBe(false);
  expect(captured.compilerOptions.noUncheckedSideEffectImports).toBe(false);
  const error = await buildComponent({ projectDir: f.projectDir, entry: f.entry,
    compilerPath: f.compilerPath, workDir: f.root }).then(() => undefined, (value) => value as Error);
  expect(error?.message).toContain('tsrs failed (exit 73):');
  const generated = JSON.parse(error!.message.slice(error!.message.indexOf('{')));
  expect(generated.compilerOptions.noFallthroughCasesInSwitch).toBe(false);
  expect(generated.compilerOptions.noUncheckedSideEffectImports).toBe(false);
});

test('refuses malformed flags and output-directed configuration', async () => {
  const f = await fixture();
  for (const [key, value] of [['noEmit', 'false'], ['noUnusedLocals', 'true'],
    ['noUnusedParameters', 1], ['verbatimModuleSyntax', null],
    ['noFallthroughCasesInSwitch', 'true'], ['noUncheckedSideEffectImports', null], ['mapRoot', './outside']] as const) {
    await writeFile(f.configFile, JSON.stringify({ ...f.config, compilerOptions: { ...f.config.compilerOptions, [key]: value } }));
    await expect(captureSnapshot(f)).rejects.toThrow(/Unsupported compiler option|Invalid TypeScript config/i);
    await expect(buildComponent({ projectDir: f.projectDir, entry: f.entry,
      compilerPath: f.compilerPath, workDir: f.root })).rejects.toThrow(/Unsupported compiler option|Invalid TypeScript config|mapRoot/i);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  }
});
