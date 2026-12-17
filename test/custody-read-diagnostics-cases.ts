// Run only in the dedicated synthetic Bun child; no live application or network.
import { expect, mock, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const actual = { ...fsPromises };
let target = '', reads = 0, mutation: 'none' | 'mtime-and-close' | 'lstat-error' | 'realpath-mismatch' = 'none';
const readError = new Error('synthetic secret raw read failure');
const closeError = new Error('synthetic secret raw close failure');
mock.module('node:fs/promises', () => ({
  ...actual,
  async lstat(file: string, ...args: any[]) {
    if (file === target && mutation === 'lstat-error') { mutation = 'none'; throw readError; }
    const info = await (actual.lstat as any)(file, ...args);
    if (file === target && mutation === 'mtime-and-close' && ++reads === 2) {
      Object.defineProperty(info, 'mtimeMs', { value: info.mtimeMs + 1 });
    }
    return info;
  },
  async open(file: string, ...args: any[]) {
    const handle = await (actual.open as any)(file, ...args);
    if (file !== target || mutation !== 'mtime-and-close') return handle;
    return new Proxy(handle, { get(object, name) {
      if (name === 'close') return async () => { await object.close(); throw closeError; };
      const value = Reflect.get(object, name, object);
      return typeof value === 'function' ? value.bind(object) : value;
    } });
  },
  async realpath(file: string, ...args: any[]) {
    const canonical = await (actual.realpath as any)(file, ...args);
    if (file === target && mutation === 'realpath-mismatch') { mutation = 'none'; return canonical + '.synthetic'; }
    return canonical;
  },
}));
const { createCommandCustodyParent, CustodyRegistrationReadError } = await import('../src/custody-parent.ts');

async function fixture() {
  const root = process.env.BIOMANCY_NONWATCH_TEST_ROOT;
  if (!root || !isAbsolute(root) || await actual.realpath(root) !== root) throw new Error('Synthetic fixture root unavailable');
  const actor = await actual.mkdtemp(join(root, 'custody-diagnostic-'));
  const markerName = `.biomancy-command-custody-${randomUUID()}.json`;
  const lockPath = join(actor, '.biomancy-dev.lock');
  const contents = JSON.stringify({ pid: process.pid, commandCustodyMarker: markerName }) + '\n';
  await actual.writeFile(lockPath, contents, { flag: 'wx', mode: 0o600 });
  const lock = await actual.lstat(lockPath), failures: unknown[] = [];
  const custody = await createCommandCustodyParent(actor, (cause) => failures.push(cause));
  const launch = { environmentPid: process.pid, markerName,
    actorLock: { device: lock.dev, inode: lock.ino, contents },
    runtime: { path: '/synthetic/runtime', stat: 'synthetic', sha256: 'e'.repeat(64) },
    project: '/synthetic/project', targetId: 'synthetic-target' };
  return { actor, markerPath: join(actor, markerName), failures, custody, launch };
}

function reportPrivateClassification(value: unknown) {
  if (!(value instanceof CustodyRegistrationReadError)) {
    console.log(JSON.stringify({ kind: 'synthetic-custody-diagnostic', category: 'other' }));
    return;
  }
  const roles = ['actor-lock', 'actor-marker', 'launch-record', 'command-request'];
  const checks = ['before-type', 'before-symlink', 'before-size', 'opened-type', 'opened-device', 'opened-inode',
    'opened-size', 'read-eof', 'read-extra', 'buffer-size', 'after-device', 'after-inode', 'after-size', 'after-mtime',
    'current-type', 'current-symlink', 'current-device', 'current-inode', 'current-size', 'current-mtime', 'current-realpath',
    'io-before-lstat', 'io-open', 'io-opened-stat', 'buffer-allocation', 'io-read', 'io-extra-read', 'io-after-stat',
    'io-current-lstat', 'io-realpath', 'io-close'];
  const relation = value.pathRelation;
  console.log(JSON.stringify({ kind: 'synthetic-custody-diagnostic',
    role: roles.includes(value.role) ? value.role : 'other', check: checks.includes(value.check) ? value.check : 'other',
    ...(relation ? { relation: { sameParent: relation.sameParent === true, sameBasename: relation.sameBasename === true,
      sameLength: relation.sameLength === true, sameIgnoringCase: relation.sameIgnoringCase === true,
      sameUnicodeNormalized: relation.sameUnicodeNormalized === true, absolute: relation.absolute === true } } : {}) }));
}

test('post-read predicate and later close cause remain private and distinct', async () => {
  const f = await fixture(); target = f.markerPath; reads = 0; mutation = 'mtime-and-close';
  try {
    let observed: any;
    try { await f.custody.recordLaunch(f.launch); } catch (error) { observed = error; }
    expect(observed).toBeInstanceOf(CustodyRegistrationReadError);
    expect(observed.role).toBe('actor-marker'); expect(observed.check).toBe('current-mtime');
    expect(observed.cleanupCause).toBe(closeError); expect(f.failures).toEqual([observed]);
    expect(Object.keys(observed)).toEqual([]);
    expect(JSON.stringify(observed)).not.toContain('synthetic secret');
    expect(String(observed)).not.toContain('synthetic secret');
    const summary = await f.custody.close();
    expect(summary.failed).toBe(true); expect(summary.buildSettlement).toBe('unverified');
  } finally { mutation = 'none'; target = ''; await f.custody.close(); }
});

test('filesystem error remains a private cause without exporting its message', async () => {
  const f = await fixture(); target = f.markerPath; mutation = 'lstat-error';
  try {
    let observed: any;
    try { await f.custody.recordLaunch(f.launch); } catch (error) { observed = error; }
    expect(observed).toBeInstanceOf(CustodyRegistrationReadError);
    expect(observed.role).toBe('actor-marker'); expect(observed.check).toBe('io-before-lstat');
    expect(observed.cause).toBe(readError); expect(f.failures).toEqual([observed]);
    expect(Object.keys(observed)).toEqual([]);
    expect(JSON.stringify(observed)).not.toContain('synthetic secret');
    expect(String(observed)).not.toContain('synthetic secret');
    const summary = await f.custody.close();
    expect(summary.failed).toBe(true); expect(summary.buildSettlement).toBe('unverified');
  } finally { mutation = 'none'; target = ''; await f.custody.close(); }
});

test('canonical-path mismatch records only private comparison booleans', async () => {
  const f = await fixture(); target = f.markerPath; mutation = 'realpath-mismatch';
  try {
    let observed: any;
    try { await f.custody.recordLaunch(f.launch); } catch (error) { observed = error; }
    expect(observed).toBeInstanceOf(CustodyRegistrationReadError);
    expect(observed.role).toBe('actor-marker'); expect(observed.check).toBe('current-realpath');
    expect(observed.pathRelation).toEqual({ sameParent: true, sameBasename: false, sameLength: false,
      sameIgnoringCase: false, sameUnicodeNormalized: false, absolute: true });
    expect(Object.keys(observed)).toEqual([]);
    expect(JSON.stringify(observed)).not.toContain('synthetic');
    expect(f.failures).toEqual([observed]);
    expect((await f.custody.close()).failed).toBe(true);
  } finally { mutation = 'none'; target = ''; await f.custody.close(); }
});

test('asynchronous custody observation forwards its failure before stopping', async () => {
  const f = await fixture();
  try {
    await f.custody.recordLaunch(f.launch);
    await actual.writeFile(f.markerPath, '{"synthetic":"changed"}\n', { flag: 'w' });
    for (let attempt = 0; attempt < 250 && f.failures.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(f.failures).toHaveLength(1); expect(f.failures[0]).toBeInstanceOf(Error);
    expect(String(f.failures[0])).not.toContain('synthetic');
    const summary = await f.custody.close();
    expect(summary.failed).toBe(true); expect(summary.buildSettlement).toBe('unverified');
    expect(summary.alchemyLeaderPid).toBeUndefined();
  } finally { mutation = 'none'; target = ''; await f.custody.close(); }
});

test('fresh synthetic registrations retain canonical-path identity', async () => {
  for (let attempt = 0; attempt < 24; attempt++) {
    const f = await fixture();
    try {
      try { await f.custody.recordLaunch(f.launch); }
      catch (error) { reportPrivateClassification(error); throw new Error('Synthetic registration failed'); }
      const summary = await f.custody.close();
      if (summary.failed) {
        reportPrivateClassification(f.failures[0]);
        throw new Error('Synthetic custody observation failed');
      }
      expect(summary.launchIntentRecorded).toBe(true);
      expect(summary.buildSettlement).toBe('unverified');
    } finally { await f.custody.close(); }
  }
});
