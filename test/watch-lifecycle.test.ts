// In-process synthetic files, callbacks and EventEmitters only.
import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { closeSync, writeSync, type FSWatcher } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWatchFailureLatch } from '../src/runtime-launch.ts';
import { assertProjectWatchCoverage, bindProjectWatcher, combineEnvironmentCleanupFailure,
  createFirstFailureCapture, createWatchRefreshQueue, logWatchFailureAndStop, publishWatchPairSync, settleActorLock, settleRefreshBeforeClosing,
  sourcePaths, startProjectWatch } from '../src/cli.ts';

class FakeWatcher extends EventEmitter {
  closed = false;
  close() { this.closed = true; this.emit('close'); }
}
const watcher = (value: FakeWatcher) => value as unknown as FSWatcher;
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-watch-lifecycle-'));
  const project = path.join(root, 'project'), src = path.join(project, 'src'), actor = path.join(root, 'actor');
  await mkdir(src, { recursive: true }); await mkdir(actor);
  const program = path.join(project, 'alchemy.run.ts'), watchFile = path.join(actor, 'watch-list.ts');
  const ownerFile = path.join(actor, 'owner.json'), lockPath = path.join(actor, 'lock');
  await writeFile(program, 'export default null;\n');
  await writeFile(watchFile, 'old watch'); await writeFile(ownerFile, 'old owner');
  return { root, project, src, program, watchFile, ownerFile, lockPath };
}

test('post-attachment scan sees a source added after the initial scan', async () => {
  const f = await fixture(), fake = new FakeWatcher();
  const stop = { requested: false };
  const latch = createWatchFailureLatch(stop, () => {});
  let binding: ReturnType<typeof bindProjectWatcher> | undefined;
  try {
    const before = await sourcePaths(f.project);
    const added = path.join(f.src, 'added-during-gap.ts');
    await writeFile(added, '// new source\n');
    let observed: string[] = [];
    const queue = createWatchRefreshQueue(async () => {
      const guard = () => assertProjectWatchCoverage(binding, latch, stop, false);
      observed = await sourcePaths(f.project, undefined, guard);
      guard();
    }, () => {});
    const started = startProjectWatch(latch.attach(watcher(fake)), latch, queue);
    binding = started.binding;
    await started.initial;
    expect(before).not.toContain(added);
    expect(observed).toContain(added);
    await settleRefreshBeforeClosing(queue, [() => binding!.close()]);
    expect(fake.closed).toBe(true);
    expect(latch.first()).toBeUndefined();
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a queued watch event does not overlap the gated initial rescan', async () => {
  const entered = gate(), release = gate(), second = gate(), fake = new FakeWatcher();
  const stop = { requested: false }, latch = createWatchFailureLatch(stop, () => {});
  let active = 0, maximum = 0, calls = 0;
  const queue = createWatchRefreshQueue(async () => {
    active++; maximum = Math.max(maximum, active); calls++;
    if (calls === 1) { entered.release(); await release.promise; }
    else second.release();
    active--;
  }, () => {}, 0);
  fake.on('change', () => queue.schedule());
  const started = startProjectWatch(latch.attach(watcher(fake)), latch, queue);
  await entered.promise;
  fake.emit('change');
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  expect(calls).toBe(1);
  release.release();
  await started.initial;
  await second.promise;
  await settleRefreshBeforeClosing(queue, [() => started.binding.close()]);
  expect(calls).toBe(2);
  expect(maximum).toBe(1);
});

test('watcher error during a gated startup rescan prevents later publication', async () => {
  const f = await fixture(), entered = gate(), release = gate(), fake = new FakeWatcher();
  const original = new Error('synthetic watch failure');
  const stop = { requested: false }, latch = createWatchFailureLatch(stop, () => {});
  let binding: ReturnType<typeof bindProjectWatcher> | undefined, retained = false;
  try {
    const queue = createWatchRefreshQueue(async () => {
      entered.release(); await release.promise;
      publishWatchPairSync({ watchFile: f.watchFile, ownerFile: f.ownerFile,
        expectedWatch: 'old watch', expectedOwner: 'old owner', nextWatch: 'new watch', nextOwner: 'new owner',
        assertCoverage: () => assertProjectWatchCoverage(binding, latch, stop, false),
        retainCustody: () => { retained = true; } });
    }, () => {});
    const started = startProjectWatch(latch.attach(watcher(fake)), latch, queue);
    binding = started.binding;
    await entered.promise;
    fake.emit('error', original);
    release.release();
    const failure = await started.initial.then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).cause).toBe(original);
    expect(await readFile(f.watchFile, 'utf8')).toBe('old watch');
    expect(await readFile(f.ownerFile, 'utf8')).toBe('old owner');
    expect(retained).toBe(false);
    await settleRefreshBeforeClosing(queue, [() => binding!.close()]);
  } finally { release.release(); await rm(f.root, { recursive: true, force: true }); }
});

