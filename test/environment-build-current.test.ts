import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertBuildInputsCurrent, assertLifecycleCurrent, assertRuntimeCurrent, captureBuildInputs, captureLifecycleInputs } from '../src/stack.ts';

const ownedRoots = new Set<string>();
afterEach(async () => { for (const root of ownedRoots) await rm(root, { recursive: true, force: true }); ownedRoots.clear(); });

test('changed Build drivers, parsers, lifecycle files, and runtime cannot pass currentness', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-build-current-')));
  ownedRoots.add(root);
  const driver = path.join(root, 'driver'), ts = path.join(root, 'typescript.js'), acorn = path.join(root, 'acorn/dist/acorn.js');
  await mkdir(path.join(driver, 'runtime'), { recursive: true });
  await mkdir(path.dirname(acorn), { recursive: true });
  for (const name of ['stack.ts', 'snapshot.ts', 'compiler.ts', 'compile-cli.ts', 'source-current.ts', 'runtime/host.ts', 'runtime/member-slot.js',
    'cli.ts', 'program.ts', 'direct-adapter.ts', 'local-target.ts', 'parser-resolution.ts', 'runtime-launch.ts',
    'custody-parent.ts', 'custody-client.ts', 'selection-binding.ts']) await writeFile(path.join(driver, name), `// ${name}\n`);
  await writeFile(ts, '// parser\n');
  await writeFile(acorn, '// acorn\n');
  await writeFile(path.join(root, 'acorn/package.json'), '{"version":"8.18.0"}\n');
  const build = await captureBuildInputs(driver, ts, acorn);
  const lifecycle = await captureLifecycleInputs(driver);
  await assertBuildInputsCurrent(build, driver, ts, acorn);
  await assertLifecycleCurrent(lifecycle, driver);
  let effects = 0;
  for (const [file, original] of [[path.join(driver, 'runtime/host.ts'), '// runtime/host.ts\n'],
    [path.join(driver, 'runtime/member-slot.js'), '// runtime/member-slot.js\n'],
    [path.join(driver, 'stack.ts'), '// stack.ts\n'], [path.join(driver, 'compiler.ts'), '// compiler.ts\n'],
    [ts, '// parser\n'], [acorn, '// acorn\n']] as const) {
    await writeFile(file, `${original}// changed\n`);
    await expect((async () => { await assertBuildInputsCurrent(build, driver, ts, acorn); effects++; })()).rejects.toThrow('Build driver or parser changed');
    await writeFile(file, original);
  }
  await writeFile(path.join(root, 'acorn/package.json'), '{"version":"8.17.0"}\n');
  await expect((async () => { await assertBuildInputsCurrent(build, driver, ts, acorn); effects++; })()).rejects.toThrow('Build driver or parser changed');
  await writeFile(path.join(root, 'acorn/package.json'), '{"version":"8.18.0"}\n');
  for (const name of ['cli.ts', 'program.ts', 'direct-adapter.ts', 'local-target.ts', 'parser-resolution.ts',
    'source-current.ts', 'runtime-launch.ts', 'custody-parent.ts', 'custody-client.ts', 'selection-binding.ts']) {
    const file = path.join(driver, name);
    await writeFile(file, `// changed ${name}\n`);
    await expect((async () => { await assertLifecycleCurrent(lifecycle, driver); effects++; })()).rejects.toThrow('Lifecycle implementation changed');
    await assertBuildInputsCurrent(build, driver, ts, acorn);
    await writeFile(file, `// ${name}\n`);
  }
  const runtime = path.join(root, 'bun'), other = path.join(root, 'other-bun'), link = path.join(root, 'bun-link');
  await writeFile(runtime, 'synthetic runtime');
  await writeFile(other, 'another runtime');
  await symlink(runtime, link);
  const info = await stat(runtime);
  const runtimeStat = [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
  const runtimeSha = createHash('sha256').update('synthetic runtime').digest('hex');
  await assertRuntimeCurrent(link, { path: runtime, stat: runtimeStat, sha256: runtimeSha });
  await expect(assertRuntimeCurrent(link, { path: runtime, stat: runtimeStat, sha256: '0'.repeat(64) })).rejects.toThrow('Bun runtime changed');
  await unlink(link); await symlink(other, link);
  await expect((async () => { await assertRuntimeCurrent(link, { path: runtime, stat: runtimeStat, sha256: runtimeSha }); effects++; })()).rejects.toThrow('Bun runtime changed');
  expect(effects).toBe(0);
});
