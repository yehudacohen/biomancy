// Synthetic in-process files and callback gates; no real watcher or child.
import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { FSWatcher } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWatchFailureLatch } from '../src/runtime-launch.ts';
import { assertProjectWatchCoverage, bindProjectWatcher, combineEnvironmentCleanupFailure,
  createFirstFailureCapture, createWatchRefreshQueue, identifyCreatedActorLock, notifyEnvironmentFailure,
  publishWatchPairSync, settleActorLock, settleRefreshBeforeClosing, settleRuntimeAndActorLock, startProjectWatch } from '../src/cli.ts';

class FakeWatcher extends EventEmitter {
  closed = false;
  closeError?: Error; unrefError?: Error; unrefCalls = 0;
  close() { if (this.closeError) throw this.closeError; this.closed = true; this.emit('close'); }
  unref() { this.unrefCalls++; if (this.unrefError) throw this.unrefError; return this; }
}
const watcher = (value: FakeWatcher) => value as unknown as FSWatcher;
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-watch-review-'));
  const actor = path.join(root, 'actor'); await mkdir(actor);
  const watchFile = path.join(actor, 'watch-list.ts'), ownerFile = path.join(actor, 'owner.json');
  const lockPath = path.join(actor, 'lock');
  await writeFile(watchFile, 'old watch'); await writeFile(ownerFile, 'old owner');
  return { root, actor, watchFile, ownerFile, lockPath };
}

for (const family of ['project', 'compiler', 'compiler ancestor', 'runtime', 'runtime link', 'runtime link parent', 'dependency']) {
  test(`${family} watcher distinguishes unexpected, error-followed and intentional close`, () => {
    for (const mode of ['unexpected', 'error-close', 'intentional'] as const) {
      const fake = new FakeWatcher(), original = new Error(`synthetic ${family}`);
      let requests = 0, reports = 0;
      const stop = { requested: false, request: () => { requests++; } };
      const latch = createWatchFailureLatch(stop, () => { reports++; });
      latch.attach(watcher(fake));
      if (mode === 'error-close') fake.emit('error', original);
      if (mode === 'intentional') latch.close(watcher(fake)); else fake.close();
      if (mode === 'intentional') {
        expect(stop.requested).toBe(false);
        expect(latch.first()).toBeUndefined();
        expect(requests).toBe(0); expect(reports).toBe(0);
      } else {
        expect(stop.requested).toBe(true);
        expect(requests).toBe(1); expect(reports).toBe(1);
        if (mode === 'error-close') expect(latch.first()?.cause).toBe(original);
        else expect((latch.first()?.cause as Error).message).toBe('Filesystem watcher closed unexpectedly');
      }
    }
  });
}

test('reentrant intentional close and secondary callback errors do not replace the watcher cause', () => {
  const fake = new FakeWatcher(), original = new Error('first watcher failure');
  const noteError = new Error('note failed'), stopError = new Error('stop failed');
  const secondary: unknown[] = [];
  let latch: ReturnType<typeof createWatchFailureLatch>;
  const stop = { requested: false, request: () => { latch.close(watcher(fake)); throw stopError; } };
  latch = createWatchFailureLatch(stop, () => { throw noteError; }, (error) => { secondary.push(error); });
  latch.attach(watcher(fake));
  expect(() => fake.emit('error', original)).not.toThrow();
  expect(latch.first()?.cause).toBe(original);
  expect(secondary).toEqual([noteError, stopError]);
});

test('an asynchronously delivered intentional close is not mistaken for coverage loss', async () => {
  const fake = new FakeWatcher(), stop = { requested: false };
  fake.close = () => { fake.closed = true; setTimeout(() => fake.emit('close'), 0); };
  const latch = createWatchFailureLatch(stop, () => {});
  latch.attach(watcher(fake));
  const delivered = new Promise<void>((resolve) => fake.once('close', () => resolve()));
  latch.close(watcher(fake));
  await delivered;
  expect(stop.requested).toBe(false);
  expect(latch.first()).toBeUndefined();
});

