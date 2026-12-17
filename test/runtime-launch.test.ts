import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readlink, realpath, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertRuntimeLaunchCurrent, prepareRuntimeLaunch, removeUnlaunchedRuntime, runtimeLaunchEnvironment } from '../src/runtime-launch.ts';

test('literal bun selects the captured executable through a private launch directory', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-runtime-launch-')));
  try {
    const runtime = await realpath(process.execPath);
    const launch = await prepareRuntimeLaunch(root, runtime);
    expect(await readlink(launch.executable)).toBe(runtime);
    expect(path.basename(launch.executable)).toBe('bun');
    const env = runtimeLaunchEnvironment(launch, '');
    expect(env.npm_execpath).toBe(launch.executable);
    expect(env.PATH.split(path.delimiter)[0]).toBe(launch.directory);
    const child = spawnSync('bun', ['-e', 'console.log(JSON.stringify({ executable: process.execPath, version: Bun.version }))'],
      { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 10000 });
    console.log(JSON.stringify({ event: 'owned-runtime-probe-exit', pid: child.pid, status: child.status, signal: child.signal }));
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(Number.isInteger(child.pid) && child.pid > 1).toBe(true);
    const observed = JSON.parse(child.stdout) as { executable: string; version: string };
    expect(await realpath(observed.executable)).toBe(runtime);
    expect(observed.version).toBe(Bun.version);
    await assertRuntimeLaunchCurrent(launch);
    await removeUnlaunchedRuntime(launch);
    expect(await readdir(root)).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('retargeting is rejected without removing the changed link', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-runtime-launch-')));
  try {
    const runtime = await realpath(process.execPath);
    const launch = await prepareRuntimeLaunch(root, runtime);
    const other = path.join(root, 'other');
    await writeFile(other, 'not a runtime');
    await unlink(launch.executable);
    await symlink(other, launch.executable);
    await expect(assertRuntimeLaunchCurrent(launch)).rejects.toThrow('Runtime launch link changed');
    await expect(removeUnlaunchedRuntime(launch)).rejects.toThrow('Runtime launch link changed');
    expect(await readlink(launch.executable)).toBe(other);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a PATH separator in the actor path is rejected before creating a launch directory', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-runtime-launch-')));
  try {
    const actor = path.join(root, `actor${path.delimiter}part`);
    await mkdir(actor);
    await expect(prepareRuntimeLaunch(actor, await realpath(process.execPath))).rejects.toThrow('Actor path cannot be used');
    expect(await readdir(actor)).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
