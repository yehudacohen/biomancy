import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as PathService from 'effect/Path';
import * as Sink from 'effect/Sink';
import * as Stream from 'effect/Stream';
import * as ChildProcess from 'effect/unstable/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/unstable/process/ChildProcessSpawner';
import * as Command from 'alchemy/Command';
import * as Provider from 'alchemy/Provider';
import * as AlchemyContext from 'alchemy/AlchemyContext';
import * as Artifacts from 'alchemy/Artifacts';
import * as AlchemyStack from 'alchemy/Stack';
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import { createCommandCustodyParent, type CommandCustodyParent } from '../src/custody-parent.ts';
import { fileRegistrationClient, registeredSpawner } from '../src/custody-client.ts';

// Synthetic handle only: these tests do not start an operating-system process.
function fakeHandle(pid: number): ChildProcessSpawner.ChildProcessHandle {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(pid),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
}

// The lock, runtime identity and leader PID here are synthetic test data.
async function bindParent(actor: string, parent: CommandCustodyParent) {
  const markerName = `.biomancy-command-custody-${randomUUID()}.json`;
  const lockContents = JSON.stringify({ pid: process.pid, commandCustodyMarker: markerName }) + '\n';
  const lockPath = path.join(actor, '.biomancy-dev.lock');
  const lock = await open(lockPath, 'wx', 0o600);
  let lockStat: { dev: number; ino: number };
  try {
    await lock.writeFile(lockContents);
    await lock.sync();
    lockStat = await lock.stat();
  } finally { await lock.close(); }
  await parent.recordLaunch({ environmentPid: process.pid, markerName,
    actorLock: { device: lockStat.dev, inode: lockStat.ino, contents: lockContents },
    runtime: { path: '/synthetic/bun', stat: 'synthetic', sha256: 'a'.repeat(64) },
    project: '/synthetic/project', targetId: 'synthetic-target' });
  return { lockPath, markerPath: path.join(actor, markerName) };
}

test('the actor lock identifies the exact recorded custody directory and observed leader', async () => {
  const actor = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-command-binding-')));
  const parent = await createCommandCustodyParent(actor, () => {});
  try {
    const { lockPath, markerPath } = await bindParent(actor, parent);
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    expect(path.join(actor, lock.commandCustodyMarker)).toBe(markerPath);
    const marker = JSON.parse(await readFile(markerPath, 'utf8'));
    expect(marker.commandCustody).toEqual(parent.identity);
    expect(marker.actorLock).toMatchObject({ path: lockPath });
    await parent.assertCurrent();
    await parent.recordStarted(32122);
    const started = JSON.parse(await readFile(path.join(parent.directory, 'environment-started.json'), 'utf8'));
    expect(started).toMatchObject({ environmentPid: process.pid, alchemyLeaderPid: 32122, commandCustody: parent.identity });
    const summary = await parent.close();
    expect(summary).toMatchObject({ directory: parent.directory, directoryDevice: parent.identity.device,
      directoryInode: parent.identity.inode, launchIntentRecorded: true, alchemyLeaderPid: 32122,
      observationOnly: true, buildSettlement: 'unverified' });
  } finally {
    await parent.close();
    await rm(actor, { recursive: true, force: true });
  }
}, 10000);

test('the parent does not acknowledge requests before its lock binding is recorded', async () => {
  const actor = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-command-unbound-')));
  const parent = await createCommandCustodyParent(actor, () => {});
  try {
    await expect(fileRegistrationClient(parent.directory, 100).beforeSpawn()).rejects.toThrow('Registration deadline exceeded');
    expect((await readdir(parent.directory)).some((name) => name.endsWith('.intent.ack'))).toBe(false);
    expect((await parent.close()).launchIntentRecorded).toBe(false);
  } finally {
    await parent.close();
    await rm(actor, { recursive: true, force: true });
  }
}, 10000);

test('a changed launch marker invalidates the binding', async () => {
  const actor = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-command-tamper-')));
  const parent = await createCommandCustodyParent(actor, () => {});
  try {
    const { markerPath } = await bindParent(actor, parent);
    await writeFile(markerPath, 'changed\n');
    await expect(parent.assertCurrent()).rejects.toThrow('Command custody launch binding changed');
  } finally {
    await parent.close();
    await rm(actor, { recursive: true, force: true });
  }
}, 10000);