test('failed CLI watcher close best-effort unreferences but keeps uncertainty and the actor lock', async () => {
  for (const unrefFails of [false, true]) {
    const f = await fixture(), fake = new FakeWatcher();
    const primary = new Error('synthetic watcher close failure'), cleanup = new Error('synthetic unref failure');
    fake.closeError = primary;
    if (unrefFails) fake.unrefError = cleanup;
    const stop = { requested: false }, latch = createWatchFailureLatch(stop, () => {});
    const binding = bindProjectWatcher(latch.attach(watcher(fake)), latch);
    const queue = createWatchRefreshQueue(async () => {}, () => {});
    try {
      const lock = await open(f.lockPath, 'wx', 0o600), info = await lock.stat();
      const error = await settleRefreshBeforeClosing(queue, [() => binding.close()])
        .then(() => undefined, (failure: unknown) => failure);
      expect(error).toBeInstanceOf(AggregateError);
      const closeFailure = (error as AggregateError).errors[0];
      if (unrefFails) {
        expect(closeFailure).toBeInstanceOf(AggregateError);
        expect((closeFailure as AggregateError).cause).toBe(primary);
        expect((closeFailure as AggregateError).errors).toEqual([primary, cleanup]);
      } else expect(closeFailure).toBe(primary);
      expect(fake.unrefCalls).toBe(1);
      expect(fake.closed).toBe(false);
      await settleActorLock(lock, f.lockPath, { dev: info.dev, ino: info.ino, contents: '' }, false);
      expect((await lstat(f.lockPath)).ino).toBe(info.ino);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }
});

test('a tool watcher closing during a gated refresh fences publication', async () => {
  const f = await fixture(), project = new FakeWatcher(), tool = new FakeWatcher(), entered = gate(), release = gate();
  const stop = { requested: false }, latch = createWatchFailureLatch(stop, () => {});
  let binding: ReturnType<typeof bindProjectWatcher> | undefined, retained = false;
  try {
    latch.attach(watcher(tool));
    const queue = createWatchRefreshQueue(async () => {
      entered.release(); await release.promise;
      publishWatchPairSync({ watchFile: f.watchFile, ownerFile: f.ownerFile,
        expectedWatch: 'old watch', expectedOwner: 'old owner', nextWatch: 'new watch', nextOwner: 'new owner',
        assertCoverage: () => assertProjectWatchCoverage(binding, latch, stop, false),
        retainCustody: () => { retained = true; } });
    }, () => {});
    const started = startProjectWatch(latch.attach(watcher(project)), latch, queue);
    binding = started.binding;
    const pending = started.initial.then(() => undefined, (error: unknown) => error);
    await entered.promise;
    tool.close();
    const first = latch.first()?.cause;
    release.release();
    const failure = await pending;
    expect((failure as Error).cause).toBe(first);
    expect(stop.requested).toBe(true);
    expect(await readFile(f.watchFile, 'utf8')).toBe('old watch');
    expect(await readFile(f.ownerFile, 'utf8')).toBe('old owner');
    expect(retained).toBe(false);
    await settleRefreshBeforeClosing(queue, [() => binding!.close(), () => latch.close(watcher(tool))]);
  } finally { release.release(); await rm(f.root, { recursive: true, force: true }); }
});

test('missing, replaced, and same-inode altered locks fail in both release modes without erasing evidence', async () => {
  for (const mode of ['missing', 'replaced', 'content'] as const) for (const mayRelease of [false, true]) {
    const f = await fixture();
    try {
      const lock = await open(f.lockPath, 'wx+', 0o600);
      await lock.writeFile('owned lock');
      const before = await lock.stat();
      if (mode === 'missing') await unlink(f.lockPath);
      if (mode === 'replaced') { await rename(f.lockPath, f.lockPath + '.original'); await writeFile(f.lockPath, 'replacement'); }
      if (mode === 'content') { await writeFile(f.lockPath, 'other lock'); expect((await lstat(f.lockPath)).ino).toBe(before.ino); }
      const error = await settleActorLock(lock, f.lockPath,
        { dev: before.dev, ino: before.ino, contents: 'owned lock' }, mayRelease)
        .then(() => undefined, (failure: unknown) => failure);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('custody is uncertain');
      if (mode === 'replaced') expect(await readFile(f.lockPath, 'utf8')).toBe('replacement');
      if (mode === 'content') expect(await readFile(f.lockPath, 'utf8')).toBe('other lock');
      if (mode === 'missing') await expect(lstat(f.lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }
});

test('matching nonempty lock contents are retained or released according to custody', async () => {
  for (const mayRelease of [false, true]) {
    const f = await fixture();
    try {
      const lock = await open(f.lockPath, 'wx+', 0o600);
      await lock.writeFile('owned nonempty lock');
      const info = await lock.stat();
      await settleActorLock(lock, f.lockPath,
        { dev: info.dev, ino: info.ino, contents: 'owned nonempty lock' }, mayRelease);
      if (mayRelease) await expect(lstat(f.lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(await readFile(f.lockPath, 'utf8')).toBe('owned nonempty lock');
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }
});

test('fresh lock stat and close failures preserve both causes and leave the path', async () => {
  const f = await fixture();
  try {
    const real = await open(f.lockPath, 'wx', 0o600);
    const primary = new Error('synthetic stat failure'), cleanup = new Error('synthetic close failure');
    const error = await identifyCreatedActorLock({
      async stat() { throw primary; },
      async close() { await real.close(); throw cleanup; },
    }).then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).cause).toBe(primary);
    expect((error as AggregateError).errors).toEqual([primary, cleanup]);
    expect((await lstat(f.lockPath)).isFile()).toBe(true);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('runtime and logging failures still settle the lock and keep the first setup cause', async () => {
  for (const missing of [false, true]) {
    const f = await fixture();
    try {
      const lock = await open(f.lockPath, 'wx', 0o600), info = await lock.stat();
      if (missing) await unlink(f.lockPath);
      const primary = new Error('first setup failure'), removal = new Error('runtime removal failed');
      const logging = new Error('logger failed'), cleanupFailures: unknown[] = [];
      await settleRuntimeAndActorLock({ launchAttempted: false,
        runtimeLaunch: { directory: 'synthetic', executable: 'synthetic', target: 'synthetic', directoryIdentity: 'synthetic', linkIdentity: 'synthetic' },
        lock, lockPath: f.lockPath, lockStat: { dev: info.dev, ino: info.ino, contents: '' }, publicationUnsettled: false, cleanupFailures,
      }, { async remove() { throw removal; }, report() { throw logging; } });
      expect(cleanupFailures[0]).toBe(removal);
      expect(cleanupFailures[1]).toBe(logging);
      expect(cleanupFailures.length).toBe(missing ? 3 : 2);
      const combined = combineEnvironmentCleanupFailure(primary, cleanupFailures);
      expect(combined.cause).toBe(primary);
      expect(combined.errors[0]).toBe(primary);
      if (missing) expect((cleanupFailures[2] as Error).message).toContain('custody is uncertain');
      else expect((await lstat(f.lockPath)).ino).toBe(info.ino);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }
});

test('production failure mechanism preserves causes, requests stop, and records logger or stop failures', () => {
  for (const family of ['compiler', 'compiler ancestor', 'runtime', 'runtime link', 'dependency', 'custody', 'leader']) {
    const cause = new Error(`synthetic ${family} cause`), primary = new Error(`${family} failed`, { cause });
    const logger = new Error('synthetic logger failure'), stopError = new Error('synthetic stop callback failure');
    const first = createFirstFailureCapture(), secondary: Array<[unknown, string]> = [];
    let stopped = false;
    expect(() => notifyEnvironmentFailure(primary, {
      remember: first.remember,
      log() { throw logger; },
      stop() { stopped = true; throw stopError; },
      secondary(error, phase) { secondary.push([error, phase]); },
    })).not.toThrow();
    expect(first.firstOr(undefined)).toBe(primary);
    expect((first.firstOr(undefined) as Error).cause).toBe(cause);
    expect(stopped).toBe(true);
    expect(secondary).toEqual([[logger, 'log'], [stopError, 'stop']]);
  }
});

test('secondary-failure reporting cannot escape an event callback or suppress stop', () => {
  const primary = new Error('first'), first = createFirstFailureCapture();
  let attempted = false;
  expect(() => notifyEnvironmentFailure(primary, {
    remember: first.remember,
    log() { throw new Error('logger'); },
    stop() { attempted = true; throw new Error('stop'); },
    secondary() { throw new Error('secondary reporter'); },
  })).not.toThrow();
  expect(first.firstOr(undefined)).toBe(primary);
  expect(attempted).toBe(true);
});

test('a thrown error-string conversion is secondary and cannot prevent stop', () => {
  const formatting = new Error('synthetic formatting failure');
  const primary = { toString() { throw formatting; } };
  const first = createFirstFailureCapture(), secondary: unknown[] = [];
  let stopped = false;
  expect(() => notifyEnvironmentFailure(primary, {
    remember: first.remember,
    log() { String(primary); },
    stop() { stopped = true; },
    secondary(error) { secondary.push(error); },
  })).not.toThrow();
  expect(first.firstOr(undefined)).toBe(primary);
  expect(secondary).toEqual([formatting]);
  expect(stopped).toBe(true);
});
