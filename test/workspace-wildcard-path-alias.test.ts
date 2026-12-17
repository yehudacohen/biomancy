import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { captureSnapshot, verifySnapshot } from '../src/snapshot.ts';
import { buildComponent, SUPPORTED_TSRS_BANNER } from '../src/compiler.ts';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-workspace-pattern-'));
  const projectDir = path.join(root, 'project'), destinationRoot = path.join(root, 'captured');
  await mkdir(path.join(projectDir, 'src/lib'), { recursive: true });
  await mkdir(destinationRoot);
  const pkg = { type: 'module', imports: { '#/*': './src/*', '#components/*': './src/components/*.tsx' } };
  const config = { compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', types: [],
    paths: { '#/*': ['./src/*'], '@/*': ['./src/*'] } } };
  await writeFile(path.join(projectDir, 'package.json'), JSON.stringify(pkg));
  await writeFile(path.join(projectDir, 'tsconfig.json'), JSON.stringify(config));
  await writeFile(path.join(projectDir, 'src/lib/helper.ts'), 'export const helper = 1; export type Item = number;\n');
  const original = '// café 🌊\nimport { helper } from "@/lib/helper";\nexport { helper as other } from "#/lib/helper.js";\ntype T = import("@/lib/helper").Item;\nexport default helper;\n';
  await writeFile(path.join(projectDir, 'src/main.ts'), original);
  return { root, projectDir, destinationRoot, pkg, config, original, entry: 'src/main.ts' };
}

test('captures and rewrites monorepo workspace wildcard aliases to the same supported TypeScript input', async () => {
  const f = await fixture();
  const options: ts.CompilerOptions = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    baseUrl: f.projectDir, paths: f.config.compilerOptions.paths };
  for (const name of ['@/lib/helper', '#/lib/helper.js']) {
    const resolved = ts.resolveModuleName(name, path.join(f.projectDir, f.entry), options, ts.sys).resolvedModule;
    expect(resolved?.resolvedFileName).toBe(path.join(f.projectDir, 'src/lib/helper.ts'));
  }
  const snapshot = await captureSnapshot(f); await verifySnapshot(snapshot);
  const result = await readFile(path.join(snapshot.projectDir, f.entry), 'utf8');
  expect(result).toBe(f.original.replaceAll('"@/lib/helper"', '"./lib/helper.js"').replace('"#/lib/helper.js"', '"./lib/helper.js"'));
  expect(await readFile(path.join(snapshot.projectDir, '.biomancy/original-source/src/main.ts'), 'utf8')).toBe(f.original);
  expect(snapshot.files.map((item) => item.path)).toEqual(['.biomancy/original-source/src/main.ts', 'package.json',
    'src/lib/helper.ts', 'src/main.ts', 'tsconfig.json']);
});

test('rejects unsupported wildcard layouts and fallback targets without publishing', async () => {
  const f = await fixture();
  for (const paths of [
    { '@/*': ['./other/*'] }, { '@/*': ['./src/*', './src/fallback/*'] },
    { '@/*': ['./src/lib/*'] }, { '@/**': ['./src/*'] }, { '@thing/*': ['./src/*'] },
    { '#/*': ['./src/*.ts'] }, { '#/*': ['../src/*'] }, { '#/*': ['./src/*/*'] },
  ]) {
    await writeFile(path.join(f.projectDir, 'tsconfig.json'), JSON.stringify({ ...f.config,
      compilerOptions: { ...f.config.compilerOptions, paths } }));
    await expect(captureSnapshot(f)).rejects.toThrow(/Unsupported|unsupported/i);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  }
});

test('rejects missing or conflicting package mappings for used hash aliases', async () => {
  const f = await fixture();
  for (const imports of [undefined, { '#/*': './elsewhere/*' },
    { '#/*': './src/*', '#/lib/helper.js': './other.ts' },
    { '#/*': './src/*', '#/lib/*': './elsewhere/*' }]) {
    await writeFile(path.join(f.projectDir, 'package.json'), JSON.stringify({ type: 'module', imports }));
    await expect(captureSnapshot(f)).rejects.toThrow(/Unsupported|unsupported/i);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  }
});

test('rejects traversal, unsupported extensions, unmatched hash imports and unavailable target', async () => {
  const f = await fixture();
  for (const name of ['@/../other', '@/lib/helper.ts', '@/lib/helper.tsx', '@/lib/helper.json',
    '@/lib/helper?raw', '#/lib/helper#fragment', '#components/example', '@/lib/missing']) {
    await writeFile(path.join(f.projectDir, 'src/main.ts'), `import value from ${JSON.stringify(name)}; export default value;\n`);
    await expect(captureSnapshot(f)).rejects.toThrow();
    expect(await readdir(f.destinationRoot)).toEqual([]);
  }
});

test('does not resolve a package import without its configured mapping', async () => {
  const f = await fixture();
  await writeFile(path.join(f.projectDir, 'tsconfig.json'), JSON.stringify({ ...f.config,
    compilerOptions: { ...f.config.compilerOptions, paths: { '@/*': ['./src/*'] } } }));
  await writeFile(path.join(f.projectDir, 'src/main.ts'), 'import { helper } from "#/lib/helper"; export default helper;\n');
  await expect(captureSnapshot(f)).rejects.toThrow(/Unsupported|unsupported/i);
  expect(await readdir(f.destinationRoot)).toEqual([]);
});

