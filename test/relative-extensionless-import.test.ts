import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { captureSnapshot, verifySnapshot } from '../src/snapshot.ts';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-relative-import-'));
  const projectDir = path.join(root, 'project'), destinationRoot = path.join(root, 'captured');
  await mkdir(path.join(projectDir, 'src/features/semantic'), { recursive: true });
  await mkdir(path.join(projectDir, 'src/lib')); await mkdir(destinationRoot);
  await writeFile(path.join(projectDir, 'package.json'), '{"type":"module","imports":{"#/*":"./src/*"}}\n');
  const config = { compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', types: [],
    paths: { '@/*': ['./src/*'], '#/*': ['./src/*'] } } };
  await writeFile(path.join(projectDir, 'tsconfig.json'), JSON.stringify(config));
  await writeFile(path.join(projectDir, 'src/lib/shared.ts'), 'export const value = 1; export type Item = number;\n');
  await writeFile(path.join(projectDir, 'src/features/effects.ts'), 'export const initialized = true;\n');
  const entry = 'src/features/semantic/main.ts';
  const original = '// café 🌊\nimport { value } from "../../lib/shared";\nexport { value as other } from "@/lib/shared";\ntype T = import("../../lib/shared").Item;\nimport "../effects";\nexport default async (): Promise<T> => value;\n';
  await writeFile(path.join(projectDir, entry), original);
  await writeFile(path.join(projectDir, 'src/sibling.ts'), 'export default async () => "unchanged";\n');
  return { root, projectDir, destinationRoot, config, entry, original };
}

test('lowers a real-shaped relative import closure while retaining the original source', async () => {
  const f = await fixture();
  const options: ts.CompilerOptions = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    baseUrl: f.projectDir, paths: f.config.compilerOptions.paths };
  for (const name of ['../../lib/shared', '@/lib/shared']) {
    const result = ts.resolveModuleName(name, path.join(f.projectDir, f.entry), options, ts.sys).resolvedModule;
    expect(result?.resolvedFileName).toBe(path.join(f.projectDir, 'src/lib/shared.ts'));
  }
  const snapshot = await captureSnapshot(f); await verifySnapshot(snapshot);
  const rewritten = f.original.replaceAll('"../../lib/shared"', '"../../lib/shared.js"')
    .replace('"@/lib/shared"', '"../../lib/shared.js"').replace('"../effects"', '"../effects.js"');
  expect(await readFile(path.join(snapshot.projectDir, f.entry), 'utf8')).toBe(rewritten);
  expect(await readFile(path.join(snapshot.projectDir, '.biomancy/original-source', f.entry), 'utf8')).toBe(f.original);
  expect(snapshot.files.map((file) => file.path)).toEqual(['.biomancy/original-source/src/features/semantic/main.ts',
    'package.json', 'src/features/effects.ts', 'src/features/semantic/main.ts', 'src/lib/shared.ts', 'tsconfig.json']);
  const emitted = ts.transpileModule(rewritten, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
  expect(emitted).toContain('from "../../lib/shared.js"');
  expect(emitted).toContain('import "../effects.js"');
});

test('an unchanged sibling keeps its snapshot identity across an entry import adaptation', async () => {
  const f = await fixture();
  const sibling1 = await captureSnapshot({ ...f, entry: 'src/sibling.ts' });
  const first = await captureSnapshot(f);
  await writeFile(path.join(f.projectDir, f.entry), f.original.replaceAll('"../../lib/shared"', '"../../lib/shared.js"'));
  const second = await captureSnapshot(f);
  const sibling2 = await captureSnapshot({ ...f, entry: 'src/sibling.ts' });
  expect(first.snapshotId).not.toBe(second.snapshotId);
  expect(sibling2.snapshotId).toBe(sibling1.snapshotId);
  expect(sibling2.reused).toBe(true);
  expect(await readFile(path.join(first.projectDir, '.biomancy/original-source', f.entry), 'utf8')).toBe(f.original);
});

test('retains already-supported .js relative imports without rewriting their source', async () => {
  const f = await fixture();
  const original = 'import { value } from "../../lib/shared.js"; export default async () => value;\n';
  await writeFile(path.join(f.projectDir, f.entry), original);
  const snapshot = await captureSnapshot(f);
  expect(await readFile(path.join(snapshot.projectDir, f.entry), 'utf8')).toBe(original);
  expect(snapshot.files.some((file) => file.path.startsWith('.biomancy/original-source/'))).toBe(false);
});

