import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureSnapshot } from '../src/snapshot.ts';

async function disposeOwned(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const item of await readdir(dir, { withFileTypes: true })) {
    if (item.isDirectory()) await disposeOwned(path.join(dir, item.name));
  }
  await rm(dir, { recursive: true, force: true });
}

test('checks an existing competitor before reading the selected dependency', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-relative-race-'));
  const projectDir = path.join(root, 'project'), destinationRoot = path.join(root, 'captured');
  try {
    await mkdir(path.join(projectDir, 'src'), { recursive: true }); await mkdir(destinationRoot);
    await writeFile(path.join(projectDir, 'package.json'), '{"type":"module"}\n');
    await writeFile(path.join(projectDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
      target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', types: [] } }));
    await writeFile(path.join(projectDir, 'src/main.ts'), 'import { x } from "./helper"; export { x };\n');
    const selected = path.join(projectDir, 'src/helper.ts'), competitor = path.join(projectDir, 'src/helper.mjs');
    await writeFile(selected, 'export const x = 1;\n'); await writeFile(competitor, 'export const x = 2;\n');
    const identity = await stat(selected), handle = await open(selected, 'r');
    const prototype = Object.getPrototypeOf(handle) as { readFile: (...args: any[]) => Promise<any> };
    const original = prototype.readFile; await handle.close();
    let removed = false;
    prototype.readFile = async function (this: any, ...args: any[]) {
      const current = await this.stat(), result = await original.apply(this, args);
      if (!removed && current.dev === identity.dev && current.ino === identity.ino) {
        await unlink(competitor); removed = true;
      }
      return result;
    };
    try {
      await expect(captureSnapshot({ projectDir, destinationRoot, entry: 'src/main.ts' }))
        .rejects.toThrow(/competing|conflict/i);
    } finally { prototype.readFile = original; }
    expect(removed).toBe(false);
    expect(await readFile(competitor, 'utf8')).toContain('x = 2');
    expect(await readdir(destinationRoot)).toEqual([]);
  } finally { await disposeOwned(root); }
});
