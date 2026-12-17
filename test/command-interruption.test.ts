// These cases use fake handles, in-memory
// acknowledgment gates, and AbortController signals only: no OS process is
// started or signalled, and no filesystem registration is simulated.
import { expect, test } from 'bun:test';
import * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Option from 'effect/Option';
import * as Sink from 'effect/Sink';
import * as Stream from 'effect/Stream';
import * as ChildProcess from 'effect/unstable/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/unstable/process/ChildProcessSpawner';
import { registeredSpawner, type RegistrationClient } from '../src/custody-client.ts';

function latch<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => { resolve = done; });
  return { promise, resolve };
}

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

async function reached(promise: Promise<void>) {
  const result = await Effect.runPromise(Effect.promise(() => promise).pipe(Effect.timeoutOption(2_000)));
  if (Option.isNone(result)) throw new Error('Synthetic test gate was not reached');
}

async function observedExit<A, E>(fiber: Fiber.Fiber<A, E>, ms = 2_000) {
  return Effect.runPromise(Fiber.await(fiber).pipe(Effect.timeoutOption(ms)));
}

function expectInterrupted<A, E>(exit: Exit.Exit<A, E>) {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
}

test('interruption before synthetic intent ACK never calls the delegate', async () => {
  const waiting = latch<void>();
  const ack = latch<string>();
  const beforeSettled = latch<void>();
  const events: string[] = [];
  const client: RegistrationClient = {
    async beforeSpawn() {
      events.push('intent-wait');
      waiting.resolve(undefined);
      try { return await ack.promise; }
      finally { beforeSettled.resolve(undefined); }
    },
    async afterSpawn() { events.push('unexpected-report'); },
  };
  const delegate = ChildProcessSpawner.make(() => Effect.sync(() => {
    events.push('unexpected-delegate');
    return fakeHandle(32141);
  }));
  const abort = new AbortController();
  const fiber = Effect.runFork(Effect.scoped(
    registeredSpawner(delegate, client).spawn(ChildProcess.make('synthetic')),
  ), { signal: abort.signal });
  try {
    await reached(waiting.promise);
    abort.abort();
    const result = await observedExit(fiber);
    expect(Option.isSome(result)).toBe(true);
    if (Option.isSome(result)) expectInterrupted(result.value);
    // A late ACK cannot restart the already-interrupted Effect.
    ack.resolve('synthetic-intent');
    await reached(beforeSettled.promise);
    await Promise.resolve();
    expect(events).toEqual(['intent-wait']);
  } finally {
    abort.abort();
    ack.resolve('synthetic-intent');
    await reached(beforeSettled.promise);
    const result = await observedExit(fiber);
    if (Option.isNone(result)) throw new Error('Synthetic fiber did not settle');
  }
}, 10_000);

test('interruption inside delegate spawn leaves the synthetic intent without a PID report', async () => {
  const entered = latch<void>();
  const release = Effect.runSync(Deferred.make<void>());
  const events: string[] = [];
  const client: RegistrationClient = {
    async beforeSpawn() { events.push('intent-ack'); return 'synthetic-intent'; },
    async afterSpawn() { events.push('unexpected-report'); },
  };
  const delegate = ChildProcessSpawner.make(() => Effect.gen(function* () {
    events.push('delegate-entered');
    entered.resolve(undefined);
    yield* Deferred.await(release);
    return fakeHandle(32142);
  }));
  const abort = new AbortController();
  const fiber = Effect.runFork(Effect.scoped(
    registeredSpawner(delegate, client).spawn(ChildProcess.make('synthetic')),
  ), { signal: abort.signal });
  try {
    await reached(entered.promise);
    abort.abort();
    const result = await observedExit(fiber);
    expect(Option.isSome(result)).toBe(true);
    if (Option.isSome(result)) expectInterrupted(result.value);
    expect(events).toEqual(['intent-ack', 'delegate-entered']);
  } finally {
    abort.abort();
    // Also releases a broken implementation that masks delegate interruption.
    await Effect.runPromise(Deferred.succeed(release, undefined));
    const result = await observedExit(fiber);
    if (Option.isNone(result)) throw new Error('Synthetic fiber did not settle');
  }
}, 10_000);

test('interruption waits for the synthetic post-spawn ACK before leaving the protected region', async () => {
  const reportEntered = latch<void>();
  const ack = latch<void>();
  const events: string[] = [];
  const expected = fakeHandle(32143);
  const client: RegistrationClient = {
    async beforeSpawn() { events.push('intent-ack'); return 'synthetic-intent'; },
    async afterSpawn(id, pid) {
      expect(id).toBe('synthetic-intent');
      expect(pid).toBe(32143);
      events.push('pid-report');
      reportEntered.resolve(undefined);
      await ack.promise;
      events.push('pid-ack');
    },
  };
  const delegate = ChildProcessSpawner.make(() => Effect.sync(() => {
    events.push('delegate');
    return expected;
  }));
  const abort = new AbortController();
  const fiber = Effect.runFork(Effect.scoped(
    registeredSpawner(delegate, client).spawn(ChildProcess.make('synthetic')),
  ), { signal: abort.signal });
  try {
    await reached(reportEntered.promise);
    abort.abort();
    // Fiber.await is only an observer. Its timeout does not interrupt the
    // target; the separate AbortController above requested interruption.
    const beforeAck = await observedExit(fiber, 100);
    expect(Option.isNone(beforeAck)).toBe(true);
    expect(events).toEqual(['intent-ack', 'delegate', 'pid-report']);
    ack.resolve(undefined);
    const afterAck = await observedExit(fiber);
    expect(Option.isSome(afterAck)).toBe(true);
    if (Option.isSome(afterAck)) expectInterrupted(afterAck.value);
    expect(events).toEqual(['intent-ack', 'delegate', 'pid-report', 'pid-ack']);
  } finally {
    abort.abort();
    ack.resolve(undefined);
    const result = await observedExit(fiber);
    if (Option.isNone(result)) throw new Error('Synthetic fiber did not settle');
  }
}, 10_000);
