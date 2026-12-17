import { randomUUID } from 'node:crypto';
import { constants, watch, type FSWatcher } from 'node:fs';
import { link, lstat, mkdtemp, open, readdir, realpath, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const markerPattern = /^\.biomancy-command-custody-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.json$/;
const MAX_REQUESTS = 1024;
const MAX_FILE_BYTES = 1024;
type Request = { version: 1; id: string; phase: 'intent' } |
  { version: 1; id: string; phase: 'started'; pid: number };
type RegistrationRole = 'actor-lock' | 'actor-marker' | 'launch-record' | 'command-request';

/** Diagnostic fields and system errors are private; never serialize raw causes. */
export class CustodyRegistrationReadError extends Error {
  declare readonly role: RegistrationRole;
  declare readonly check: string;
  declare readonly cleanupCause?: unknown;
  declare readonly pathRelation?: Readonly<{ sameParent: boolean; sameBasename: boolean; sameLength: boolean;
    sameIgnoringCase: boolean; sameUnicodeNormalized: boolean; absolute: boolean }>;
  constructor(role: RegistrationRole, check: string, cause?: unknown) {
    super(check.startsWith('before-') && (check === 'before-type' || check === 'before-symlink' || check === 'before-size')
      ? 'Invalid command registration' : 'Command registration changed during read');
    Object.defineProperty(this, 'role', { value: role });
    Object.defineProperty(this, 'check', { value: check });
    if (arguments.length >= 3) Object.defineProperty(this, 'cause', { value: cause });
  }
}

// Identity is retained even if a caller changes an instance's prototype.
const custodyCleanupInstances = new WeakSet<object>();
export function isCommandCustodyCleanupError(value: unknown): value is CommandCustodyCleanupError {
  return value !== null && (typeof value === 'object' || typeof value === 'function') && custodyCleanupInstances.has(value);
}

/** The original owner failure remains the cause; cleanup details stay private. */
export class CommandCustodyCleanupError extends Error {
  declare readonly cleanupCause: unknown;
  declare readonly scanSettled?: boolean;
  constructor(cause: unknown, cleanup: readonly unknown[], scanSettled?: boolean) {
    super('Command custody cleanup is uncertain', { cause });
    Object.defineProperty(this, 'cleanupCause', {
      value: cleanup.length === 1 ? cleanup[0] : new AggregateError(cleanup, 'Command custody cleanup failures'),
      enumerable: false,
    });
    if (scanSettled !== undefined) Object.defineProperty(this, 'scanSettled', { value: scanSettled, enumerable: false });
    custodyCleanupInstances.add(this);
  }
}
export interface CustodySummary {
  readonly directory: string;
  readonly directoryDevice: number;
  readonly directoryInode: number;
  readonly launchIntentRecorded: boolean;
  readonly alchemyLeaderPid?: number;
  readonly intentsAcknowledged: number;
  readonly pidsRegistered: number;
  readonly acknowledgedWithoutPid: number;
  readonly countsHistorical: true;
  readonly scanSettled: boolean;
  readonly observationOnly: true;
  readonly buildSettlement: 'unverified';
  readonly failed: boolean;
}
export interface CommandCustodyParent {
  readonly directory: string;
  readonly identity: { readonly directory: string; readonly device: number; readonly inode: number };
  assertCurrent(): Promise<void>;
  recordLaunch(input: { environmentPid: number; markerName: string;
    actorLock: { device: number; inode: number; contents: string };
    runtime: { path: string; stat: string; sha256: string }; project: string; targetId: string }): Promise<void>;
  recordStarted(pid: number): Promise<void>;
  stopAccepting(): void;
  close(): Promise<CustodySummary>;
}

async function readBounded(file: string, maximum: number, role: RegistrationRole): Promise<{ bytes: Buffer; device: number; inode: number }> {
  let step = 'io-before-lstat';
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let primary: CustodyRegistrationReadError | undefined;
  const check = (condition: boolean, name: string) => { if (condition) throw new CustodyRegistrationReadError(role, name); };
  try {
    const before = await lstat(file);
    check(!before.isFile(), 'before-type');
    check(before.isSymbolicLink(), 'before-symlink');
    check(before.size < 2 || before.size > maximum, 'before-size');
    step = 'io-open';
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    step = 'io-opened-stat';
    const opened = await handle.stat();
    check(!opened.isFile(), 'opened-type');
    check(opened.dev !== before.dev, 'opened-device');
    check(opened.ino !== before.ino, 'opened-inode');
    check(opened.size !== before.size, 'opened-size');
    step = 'buffer-allocation';
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      step = 'io-read';
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      check(!bytesRead, 'read-eof');
      offset += bytesRead;
    }
    const extra = Buffer.alloc(1);
    step = 'io-extra-read';
    check(Boolean((await handle.read(extra, 0, 1, offset)).bytesRead), 'read-extra');
    step = 'io-after-stat';
    const after = await handle.stat();
    step = 'io-current-lstat';
    const current = await lstat(file);
    check(bytes.length !== opened.size, 'buffer-size');
    check(after.dev !== opened.dev, 'after-device');
    check(after.ino !== opened.ino, 'after-inode');
    check(after.size !== opened.size, 'after-size');
    check(after.mtimeMs !== opened.mtimeMs, 'after-mtime');
    check(!current.isFile(), 'current-type');
    check(current.isSymbolicLink(), 'current-symlink');
    check(current.dev !== after.dev, 'current-device');
    check(current.ino !== after.ino, 'current-inode');
    check(current.size !== after.size, 'current-size');
    check(current.mtimeMs !== after.mtimeMs, 'current-mtime');
    step = 'io-realpath';
    const canonical = await realpath(file);
    if (canonical !== file) {
      const failure = new CustodyRegistrationReadError(role, 'current-realpath');
      // Fixed booleans describe the mismatch without retaining either path.
      Object.defineProperty(failure, 'pathRelation', { value: Object.freeze({
        sameParent: path.dirname(canonical) === path.dirname(file),
        sameBasename: path.basename(canonical) === path.basename(file),
        sameLength: canonical.length === file.length,
        sameIgnoringCase: canonical.toLowerCase() === file.toLowerCase(),
        sameUnicodeNormalized: canonical.normalize('NFC') === file.normalize('NFC'),
        absolute: path.isAbsolute(canonical),
      }) });
      throw failure;
    }
    return { bytes, device: after.dev, inode: after.ino };
  } catch (cause) {
    primary = cause instanceof CustodyRegistrationReadError ? cause : new CustodyRegistrationReadError(role, step, cause);
    throw primary;
  } finally {
    if (handle) try { await handle.close(); }
    catch (cause) {
      if (primary) Object.defineProperty(primary, 'cleanupCause', { value: cause });
      else throw new CustodyRegistrationReadError(role, 'io-close', cause);
    }
  }
}