test('unexpected watcher close stops the environment; intentional close does not', () => {
  for (const intentional of [false, true]) {
    const fake = new FakeWatcher(), stop = { requested: false };
    const latch = createWatchFailureLatch(stop, () => {});
    const binding = bindProjectWatcher(latch.attach(watcher(fake)), latch);
    if (intentional) binding.close(); else fake.emit('close');
    expect(binding.active()).toBe(false);
    expect(stop.requested).toBe(!intentional);
    if (intentional) expect(latch.first()).toBeUndefined();
    else expect((latch.first()?.cause as Error).message).toBe('Filesystem watcher closed unexpectedly');
  }
});

test('project binding uses the protected latch without adding listeners', async () => {
  const fake = new FakeWatcher(), stop = { requested: false }, latch = createWatchFailureLatch(stop, () => {});
  const attached = latch.attach(watcher(fake));
  fake.on = (() => { throw new Error('a redundant listener was installed'); }) as typeof fake.on;
  const queue = createWatchRefreshQueue(async () => {}, () => {});
  const started = startProjectWatch(attached, latch, queue);
  await started.initial;
  expect(started.binding.active()).toBe(true);
  await settleRefreshBeforeClosing(queue, [() => started.binding.close()]);
  expect(started.binding.active()).toBe(false);
  expect(latch.first()).toBeUndefined();
});

for (const mode of ['project-error', 'project-close', 'tool-close', 'intentional-close'] as const) {
  test(`${mode} during a gated refresh prevents publication`, async () => {
    const project = new FakeWatcher(), tool = new FakeWatcher(), entered = gate(), release = gate();
    const stop = { requested: false }, latch = createWatchFailureLatch(stop, () => {});
    const original = new Error('synthetic project watcher error');
    latch.attach(watcher(tool));
    let binding: ReturnType<typeof bindProjectWatcher> | undefined, published = false;
    const queue = createWatchRefreshQueue(async () => {
      entered.release(); await release.promise;
      assertProjectWatchCoverage(binding, latch, stop, false);
      published = true;
    }, () => {});
    try {
      const started = startProjectWatch(latch.attach(watcher(project)), latch, queue);
      binding = started.binding;
      const pending = started.initial.then(() => undefined, (error: unknown) => error);
      await entered.promise;
      if (mode === 'project-error') project.emit('error', original);
      else if (mode === 'project-close') project.emit('close');
      else if (mode === 'tool-close') tool.emit('close');
      else binding.close();
      expect(binding.active()).toBe(false);
      release.release();
      const failure = await pending;
      expect(failure).toBeInstanceOf(Error);
      if (mode === 'intentional-close') {
        expect((failure as Error).message).toBe('Project watch coverage is unavailable');
        expect(latch.first()).toBeUndefined();
      } else if (mode === 'project-error') expect((failure as Error).cause).toBe(original);
      else expect(((failure as Error).cause as Error).message).toBe('Filesystem watcher closed unexpectedly');
      expect(published).toBe(false);
      await settleRefreshBeforeClosing(queue, mode === 'intentional-close' ? [] : [() => binding!.close()]);
    } finally { release.release(); }
  });
}