for (const name of ['./foo.mts', './foo.cts', './foo.ts', './asset.css', './asset.svg', './folder/', './.helper',
  './folder/../foo', './folder//foo', '../../../../outside', './foo?raw', './foo#part']) {
  test(`refuses unsupported relative import ${name} before publication`, async () => {
    const f = await fixture();
    await writeFile(path.join(f.projectDir, f.entry), `import value from ${JSON.stringify(name)}; export default value;\n`);
    await writeFile(path.join(f.projectDir, 'src/features/semantic/foo.mts'), 'export default 1;\n');
    await writeFile(path.join(f.projectDir, 'src/features/semantic/foo.mts.ts'), 'export default 2;\n');
    await writeFile(path.join(f.projectDir, 'src/features/semantic/foo.cts'), 'export default 1;\n');
    await writeFile(path.join(f.projectDir, 'src/features/semantic/foo.cts.ts'), 'export default 2;\n');
    await writeFile(path.join(f.projectDir, 'src/features/semantic/asset.css.ts'), 'export default 1;\n');
    await writeFile(path.join(f.projectDir, 'src/features/semantic/asset.svg.ts'), 'export default 1;\n');
    await writeFile(path.join(f.projectDir, 'src/features/semantic/.helper.ts'), 'export default 1;\n');
    await expect(captureSnapshot(f)).rejects.toThrow();
    expect(await readdir(f.destinationRoot)).toEqual([]);
  });
}

test('lowers an unambiguous extensionless directory index while refusing an ambiguous sibling file', async () => {
  const f = await fixture();
  await mkdir(path.join(f.projectDir, 'src/features/semantic/folder'));
  await writeFile(path.join(f.projectDir, 'src/features/semantic/folder/index.ts'), 'export default 1;\n');
  await writeFile(path.join(f.projectDir, f.entry), 'import value from "./folder"; export default value;\n');
  const options: ts.CompilerOptions = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
  expect(ts.resolveModuleName('./folder', path.join(f.projectDir, f.entry), options, ts.sys).resolvedModule?.resolvedFileName)
    .toBe(path.join(f.projectDir, 'src/features/semantic/folder/index.ts'));
  const snapshot = await captureSnapshot(f); await verifySnapshot(snapshot);
  expect(await readFile(path.join(snapshot.projectDir, f.entry), 'utf8')).toContain('"./folder/index.js"');
  await writeFile(path.join(f.projectDir, 'src/features/semantic/folder.ts'), 'export default 2;\n');
  await expect(captureSnapshot(f)).rejects.toThrow(/competing|conflict/i);
});

for (const name of ['../../lib/shared', '@/lib/shared', '#/lib/shared', '../../lib/shared.js', '@/lib/shared.js', '#/lib/shared.js']) {
  test(`refuses a competing runtime file for ${name}`, async () => {
    const f = await fixture();
    await writeFile(path.join(f.projectDir, 'src/lib/shared.js'), 'export const value = 2;\n');
    await writeFile(path.join(f.projectDir, f.entry), `import { value } from ${JSON.stringify(name)}; export default async () => value;\n`);
    await expect(captureSnapshot(f)).rejects.toThrow(/competing|conflict/i);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  });
}

for (const extension of ['.mjs', '.mts', '.tsx', '.jsx', '.json', '.cts', '.cjs']) {
  test(`refuses the competing ${extension} sibling for an extensionless import`, async () => {
    const f = await fixture();
    await writeFile(path.join(f.projectDir, 'src/lib/shared' + extension), 'export default 2;\n');
    await expect(captureSnapshot(f)).rejects.toThrow(/competing|conflict/i);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  });
}

test('refuses a same-name directory that could change runtime resolution', async () => {
  const f = await fixture();
  await mkdir(path.join(f.projectDir, 'src/lib/shared'));
  await writeFile(path.join(f.projectDir, 'src/lib/shared/index.ts'), 'export default 2;\n');
  await expect(captureSnapshot(f)).rejects.toThrow(/competing|conflict/i);
  expect(await readdir(f.destinationRoot)).toEqual([]);
});

test('refuses a competing declaration sibling alongside the selected .ts source', async () => {
  const f = await fixture();
  await writeFile(path.join(f.projectDir, 'src/lib/shared.d.ts'), 'export declare const value: number; export type Item = number;\n');
  await expect(captureSnapshot(f)).rejects.toThrow(/competing|conflict/i);
  expect(await readdir(f.destinationRoot)).toEqual([]);
});

test('refuses a competing file that appears after the selected source was captured', async () => {
  const f = await fixture();
  await expect(captureSnapshot(f, { afterCaptureBeforeVerify: async () => {
    await writeFile(path.join(f.projectDir, 'src/lib/shared.mjs'), 'export const value = 2;\n');
  } })).rejects.toThrow(/competing|conflict/i);
  expect(await readdir(f.destinationRoot)).toEqual([]);
});
