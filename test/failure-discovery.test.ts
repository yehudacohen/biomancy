// In-process error graphs and temporary actor locks only.
import { expect, test } from 'bun:test';
import { lstat, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertProjectWatchCoverage, CommandCustodyUnsettledError, classifyCaughtEnvironmentFailure, combineEnvironmentCleanupFailure,
  createFirstFailureCapture, createWatchRefreshQueue, FailureClassificationUncertainError, finalizeEnvironmentFailures,
  notifyEnvironmentFailure, reportCliFailure, reportCliFailureExitCode, reportWatchRefreshFailure, settleRuntimeAndActorLock } from '../src/cli.ts';
import { createWatchFailureLatch, WatcherAcquisitionUncertainError } from '../src/runtime-launch.ts';
import type { CustodySummary } from '../src/custody-parent.ts';

function markers() {
  const summary = { scanSettled: true, failed: false, intentsAcknowledged: 2, pidsRegistered: 1, acknowledgedWithoutPid: 1 } as CustodySummary;
  const custody = new CommandCustodyUnsettledError(summary, true);
  const watcher = new WatcherAcquisitionUncertainError(new Error('private watcher'), 'attachment', [new Error('private cleanup')]);
  return { custody, watcher };
}
function opaque() {
  return new Proxy(new Error('private proxy value'), { getPrototypeOf() { throw new Error('private proxy trap'); } });
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
function checkStatuses(error: unknown) {
  const lines: string[] = [], result = reportCliFailure(error, (line) => { lines.push(line); });
  expect(result.error).toBe(error);
  expect(result.custodyReport).toBe('local-call-returned');
  expect(result.watcherReport).toBe('local-call-returned');
  expect(result.discoveryReport).toBe('unknown-local-call-returned');
  expect(JSON.parse(lines[0]!)).toMatchObject({ type: 'biomancy-command-custody-unsettled', launchAttempted: true,
    scanSettled: true, failed: false, intentsAcknowledged: 2, pidsRegistered: 1, acknowledgedWithoutPid: 1,
    observationOnly: true, buildCustody: 'unverified', actorLock: 'retention-required' });
  expect(JSON.parse(lines[1]!)).toEqual({ type: 'biomancy-watcher-acquisition-uncertain', stage: 'attachment',
    watcherSettlement: 'unverified', actorLock: 'retention-required' });
  expect(JSON.parse(lines[2]!)).toEqual({ type: 'biomancy-lifecycle-details-unknown',
    observationOnly: true, actorLock: 'retention-required' });
  expect(lines[3]).toBe('Environment failed; lifecycle custody requires review');
  expect(lines.join('\n')).not.toContain('private');
}

for (const order of ['opaque-first', 'opaque-last'] as const) {
  test(`accessible sibling statuses survive ${order}`, () => {
    const { custody, watcher } = markers(), original = new Error('private original');
    const siblings = order === 'opaque-first' ? [opaque(), custody, watcher] : [custody, watcher, opaque()];
    const error = new AggregateError(siblings, 'private outer', { cause: original });
    expect(error.cause).toBe(original);
    checkStatuses(error);
    for (const target of ['biomancy-command-custody-unsettled', 'biomancy-watcher-acquisition-uncertain', 'biomancy-lifecycle-details-unknown']) {
      const output: string[] = [];
      const write = (line: string) => {
        if (line.startsWith('{') && JSON.parse(line).type === target) throw new Error('private logger failure');
        output.push(line);
      };
      const result = reportCliFailure(error, write);
      expect(result.error).toBe(error);
      expect([result.custodyReport, result.watcherReport, result.discoveryReport]).toContain('failed');
      expect(output.join('\n')).not.toContain('private original');
      expect(reportCliFailureExitCode(error, write)).toBe(2);
    }
  });
}

test('an inaccessible cause does not hide aggregate children or invoke a getter', () => {
  const { custody, watcher } = markers(), error = new AggregateError([custody, watcher], 'private outer');
  let calls = 0;
  Object.defineProperty(error, 'cause', { get() { calls++; throw new Error('private getter'); } });
  checkStatuses(error); expect(calls).toBe(0);
});

test('an inaccessible array entry does not hide sibling markers', () => {
  const { custody, watcher } = markers(), entries: unknown[] = [custody, null, watcher];
  let calls = 0;
  Object.defineProperty(entries, '1', { get() { calls++; throw new Error('private getter'); }, configurable: true });
  const error = new AggregateError([], 'private outer');
  Object.defineProperty(error, 'errors', { value: entries });
  checkStatuses(error); expect(calls).toBe(0);
});

test('a proxy aggregate array is unknown without traps while a safe own cause remains visible', () => {
  const { custody, watcher } = markers();
  let traps = 0;
  const entries = new Proxy([watcher], { getOwnPropertyDescriptor(target, key) {
    traps++;
    if (key === 'length') return { value:0, writable:true, enumerable:false, configurable:false };
    return Reflect.getOwnPropertyDescriptor(target, key);
  } });
  const error = new AggregateError([], 'private outer', { cause:custody });
  Object.defineProperty(error, 'errors', { value: entries });
  const lines: string[] = [], result = reportCliFailure(error, (line) => { lines.push(line); });
  expect(result.custodyReport).toBe('local-call-returned');
  expect(result.watcherReport).toBe('not-needed');
  expect(result.discoveryReport).toBe('unknown-local-call-returned');
  expect(lines.join('\n')).not.toContain('private');
  expect(traps).toBe(0);
});

for (const order of ['deep-first', 'marker-first'] as const) {
  test(`queued marker precedes a deep ${order} branch within the bound`, () => {
    const { custody } = markers();
    let deep: Error = new Error('private leaf');
    for (let index = 0; index < 150; index++) deep = new Error('private nested', { cause: deep });
    const error = new AggregateError(order === 'deep-first' ? [deep, custody] : [custody, deep], 'private outer');
    const lines: string[] = [], result = reportCliFailure(error, (line) => { lines.push(line); });
    expect(result.custodyReport).toBe('local-call-returned');
    expect(result.discoveryReport).toBe('unknown-local-call-returned');
    expect(JSON.parse(lines[0]!).intentsAcknowledged).toBe(2);
    expect(lines.join('\n')).not.toContain('private');
  });
}

test('opaque caught value retains custody and survives cleanup and final aggregation', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-caught-proxy-'));
  const original = opaque(), secondary: unknown[] = [], cleanup = [new Error('private cleanup')];
  try {
    expect(classifyCaughtEnvironmentFailure(original, false, false, secondary)).toBe(true);
    expect(secondary).toHaveLength(1); expect(secondary[0]).toBeInstanceOf(FailureClassificationUncertainError);
    expect(classifyCaughtEnvironmentFailure(new Error('ordinary'), false, false, [])).toBe(false);
    const lockPath = path.join(root, 'actor.lock'), lock = await open(lockPath, 'wx', 0o600), info = await lock.stat();
    await settleRuntimeAndActorLock({ launchAttempted: false, lock, lockPath,
      lockStat: { dev: info.dev, ino: info.ino, contents: '' }, publicationUnsettled: true, cleanupFailures: cleanup });
    expect((await lstat(lockPath)).ino).toBe(info.ino);
    const final = finalizeEnvironmentFailures({ runFailed: true, runFailure: original, asynchronous: [], secondary, cleanup });
    expect((final!.error as AggregateError).cause).toBe(original);
    expect((final!.error as AggregateError).errors[0]).toBe(original);
    expect((final!.error as Error).message).toContain('uninspectable failure');
    const lines: string[] = [], result = reportCliFailure(final!.error, (line) => { lines.push(line); });
    expect(result.discoveryReport).toBe('unknown-local-call-returned');
    expect(lines.join('\n')).not.toContain('private');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('opaque classification remains visible without invoking its prototype trap', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-one-shot-classification-'));
  const original = new Error('private original'), trap = new Error('private one-shot trap');
  let inspections = 0;
  const thrown = new Proxy(original, { getPrototypeOf(target) {
    if (inspections++ === 0) throw trap;
    return Reflect.getPrototypeOf(target);
  } });
  try {
    const secondary: unknown[] = [];
    expect(classifyCaughtEnvironmentFailure(thrown, false, false, secondary)).toBe(true);
    expect(secondary).toHaveLength(1); expect(secondary[0]).toBeInstanceOf(FailureClassificationUncertainError);
    const lockPath = path.join(root, 'actor.lock'), lock = await open(lockPath, 'wx', 0o600), info = await lock.stat();
    const cleanup: unknown[] = [];
    await settleRuntimeAndActorLock({ launchAttempted: false, lock, lockPath,
      lockStat: { dev: info.dev, ino: info.ino, contents: '' }, publicationUnsettled: true, cleanupFailures: cleanup });
    expect((await lstat(lockPath)).ino).toBe(info.ino);
    const final = finalizeEnvironmentFailures({ runFailed: true, runFailure: thrown, asynchronous: [], secondary, cleanup });
    expect((final!.error as AggregateError).cause).toBe(thrown);
    expect((final!.error as AggregateError).errors[0]).toBe(thrown);
    const lines: string[] = [], result = reportCliFailure(final!.error, (line) => { lines.push(line); });
    expect(inspections).toBe(0);
    expect(result.error).toBe(final!.error);
    expect(result.custodyReport).toBe('not-needed'); expect(result.watcherReport).toBe('not-needed');
    expect(result.discoveryReport).toBe('unknown-local-call-returned');
    expect(JSON.parse(lines[0]!)).toEqual({ type: 'biomancy-lifecycle-details-unknown',
      observationOnly: true, actorLock: 'retention-required' });
    expect(lines[1]).toBe('Environment failed; lifecycle custody requires review');
    expect(lines.join('\n')).not.toContain(original.message); expect(lines.join('\n')).not.toContain(trap.message);
    expect(reportCliFailureExitCode(final!.error, () => { throw new Error('output failed'); })).toBe(2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a timer-driven refresh with an uninspectable failure requests stop and retains custody', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-refresh-classification-'));
  const entered = gate(), release = gate(), stopped = gate(), first = createFirstFailureCapture();
  const original = new Error('private refresh failure'), trap = new Error('private one-shot trap');
  let inspections = 0, requested = false, retained = false;
  const thrown = new Proxy(original, { getPrototypeOf(target) {
    if (inspections++ === 0) throw trap;
    return Reflect.getPrototypeOf(target);
  } });
  const secondary: unknown[] = [];
  const queue = createWatchRefreshQueue(async () => { entered.release(); await release.promise; throw thrown; },
    (error) => reportWatchRefreshFailure(error, {
      stopping: () => requested,
      uncertain: () => { retained = true; secondary.push(new FailureClassificationUncertainError()); },
      signal: (failure) => notifyEnvironmentFailure(failure, {
        remember: first.remember, log() { if (failure instanceof Error) void failure.message; },
        stop() { requested = true; stopped.release(); }, secondary(error) { secondary.push(error); },
      }),
      secondary(error) { secondary.push(error); },
    }), 0);
  try {
    queue.schedule(); await entered.promise; release.release(); await stopped.promise;
    await queue.stopAndSettle();
    expect(first.firstOr(undefined)).toBe(thrown); expect(queue.failure()?.error).toBe(thrown);
    expect(requested).toBe(true); expect(retained).toBe(true);
    expect(secondary[0]).toBeInstanceOf(FailureClassificationUncertainError);
    const lockPath = path.join(root, 'actor.lock'), lock = await open(lockPath, 'wx', 0o600), info = await lock.stat();
    const cleanup: unknown[] = [];
    await settleRuntimeAndActorLock({ launchAttempted: false, lock, lockPath,
      lockStat: { dev: info.dev, ino: info.ino, contents: '' }, publicationUnsettled: retained, cleanupFailures: cleanup });
    expect((await lstat(lockPath)).ino).toBe(info.ino);
    const final = finalizeEnvironmentFailures({ runFailed: false, runFailure: undefined, asynchronous: first.all(), secondary, cleanup });
    expect((final!.error as AggregateError).cause).toBe(thrown);
    const lines: string[] = [], result = reportCliFailure(final!.error, (line) => { lines.push(line); });
    expect(result.custodyReport).toBe('not-needed'); expect(result.watcherReport).toBe('not-needed');
    expect(result.discoveryReport).toBe('unknown-local-call-returned');
    expect(lines.join('\n')).not.toContain(original.message); expect(lines.join('\n')).not.toContain(trap.message);
  } finally { release.release(); await queue.stopAndSettle(); await rm(root, { recursive: true, force: true }); }
});

test('refresh suppression requires a safely identified intentional stop', () => {
  const stop = { requested: true }, latch = createWatchFailureLatch(stop, () => {});
  let intentional: unknown;
  try { assertProjectWatchCoverage(undefined, latch, stop, true); } catch (error) { intentional = error; }
  let signals = 0, unknown = 0;
  const actions = { stopping: () => true, uncertain: () => { unknown++; }, signal: () => { signals++; }, secondary: () => {} };
  reportWatchRefreshFailure(intentional, actions);
  expect(signals).toBe(0); expect(unknown).toBe(0);
  reportWatchRefreshFailure(intentional, { ...actions, stopping: () => false });
  expect(signals).toBe(1);
  const secondary: unknown[] = [], markerFailure = new Error('private marker failure'), value = opaque();
  let delivered: unknown;
  reportWatchRefreshFailure(value, { stopping: () => true, uncertain() { throw markerFailure; },
    signal(error) { delivered = error; }, secondary(error) { secondary.push(error); } });
  expect(delivered).toBe(value); expect(secondary).toEqual([markerFailure]);
});

test('final aggregation bounds cycles and does not invoke failure accessors', () => {
  const cycle = new AggregateError([], 'private cyclic aggregate'); cycle.errors.push(cycle);
  const cyclic = combineEnvironmentCleanupFailure(cycle, [new Error('private cleanup')]);
  expect(cyclic.cause).toBe(cycle); expect(cyclic.message).toContain('uninspectable failure');
  let calls = 0;
  const accessor = new Error('private error');
  Object.defineProperty(accessor, 'message', { get() { calls++; throw new Error('private getter'); } });
  const result = combineEnvironmentCleanupFailure(accessor, [new Error('private cleanup')]);
  expect(result.cause).toBe(accessor); expect(result.message).toContain('uninspectable failure');
  expect(calls).toBe(0); expect(result.message).not.toContain('private');
  for (const key of ['name', 'code', 'errors'] as const) {
    const failure = key === 'errors' ? new AggregateError([], 'private error') : new Error('private error');
    Object.defineProperty(failure, key, { get() { calls++; throw new Error('private getter'); } });
    const guarded = combineEnvironmentCleanupFailure(failure, [new Error('private cleanup')]);
    expect(guarded.cause).toBe(failure); expect(guarded.message).toContain('uninspectable failure');
    expect(guarded.message).not.toContain('private');
  }
  expect(calls).toBe(0);
  let deep: Error = new Error('private leaf');
  for (let index = 0; index < 40; index++) deep = new AggregateError([deep], 'private nested');
  const bounded = combineEnvironmentCleanupFailure(deep, [new Error('private cleanup')]);
  expect(bounded.cause).toBe(deep); expect(bounded.message).toContain('uninspectable failure');
});
