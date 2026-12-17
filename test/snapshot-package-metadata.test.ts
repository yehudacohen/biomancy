import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureSnapshot } from '../src/snapshot.ts';

async function fixture() {
  // This test owns its temporary directory; leave it for the caller to retire.
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-package-metadata-'));
  const projectDir = path.join(root, 'project');
  const destinationRoot = path.join(root, 'snapshots');
  await mkdir(path.join(projectDir, 'src'), { recursive: true });
  await mkdir(destinationRoot);
  const pkg = {
    name: 'example', version: '0.1.0', private: true, type: 'module',
    files: ['dist'], sideEffects: false, exports: { '.': { import: './dist/index.js' } },
    scripts: { postinstall: 'touch should-not-run' }, dependencies: { example: 'workspace:*' },
  };
  await writeFile(path.join(projectDir, 'package.json'), JSON.stringify(pkg));
  await writeFile(path.join(projectDir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', types: [] },
  }));
  await writeFile(path.join(projectDir, 'src/main.ts'), 'import { value } from "./helper.js"; export default value;\n');
  await writeFile(path.join(projectDir, 'src/helper.ts'), 'export const value = 1;\n');
  return { root, projectDir, destinationRoot, entry: 'src/main.ts', pkg };
}

test('captures ordinary package metadata without resolving or running its dependencies', async () => {
  const f = await fixture();
  const installed = path.join(f.projectDir, 'node_modules/example');
  await mkdir(installed, { recursive: true });
  await writeFile(path.join(installed, 'index.js'), 'throw new Error("must not load");\n');
  const original = await readFile(path.join(f.projectDir, 'package.json'));
  const before = await captureSnapshot(f);
  expect(before.files.map((item) => item.path)).toEqual(['package.json', 'src/helper.ts', 'src/main.ts', 'tsconfig.json']);
  expect(await readFile(path.join(before.projectDir, 'package.json'))).toEqual(original);
  expect(existsSync(path.join(before.projectDir, 'node_modules'))).toBe(false);
  expect(existsSync(path.join(f.projectDir, 'should-not-run'))).toBe(false);
  const pkg = { ...f.pkg, dependencies: { example: 'workspace:^' } };
  await writeFile(path.join(f.projectDir, 'package.json'), JSON.stringify(pkg));
  const after = await captureSnapshot(f);
  expect(after.snapshotId).not.toBe(before.snapshotId);
});

test('does not admit package imports or malformed package declarations', async () => {
  const f = await fixture();
  await writeFile(path.join(f.projectDir, 'src/main.ts'), 'import { value } from "example"; export default value;\n');
  await expect(captureSnapshot(f)).rejects.toThrow(/external or non-JavaScript import/i);
  expect(await readdir(f.destinationRoot)).toEqual([]);
  await writeFile(path.join(f.projectDir, 'src/main.ts'), 'export default 1;\n');
  for (const [key, value] of [['dependencies', []], ['scripts', []], ['sideEffects', 'false']] as const) {
    await writeFile(path.join(f.projectDir, 'package.json'), JSON.stringify({ ...f.pkg, [key]: value }));
    await expect(captureSnapshot(f)).rejects.toThrow(/Unsupported package/i);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  }
});
