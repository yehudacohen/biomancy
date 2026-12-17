// In-process provider and Alchemy codec checks only: no actor, child or network.
import { expect, test } from 'bun:test';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Option from 'effect/Option';
import { unwrapRpcHandlers, wrapRpcHandlers } from 'alchemy/Local/RpcSerialization';
import { ProgramOperationBusyError, ProgramOperationFencedError, TypeScriptProgram, programProvider,
  type ProgramAdapter, type ProgramProps } from '../src/program.ts';

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function reached(promise: Promise<unknown>) {
  const result = await Effect.runPromise(Effect.promise(() => promise).pipe(Effect.timeoutOption(2_000)));
  if (Option.isNone(result)) throw new Error('Provider test gate timed out');
}
const props = (targetId = 'target'): ProgramProps => ({ targetId, programRevision: 'one',
  components: { a: { directory: 'a', buildHash: 'synthetic' } } });
const input = (news = props()) => ({ id: 'application', fqn: 'application', instanceId: 'a'.repeat(32),
  news, output: undefined } as never);
const caught = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect.pipe(Effect.catch((cause) => Effect.succeed(cause))));

test('a new RPC caller cannot overlap an earlier interrupted caller whose provider is still running', async () => {
  const entered = latch(), release = latch(), finished = latch();
  let calls = 0;
  const adapter: ProgramAdapter = { isCurrent: async () => true,
    async apply(desired) {
      calls++; entered.resolve();
      try { await release.promise; return { targetId: desired.targetId }; } finally { finished.resolve(); }
    } };
  const provider = await Effect.runPromise(TypeScriptProgram.Provider.pipe(Effect.provide(programProvider(adapter))));
  const proxy = unwrapRpcHandlers(wrapRpcHandlers(provider));
  const controller = new AbortController();
  const first = Effect.runFork(proxy.reconcile(input()), { signal: controller.signal });
  try {
    await reached(entered.promise);
    controller.abort();
    const exit = await Effect.runPromise(Fiber.await(first).pipe(Effect.timeoutOption(2_000)));
    if (Option.isNone(exit)) throw new Error('Interrupted caller did not settle');
    expect(Exit.isFailure(exit.value)).toBe(true);
    const refused = await caught(proxy.reconcile(input()));
    expect(refused).toMatchObject({ message: 'Another operation in this program provider is still running' });
    expect(calls).toBe(1);
  } finally { release.resolve(); await reached(finished.promise); }
});

test('an interrupted apply stays busy until its actual promise settles and then is fenced', async () => {
  const entered = latch(), release = latch(), finished = latch();
  let calls = 0;
  const adapter: ProgramAdapter = { isCurrent: async () => true,
    async apply(desired) {
      calls++; entered.resolve();
      try { await release.promise; return { targetId: desired.targetId }; } finally { finished.resolve(); }
    } };
  const provider = await Effect.runPromise(TypeScriptProgram.Provider.pipe(Effect.provide(programProvider(adapter))));
  const controller = new AbortController();
  const first = Effect.runFork(provider.reconcile(input()), { signal: controller.signal });
  try {
    await reached(entered.promise);
    controller.abort();
    const exit = await Effect.runPromise(Fiber.await(first).pipe(Effect.timeoutOption(2_000)));
    if (Option.isNone(exit)) throw new Error('Interrupted caller did not settle');
    expect(Exit.isFailure(exit.value)).toBe(true);
    expect(await caught(provider.reconcile(input()))).toBeInstanceOf(ProgramOperationBusyError);
    release.resolve();
    await reached(finished.promise);
    await Promise.resolve();
    await Promise.resolve();
    expect(await caught(provider.reconcile(input()))).toBeInstanceOf(ProgramOperationFencedError);
    expect(calls).toBe(1);
    expect(await caught(provider.reconcile(input(props('other'))))).toBeInstanceOf(ProgramOperationFencedError);
  } finally { release.resolve(); await reached(finished.promise); }
});

test('a pending currentness read excludes updates through the same provider instance', async () => {
  const entered = latch(), release = latch();
  let applyCalls = 0;
  const adapter: ProgramAdapter = { async isCurrent() { entered.resolve(); await release.promise; return true; },
    async apply(desired) { applyCalls++; return { targetId: desired.targetId }; } };
  const provider = await Effect.runPromise(TypeScriptProgram.Provider.pipe(Effect.provide(programProvider(adapter))));
  const current = props();
  const read = Effect.runPromise(provider.diff!({ id: 'application', fqn: 'application', instanceId: 'a'.repeat(32),
    olds: current, news: current, oldBindings: [], newBindings: [], output: { desired: current, observation: { targetId: 'target' } } }));
  try {
    await reached(entered.promise);
    expect(await caught(provider.reconcile(input()))).toBeInstanceOf(ProgramOperationBusyError);
    expect(await caught(provider.reconcile(input(props('other'))))).toBeInstanceOf(ProgramOperationBusyError);
    expect(applyCalls).toBe(0);
    release.resolve();
    expect(await read).toEqual({ action: 'noop' });
    expect(await caught(provider.reconcile(input(props('other'))))).toEqual({ desired: props('other'), observation: { targetId: 'other' } });
    expect(await caught(provider.reconcile(input()))).toEqual({ desired: current, observation: { targetId: 'target' } });
  } finally { release.resolve(); await read; }
});

test('an error before dispatch leaves the provider available for corrected input', async () => {
  let calls = 0;
  const adapter: ProgramAdapter = { isCurrent: async () => true,
    async apply(desired) { calls++; return { targetId: desired.targetId }; } };
  const provider = await Effect.runPromise(TypeScriptProgram.Provider.pipe(Effect.provide(programProvider(adapter))));
  const invalid = { ...props(), components: { a: { directory: 'a', buildHash: undefined } } };
  expect(await caught(provider.reconcile(input(invalid)))).toBeInstanceOf(Error);
  expect(calls).toBe(0);
  expect(await caught(provider.reconcile(input()))).toEqual({ desired: props(), observation: { targetId: 'target' } });
  expect(calls).toBe(1);
});

test('a dispatched adapter failure remains the primary error and fences this target', async () => {
  const primary = new Error('Synthetic adapter failure');
  const adapter: ProgramAdapter = { isCurrent: async () => true, async apply() { throw primary; } };
  const provider = await Effect.runPromise(TypeScriptProgram.Provider.pipe(Effect.provide(programProvider(adapter))));
  expect(await caught(provider.reconcile(input()))).toBe(primary);
  expect(await caught(provider.reconcile(input()))).toBeInstanceOf(ProgramOperationFencedError);
});
