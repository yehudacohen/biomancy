// Synthetic EventEmitter watcher handles and temporary actor locks only.
import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { FSWatcher } from 'node:fs';
import { lstat, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createOwnedWatcher, createWatchFailureLatch, WatcherAcquisitionUncertainError } from '../src/runtime-launch.ts';
import { settleRuntimeAndActorLock } from '../src/cli.ts';

class FaultWatcher extends EventEmitter {
  failAt?: 'error' | 'close'; attachment?: Error; closeError?: Error; unrefError?: Error;
  duringClose?: Error; duringSuccessfulAttach?: Error; beforeAttachmentFailure?: Error;
  closeCalls = 0; unrefCalls = 0; closed = false;
  on(name: string | symbol, listener: (...args: any[]) => void): this {
    if (name === this.failAt) {
      if (name === 'close' && this.beforeAttachmentFailure) this.emit('error', this.beforeAttachmentFailure);
      throw this.attachment;
    }
    const result = super.on(name, listener);
    if (name === 'close' && this.duringSuccessfulAttach) this.emit('error', this.duringSuccessfulAttach);
    return result;
  }
  close() {
    this.closeCalls++;
    if (this.duringClose) this.emit('error', this.duringClose);
    if (this.closeError) throw this.closeError;
    this.closed = true; this.emit('close');
  }
  unref() { this.unrefCalls++; if (this.unrefError) throw this.unrefError; return this; }
}
const asWatcher = (value: FaultWatcher) => value as unknown as FSWatcher;
async function actor() { return mkdtemp(path.join(tmpdir(), 'biomancy-watcher-acquisition-')); }