for (const name of ['@/theme.css', '#/asset.svg', '@/folder/']) {
  test(`refuses unsupported ${name} even when a candidate file exists`, async () => {
    const f = await fixture();
    await writeFile(path.join(f.projectDir, 'src/theme.css.ts'), 'export default 1;\n');
    await writeFile(path.join(f.projectDir, 'src/asset.svg.ts'), 'export default 1;\n');
    await mkdir(path.join(f.projectDir, 'src/folder'));
    await writeFile(path.join(f.projectDir, 'src/folder/.ts'), 'export default 1;\n');
    await writeFile(path.join(f.projectDir, 'src/main.ts'), `import value from ${JSON.stringify(name)}; export default value;\n`);
    await expect(captureSnapshot(f)).rejects.toThrow(/Unsupported|unsupported/i);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  });
}

for (const [name, file] of [['@/foo.mts', 'foo.mts'], ['#/bar.cts', 'bar.cts']] as const) {
  test(`refuses ${name} instead of selecting a different TypeScript file`, async () => {
    const f = await fixture();
    await writeFile(path.join(f.projectDir, 'src', file), 'export default 1;\n');
    await writeFile(path.join(f.projectDir, 'src', file + '.ts'), 'export default 2;\n');
    await writeFile(path.join(f.projectDir, 'src/main.ts'), `import value from ${JSON.stringify(name)}; export default value;\n`);
    const options: ts.CompilerOptions = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
      baseUrl: f.projectDir, paths: f.config.compilerOptions.paths };
    expect(ts.resolveModuleName(name, path.join(f.projectDir, f.entry), options, ts.sys).resolvedModule?.resolvedFileName)
      .toBe(path.join(f.projectDir, 'src', file));
    await expect(captureSnapshot(f)).rejects.toThrow(/Unsupported|unsupported/i);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  });
}

for (const file of ['.ts', '.mts', '.cts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json']) {
  test(`refuses a dot-only recognized extension ${file}`, async () => {
    const f = await fixture();
    await writeFile(path.join(f.projectDir, 'src', file), 'export default 1;\n');
    await writeFile(path.join(f.projectDir, 'src', file + '.ts'), 'export default 2;\n');
    await writeFile(path.join(f.projectDir, 'src/main.ts'), `import value from ${JSON.stringify('@/' + file)}; export default value;\n`);
    const options: ts.CompilerOptions = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
      baseUrl: f.projectDir, paths: f.config.compilerOptions.paths };
    expect(ts.resolveModuleName('@/' + file, path.join(f.projectDir, f.entry), options, ts.sys).resolvedModule?.resolvedFileName)
      .toBe(path.join(f.projectDir, 'src', file));
    await expect(captureSnapshot(f)).rejects.toThrow(/Unsupported|unsupported/i);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  });
}

test('refuses a dot-prefixed wildcard target', async () => {
  const f = await fixture();
  await writeFile(path.join(f.projectDir, 'src/.helper.ts'), 'export const value = 1;\n');
  await writeFile(path.join(f.projectDir, 'src/main.ts'), 'import { value } from "@/.helper"; export default value;\n');
  await expect(captureSnapshot(f)).rejects.toThrow(/Unsupported|unsupported/i);
  expect(await readdir(f.destinationRoot)).toEqual([]);
});

test('rewrites a dot-prefixed exact-alias target as a relative import', async () => {
  const f = await fixture();
  await writeFile(path.join(f.projectDir, 'src/.helper.ts'), 'export const value = 1;\n');
  await writeFile(path.join(f.projectDir, 'src/main.ts'), 'import { value } from "example"; export default value;\n');
  await writeFile(path.join(f.projectDir, 'tsconfig.json'), JSON.stringify({ ...f.config,
    compilerOptions: { ...f.config.compilerOptions, paths: { example: ['./src/.helper.ts'] } } }));
  const snapshot = await captureSnapshot(f); await verifySnapshot(snapshot);
  expect(await readFile(path.join(snapshot.projectDir, f.entry), 'utf8')).toContain('from "./.helper.js"');
});

test('the build drops the wildcard map after snapshot lowering', async () => {
  const f = await fixture(), snapshot = await captureSnapshot(f);
  const compilerDir = path.join(f.root, 'compiler'); await mkdir(compilerDir);
  const compilerPath = path.join(compilerDir, 'tsrs-test-double');
  const fake = `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '%s\\n' '${SUPPORTED_TSRS_BANNER}'; exit 0; fi\nif [ "$1" = "-p" ] && [ "$3" = "--listFilesOnly" ]; then /bin/cat "$2" >&2; exit 73; fi\nexit 74\n`;
  await writeFile(compilerPath, fake); await chmod(compilerPath, 0o700); await writeFile(path.join(compilerDir, 'lib.d.ts'), '');
  const error = await buildComponent({ projectDir: snapshot.projectDir, entry: f.entry, compilerPath, workDir: f.root })
    .then(() => undefined, (value) => value as Error);
  expect(error?.message).toContain('tsrs failed (exit 73):');
  const generated = JSON.parse(error!.message.slice(error!.message.indexOf('{')));
  expect(generated.compilerOptions.paths).toBeUndefined();
  expect(generated.compilerOptions.noEmit).toBe(false);
  expect(generated.files).toEqual([path.join(snapshot.projectDir, f.entry)]);
});
