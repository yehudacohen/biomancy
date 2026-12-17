// Fake-only lifecycle checks: no actual filesystem operations or processes.
import { expect, mock, test } from 'bun:test';

const actor = '/owned/actor', runtime = '/owned/bun';
const directory = '/owned/actor/.biomancy-bun-synthetic', executable = `${directory}/bun`;
const primary = new Error('synthetic primary failure'), cleanup = new Error('synthetic cleanup failure');
type Scenario = 'success' | 'after-link' | 'empty-before-link' | 'unknown-link' | 'changed-link' |
  'changed-target' | 'vanished-link' | 'extra-entry' | 'changed-directory' | 'changed-directory-owner' |
  'changed-link-owner' | 'changed-directory-group' | 'changed-link-group' | 'initial-directory-owner' |
  'unlink-failure' | 'rmdir-failure' | 'entry-after-unlink';
let scenario: Scenario = 'success';
let present = false, linkPresent = false, extra = false, dirInode = 10, linkInode = 20, linkReads = 0;
let dirUid = process.geteuid!(), linkUid = process.geteuid!(), dirGid = 20, linkGid = 20;
let operations: string[] = [];
function stats(kind: 'dir' | 'link' | 'file', ino: number, uid = process.geteuid!(), gid = 20) {
  return { dev: 1, ino, uid, gid, mode: kind === 'dir' ? 0o40700 : kind === 'link' ? 0o120777 : 0o100755,
    isDirectory: () => kind === 'dir', isSymbolicLink: () => kind === 'link', isFile: () => kind === 'file' };
}
function reset(value: Scenario) {
  scenario = value; present = false; linkPresent = false; extra = false; dirInode = 10; linkInode = 20; linkReads = 0;
  dirUid = process.geteuid!(); linkUid = process.geteuid!(); dirGid = 20; linkGid = 20; operations = [];
}
const fs = {
  async mkdtemp(prefix: string) {
    if (prefix !== `${actor}/.biomancy-bun-`) throw new Error('unexpected');
    present = true; if (scenario === 'initial-directory-owner') dirUid++; return directory;
  },
  async lstat(path: string) {
    if (path === actor) return stats('dir', 1);
    if (path === runtime) return stats('file', 2);
    if (path === directory && present) return stats('dir', dirInode, dirUid, dirGid);
    if (path === executable && linkPresent) {
      if (++linkReads === 1 && scenario === 'unknown-link') throw primary;
      return stats('link', linkInode, linkUid, linkGid);
    }
    throw new Error('synthetic missing entry');
  },
  async realpath(path: string) {
    if (path === actor || path === runtime || (path === directory && present)) return path;
    if (path === executable && linkPresent) {
      if (scenario !== 'success') {
        if (scenario === 'changed-link') linkInode = 21;
        if (scenario === 'vanished-link') linkPresent = false;
        if (scenario === 'extra-entry') extra = true;
        if (scenario === 'changed-directory') dirInode = 11;
        if (scenario === 'changed-directory-owner') dirUid++;
        if (scenario === 'changed-link-owner') linkUid++;
        if (scenario === 'changed-directory-group') dirGid++;
        if (scenario === 'changed-link-group') linkGid++;
        throw primary;
      }
      return runtime;
    }
    throw new Error('synthetic missing path');
  },
  async symlink(target: string, path: string) {
    if (target !== runtime || path !== executable || !present) throw new Error('unexpected');
    if (scenario === 'empty-before-link') throw primary;
    linkPresent = true;
  },
  async readlink(path: string) {
    if (path !== executable || !linkPresent) throw new Error('synthetic missing link');
    // First read happens during validation; change the target for cleanup.
    if (scenario === 'changed-target' && linkReads > 2) return '/unowned/runtime';
    return runtime;
  },
  async readdir(path: string) {
    if (path !== directory || !present) throw new Error('synthetic missing directory');
    return [...(linkPresent ? ['bun'] : []), ...(extra ? ['unowned'] : [])];
  },
  async unlink(path: string) {
    operations.push('unlink');
    if (path !== executable || !linkPresent) throw new Error('unexpected unlink');
    if (scenario === 'unlink-failure') throw cleanup;
    linkPresent = false;
    if (scenario === 'entry-after-unlink') extra = true;
  },
  async rmdir(path: string) {
    operations.push('rmdir');
    if (path !== directory || !present || linkPresent || extra) throw new Error('unexpected rmdir');
    if (scenario === 'rmdir-failure') throw cleanup;
    present = false;
  },
};
mock.module('node:fs/promises', () => fs);
const { prepareRuntimeLaunch, RuntimeLaunchSetupError } = await import('../src/runtime-launch.ts');

