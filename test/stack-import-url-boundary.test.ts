import { expect, test } from 'bun:test';
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { captureBuildInputs, assertBuildInputsCurrent, captureStackSources, componentBuildInputIdentity } from '../src/stack.ts';

test('stack capture, source currentness and the existing build identity consume the changed drivers', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-url-stack-'));
  const project = path.join(root, 'project'), snapshots = path.join(root, 'snapshots');
  const before = path.join(root, 'before'), after = path.join(root, 'after');
  try {
    for (const dir of [path.join(project, 'packages/kernel/src'), snapshots, path.join(before, 'runtime'), path.join(after, 'runtime')]) {
      await mkdir(dir, { recursive: true });
    }
    await writeFile(path.join(project, 'package.json'), '{"type":"module"}');
    await writeFile(path.join(project, 'packages/kernel/package.json'), '{"type":"module"}');
    await writeFile(path.join(project, 'tsconfig.json'), '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","types":[]}}');
    const entry = 'packages/kernel/src/entry.ts';
    await writeFile(path.join(project, entry), 'import { value } from "./helper.js"; export default value;');
    await writeFile(path.join(project, 'packages/kernel/src/helper.ts'), 'export const value = 1;');
    await writeFile(path.join(project, 'packages/kernel/src/%61.ts'), 'export const value = 9;');
    const accepted = await captureStackSources(project, snapshots, { kernel: entry }, true);
    const captured = accepted.captured.get('kernel')!;
    expect(captured.snapshotId).toMatch(/^sha256:[a-f0-9]{64}$/);
    await accepted.checkSource();
    for (const name of ['stack.ts', 'compile-cli.ts', 'runtime/host.ts', 'runtime/member-slot.js']) {
      await copyFile(path.resolve(import.meta.dir, '../src', name), path.join(before, name));
      await copyFile(path.resolve(import.meta.dir, '../src', name), path.join(after, name));
    }
    for (const name of ['snapshot.ts', 'compiler.ts']) {
      await copyFile(path.resolve(import.meta.dir, '../src', name), path.join(before, name));
      await copyFile(path.resolve(import.meta.dir, '../src', name), path.join(after, name));
    }
    const parser = path.resolve(import.meta.dir, '../node_modules/typescript/lib/typescript.js');
    const acorn = path.resolve(import.meta.dir, '../node_modules/acorn/dist/acorn.js');
    const oldInputs = await captureBuildInputs(before, parser, acorn);
    await appendFile(path.join(after, 'snapshot.ts'), '\n// synthetic snapshot driver change\n');
    await appendFile(path.join(after, 'compiler.ts'), '\n// synthetic compiler driver change\n');
    const newInputs = await captureBuildInputs(after, parser, acorn);
    expect(newInputs.driver['snapshot.ts']).not.toBe(oldInputs.driver['snapshot.ts']);
    expect(newInputs.driver['compiler.ts']).not.toBe(oldInputs.driver['compiler.ts']);
    expect(componentBuildInputIdentity(newInputs, captured.snapshotId, entry))
      .not.toBe(componentBuildInputIdentity(oldInputs, captured.snapshotId, entry));
    await assertBuildInputsCurrent(oldInputs, before, parser, acorn);
    await copyFile(path.join(after, 'snapshot.ts'), path.join(before, 'snapshot.ts'));
    await expect(assertBuildInputsCurrent(oldInputs, before, parser, acorn)).rejects.toThrow('Build driver or parser changed');
    await writeFile(path.join(project, entry), 'import "./%61.js"; export default 1;');
    await expect(accepted.checkSource()).rejects.toThrow('Unsupported import path');
    await expect(captureStackSources(project, snapshots, { kernel: entry }, true)).rejects.toThrow('Unsupported import path');
  } finally {
    async function writable(directory: string): Promise<void> {
      await chmod(directory, 0o700);
      for (const child of await readdir(directory, { withFileTypes: true })) {
        if (child.isDirectory()) await writable(path.join(directory, child.name));
      }
    }
    await writable(root);
    await rm(root, { recursive: true, force: true });
  }
});