test('in-place publication keeps both inodes and writes the exact pair', async () => {
  const f = await fixture();
  try {
    const before = await Promise.all([lstat(f.watchFile), lstat(f.ownerFile)]);
    let retained = false;
    publishWatchPairSync({ watchFile: f.watchFile, ownerFile: f.ownerFile,
      expectedWatch: 'old watch', expectedOwner: 'old owner', nextWatch: 'a longer watch', nextOwner: 'o',
      assertCoverage: () => {}, retainCustody: () => { retained = true; } });
    const after = await Promise.all([lstat(f.watchFile), lstat(f.ownerFile)]);
    expect(after.map((item) => item.ino)).toEqual(before.map((item) => item.ino));
    expect(await readFile(f.watchFile, 'utf8')).toBe('a longer watch');
    expect(await readFile(f.ownerFile, 'utf8')).toBe('o');
    expect(retained).toBe(false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a reentrant observed watcher error during a synthetic write retains the torn pair and lock', async () => {
  const f = await fixture(), fake = new FakeWatcher();
  const stop = { requested: false }, latch = createWatchFailureLatch(stop, () => {});
  const binding = bindProjectWatcher(latch.attach(watcher(fake)), latch);
  const original = new Error('synthetic watcher failed during write');
  try {
    const lock = await open(f.lockPath, 'wx', 0o600), lockInfo = await lock.stat();
    let retained = false, injected = false;
    let failure: unknown;
    try {
      publishWatchPairSync({ watchFile: f.watchFile, ownerFile: f.ownerFile,
        expectedWatch: 'old watch', expectedOwner: 'old owner', nextWatch: 'new watch', nextOwner: 'new owner',
        assertCoverage: () => assertProjectWatchCoverage(binding, latch, stop, false),
        retainCustody: () => { retained = true; } }, {
        write(fd, bytes, offset, length, position) {
          const count = writeSync(fd, bytes, offset, length, position);
          if (!injected) { injected = true; fake.emit('error', original); }
          return count;
        },
      });
    } catch (error) { failure = error; }
    expect((failure as Error).cause).toBe(original);
    expect(retained).toBe(true);
    expect(await readFile(f.watchFile, 'utf8')).toBe('new watch');
    expect(await readFile(f.ownerFile, 'utf8')).toBe('old owner');
    await settleActorLock(lock, f.lockPath, { dev: lockInfo.dev, ino: lockInfo.ino, contents: '' }, !retained);
    expect((await lstat(f.lockPath)).ino).toBe(lockInfo.ino);
    binding.close();
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('partial writes and descriptor-close failures retain custody and preserve their errors', async () => {
  for (const mode of ['write', 'close'] as const) {
    const f = await fixture();
    try {
      const original = new Error(`synthetic ${mode}`);
      const lock = await open(f.lockPath, 'wx', 0o600), lockInfo = await lock.stat();
      let retained = false, writes = 0, closes = 0, failure: unknown;
      try {
        publishWatchPairSync({ watchFile: f.watchFile, ownerFile: f.ownerFile,
          expectedWatch: 'old watch', expectedOwner: 'old owner', nextWatch: 'new watch', nextOwner: 'new owner',
          assertCoverage: () => {}, retainCustody: () => { retained = true; } }, {
          write(fd, bytes, offset, length, position) {
            if (mode === 'write' && ++writes === 2) throw original;
            return writeSync(fd, bytes, offset, length, position);
          },
          close(fd) { closeSync(fd); if (mode === 'close' && ++closes === 1) throw original; },
        });
      } catch (error) { failure = error; }
      expect(retained).toBe(true);
      if (mode === 'write') expect(failure).toBe(original);
      else expect((failure as AggregateError).errors).toContain(original);
      await settleActorLock(lock, f.lockPath, { dev: lockInfo.dev, ino: lockInfo.ino, contents: '' }, !retained);
      expect((await lstat(f.lockPath)).ino).toBe(lockInfo.ino);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }
});

test('a timer-triggered startup refresh retains its first failure through later setup and cleanup failures', async () => {
  const reported = gate(), original = new Error('synthetic timed source failure');
  const later = new Error('later setup failure'), cleanup = new Error('synthetic cleanup failure');
  const first = createFirstFailureCapture();
  const fake = new FakeWatcher(), stop = { requested: false }, latch = createWatchFailureLatch(stop, () => {});
  let attempts = 0;
  const queue = createWatchRefreshQueue(async () => { if (++attempts === 2) throw original; }, (error) => {
    first.remember(error); reported.release();
  }, 0);
  fake.on('change', () => queue.schedule());
  const started = startProjectWatch(latch.attach(watcher(fake)), latch, queue);
  await started.initial;
  fake.emit('change');
  await reported.promise;
  await settleRefreshBeforeClosing(queue, [() => started.binding.close()]);
  expect(queue.failure()?.error).toBe(original);
  const propagated = combineEnvironmentCleanupFailure(first.firstOr(later), [cleanup]);
  expect(propagated.cause).toBe(original);
  expect(propagated.errors).toEqual([original, cleanup]);
});

test('a logging failure still requests stop and retains the original refresh failure', async () => {
  const original = new Error('synthetic refresh failure'), logger = new Error('synthetic logger failure');
  const first = createFirstFailureCapture();
  let stopped = false;
  const queue = createWatchRefreshQueue(async () => { throw original; }, (error) => {
    first.remember(error);
    logWatchFailureAndStop(() => { throw logger; }, () => { stopped = true; });
  }, 0);
  const failure = await queue.runNow().then(() => undefined, (error: unknown) => error);
  await queue.stopAndSettle();
  expect(failure).toBe(original);
  expect(queue.failure()?.error).toBe(original);
  expect(first.firstOr(undefined)).toBe(original);
  expect(stopped).toBe(true);
});

test('teardown settles the active refresh before closing watch coverage or releasing the lock', async () => {
  const f = await fixture(), entered = gate(), release = gate(), fake = new FakeWatcher();
  const stop = { requested: false }, latch = createWatchFailureLatch(stop, () => {});
  try {
    const lock = await open(f.lockPath, 'wx', 0o600), lockInfo = await lock.stat();
    let calls = 0;
    const queue = createWatchRefreshQueue(async () => { calls++; entered.release(); await release.promise; }, () => {});
    const started = startProjectWatch(latch.attach(watcher(fake)), latch, queue);
    await entered.promise;
    const done = (async () => {
      await settleRefreshBeforeClosing(queue, [() => started.binding.close()]);
      await settleActorLock(lock, f.lockPath, { dev: lockInfo.dev, ino: lockInfo.ino, contents: '' }, true);
    })();
    queue.schedule();
    expect(started.binding.active()).toBe(true);
    expect((await lstat(f.lockPath)).ino).toBe(lockInfo.ino);
    release.release();
    await done;
    expect(fake.closed).toBe(true);
    expect(calls).toBe(1);
    await expect(lstat(f.lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { release.release(); await rm(f.root, { recursive: true, force: true }); }
});

test('cleanup aggregation retains the original failure identity and cleanup errors', () => {
  const original = new Error('first source failure'), cleanup = new Error('synthetic lock close failure');
  const result = combineEnvironmentCleanupFailure(original, [cleanup]);
  expect(result.cause).toBe(original);
  expect(result.errors).toEqual([original, cleanup]);
});

for (const family of ['project', 'compiler', 'compiler ancestor', 'runtime', 'runtime link', 'runtime link parent', 'dependency']) {
  test(`the ${family} watcher retains its first failure and requests stop once`, () => {
    const emitter = new EventEmitter(), original = new Error(`synthetic ${family}`);
    let calls = 0, reports = 0;
    const stop = { requested: false, request: () => { calls++; } };
    const latch = createWatchFailureLatch(stop, () => { reports++; });
    latch.attach(watcher(emitter as FakeWatcher));
    emitter.emit('error', original); emitter.emit('error', new Error('later'));
    expect(latch.first()?.cause).toBe(original);
    expect(stop.requested).toBe(true);
    expect(calls).toBe(1);
    expect(reports).toBe(1);
  });
}
