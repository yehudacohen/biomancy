import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureSnapshot, verifySnapshot } from '../src/snapshot.ts';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-workspace-metadata-'));
  const projectDir = path.join(root, 'project');
  const destinationRoot = path.join(root, 'snapshots');
  await mkdir(path.join(projectDir, 'src'), { recursive: true });
  await mkdir(destinationRoot);
  const pkg = {
    name: 'synthetic', private: true, type: 'module',
    applik8s: { entrypoint: 'src/main.ts', compositionName: 'example', instance: 'example', outDir: 'dist' },
    imports: { '#/*': './src/*', '#helper': './src/helper.js' },
    overrides: { example: 'workspace:*' }, packageManager: 'bun@1.2.0',
    patchedDependencies: { 'example@1.0.0': 'patches/example.patch' },
    pnpm: { onlyBuiltDependencies: ['example'] }, workspaces: ['packages/*', 'apps/*'],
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

async function cleanOwned(root: string) {
  async function writable(dir: string): Promise<void> {
    await chmod(dir, 0o700);
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.isDirectory()) await writable(path.join(dir, item.name));
    }
  }
  await writable(root);
  await rm(root, { recursive: true });
}

test('retains the selected root metadata bytes and binds them to snapshot identity', async () => {
  const f = await fixture();
  try {
    const raw = await readFile(path.join(f.projectDir, 'package.json'));
    const captured = await captureSnapshot(f);
    expect(await readFile(path.join(captured.projectDir, 'package.json'))).toEqual(raw);
    expect(captured.files.map((item) => item.path)).toEqual(['package.json', 'src/helper.ts', 'src/main.ts', 'tsconfig.json']);
    expect(existsSync(path.join(f.projectDir, 'should-not-run'))).toBe(false);
    expect(existsSync(path.join(captured.projectDir, 'node_modules'))).toBe(false);
    await verifySnapshot(captured);
    await writeFile(path.join(f.projectDir, 'package.json'), JSON.stringify({ ...f.pkg, packageManager: 'bun@1.3.0' }));
    const changed = await captureSnapshot(f);
    expect(changed.snapshotId).not.toBe(captured.snapshotId);
    expect(await readFile(path.join(captured.projectDir, 'package.json'))).toEqual(raw);
  } finally { await cleanOwned(f.root); }
});

test('present metadata does not authorize package-map or bare dependency imports', async () => {
  const f = await fixture();
  try {
    for (const specifier of ['#helper', '#/helper', 'example']) {
      await writeFile(path.join(f.projectDir, 'src/main.ts'), `import { value } from "${specifier}"; export default value;\n`);
      await expect(captureSnapshot(f)).rejects.toThrow(/Unsupported import path|external or non-JavaScript import/i);
      expect(await readdir(f.destinationRoot)).toEqual([]);
    }
  } finally { await cleanOwned(f.root); }
});

test('refuses unsupported metadata shapes and unknown fields', async () => {
  const f = await fixture();
  try {
    const bad: Array<[string, unknown]> = [
      ['applik8s', { instance: false }], ['imports', { '#helper': { default: './src/helper.js' } }],
      ['overrides', { example: ['1.0.0'] }], ['patchedDependencies', []],
      ['packageManager', 1], ['packageManager', ''], ['workspaces', { packages: ['apps/*'] }],
      ['workspaces', ['']], ['pnpm', { onlyBuiltDependencies: [1] }], ['pnpm', { overrides: {} }],
      ['unexpected', 'value'],
    ];
    for (const [key, value] of bad) {
      await writeFile(path.join(f.projectDir, 'package.json'), JSON.stringify({ ...f.pkg, [key]: value }));
      await expect(captureSnapshot(f)).rejects.toThrow(/Unsupported package/i);
      expect(await readdir(f.destinationRoot)).toEqual([]);
    }
  } finally { await cleanOwned(f.root); }
});
