// Synthetic filesystem records, fake watcher and fake interval only.
import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { FSWatcher } from 'node:fs';
import { lstat, mkdtemp, open, readFile, realpath, rm, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CommandCustodyCleanupError, createCommandCustodyParent, publishExact, type CommandCustodyParent } from '../src/custody-parent.ts';
import { CommandCustodyUnsettledError, createCustodyStopReport, createFirstFailureCapture, finalizeEnvironmentFailures, notifyEnvironmentFailure,
  classifyCaughtEnvironmentFailure, reportCliFailure, reportCliFailureExitCode, reportSettledEnvironmentStop,
  settleActorLock, settleCommandCustody, settleRuntimeAndActorLock } from '../src/cli.ts';

class FakeWatcher extends EventEmitter {
  closeCalls = 0; unrefCalls = 0; closed = false;
  closeError?: Error; unrefError?: Error;
  close() { this.closeCalls++; if (this.closeError) throw this.closeError; this.closed = true; this.emit('close'); }
  unref() { this.unrefCalls++; if (this.unrefError) throw this.unrefError; return this; }
}
const asWatcher = (value: FakeWatcher) => value as unknown as FSWatcher;
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
async function actor() { return realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-custody-failure-'))); }
function fixtureOperations(fake: FakeWatcher, beforeScan?: () => Promise<void>, closeTimeoutMs?: number) {
  let tick: (() => void) | undefined, clears = 0, timerUnrefs = 0;
  let clearError: Error | undefined, timerUnrefError: Error | undefined;
  const token = { unref() { timerUnrefs++; if (timerUnrefError) throw timerUnrefError; } } as unknown as ReturnType<typeof setInterval>;
  return {
    operations: {
      watch(_directory: string, changed: () => void) { fake.on('change', changed); return asWatcher(fake); },
      setInterval(changed: () => void, milliseconds: number) { expect(milliseconds).toBe(500); tick = changed; return token; },
      clearInterval(value: ReturnType<typeof setInterval>) { expect(value).toBe(token); clears++; if (clearError) throw clearError; },
      beforeScan,
      closeTimeoutMs,
    },
    tick() { tick?.(); },
    failClear(error: Error) { clearError = error; },
    failTimerUnref(error: Error) { timerUnrefError = error; },
    counts: () => ({ clears, timerUnrefs }),
  };
}
async function bind(root: string, parent: CommandCustodyParent) {
  const markerName = '.biomancy-command-custody-11111111-1111-4111-8111-111111111111.json';
  const contents = JSON.stringify({ pid: process.pid, commandCustodyMarker: markerName }) + '\n';
  const lockPath = path.join(root, '.biomancy-dev.lock');
  const lock = await open(lockPath, 'wx', 0o600);
  let stat: { dev: number; ino: number };
  try { await lock.writeFile(contents); await lock.sync(); stat = await lock.stat(); } finally { await lock.close(); }
  await parent.recordLaunch({ environmentPid: process.pid, markerName,
    actorLock: { device: stat.dev, inode: stat.ino, contents },
    runtime: { path: '/synthetic/bun', stat: 'synthetic', sha256: 'a'.repeat(64) },
    project: '/synthetic/project', targetId: 'synthetic' });
  return { lockPath, contents, stat };
}
async function waitFor(file: string) {
  for (let i = 0; i < 100; i++) {
    try { await lstat(file); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('Synthetic custody record was not observed');
}

test('shared custody writer preserves the first operation failure when close also fails', async () => {
  const root = await actor();
  try {
    for (const stage of ['stat', 'write', 'sync', 'link'] as const) {
      for (const closeFails of [false, true]) {
        const primary = new Error(`private ${stage} failure`), closeFailure = new Error('private close failure');
        let closes = 0;
        const handle = {
          async stat() { if (stage === 'stat') throw primary; return { isFile: () => true, dev: 1, ino: 2 }; },
          async writeFile() { if (stage === 'write') throw primary; },
          async sync() { if (stage === 'sync') throw primary; },
          async close() { closes++; if (closeFails) throw closeFailure; },
        } as unknown as Pick<FileHandle, 'stat' | 'writeFile' | 'sync' | 'close'>;
        const failure = await publishExact(root, 'synthetic.ack', {}, {
          async open() { return handle; },
          async link() { if (stage === 'link') throw primary; },
        }).then(() => undefined, (error: unknown) => error);
        expect(closes).toBe(1);
        if (closeFails) {
          expect(failure).toBeInstanceOf(AggregateError);
          expect((failure as AggregateError).cause).toBe(primary);
          expect((failure as AggregateError).errors).toEqual([primary, closeFailure]);
        } else expect(failure).toBe(primary);
      }
    }
    const closeFailure = new Error('private close only');
    const handle = {
      async stat() { return { isFile: () => true, dev: 1, ino: 2 }; },
      async writeFile() {}, async sync() {}, async close() { throw closeFailure; },
    } as unknown as Pick<FileHandle, 'stat' | 'writeFile' | 'sync' | 'close'>;
    const failure = await publishExact(root, 'synthetic.ack', {}, { async open() { return handle; }, async link() {} })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBe(closeFailure);
    const undefinedFailure = {
      async stat() { return { isFile: () => true, dev: 1, ino: 2 }; },
      async writeFile() { throw undefined; }, async sync() {}, async close() { throw closeFailure; },
    } as unknown as Pick<FileHandle, 'stat' | 'writeFile' | 'sync' | 'close'>;
    const combined = await publishExact(root, 'synthetic.ack', {}, { async open() { return undefinedFailure; }, async link() {} })
      .then(() => undefined, (error: unknown) => error);
    expect(combined).toBeInstanceOf(AggregateError);
    expect((combined as AggregateError).cause).toBeUndefined();
    expect((combined as AggregateError).errors).toEqual([undefined, closeFailure]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('producer delivers its original failure once despite close, unref and timer cleanup failures', async () => {
  const root = await actor(), fake = new FakeWatcher(), entered = gate(), release = gate();
  const original = new Error('synthetic watcher failure'), closeError = new Error('close failed');
  const unrefError = new Error('watcher unref failed'), clearError = new Error('timer clear failed');
  const timerUnrefError = new Error('timer unref failed');
  let scans = 0;
  const ops = fixtureOperations(fake, async () => { scans++; entered.release(); await release.promise; });
  fake.closeError = closeError; fake.unrefError = unrefError;
  ops.failClear(clearError); ops.failTimerUnref(timerUnrefError);
  const owner = createFirstFailureCapture();
  let deliveries = 0, stop = false, reports = 0;
  try {
    const parent = await createCommandCustodyParent(root, (cause) => {
      deliveries++;
      notifyEnvironmentFailure(new Error('Command registration is unavailable', { cause }), {
        remember: owner.remember, log() { reports++; }, stop() { stop = true; }, secondary() {},
      });
    }, ops.operations);
    await bind(root, parent);
    await entered.promise;
    fake.emit('error', original);
    fake.emit('error', new Error('later'));
    fake.emit('change'); ops.tick();
    expect(deliveries).toBe(1); expect(stop).toBe(true); expect(reports).toBe(1);
    expect((owner.firstOr(undefined) as Error).cause).toBe(original);
    expect(fake.closed).toBe(false); expect(fake.unrefCalls).toBeGreaterThan(0);
    expect(ops.counts().clears).toBeGreaterThan(0); expect(ops.counts().timerUnrefs).toBeGreaterThan(0);
    release.release();
    const error = await parent.close().then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(CommandCustodyCleanupError);
    expect((error as Error).cause).toBe(original);
    const detail = (error as CommandCustodyCleanupError).cleanupCause as AggregateError;
    expect(detail.errors).toContain(closeError); expect(detail.errors).toContain(unrefError);
    expect(detail.errors).toContain(clearError); expect(detail.errors).toContain(timerUnrefError);
    expect(Object.keys(error as object)).not.toContain('cleanupCause');
    expect(deliveries).toBe(1);
    expect(scans).toBe(1);
  } finally { release.release(); await rm(root, { recursive: true, force: true }); }
});

test('a scan rejecting after the first watcher failure is retained without a second owner delivery', async () => {
  const root = await actor(), fake = new FakeWatcher(), entered = gate(), release = gate();
  const original = new Error('first watcher failure'), later = new Error('late scan failure');
  const ops = fixtureOperations(fake, async () => { entered.release(); await release.promise; throw later; });
  let deliveries = 0, delivered: unknown;
  try {
    const parent = await createCommandCustodyParent(root, (cause) => { deliveries++; delivered = cause; }, ops.operations);
    await bind(root, parent);
    await entered.promise;
    fake.emit('error', original);
    const closing = parent.close().then(() => undefined, (error: unknown) => error);
    release.release();
    const error = await closing;
    expect(deliveries).toBe(1); expect(delivered).toBe(original);
    expect(error).toBeInstanceOf(CommandCustodyCleanupError);
    expect((error as Error).cause).toBe(original);
    expect((error as CommandCustodyCleanupError).cleanupCause).toBe(later);
    expect((error as CommandCustodyCleanupError).scanSettled).toBe(true);
  } finally { release.release(); await rm(root, { recursive: true, force: true }); }
});

test('close failure gates later events, unreferences the live watcher, and waits for scans', async () => {
  const root = await actor(), fake = new FakeWatcher(), enteredOne = gate(), enteredTwo = gate();
  const releaseOne = gate(), releaseTwo = gate();
  const closeError = new Error('synthetic close failure'); fake.closeError = closeError;
  let scans = 0, delivery: unknown, deliveries = 0;
  const ops = fixtureOperations(fake, async () => {
    scans++;
    if (scans === 1) { enteredOne.release(); await releaseOne.promise; }
    if (scans === 2) { enteredTwo.release(); await releaseTwo.promise; }
  });
  try {
    const parent = await createCommandCustodyParent(root, (cause) => { deliveries++; delivery = cause; }, ops.operations);
    await bind(root, parent);
    await enteredOne.promise;
    let settled = false;
    const closing = parent.close().then(() => undefined, (failure: unknown) => failure).then((result) => { settled = true; return result; });
    await Promise.resolve();
    expect(deliveries).toBe(1); expect(delivery).toBe(closeError);
    expect(ops.counts().clears).toBe(1); expect(fake.unrefCalls).toBe(1); expect(fake.closed).toBe(false);
    expect(settled).toBe(false);
    releaseOne.release(); await enteredTwo.promise;
    fake.emit('change'); ops.tick();
    releaseTwo.release();
    const error = await closing;
    expect(scans).toBe(2);
    expect(error).toBeInstanceOf(CommandCustodyCleanupError);
    expect((error as Error).cause).toBe(closeError);
    expect(deliveries).toBe(1);
  } finally { releaseOne.release(); releaseTwo.release(); await rm(root, { recursive: true, force: true }); }
});

test('interval fallback and final scan still settle an acknowledged PID after admission stops', async () => {
  const root = await actor(), fake = new FakeWatcher(), ops = fixtureOperations(fake);
  try {
    const parent = await createCommandCustodyParent(root, () => { throw new Error('unexpected failure'); }, ops.operations);
    await bind(root, parent);
    // The custody watcher has no unexpected-close failure policy: its existing
    // independent interval still schedules a scan when the watcher is gone.
    fake.close();
    const id = '22222222-2222-4222-8222-222222222222';
    await writeFile(path.join(parent.directory, `${id}.intent.json`), JSON.stringify({ version: 1, id, phase: 'intent' }) + '\n');
    ops.tick();
    await waitFor(path.join(parent.directory, `${id}.intent.ack`));
    parent.stopAccepting();
    await writeFile(path.join(parent.directory, `${id}.started.json`), JSON.stringify({ version: 1, id, phase: 'started', pid: 32123 }) + '\n');
    const summary = await parent.close();
    expect(summary).toMatchObject({ intentsAcknowledged: 1, pidsRegistered: 1, acknowledgedWithoutPid: 0,
      scanSettled: true, failed: false, buildSettlement: 'unverified' });
    expect(JSON.parse(await readFile(path.join(parent.directory, `${id}.started.ack`), 'utf8')).pid).toBe(32123);
    const cleanupFailures: unknown[] = [];
    await settleCommandCustody(parent, false, cleanupFailures);
    expect(cleanupFailures[0]).toBeInstanceOf(CommandCustodyUnsettledError);
    const lockPath = path.join(root, '.biomancy-dev.lock'), contents = await readFile(lockPath, 'utf8');
    const lock = await open(lockPath, 'r+'), info = await lock.stat();
    await settleRuntimeAndActorLock({ launchAttempted: false, lock, lockPath,
      lockStat: { dev: info.dev, ino: info.ino, contents }, publicationUnsettled: false, cleanupFailures });
    expect((await lstat(lockPath)).ino).toBe(info.ino);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a clean settled zero-ACK producer summary permits pre-launch lock release', async () => {
  const root = await actor(), fake = new FakeWatcher(), ops = fixtureOperations(fake);
  try {
    const parent = await createCommandCustodyParent(root, () => {}, ops.operations);
    const binding = await bind(root, parent);
    const lock = await open(binding.lockPath, 'r+'), info = await lock.stat();
    const cleanupFailures: unknown[] = [];
    await settleCommandCustody(parent, false, cleanupFailures);
    expect(cleanupFailures).toEqual([]);
    await settleRuntimeAndActorLock({ launchAttempted: false, lock, lockPath: binding.lockPath,
      lockStat: { dev: info.dev, ino: info.ino, contents: binding.contents }, publicationUnsettled: false, cleanupFailures });
    expect(cleanupFailures).toEqual([]);
    await expect(lstat(binding.lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an in-flight custody scan that misses the deadline retains the pre-launch lock', async () => {
  const root = await actor(), fake = new FakeWatcher(), entered = gate(), release = gate(), finished = gate();
  const ops = fixtureOperations(fake, async () => { entered.release(); await release.promise; finished.release(); }, 20);
  try {
    const parent = await createCommandCustodyParent(root, () => {}, ops.operations);
    const binding = await bind(root, parent);
    await entered.promise;
    const lock = await open(binding.lockPath, 'r+'), info = await lock.stat();
    const cleanupFailures: unknown[] = [];
    await settleCommandCustody(parent, false, cleanupFailures);
    expect(cleanupFailures[0]).toBeInstanceOf(CommandCustodyUnsettledError);
    const summary = (cleanupFailures[0] as CommandCustodyUnsettledError).summary;
    expect(summary).toMatchObject({ scanSettled: false, failed: true, intentsAcknowledged: 0, pidsRegistered: 0 });
    await settleRuntimeAndActorLock({ launchAttempted: false, lock, lockPath: binding.lockPath,
      lockStat: { dev: info.dev, ino: info.ino, contents: binding.contents }, publicationUnsettled: false, cleanupFailures });
    expect((await lstat(binding.lockPath)).ino).toBe(info.ino);
    release.release(); await finished.promise;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  } finally { release.release(); await rm(root, { recursive: true, force: true }); }
});

test('a failed zero-count custody summary does not permit pre-launch lock release', async () => {
  const root = await actor(), fake = new FakeWatcher(), failed = gate(), ops = fixtureOperations(fake);
  try {
    const parent = await createCommandCustodyParent(root, () => { failed.release(); }, ops.operations);
    const binding = await bind(root, parent);
    const id = '33333333-3333-4333-8333-333333333333';
    await writeFile(path.join(parent.directory, `${id}.intent.json`), 'invalid synthetic request');
    ops.tick(); await failed.promise;
    const lock = await open(binding.lockPath, 'r+'), info = await lock.stat();
    const cleanupFailures: unknown[] = [];
    await settleCommandCustody(parent, false, cleanupFailures);
    expect(cleanupFailures[0]).toBeInstanceOf(CommandCustodyUnsettledError);
    expect((cleanupFailures[0] as CommandCustodyUnsettledError).summary).toMatchObject({
      failed: true, scanSettled: true, intentsAcknowledged: 0, pidsRegistered: 0,
    });
    await settleRuntimeAndActorLock({ launchAttempted: false, lock, lockPath: binding.lockPath,
      lockStat: { dev: info.dev, ino: info.ino, contents: binding.contents }, publicationUnsettled: false, cleanupFailures });
    expect((await lstat(binding.lockPath)).ino).toBe(info.ino);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a malformed pre-launch summary cannot be treated as clean', async () => {
  const cleanupFailures: unknown[] = [];
  const incomplete = { scanSettled: true, intentsAcknowledged: 0, pidsRegistered: 0, acknowledgedWithoutPid: 0 };
  await settleCommandCustody({ close: async () => incomplete as unknown as Awaited<ReturnType<CommandCustodyParent['close']>> }, false, cleanupFailures);
  expect(cleanupFailures[0]).toBeInstanceOf(CommandCustodyUnsettledError);
});

test('a failed or unsettled summary remains reportable after an attempted launch', async () => {
  for (const partial of [{ scanSettled: false, failed: false }, { scanSettled: true, failed: true }]) {
    const cleanupFailures: unknown[] = [];
    const original = new Error('synthetic launch failure');
    const summary = { ...partial, intentsAcknowledged: 0, pidsRegistered: 0, acknowledgedWithoutPid: 0 };
    await settleCommandCustody({ close: async () => summary as unknown as Awaited<ReturnType<CommandCustodyParent['close']>> }, true, cleanupFailures);
    expect(cleanupFailures[0]).toBeInstanceOf(CommandCustodyUnsettledError);
    expect((cleanupFailures[0] as CommandCustodyUnsettledError).summary).toBe(summary);
    const final = finalizeEnvironmentFailures({ runFailed: true, runFailure: original, asynchronous: [], secondary: [], cleanup: cleanupFailures });
    expect((final!.error as AggregateError).cause).toBe(original);
    expect((final!.error as AggregateError).errors).toEqual([original, cleanupFailures[0]]);
  }
});

test('a producer close rejection reports unknown custody without replacing either cause', async () => {
  const root = await actor(), fake = new FakeWatcher(), ops = fixtureOperations(fake);
  const closeFailure = new Error('private watcher close failure'), original = new Error('private launch failure');
  fake.closeError = closeFailure;
  try {
    const parent = await createCommandCustodyParent(root, () => {}, ops.operations);
    const binding = await bind(root, parent), cleanup: unknown[] = [];
    await settleCommandCustody(parent, true, cleanup, false);
    expect(cleanup).toHaveLength(2);
    expect(cleanup[0]).toBeInstanceOf(CommandCustodyCleanupError);
    expect((cleanup[0] as Error).cause).toBe(closeFailure);
    expect(cleanup[1]).toBeInstanceOf(CommandCustodyUnsettledError);
    expect((cleanup[1] as CommandCustodyUnsettledError).summary).toBeUndefined();
    const lock = await open(binding.lockPath, 'r+'), info = await lock.stat();
    await settleRuntimeAndActorLock({ launchAttempted: true, lock, lockPath: binding.lockPath,
      lockStat: { dev: info.dev, ino: info.ino, contents: binding.contents }, publicationUnsettled: false, cleanupFailures: cleanup });
    expect((await lstat(binding.lockPath)).ino).toBe(info.ino);
    const final = finalizeEnvironmentFailures({ runFailed: true, runFailure: original, asynchronous: [], secondary: [], cleanup });
    expect((final!.error as AggregateError).cause).toBe(original);
    expect((final!.error as AggregateError).errors).toEqual([original, cleanup[0], cleanup[1]]);
    const lines: string[] = [], reported = reportCliFailure(final!.error, (line) => { lines.push(line); });
    expect(reported.custodyReport).toBe('unknown-local-call-returned');
    expect(JSON.parse(lines[0]!)).toEqual({ type: 'biomancy-command-custody-unsettled', launchAttempted: true,
      scanSettled: null, failed: null, intentsAcknowledged: null, pidsRegistered: null, acknowledgedWithoutPid: null,
      observationOnly: true, buildCustody: 'unverified', actorLock: 'retention-required' });
    expect(lines.join('\n')).not.toContain(root);
    expect(lines.join('\n')).not.toContain(closeFailure.message);
    expect(lines.join('\n')).not.toContain(original.message);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const mode of ['ack-without-pid', 'registered-pid'] as const) {
  test(`attempted launch reports ${mode} if no stop summary was emitted`, async () => {
    const root = await actor(), fake = new FakeWatcher(), ops = fixtureOperations(fake);
    const original = new Error('synthetic launch failure');
    try {
      const parent = await createCommandCustodyParent(root, () => {}, ops.operations);
      const binding = await bind(root, parent);
      const id = '44444444-4444-4444-8444-444444444444';
      await writeFile(path.join(parent.directory, `${id}.intent.json`), JSON.stringify({ version: 1, id, phase: 'intent' }) + '\n');
      ops.tick(); await waitFor(path.join(parent.directory, `${id}.intent.ack`));
      if (mode === 'registered-pid') {
        await writeFile(path.join(parent.directory, `${id}.started.json`), JSON.stringify({ version: 1, id, phase: 'started', pid: 32123 }) + '\n');
        ops.tick(); await waitFor(path.join(parent.directory, `${id}.started.ack`));
      }
      const summary = await parent.close();
      expect(summary).toMatchObject({ directory: parent.directory, intentsAcknowledged: 1,
        pidsRegistered: mode === 'registered-pid' ? 1 : 0, acknowledgedWithoutPid: mode === 'registered-pid' ? 0 : 1,
        scanSettled: true, failed: false, buildSettlement: 'unverified' });
      expect(summary.directoryDevice).toBeNumber(); expect(summary.directoryInode).toBeNumber();
      const report = createCustodyStopReport(), cleanupFailures: unknown[] = [];
      await settleCommandCustody(parent, true, cleanupFailures, report.reported());
      expect(cleanupFailures).toHaveLength(1);
      const unresolved = cleanupFailures[0] as CommandCustodyUnsettledError;
      expect(unresolved).toBeInstanceOf(CommandCustodyUnsettledError);
      expect(unresolved.summary).toBe(summary);
      expect(Object.keys(unresolved)).not.toContain('summary');
      const lock = await open(binding.lockPath, 'r+'), info = await lock.stat();
      await settleRuntimeAndActorLock({ launchAttempted: true, lock, lockPath: binding.lockPath,
        lockStat: { dev: info.dev, ino: info.ino, contents: binding.contents }, publicationUnsettled: false, cleanupFailures });
      expect((await lstat(binding.lockPath)).ino).toBe(info.ino);
      const final = finalizeEnvironmentFailures({ runFailed: true, runFailure: original, asynchronous: [], secondary: [], cleanup: cleanupFailures });
      expect((final!.error as AggregateError).cause).toBe(original);
      expect((final!.error as AggregateError).errors).toEqual([original, unresolved]);
      const output: string[] = [];
      const cliReport = reportCliFailure(final!.error, (line) => { output.push(line); });
      expect(cliReport.error).toBe(final!.error);
      expect(cliReport.custodyReport).toBe('local-call-returned');
      expect(cliReport.reportingFailures).toEqual([]);
      expect(JSON.parse(output[0]!)).toEqual({ type: 'biomancy-command-custody-unsettled', launchAttempted: true,
        scanSettled: true, failed: false, intentsAcknowledged: 1, pidsRegistered: mode === 'registered-pid' ? 1 : 0,
        acknowledgedWithoutPid: mode === 'registered-pid' ? 0 : 1, observationOnly: true,
        buildCustody: 'unverified', actorLock: 'retention-required' });
      expect(output.join('\n')).not.toContain(root);
      expect(output.join('\n')).not.toContain('32123');
      expect(output.join('\n')).not.toContain(binding.contents);
      expect(output.join('\n')).not.toContain(original.message);
      const finalLogFailure = new Error('synthetic final reporter failure'), fallback: string[] = [];
      let calls = 0;
      const failedCliReport = reportCliFailure(final!.error, (line) => {
        if (calls++ === 0) throw finalLogFailure;
        fallback.push(line);
      });
      expect(failedCliReport.error).toBe(final!.error);
      expect(failedCliReport.custodyReport).toBe('failed');
      expect(failedCliReport.reportingFailures).toEqual([finalLogFailure]);
      expect(fallback[0]).toContain('could not be reported');
      expect((await lstat(binding.lockPath)).ino).toBe(info.ino);

      // An owner can exist yet its stop logger can throw before emitting the summary.
      const logFailure = new Error('synthetic stop log failure'), reportFailures: unknown[] = [];
      let stopFailure: unknown;
      try { reportSettledEnvironmentStop(() => report.emit(summary, () => { throw logFailure; }), reportFailures, () => {}); }
      catch (error) { stopFailure = error; }
      expect(report.reported()).toBe(false);
      expect((stopFailure as AggregateError).cause).toBe(logFailure);
      const later: unknown[] = [stopFailure];
      await settleCommandCustody(parent, true, later, report.reported());
      expect((later[1] as CommandCustodyUnsettledError).summary).toBe(summary);
      const afterLogFailure = finalizeEnvironmentFailures({ runFailed: true, runFailure: original, asynchronous: [], secondary: [], cleanup: later });
      expect((afterLogFailure!.error as AggregateError).cause).toBe(original);
      expect((afterLogFailure!.error as AggregateError).errors).toEqual([original, stopFailure, later[1]]);

      // Normal successful stop output already contains the same observation.
      let writes = 0;
      reportSettledEnvironmentStop(() => report.emit(summary, () => { writes++; }), [], () => {});
      expect(report.reported()).toBe(true); expect(writes).toBe(1);
      const normalCleanup: unknown[] = [];
      await settleCommandCustody(parent, true, normalCleanup, report.reported());
      expect(normalCleanup).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test('a stop log without a custody summary does not count as reporting one', () => {
  const report = createCustodyStopReport();
  reportSettledEnvironmentStop(() => report.emit(undefined, () => {}), [], () => {});
  expect(report.reported()).toBe(false);
});

test('final custody status bounds malformed values and does not expose private fields', () => {
  const original = new Error('private cause /secret/path 12345');
  const summary = { directory: '/secret/path', directoryDevice: 99, directoryInode: 88,
    alchemyLeaderPid: 12345, scanSettled: 'unknown', failed: undefined,
    intentsAcknowledged: 999999, pidsRegistered: -1, acknowledgedWithoutPid: 0 };
  const unresolved = new CommandCustodyUnsettledError(summary as unknown as Awaited<ReturnType<CommandCustodyParent['close']>>, true);
  const combined = finalizeEnvironmentFailures({ runFailed: true, runFailure: original, asynchronous: [], secondary: [], cleanup: [unresolved] });
  const lines: string[] = [], result = reportCliFailure(combined!.error, (line) => { lines.push(line); });
  expect(result.custodyReport).toBe('local-call-returned');
  expect(JSON.parse(lines[0]!)).toEqual({ type: 'biomancy-command-custody-unsettled', launchAttempted: true,
    scanSettled: null, failed: null, intentsAcknowledged: null, pidsRegistered: null, acknowledgedWithoutPid: 0,
    observationOnly: true, buildCustody: 'unverified', actorLock: 'retention-required' });
  expect(lines.join('\n')).not.toContain('/secret/path');
  expect(lines.join('\n')).not.toContain('12345');
  expect((combined!.error as AggregateError).cause).toBe(original);
});

test('nested custody output never prints a raw outer message, even with cycles or failed writers', () => {
  const original = new Error('private original /private/actor'), summary = { scanSettled: true, failed: false,
    intentsAcknowledged: 1, pidsRegistered: 0, acknowledgedWithoutPid: 1 };
  const unresolved = new CommandCustodyUnsettledError(summary as unknown as Awaited<ReturnType<CommandCustodyParent['close']>>, true);
  const inner = new AggregateError([unresolved], 'private inner /private/actor');
  const outer = new AggregateError([inner], 'private outer /private/actor', { cause: original });
  inner.errors.push(outer);
  const lines: string[] = [], result = reportCliFailure(outer, (line) => { lines.push(line); });
  expect(result.error).toBe(outer); expect(outer.cause).toBe(original);
  expect(result.custodyReport).toBe('local-call-returned');
  expect(JSON.parse(lines[0]!).intentsAcknowledged).toBe(1);
  expect(lines[1]).toBe('Environment failed; lifecycle custody requires review');
  expect(lines.join('\n')).not.toContain('/private/actor');
  const logging = new Error('synthetic output failed');
  const failed = reportCliFailure(outer, () => { throw logging; });
  expect(failed.error).toBe(outer); expect(failed.custodyReport).toBe('failed');
  expect(failed.reportingFailures).toEqual([logging, logging, logging]);
  let attempts = 0;
  expect(reportCliFailureExitCode(outer, () => { attempts++; throw logging; })).toBe(2);
  expect(attempts).toBe(3);
  expect(reportCliFailureExitCode(outer, () => {})).toBe(1);
  expect(reportCliFailureExitCode(new Error('ordinary failure'), () => { throw logging; })).toBe(1);
  attempts = 0;
  expect(reportCliFailureExitCode(outer, () => { if (attempts++ > 0) throw logging; })).toBe(1);
});

test('uncertain error discovery emits only bounded unknown status and a neutral line', () => {
  const discoveryFailure = new Error('private discovery failure');
  const inaccessible = new Proxy(new Error('private nested error'), { getPrototypeOf() { throw discoveryFailure; } });
  const oversized = new AggregateError(Array(129).fill(new Error('private nested error')), 'private outer /private/actor');
  const throwing = new AggregateError([inaccessible], 'private outer /private/actor');
  let getterCalls = 0;
  const accessor = new Error('private outer /private/actor');
  Object.defineProperty(accessor, 'cause', { get() { getterCalls++; throw discoveryFailure; } });
  class InheritedCause extends Error {}
  Object.defineProperty(InheritedCause.prototype, 'cause', { get() { getterCalls++; throw discoveryFailure; } });
  const inherited = new InheritedCause('private outer /private/actor');
  for (const original of [oversized, throwing, accessor, inherited]) {
    const lines: string[] = [], result = reportCliFailure(original, (line) => { lines.push(line); });
    expect(result.error).toBe(original);
    expect(result.custodyReport).toBe('not-needed');
    expect(result.discoveryReport).toBe('unknown-local-call-returned');
    expect(JSON.parse(lines[0]!)).toEqual({ type: 'biomancy-lifecycle-details-unknown',
      observationOnly: true, actorLock: 'retention-required' });
    expect(lines[1]).toBe('Environment failed; lifecycle custody requires review');
    expect(lines.join('\n')).not.toContain('/private/actor');
  }
  expect(getterCalls).toBe(0);
});

test('a status-formatting failure falls back to unknown and preserves the private error', () => {
  const original = new Error('private launch failure');
  let traps = 0;
  const summary = new Proxy({}, { get() { traps++; throw new Error('private summary failure'); } });
  const unresolved = new CommandCustodyUnsettledError(summary as unknown as Awaited<ReturnType<CommandCustodyParent['close']>>, true);
  const outer = new AggregateError([unresolved], 'private outer', { cause: original });
  const lines: string[] = [], result = reportCliFailure(outer, (line) => { lines.push(line); });
  expect(result.error).toBe(outer); expect(outer.cause).toBe(original);
  expect(result.custodyReport).toBe('unknown-local-call-returned');
  expect(result.reportingFailures).toHaveLength(1);
  expect(traps).toBe(0);
  expect(JSON.parse(lines[0]!)).toEqual({ type: 'biomancy-command-custody-unknown', launchAttempted: null,
    scanSettled: null, failed: null, intentsAcknowledged: null, pidsRegistered: null, acknowledgedWithoutPid: null,
    observationOnly: true, buildCustody: 'unverified', actorLock: 'retention-required' });
  expect(lines[1]).toBe('Environment failed; lifecycle custody requires review');
  expect(lines.join('\n')).not.toContain('private');
  expect(reportCliFailureExitCode(outer, () => {})).toBe(1);
  expect(reportCliFailureExitCode(outer, () => { throw new Error('write failed'); })).toBe(2);
});

test('unreturned producer failure keeps its original cause and emits unknown custody', async () => {
  const root = await actor(), fake = new FakeWatcher(), setup = new Error('private setup failure');
  const closeFailure = new Error('private watcher close failure'), earlier = new Error('private earlier failure');
  fake.closeError = closeFailure;
  const originalOn = fake.on.bind(fake);
  fake.on = ((name: string | symbol, listener: (...args: any[]) => void) => {
    if (name === 'error') throw setup;
    return originalOn(name, listener);
  }) as typeof fake.on;
  try {
    const error = await createCommandCustodyParent(root, () => {}, fixtureOperations(fake).operations)
      .then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(CommandCustodyCleanupError);
    expect((error as Error).cause).toBe(setup);
    expect((error as CommandCustodyCleanupError).cleanupCause).toBe(closeFailure);
    const secondary: unknown[] = [error];
    expect(classifyCaughtEnvironmentFailure(error, false, false, secondary)).toBe(true);
    expect(secondary[1]).toBeInstanceOf(CommandCustodyUnsettledError);
    expect((secondary[1] as CommandCustodyUnsettledError).summary).toBeUndefined();
    const returned: unknown[] = [];
    expect(classifyCaughtEnvironmentFailure(error, true, false, returned)).toBe(true);
    expect(returned).toEqual([]);
    const lockPath = path.join(root, '.biomancy-dev.lock'), lock = await open(lockPath, 'wx', 0o600), info = await lock.stat();
    const cleanup: unknown[] = [];
    await settleRuntimeAndActorLock({ launchAttempted: false, lock, lockPath,
      lockStat: { dev: info.dev, ino: info.ino, contents: '' }, publicationUnsettled: true, cleanupFailures: cleanup });
    expect((await lstat(lockPath)).ino).toBe(info.ino);
    const final = finalizeEnvironmentFailures({ runFailed: true, runFailure: earlier, asynchronous: [], secondary, cleanup });
    expect((final!.error as AggregateError).cause).toBe(earlier);
    expect((final!.error as AggregateError).errors).toEqual([earlier, error, secondary[1]]);
    const lines: string[] = [], result = reportCliFailure(final!.error, (line) => { lines.push(line); });
    expect(result.custodyReport).toBe('unknown-local-call-returned');
    expect(JSON.parse(lines[0]!)).toMatchObject({ type: 'biomancy-command-custody-unsettled', launchAttempted: false,
      scanSettled: null, failed: null, intentsAcknowledged: null, pidsRegistered: null, acknowledgedWithoutPid: null });
    expect(lines.join('\n')).not.toContain(root); expect(lines.join('\n')).not.toContain(setup.message);
    expect(lines.join('\n')).not.toContain(earlier.message);
    expect(reportCliFailureExitCode(final!.error, () => { throw new Error('output failed'); })).toBe(2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('failed producer setup closes or unreferences acquired watchers and preserves the cause', async () => {
  for (const mode of ['listener', 'listener-clean', 'timer', 'watch'] as const) {
    const root = await actor(), fake = new FakeWatcher();
    const setup = new Error(`synthetic ${mode} setup failure`), closeError = new Error('synthetic close failure');
    let intervalCalls = 0;
    if (mode === 'listener' || mode === 'listener-clean') {
      const originalOn = fake.on.bind(fake);
      fake.on = ((name: string | symbol, listener: (...args: any[]) => void) => {
        if (name === 'error') throw setup;
        return originalOn(name, listener);
      }) as typeof fake.on;
      if (mode === 'listener') fake.closeError = closeError;
    }
    try {
      const error = await createCommandCustodyParent(root, () => {}, {
        watch(_directory, changed) {
          if (mode === 'watch') throw setup;
          fake.on('change', changed); return asWatcher(fake);
        },
        setInterval() { intervalCalls++; throw setup; },
      }).then(() => undefined, (failure: unknown) => failure);
      if (mode === 'listener-clean') expect(error).toBe(setup);
      else {
        expect(error).toBeInstanceOf(CommandCustodyCleanupError);
        expect((error as Error).cause).toBe(setup);
      }
      if (mode === 'listener') { expect(fake.closeCalls).toBe(1); expect(fake.unrefCalls).toBe(1); expect(intervalCalls).toBe(0); }
      if (mode === 'listener-clean') { expect(fake.closed).toBe(true); expect(intervalCalls).toBe(0); }
      if (mode === 'timer') { expect(fake.closed).toBe(true); expect(intervalCalls).toBe(1); }
      if (mode === 'watch') { expect(fake.closeCalls).toBe(0); expect(intervalCalls).toBe(0); }
      // The CLI's matching error type marks pre-launch publication/custody as
      // uncertain; the real lock settlement helper then retains the lock.
      const lockPath = path.join(root, 'synthetic-lock'), lock = await open(lockPath, 'wx', 0o600), info = await lock.stat();
      await settleActorLock(lock, lockPath, { dev: info.dev, ino: info.ino, contents: '' }, !(error instanceof CommandCustodyCleanupError));
      if (mode === 'listener-clean') await expect(lstat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
      else expect((await lstat(lockPath)).ino).toBe(info.ino);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});