test('both listener attachment failures preserve the returned watcher and original error', () => {
  for (const point of ['error', 'close'] as const) {
    const fake = new FaultWatcher(), original = new Error(`synthetic ${point} attachment`);
    fake.failAt = point; fake.attachment = original;
    const stop = { requested: false }, latch = createWatchFailureLatch(stop, () => {});
    let failure: unknown;
    try { createOwnedWatcher(latch, () => asWatcher(fake)); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(WatcherAcquisitionUncertainError);
    expect((failure as Error).cause).toBe(original);
    expect((failure as WatcherAcquisitionUncertainError).watcher).toBe(asWatcher(fake));
    expect(((failure as WatcherAcquisitionUncertainError).cleanupCause as Error).message).toContain('settlement is unconfirmed');
    expect(fake.closeCalls).toBe(1); expect(fake.closed).toBe(true);
    expect(fake.unrefCalls).toBe(0); expect(stop.requested).toBe(false);
  }
});

test('a returned close without observed settlement still retains the pre-launch lock', async () => {
  const root = await actor();
  try {
    const fake = new FaultWatcher(); fake.failAt = 'close'; fake.attachment = new Error('attachment');
    const latch = createWatchFailureLatch({ requested: false }, () => {});
    let failure: unknown;
    try { createOwnedWatcher(latch, () => asWatcher(fake)); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(WatcherAcquisitionUncertainError);
    expect(fake.closed).toBe(true);
    const lockPath = path.join(root, 'actor.lock'), lock = await open(lockPath, 'wx', 0o600), info = await lock.stat();
    const cleanupFailures: unknown[] = [];
    await settleRuntimeAndActorLock({ launchAttempted: false, lock, lockPath,
      lockStat: { dev: info.dev, ino: info.ino, contents: '' },
      publicationUnsettled: failure instanceof WatcherAcquisitionUncertainError, cleanupFailures });
    expect((await lstat(lockPath)).ino).toBe(info.ino);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('failed close or unref preserves attachment cause and retains the pre-launch lock', async () => {
  for (const point of ['error', 'close'] as const) for (const unrefFails of [false, true]) {
    const root = await actor();
    try {
      const fake = new FaultWatcher(), original = new Error(`synthetic ${point} attachment`);
      const closeError = new Error('synthetic close failure'), unrefError = new Error('synthetic unref failure');
      fake.failAt = point; fake.attachment = original; fake.closeError = closeError;
      if (unrefFails) fake.unrefError = unrefError;
      const latch = createWatchFailureLatch({ requested: false }, () => {});
      let failure: unknown;
      try { createOwnedWatcher(latch, () => asWatcher(fake)); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(WatcherAcquisitionUncertainError);
      expect((failure as Error).cause).toBe(original);
      expect((failure as WatcherAcquisitionUncertainError).stage).toBe('attachment');
      const detail = (failure as WatcherAcquisitionUncertainError).cleanupCause;
      if (unrefFails) {
        expect(detail).toBeInstanceOf(AggregateError);
        expect((detail as AggregateError).cause).toBe(closeError);
        expect((detail as AggregateError).errors).toEqual([closeError, unrefError]);
      } else expect(detail).toBe(closeError);
      expect(fake.unrefCalls).toBe(1); expect(fake.closed).toBe(false);
      const lockPath = path.join(root, 'actor.lock'), lock = await open(lockPath, 'wx', 0o600), info = await lock.stat();
      const cleanupFailures: unknown[] = [];
      await settleRuntimeAndActorLock({ launchAttempted: false, lock, lockPath,
        lockStat: { dev: info.dev, ino: info.ino, contents: '' },
        publicationUnsettled: failure instanceof WatcherAcquisitionUncertainError, cleanupFailures });
      expect(cleanupFailures).toEqual([]);
      expect((await lstat(lockPath)).ino).toBe(info.ino);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('a factory throw preserves its cause and marks an unreturned watcher birth uncertain', () => {
  const original = new Error('synthetic watcher factory failure');
  const latch = createWatchFailureLatch({ requested: false }, () => {});
  let failure: unknown;
  try { createOwnedWatcher(latch, () => { throw original; }); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(WatcherAcquisitionUncertainError);
  expect((failure as Error).cause).toBe(original);
  expect((failure as WatcherAcquisitionUncertainError).stage).toBe('factory');
});

test('a watcher error emitted during failed attachment cleanup remains secondary', () => {
  const fake = new FaultWatcher(), original = new Error('attachment failure'), later = new Error('cleanup event');
  fake.failAt = 'close'; fake.attachment = original; fake.duringClose = later;
  const stop = { requested: false }, latch = createWatchFailureLatch(stop, () => {});
  let failure: unknown;
  try { createOwnedWatcher(latch, () => asWatcher(fake)); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(WatcherAcquisitionUncertainError);
  expect((failure as Error).cause).toBe(original);
  const cleanup = (failure as WatcherAcquisitionUncertainError).cleanupCause as AggregateError;
  expect(cleanup.errors[0]).toBe(later);
  expect((cleanup.errors[1] as Error).message).toContain('settlement is unconfirmed');
  expect(latch.first()).toBeUndefined(); expect(stop.requested).toBe(false);
});

test('an early watcher error remains primary if a later listener attachment throws', () => {
  const fake = new FaultWatcher(), early = new Error('earlier watcher error');
  const attachment = new Error('later attachment failure'), closeError = new Error('close failure');
  fake.failAt = 'close'; fake.attachment = attachment; fake.beforeAttachmentFailure = early; fake.closeError = closeError;
  const latch = createWatchFailureLatch({ requested: false }, () => {});
  let failure: unknown;
  try { createOwnedWatcher(latch, () => asWatcher(fake)); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(WatcherAcquisitionUncertainError);
  expect((failure as Error).cause).toBe(early);
  expect(((failure as WatcherAcquisitionUncertainError).cleanupCause as AggregateError).errors).toEqual([attachment, closeError]);
  expect(fake.unrefCalls).toBe(1);
});

test('an error delivered reentrantly during successful attachment is reported after both listeners are installed', () => {
  const fake = new FaultWatcher(), original = new Error('early watcher error');
  fake.duringSuccessfulAttach = original;
  const stop = { requested: false }, latch = createWatchFailureLatch(stop, () => {});
  expect(createOwnedWatcher(latch, () => asWatcher(fake))).toBe(asWatcher(fake));
  expect(latch.first()?.cause).toBe(original); expect(stop.requested).toBe(true);
  latch.close(asWatcher(fake));
});