async function readRequest(file: string): Promise<Request> {
    const { bytes } = await readBounded(file, MAX_FILE_BYTES, 'command-request');
    let value: unknown;
    try { value = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('Invalid command registration'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid command registration');
    const item = value as Record<string, unknown>;
    if (item.version !== 1 || typeof item.id !== 'string' || !idPattern.test(item.id) ||
        (item.phase !== 'intent' && item.phase !== 'started')) throw new Error('Invalid command registration');
    const expected: Request = item.phase === 'intent'
      ? { version: 1, id: item.id, phase: 'intent' }
      : { version: 1, id: item.id, phase: 'started', pid: item.pid as number };
    if (item.phase === 'started' && (!Number.isSafeInteger(item.pid) || (item.pid as number) <= 1)) {
      throw new Error('Invalid command registration');
    }
    if (bytes.toString('utf8') !== JSON.stringify(expected) + '\n') throw new Error('Invalid command registration');
    return expected;
}

/** Only synthetic tests replace these operations; production supplies none. */
type CustodyRecordTestOperations = {
  open?: () => Promise<Pick<FileHandle, 'stat' | 'writeFile' | 'sync' | 'close'>>;
  link?: (temporary: string, destination: string) => Promise<void>;
};

export async function publishExact(directory: string, name: string, value: object,
  testOperations?: CustodyRecordTestOperations): Promise<void> {
  const destination = path.join(directory, name);
  const temporary = path.join(directory, `.tmp-${randomUUID()}`);
  const handle = testOperations?.open ? await testOperations.open() : await open(temporary, 'wx', 0o600);
  let created: { dev: number; ino: number } | undefined;
  let primary: unknown, failed = false;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('Invalid command acknowledgment temporary file');
    created = { dev: info.dev, ino: info.ino };
    await handle.writeFile(JSON.stringify(value) + '\n');
    await handle.sync();
    if (testOperations?.link) await testOperations.link(temporary, destination); else await link(temporary, destination);
  } catch (error) {
    failed = true; primary = error; throw error;
  } finally {
    try { await handle.close(); }
    catch (cleanup) {
      if (failed) throw new AggregateError([primary, cleanup], 'Command custody record write and close are uncertain', { cause: primary });
      throw cleanup;
    }
    finally {
      // Only retire the temporary entry if it is still the one we created.
      if (created) {
        const current = await lstat(temporary).catch(() => undefined);
        if (current?.isFile() && !current.isSymbolicLink() && current.dev === created.dev && current.ino === created.ino) {
          await unlink(temporary).catch(() => {});
        }
      }
    }
  }
}

/**
 * Parent-side acknowledgment for cooperative command spawn observations.
 * This records intent and the returned leader PID, not process-group custody.
 * Issued ACKs cannot be revoked; an acknowledged request may still spawn after
 * stopAccepting() begins, so no summary implies quiescence or permits release.
 */
type CustodyParentTestOperations = {
  watch?: (directory: string, changed: () => void) => FSWatcher;
  setInterval?: (changed: () => void, milliseconds: number) => ReturnType<typeof setInterval>;
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
  beforeScan?: () => Promise<void>;
  closeTimeoutMs?: number;
};

export async function createCommandCustodyParent(actor: string, onFailure: (cause: unknown) => void,
  testOperations?: CustodyParentTestOperations): Promise<CommandCustodyParent> {
  if (testOperations?.closeTimeoutMs !== undefined && (!Number.isSafeInteger(testOperations.closeTimeoutMs) ||
      testOperations.closeTimeoutMs < 1 || testOperations.closeTimeoutMs > 2000)) throw new Error('Invalid synthetic close timeout');
  if (!path.isAbsolute(actor) || await realpath(actor) !== actor || !(await lstat(actor)).isDirectory()) {
    throw new Error('Invalid actor directory for command custody');
  }
  const directory = await mkdtemp(path.join(actor, '.biomancy-command-custody-'));
  const created = await lstat(directory);
  if (!created.isDirectory() || created.isSymbolicLink() || (created.mode & 0o077) !== 0) {
    throw new Error('Invalid command custody directory');
  }
  let acceptingIntents = true;
  let closed = false;
  let failed = false;
  let launchIntentRecorded = false;
  let binding: { lockPath: string; lockContents: string; lockDevice: number; lockInode: number;
    markerPath: string; markerContents: string; markerDevice: number; markerInode: number;
    recordContents: string; recordDevice: number; recordInode: number; environmentPid: number } | undefined;
  let alchemyLeaderPid: number | undefined;
  const parentIdentity = Object.freeze({ directory, device: created.dev, inode: created.ino });
  const acknowledged = new Map<string, { intent: boolean; pid?: number }>();
  let running: Promise<void> | undefined;
  let dirty = false;
  let watcher: FSWatcher | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closing: Promise<CustodySummary> | undefined;
  let acceptingObservationEvents = true;
  let watcherClosing = false, notified = false, hasFirstFailure = false;
  let firstFailure: unknown;
  const cleanupFailures: unknown[] = [];

  const unrefAfterFailure = (value: unknown, kind: 'watcher' | 'timer') => {
    try {
      if (!value || typeof (value as { unref?: unknown }).unref !== 'function') {
        throw new Error(`Command custody ${kind} unref is unavailable`);
      }
      (value as { unref: () => unknown }).unref();
    } catch (error) { cleanupFailures.push(error); }
  };
  const stopObservation = () => {
    const current = watcher;
    if (current && !watcherClosing) {
      watcherClosing = true;
      try { current.close(); if (watcher === current) watcher = undefined; }
      catch (error) { cleanupFailures.push(error); unrefAfterFailure(current, 'watcher'); }
      finally { watcherClosing = false; }
    }
    const currentTimer = timer;
    if (currentTimer !== undefined) {
      try {
        if (testOperations?.clearInterval) testOperations.clearInterval(currentTimer); else clearInterval(currentTimer);
        if (timer === currentTimer) timer = undefined;
      } catch (error) { cleanupFailures.push(error); unrefAfterFailure(currentTimer, 'timer'); }
    }
  };
  const notifyOnce = (cause: unknown) => {
    if (notified) return;
    notified = true;
    try { onFailure(cause); } catch (error) { cleanupFailures.push(error); }
  };

  const fail = (cause: unknown, fromScan = false) => {
    if (closed) {
      // An already-running scan can reject after the first failure closed
      // admission. Retain that later error without redelivering the primary.
      if (failed && fromScan && cause !== firstFailure) cleanupFailures.push(cause);
      return;
    }
    if (failed) {
      // A later scan failure during an already-failing close remains private.
      if (cause !== firstFailure) cleanupFailures.push(cause);
      closed = true;
      acceptingObservationEvents = false;
      stopObservation();
      return;
    }
    failed = true;
    acceptingIntents = false;
    closed = true;
    acceptingObservationEvents = false;
    hasFirstFailure = true; firstFailure = cause;
    stopObservation();
    notifyOnce(cause);
  };
  async function assertCurrent() {
    const current = await lstat(directory);
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== created.dev || current.ino !== created.ino ||
        (current.mode & 0o077) !== 0 || await realpath(directory) !== directory) throw new Error('Command custody directory changed');
    if (binding) {
      const [lock, marker, record] = await Promise.all([
        readBounded(binding.lockPath, 4096, 'actor-lock'), readBounded(binding.markerPath, 4096, 'actor-marker'),
        readBounded(path.join(directory, 'environment-launch.json'), 4096, 'launch-record'),
      ]);
      if (lock.device !== binding.lockDevice || lock.inode !== binding.lockInode || lock.bytes.toString('utf8') !== binding.lockContents ||
          marker.device !== binding.markerDevice || marker.inode !== binding.markerInode || marker.bytes.toString('utf8') !== binding.markerContents ||
          record.device !== binding.recordDevice || record.inode !== binding.recordInode || record.bytes.toString('utf8') !== binding.recordContents) {
        throw new Error('Command custody launch binding changed');
      }
    }
  }
  async function scan() {
    if (closed || !launchIntentRecorded) return;
    if (testOperations?.beforeScan) await testOperations.beforeScan();
    if (closed) return;
    await assertCurrent();
    const names = (await readdir(directory)).sort();
    const present = new Set(names);
    if (names.length > MAX_REQUESTS * 7 + 32) throw new Error('Command custody registration limit exceeded');
    const intents = names.filter((name) => name.endsWith('.intent.json'));
    if (intents.length > MAX_REQUESTS) throw new Error('Command custody registration limit exceeded');
    // Counts describe events observed by this process, not a guarantee that
    // another same-user writer cannot later alter the retained files.
    for (const [id, entry] of acknowledged) {
      const expected = [`${id}.intent.json`, `${id}.intent.record`, `${id}.intent.ack`];
      if (entry.pid !== undefined) expected.push(`${id}.started.json`, `${id}.started.record`, `${id}.started.ack`);
      if (expected.some((name) => !present.has(name))) throw new Error('Acknowledged command registration changed');
    }
    for (const name of names.filter((item) => item.endsWith('.started.json'))) {
      const id = name.slice(0, -'.started.json'.length);
      if (!present.has(`${id}.intent.json`)) throw new Error('Command registration has no intent');
    }
    for (const name of intents) {
      if (closed) return;
      const id = name.slice(0, -'.intent.json'.length);
      if (!idPattern.test(id)) throw new Error('Invalid command registration');
      const complete = acknowledged.get(id);
      if (complete?.pid !== undefined) {
        if (!present.has(`${id}.intent.record`) || !present.has(`${id}.intent.ack`) ||
            !present.has(`${id}.started.json`) || !present.has(`${id}.started.record`) || !present.has(`${id}.started.ack`)) {
          throw new Error('Acknowledged command registration changed');
        }
        continue;
      }
      const request = await readRequest(path.join(directory, name));
      if (request.phase !== 'intent' || name !== `${request.id}.intent.json`) throw new Error('Invalid command registration');
      const existing = acknowledged.get(request.id);
      if (!existing?.intent) {
        if (!acceptingIntents) continue;
        if (present.has(`${request.id}.intent.record`) || present.has(`${request.id}.intent.ack`)) {
          throw new Error('Unexpected preexisting command acknowledgment');
        }
        await publishExact(directory, `${request.id}.intent.record`, request);
        if (!acceptingIntents || closed) continue;
        await publishExact(directory, `${request.id}.intent.ack`, request);
        acknowledged.set(request.id, { intent: true });
      } else if (!present.has(`${request.id}.intent.record`) || !present.has(`${request.id}.intent.ack`)) {
        throw new Error('Acknowledged command intent changed');
      }
      const startedName = `${request.id}.started.json`;
      if (!present.has(startedName)) continue;
      const started = await readRequest(path.join(directory, startedName));
      if (started.phase !== 'started' || started.id !== request.id) throw new Error('Invalid command registration');
      const prior = acknowledged.get(request.id);
      if (prior?.pid !== undefined && prior.pid !== started.pid) throw new Error('Command PID changed');
      if (prior?.pid === undefined) {
        if (present.has(`${request.id}.started.record`) || present.has(`${request.id}.started.ack`)) {
          throw new Error('Unexpected preexisting command acknowledgment');
        }
        await publishExact(directory, `${request.id}.started.record`, started);
        if (closed) return;
        await publishExact(directory, `${request.id}.started.ack`, started);
        acknowledged.set(request.id, { intent: true, pid: started.pid });
      } else if (!present.has(`${request.id}.started.record`) || !present.has(`${request.id}.started.ack`)) {
        throw new Error('Acknowledged command PID changed');
      }
    }
  }
  const schedule = () => {
    if (closed) return;
    dirty = true;
    if (running) return;
    running = (async () => {
      while (dirty && !closed) {
        dirty = false;
        await scan();
      }
    })().catch((cause) => fail(cause, true)).finally(() => {
      running = undefined;
      if (dirty && !closed) schedule();
    });
  };
  const observedChange = () => { if (acceptingObservationEvents) schedule(); };
  let creatingWatcher = false, creatingTimer = false;
  try {
    creatingWatcher = true;
    watcher = testOperations?.watch ? testOperations.watch(directory, observedChange) : watch(directory, observedChange);
    creatingWatcher = false;
    watcher.on('error', (cause) => fail(cause));
    if (closed) throw firstFailure;
    creatingTimer = true;
    timer = testOperations?.setInterval ? testOperations.setInterval(observedChange, 500) : setInterval(observedChange, 500);
    creatingTimer = false;
    if (closed) throw firstFailure;
    schedule();
  } catch (primary) {
    acceptingIntents = false;
    acceptingObservationEvents = false;
    closed = true;
    if (creatingWatcher) cleanupFailures.push(new Error('Command custody watcher creation is uncertain'));
    if (creatingTimer) cleanupFailures.push(new Error('Command custody timer creation is uncertain'));
    stopObservation();
    if (cleanupFailures.length) throw new CommandCustodyCleanupError(primary, cleanupFailures);
    throw primary;
  }
  const stopAccepting = () => {
    acceptingIntents = false;
  };
  return {
    directory,
    identity: parentIdentity,
    assertCurrent,
    async recordLaunch(input) {
      if (!acceptingIntents || closed || launchIntentRecorded || !Number.isSafeInteger(input.environmentPid) || input.environmentPid <= 1 ||
          !markerPattern.test(input.markerName) || typeof input.actorLock.contents !== 'string' ||
          !Number.isSafeInteger(input.actorLock.device) || !Number.isSafeInteger(input.actorLock.inode) ||
          typeof input.runtime.path !== 'string' || typeof input.runtime.stat !== 'string' ||
          !/^[a-f0-9]{64}$/.test(input.runtime.sha256) || typeof input.project !== 'string' || typeof input.targetId !== 'string') {
        throw new Error('Invalid environment launch registration');
      }
      let lockValue: unknown;
      try { lockValue = JSON.parse(input.actorLock.contents); } catch { throw new Error('Invalid actor lock binding'); }
      if (!lockValue || typeof lockValue !== 'object' || Array.isArray(lockValue) ||
          (lockValue as Record<string, unknown>).pid !== input.environmentPid ||
          (lockValue as Record<string, unknown>).commandCustodyMarker !== input.markerName) throw new Error('Invalid actor lock binding');
      const lockPath = path.join(actor, '.biomancy-dev.lock');
      const markerPath = path.join(actor, input.markerName);
      const record = { version: 1, phase: 'environment-launch-intent', environmentPid: input.environmentPid,
        actorLock: { path: lockPath, device: input.actorLock.device, inode: input.actorLock.inode },
        runtime: input.runtime, project: input.project, targetId: input.targetId, commandCustody: parentIdentity };
      if (Buffer.byteLength(JSON.stringify(record)) > 4096) throw new Error('Environment launch registration is too large');
      try {
        await assertCurrent();
        const lock = await readBounded(lockPath, 4096, 'actor-lock');
        if (lock.device !== input.actorLock.device || lock.inode !== input.actorLock.inode ||
            lock.bytes.toString('utf8') !== input.actorLock.contents) throw new Error('Actor lock binding changed');
        await publishExact(directory, 'environment-launch.json', record);
        await publishExact(actor, input.markerName, record);
        const [marker, savedRecord] = await Promise.all([
          readBounded(markerPath, 4096, 'actor-marker'), readBounded(path.join(directory, 'environment-launch.json'), 4096, 'launch-record'),
        ]);
        const recordContents = JSON.stringify(record) + '\n';
        if (marker.bytes.toString('utf8') !== recordContents || savedRecord.bytes.toString('utf8') !== recordContents) {
          throw new Error('Command custody launch binding changed');
        }
        binding = { lockPath, lockContents: input.actorLock.contents, lockDevice: input.actorLock.device, lockInode: input.actorLock.inode,
          markerPath, markerContents: recordContents, markerDevice: marker.device, markerInode: marker.inode,
          recordContents, recordDevice: savedRecord.device, recordInode: savedRecord.inode, environmentPid: input.environmentPid };
        launchIntentRecorded = true;
        await assertCurrent();
        schedule();
      } catch (error) { fail(error); throw error; }
    },
    async recordStarted(pid) {
      if (closed || !launchIntentRecorded || alchemyLeaderPid !== undefined || !Number.isSafeInteger(pid) || pid <= 1) {
        throw new Error('Invalid environment launch registration');
      }
      try {
        await assertCurrent();
        await publishExact(directory, 'environment-started.json', { version: 1, phase: 'environment-started',
          environmentPid: binding!.environmentPid, alchemyLeaderPid: pid, commandCustody: parentIdentity });
        alchemyLeaderPid = pid;
      } catch (error) { fail(error); throw error; }
    },
    stopAccepting,
    close() {
      if (closing) return closing;
      // Stop new intent admission immediately, before any asynchronous cleanup.
      stopAccepting();
      acceptingObservationEvents = false;
      return closing = Promise.resolve().then(async () => {
        stopObservation();
        if (cleanupFailures.length && !failed && !closed) {
          failed = true; hasFirstFailure = true; firstFailure = cleanupFailures[0];
          notifyOnce(firstFailure);
        }
        if (!closed) schedule();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const settle = async () => { while (running) await running; };
        const scanSettled = await Promise.race([settle().then(() => true), new Promise<false>((resolve) => {
          timeout = setTimeout(() => resolve(false), testOperations?.closeTimeoutMs ?? 2000);
        })]);
        if (timeout) clearTimeout(timeout);
        if (!scanSettled) fail(new Error('Command custody scan did not settle'));
        closed = true;
        if (cleanupFailures.length) {
          throw new CommandCustodyCleanupError(hasFirstFailure ? firstFailure : cleanupFailures[0], cleanupFailures, scanSettled);
        }
        const entries = [...acknowledged.values()];
        const pids = entries.filter((entry) => entry.pid !== undefined).length;
        return { directory, directoryDevice: created.dev, directoryInode: created.ino,
          launchIntentRecorded, ...(alchemyLeaderPid === undefined ? {} : { alchemyLeaderPid }),
          intentsAcknowledged: entries.length, pidsRegistered: pids,
          acknowledgedWithoutPid: entries.length - pids, countsHistorical: true, scanSettled,
          observationOnly: true, buildSettlement: 'unverified', failed };
      });
    },
  };
}