test('parent acknowledgment precedes the synthetic delegate call and records its returned PID', async () => {
  const actor = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-command-custody-')));
  let failures = 0;
  const parent = await createCommandCustodyParent(actor, () => { failures++; });
  try {
    await bindParent(actor, parent);
    const client = fileRegistrationClient(parent.directory, 3000);
    const events: string[] = [];
    let id = '';
    const recording = {
      async beforeSpawn() { id = await client.beforeSpawn(); events.push('intent-ack'); return id; },
      async afterSpawn(request: string, pid: number) { events.push('pid-report'); await client.afterSpawn(request, pid); events.push('pid-ack'); },
    };
    const expected = fakeHandle(32123);
    const delegate = ChildProcessSpawner.make(() => Effect.sync(() => {
      expect(existsSync(path.join(parent.directory, `${id}.intent.record`))).toBe(true);
      expect(existsSync(path.join(parent.directory, `${id}.intent.ack`))).toBe(true);
      events.push('delegate');
      return expected;
    }));
    const wrapped = registeredSpawner(delegate, recording);
    const result = await Effect.runPromise(Effect.scoped(wrapped.spawn(ChildProcess.make('synthetic-command'))));
    expect(result).toBe(expected);
    expect(events).toEqual(['intent-ack', 'delegate', 'pid-report', 'pid-ack']);
    const record = JSON.parse(await readFile(path.join(parent.directory, `${id}.started.record`), 'utf8'));
    expect(record).toEqual({ version: 1, id, phase: 'started', pid: 32123 });
    const summary = await parent.close();
    expect(summary).toMatchObject({ intentsAcknowledged: 1, pidsRegistered: 1, acknowledgedWithoutPid: 0,
      scanSettled: true, observationOnly: true, buildSettlement: 'unverified', failed: false });
    expect(failures).toBe(0);
  } finally {
    await parent.close();
    await rm(actor, { recursive: true, force: true });
  }
}, 10000);

test('missing parent acknowledgment prevents the delegate from spawning', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-command-client-')));
  let calls = 0;
  try {
    const client = fileRegistrationClient(root, 100);
    const delegate = ChildProcessSpawner.make(() => Effect.sync(() => { calls++; return fakeHandle(32124); }));
    const wrapped = registeredSpawner(delegate, client);
    await expect(Effect.runPromise(Effect.scoped(wrapped.spawn(ChildProcess.make('synthetic-command'))))).rejects.toThrow();
    expect(calls).toBe(0);
    const names = await readdir(root);
    expect(names.filter((name) => name.endsWith('.intent.json'))).toHaveLength(1);
    expect(names.some((name) => name.endsWith('.intent.ack'))).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 10000);

test('stopping admission still permits a previously acknowledged PID report', async () => {
  const actor = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-command-custody-')));
  const parent = await createCommandCustodyParent(actor, () => {});
  try {
    await bindParent(actor, parent);
    const client = fileRegistrationClient(parent.directory, 3000);
    const id = await client.beforeSpawn();
    parent.stopAccepting();
    await client.afterSpawn(id, 32125);
    const rejected = fileRegistrationClient(parent.directory, 100);
    await expect(rejected.beforeSpawn()).rejects.toThrow('Registration deadline exceeded');
    const summary = await parent.close();
    expect(summary).toMatchObject({ intentsAcknowledged: 1, pidsRegistered: 1, acknowledgedWithoutPid: 0,
      observationOnly: true, buildSettlement: 'unverified', failed: false });
  } finally {
    await parent.close();
    await rm(actor, { recursive: true, force: true });
  }
}, 10000);

test('a lost PID report leaves its acknowledged intent unresolved', async () => {
  const actor = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-command-custody-')));
  const parent = await createCommandCustodyParent(actor, () => {});
  try {
    await bindParent(actor, parent);
    const fileClient = fileRegistrationClient(parent.directory, 3000);
    let calls = 0;
    const client = { beforeSpawn: () => fileClient.beforeSpawn(), async afterSpawn() { throw new Error('synthetic lost report'); } };
    const delegate = ChildProcessSpawner.make(() => Effect.sync(() => { calls++; return fakeHandle(32128); }));
    const wrapped = registeredSpawner(delegate, client);
    await expect(Effect.runPromise(Effect.scoped(wrapped.spawn(ChildProcess.make('synthetic-command'))))).rejects.toThrow();
    expect(calls).toBe(1);
    const summary = await parent.close();
    expect(summary).toMatchObject({ intentsAcknowledged: 1, pidsRegistered: 0, acknowledgedWithoutPid: 1,
      observationOnly: true, buildSettlement: 'unverified' });
  } finally {
    await parent.close();
    await rm(actor, { recursive: true, force: true });
  }
}, 10000);

test('loss of all retained files for an observed request fails the final scan', async () => {
  const actor = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-command-loss-')));
  const parent = await createCommandCustodyParent(actor, () => {});
  try {
    await bindParent(actor, parent);
    const client = fileRegistrationClient(parent.directory, 3000);
    const id = await client.beforeSpawn();
    await client.afterSpawn(id, 32129);
    for (const suffix of ['intent.json', 'intent.record', 'intent.ack', 'started.json', 'started.record', 'started.ack']) {
      await rm(path.join(parent.directory, `${id}.${suffix}`));
    }
    const summary = await parent.close();
    expect(summary).toMatchObject({ pidsRegistered: 1, countsHistorical: true, failed: true,
      observationOnly: true, buildSettlement: 'unverified' });
  } finally {
    await parent.close();
    await rm(actor, { recursive: true, force: true });
  }
}, 10000);

test('an oversized request stops the parent instead of acknowledging it', async () => {
  const actor = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-command-custody-')));
  let reportFailure!: () => void;
  const failure = new Promise<void>((resolve) => { reportFailure = resolve; });
  const parent = await createCommandCustodyParent(actor, reportFailure);
  try {
    await bindParent(actor, parent);
    const id = '11111111-1111-4111-8111-111111111111';
    await writeFile(path.join(parent.directory, `${id}.intent.json`), Buffer.alloc(1025));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([failure, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Parent did not refuse the request')), 3000);
      })]);
    } finally { if (timer) clearTimeout(timer); }
    const summary = await parent.close();
    expect(summary.failed).toBe(true);
    expect(summary.buildSettlement).toBe('unverified');
    expect(existsSync(path.join(parent.directory, `${id}.intent.ack`))).toBe(false);
  } finally {
    await parent.close();
    await rm(actor, { recursive: true, force: true });
  }
}, 10000);