async function failure(value: Scenario) {
  reset(value);
  try { await prepareRuntimeLaunch(actor, runtime); throw new Error('expected failure'); }
  catch (error) { return error; }
}

test('successful setup retains the returned launch link', async () => {
  reset('success');
  const launch = await prepareRuntimeLaunch(actor, runtime);
  expect(launch.executable).toBe(executable);
  expect(linkPresent).toBe(true); expect(operations).toEqual([]);
});

test('a captured private link is retired after a pre-launch validation failure', async () => {
  expect(await failure('after-link')).toBe(primary);
  expect(operations).toEqual(['unlink', 'rmdir']); expect(present).toBe(false);
});

test('an empty private directory is retired if link creation failed', async () => {
  expect(await failure('empty-before-link')).toBe(primary);
  expect(operations).toEqual(['rmdir']); expect(present).toBe(false);
});

test('an initially unowned directory is retained before link creation', async () => {
  const error = await failure('initial-directory-owner');
  expect(String(error)).toContain('Unlaunched runtime directory ownership is unconfirmed');
  expect(operations).toEqual([]); expect(present).toBe(true); expect(linkPresent).toBe(false);
});

for (const value of ['unknown-link', 'changed-link', 'changed-target', 'vanished-link', 'extra-entry', 'changed-directory',
  'changed-directory-owner', 'changed-link-owner', 'changed-directory-group', 'changed-link-group'] as const) {
  test(`unverified setup retains entries: ${value}`, async () => {
    const error = await failure(value);
    expect(error).toBeInstanceOf(RuntimeLaunchSetupError);
    expect((error as Error).cause).toBe(primary);
    expect((error as InstanceType<typeof RuntimeLaunchSetupError>).cleanupCause).toBeInstanceOf(Error);
    expect(operations).toEqual([]); expect(present).toBe(true);
    expect(linkPresent).toBe(value !== 'vanished-link');
  });
}

test('unlink failure retains the first cause and private cleanup error', async () => {
  const error = await failure('unlink-failure');
  expect(error).toBeInstanceOf(RuntimeLaunchSetupError);
  expect((error as Error).cause).toBe(primary);
  expect((error as InstanceType<typeof RuntimeLaunchSetupError>).cleanupCause).toBe(cleanup);
  expect(JSON.stringify(error)).not.toContain('synthetic cleanup failure');
  expect(operations).toEqual(['unlink']); expect(linkPresent).toBe(true); expect(present).toBe(true);
});

test('rmdir failure retains the first cause and private cleanup error', async () => {
  const error = await failure('rmdir-failure');
  expect(error).toBeInstanceOf(RuntimeLaunchSetupError);
  expect((error as Error).cause).toBe(primary);
  expect((error as InstanceType<typeof RuntimeLaunchSetupError>).cleanupCause).toBe(cleanup);
  expect(operations).toEqual(['unlink', 'rmdir']); expect(linkPresent).toBe(false); expect(present).toBe(true);
});

test('a new entry after unlink prevents directory removal', async () => {
  const error = await failure('entry-after-unlink');
  expect(error).toBeInstanceOf(RuntimeLaunchSetupError);
  expect((error as Error).cause).toBe(primary);
  expect(operations).toEqual(['unlink']); expect(linkPresent).toBe(false); expect(extra).toBe(true); expect(present).toBe(true);
});
