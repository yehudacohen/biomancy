import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { assertBuildInputsCurrent, assertLifecycleCurrent, captureBuildInputs, captureLifecycleInputs, componentBuildMemo } from '../src/stack.ts';

test('component memo hashes captured source despite unrelated ancestor ignore rules', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-memo-'));
  try {
    await mkdir(path.join(root, '.git'));
    const snapshots = ['catalog', 'inventory'].map((name) => path.join(root, 'actor', name));
    for (const [index, snapshot] of snapshots.entries()) {
      await mkdir(path.join(snapshot, 'src'), { recursive: true });
      const entry = index === 0 ? "import { value } from './helper.js';\nexport { value };\n" : 'export const value = 1;\n';
      await writeFile(path.join(snapshot, 'src', 'entry.ts'), entry);
      if (index === 0) await writeFile(path.join(snapshot, 'src', 'helper.ts'), 'export const value = 0;\n');
      await writeFile(path.join(snapshot, 'package.json'), '{"type":"module"}\n');
      await writeFile(path.join(snapshot, 'tsconfig.json'), '{}\n');
      await writeFile(path.join(snapshot, 'bun.lock'), 'synthetic lockfile\n');
    }
    const hash = (cwd: string) => Effect.runPromise(hashDirectory({ cwd, memo: componentBuildMemo() }).pipe(Effect.provide(PlatformServices)));
    const { exclude: _unused, ...ambientMemo } = componentBuildMemo();
    const ambientHash = (cwd: string) => Effect.runPromise(hashDirectory({ cwd, memo: ambientMemo }).pipe(Effect.provide(PlatformServices)));
    const initial = await Promise.all(snapshots.map(hash));
    const ambientInitial = await Promise.all(snapshots.map(ambientHash));
    await writeFile(path.join(root, '.gitignore'), '*.ts\n');
    expect(await Promise.all(snapshots.map(hash))).toEqual(initial);
    const ambientIgnored = await Promise.all(snapshots.map(ambientHash));
    expect(ambientIgnored[0]).not.toBe(ambientInitial[0]);
    expect(ambientIgnored[1]).not.toBe(ambientInitial[1]);
    await writeFile(path.join(snapshots[0], 'src', 'helper.ts'), 'export const value = 42;\n');
    const changed = await Promise.all(snapshots.map(hash));
    expect(changed[0]).not.toBe(initial[0]);
    expect(changed[1]).toBe(initial[1]);
    let previous = changed[1];
    for (const name of ['package.json', 'tsconfig.json', 'bun.lock']) {
      await writeFile(path.join(snapshots[1], name), `changed ${name}\n`);
      const next = await hash(snapshots[1]);
      expect(next).not.toBe(previous);
      previous = next;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('lifecycle currentness does not add unrelated build inputs', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-memo-identity-'));
  try {
    const driver = path.join(root, 'driver'), ts = path.join(root, 'typescript.js'), acorn = path.join(root, 'acorn/dist/acorn.js');
    await mkdir(path.join(driver, 'runtime'), { recursive: true });
    await mkdir(path.dirname(acorn), { recursive: true });
    for (const name of ['stack.ts', 'snapshot.ts', 'compiler.ts', 'compile-cli.ts', 'source-current.ts', 'runtime/host.ts', 'runtime/member-slot.js',
      'cli.ts', 'program.ts', 'direct-adapter.ts', 'local-target.ts', 'parser-resolution.ts', 'runtime-launch.ts',
      'custody-parent.ts', 'custody-client.ts', 'selection-binding.ts']) {
      await writeFile(path.join(driver, name), `// ${name}\n`);
    }
    await writeFile(ts, '// parser\n');
    await writeFile(acorn, '// acorn\n');
    await writeFile(path.join(root, 'acorn/package.json'), '{"version":"8.18.0"}\n');
    const build = await captureBuildInputs(driver, ts, acorn);
    const lifecycle = await captureLifecycleInputs(driver);
    await writeFile(path.join(driver, 'custody-client.ts'), '// changed registration code\n');
    expect(await captureBuildInputs(driver, ts, acorn)).toEqual(build);
    await expect(assertLifecycleCurrent(lifecycle, driver)).rejects.toThrow('Lifecycle implementation changed');
    await writeFile(path.join(driver, 'custody-client.ts'), '// custody-client.ts\n');
    await writeFile(path.join(driver, 'runtime-launch.ts'), '// changed runtime launch code\n');
    expect(await captureBuildInputs(driver, ts, acorn)).toEqual(build);
    await expect(assertLifecycleCurrent(lifecycle, driver)).rejects.toThrow('Lifecycle implementation changed');
    await writeFile(path.join(driver, 'runtime-launch.ts'), '// runtime-launch.ts\n');
    await writeFile(path.join(driver, 'source-current.ts'), '// changed lifecycle code\n');
    expect(await captureBuildInputs(driver, ts, acorn)).toEqual(build);
    await expect(assertLifecycleCurrent(lifecycle, driver)).rejects.toThrow('Lifecycle implementation changed');
    await writeFile(path.join(driver, 'source-current.ts'), '// source-current.ts\n');
    await writeFile(path.join(driver, 'stack.ts'), '// changed checked state implementation\n');
    expect(await captureBuildInputs(driver, ts, acorn)).not.toEqual(build);
    await expect(assertBuildInputsCurrent(build, driver, ts, acorn)).rejects.toThrow('Build driver or parser changed');
    await writeFile(path.join(driver, 'stack.ts'), '// stack.ts\n');
    await writeFile(path.join(driver, 'compiler.ts'), '// changed compiler code\n');
    expect(await captureBuildInputs(driver, ts, acorn)).not.toEqual(build);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