test('the published Alchemy executor can consume the registered spawner layer', async () => {
  const events: string[] = [];
  const expected = fakeHandle(32126);
  const delegate = ChildProcessSpawner.make(() => Effect.sync(() => { events.push('delegate'); return expected; }));
  const client = {
    async beforeSpawn() { events.push('intent-ack'); return 'synthetic'; },
    async afterSpawn(_id: string, pid: number) { expect(pid).toBe(32126); events.push('pid-ack'); },
  };
  const registeredLayer = Layer.effect(ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (service) => registeredSpawner(service, client)));
  const executorLayer = Command.CommandExecutorLive().pipe(
    Layer.provide(registeredLayer),
    Layer.provide(Layer.merge(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, delegate), PathService.layer)),
  );
  const pid = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const executor = yield* Command.CommandExecutor;
    const handle = yield* executor.spawn({ command: 'synthetic-command' });
    return handle.pid;
  }).pipe(Effect.provide(executorLayer))));
  expect(Number(pid)).toBe(32126);
  expect(events).toEqual(['intent-ack', 'delegate', 'pid-ack']);
});

test('the pinned aggregate Command providers reach the registered spawner without an OS process', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-command-provider-')));
  try {
    await mkdir(path.join(root, 'out'));
    const events: string[] = [];
    const delegate = ChildProcessSpawner.make(() => Effect.sync(() => { events.push('delegate'); return fakeHandle(32127); }));
    const client = {
      async beforeSpawn() { events.push('intent-ack'); return 'synthetic'; },
      async afterSpawn(_id: string, pid: number) { expect(pid).toBe(32127); events.push('pid-ack'); },
    };
    const registeredLayer = Layer.effect(ChildProcessSpawner.ChildProcessSpawner,
      Effect.map(ChildProcessSpawner.ChildProcessSpawner, (service) => registeredSpawner(service, client)));
    const support = Layer.mergeAll(BunFileSystem.layer, PathService.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, delegate),
      Layer.succeed(AlchemyContext.AlchemyContext, { dotAlchemy: root, dev: false, adopt: false }),
      Layer.succeed(Artifacts.ArtifactStore, new Map()),
      Layer.succeed(AlchemyStack.Stack, { name: 'synthetic', stage: 'synthetic', resources: {}, bindings: {}, actions: {} }));
    const buildLayer = Command.providers().pipe(
      Layer.provide(registeredLayer),
      Layer.provide(support),
    );
    const output = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const provider = yield* Provider.Provider<Command.Build>('Command.Build');
      return yield* provider.reconcile({ id: 'build-a', fqn: 'build-a', instanceId: 'synthetic',
        news: { command: 'synthetic-command', cwd: root, outdir: 'out', memo: false },
        olds: undefined, output: undefined, bindings: [],
        session: { emit: () => Effect.void, done: () => Effect.void, note: () => Effect.void } });
    }).pipe(Effect.provide(buildLayer))));
    expect(output.hash).toEqual({ input: undefined, output: undefined });
    expect(events).toEqual(['intent-ack', 'delegate', 'pid-ack']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
