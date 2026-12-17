// In-memory Alchemy state and a fake caller-owned channel; no process or network.
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as Apply from 'alchemy/Apply';
import { AlchemyContext } from 'alchemy/AlchemyContext';
import { Cli } from 'alchemy/Cli/Cli';
import * as Plan from 'alchemy/Plan';
import { Stack } from 'alchemy/Stack';
import { Stage } from 'alchemy/Stage';
import { inMemoryState } from 'alchemy/State';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Scope from 'effect/Scope';
import { createMemberReceiver, createMemberSlot, importModuleSource, type MemberSlot } from '../src/runtime/member-slot.js';
import { MemberUpdate, memberUpdate, memberUpdateProvider, type MemberUpdateHandle,
  type MemberUpdateRequest, type MemberUpdateResult } from '../src/member-update.js';

type CallbackArtifact = MemberUpdateRequest['artifact'];

const cli = { approvePlan: () => Effect.succeed(true), displayPlan: () => Effect.void,
  startApplySession: () => Effect.succeed({ emit: () => Effect.void, done: () => Effect.void }) };
const request = (): MemberUpdateRequest => ({ workerId: 'worker-1', memberId: 'query',
  expected: { artifactId: 'old', generation: 1 },
  artifact: { artifactId: 'new', compatibilityId: 'query-v1', reference: 'verified-artifact' } });

function fakeReceive<Handler>(slot: MemberSlot<Handler, CallbackArtifact>,
  load: (artifact: CallbackArtifact) => Handler | Promise<Handler>, isCurrent: () => boolean) {
  return (input: MemberUpdateRequest, signal?: AbortSignal) => slot.replace({ expected: input.expected,
    candidate: { artifactId: input.artifact.artifactId, compatibilityId: input.artifact.compatibilityId,
      dependencyClosure: input.artifact }, load, isCurrent: () => !signal?.aborted && isCurrent() });
}

/** The provider as Alchemy builds it inside a caller-owned scope. */
async function openProvider(handles: Pick<ReadonlyMap<string, MemberUpdateHandle>, 'get'>) {
  const scope = await Effect.runPromise(Scope.make());
  const context = await Effect.runPromise(Layer.buildWithScope(memberUpdateProvider(handles), scope));
  const provider = await Effect.runPromise(Effect.provideContext(MemberUpdate.Provider, context));
  return { provider, scope };
}
const reconcile = (provider: Awaited<ReturnType<typeof openProvider>>['provider'], id: string, news: MemberUpdateRequest) =>
  provider.reconcile({ id, fqn: id, instanceId: id, news, olds: undefined, output: undefined } as never) as
    Effect.Effect<MemberUpdateResult, unknown>;

/** Apply each input in turn through one caller-owned stack and shared state rows. */
async function applyInStack(handles: readonly MemberUpdateHandle[], inputs: readonly MemberUpdateRequest[],
  useScope = true, suppliedScope?: Scope.Scope) {
  const rows: Record<string, any> = {};
  const live = new Map(handles.map((handle) => [handle.workerId, handle]));
  const lookup = { get: (workerId: string) => live.get(workerId) };
  const program = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const outputs: unknown[] = [];
    for (const input of inputs) {
      const compiled = yield* Stack('neutral-worker', { providers: memberUpdateProvider(lookup), state: inMemoryState(rows) },
        Effect.gen(function* () {
          return yield* memberUpdate('query-update', input, useScope ? { scope: suppliedScope ?? scope } : undefined);
        }));
      outputs.push(yield* Plan.make(compiled).pipe(Effect.flatMap(Apply.apply), Effect.provide(Layer.succeedContext(compiled.services))));
    }
    return { outputs, rows };
  }).pipe(Effect.provideService(Stage, 'local'),
    Effect.provideService(AlchemyContext, { dotAlchemy: 'unused', dev: true, adopt: false }),
    Effect.provideService(Cli, cli), Effect.scoped);
  return Effect.runPromise(program);
}

async function runInStack(handle: MemberUpdateHandle, input: MemberUpdateRequest, useScope = true,
  repeat = false, suppliedScope?: Scope.Scope) {
  const { outputs, rows } = await applyInStack([handle], repeat ? [input, input] : [input], useScope, suppliedScope);
  return { output: outputs.at(-1), rows };
}

test('uses the caller scope to deliver one update and records its generation in Alchemy state', async () => {
  type Handler = (context: { readonly models: object; readonly authority: object }) => Promise<string>;
  let enter!: () => void, finish!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  const old: Handler = async () => { enter(); await blocked; return 'old'; };
  const slot = createMemberSlot<Handler, CallbackArtifact>({ compatibilityId: 'query-v1',
    initial: { artifactId: 'old', generation: 1, handler: old } });
  const sibling = createMemberSlot<Handler, CallbackArtifact>({ compatibilityId: 'query-v1',
    initial: { artifactId: 'sibling', generation: 1, handler: async () => 'sibling' } });
  const context = { models: {}, authority: {} };
  const lease = slot.acquire(), inFlight = lease.snapshot.handler(context).finally(() => lease.release());
  await entered;
  let loads = 0, deliveries = 0, drained: Promise<void> | undefined;
  const receive = fakeReceive<Handler>(slot, (artifact) => {
      expect(artifact.reference).toBe('verified-artifact'); loads++;
      return async (actual) => { expect(actual).toBe(context); return 'new'; };
    }, () => true);
  const handle: MemberUpdateHandle = { workerId: 'worker-1', async deliver(update, signal) {
    deliveries++;
    const result = await receive(update, signal);
    if (result.kind === 'replaced') drained = result.drained;
    return result;
  } };
  try {
    const { output, rows } = await runInStack(handle, request(), true, true);
    expect(output).toEqual({ kind: 'replaced', current: { artifactId: 'new', generation: 2 } });
    expect(deliveries).toBe(1); expect(loads).toBe(1);
    expect(JSON.stringify(rows)).toContain('"generation":2');
    expect(JSON.stringify(rows)).not.toContain('deliver');
    expect(await slot.snapshot().handler(context)).toBe('new');
    expect(await sibling.snapshot().handler(context)).toBe('sibling');
    let settled = false;
    void drained?.then(() => { settled = true; });
    await Promise.resolve(); expect(settled).toBe(false);
    finish(); expect(await inFlight).toBe('old'); await drained; expect(settled).toBe(true);
  } finally { finish(); await inFlight; }
});

test('a fake owned channel delivers a module to the worker receiver inside the caller stack', async () => {
  type Context = { models: { value: string }; authority: { token: string } };
  type Handler = (context: Context) => Promise<string>;
  const model = { value: 'updated' }, authority = { token: 'allowed' };
  const source = 'export default model => async context => { if (context.models !== model || context.authority.token !== "allowed") throw new Error("bad context"); return model.value; }';
  const artifact = { module: source, digest: 'sha256:' + createHash('sha256').update(source).digest('hex') };
  const slot = createMemberSlot<Handler, { module: string }>({ compatibilityId: 'query-v1',
    initial: { artifactId: 'old', generation: 1, handler: async () => 'old' } });
  const sibling = createMemberSlot<Handler, { module: string }>({ compatibilityId: 'query-v1',
    initial: { artifactId: 'sibling', generation: 1, handler: async () => 'sibling' } });
  const receiver = createMemberReceiver<Handler, { module: string }>({ slots: new Map([['query', slot], ['sibling', sibling]]),
    async load({ module }) { return ((await importModuleSource(module)).default as (value: object) => Handler)(model); } });
  const verified = new Map([['verified-artifact', artifact]]);
  let deliveries = 0;
  const handle: MemberUpdateHandle = { workerId: 'worker-1', deliver: (input, signal) => {
    const callback = verified.get(input.artifact.reference);
    if (!callback || callback.digest !== input.artifact.artifactId) throw new Error('Unverified artifact');
    verified.delete(input.artifact.reference);
    deliveries++;
    return receiver.receive({ memberId: input.memberId, expected: input.expected, candidate: { artifactId: callback.digest,
      compatibilityId: input.artifact.compatibilityId, dependencyClosure: { module: callback.module } } }, () => !signal.aborted);
  } };
  const input = { ...request(), artifact: { ...request().artifact, artifactId: artifact.digest } };
  const { output, rows } = await runInStack(handle, input, true, true);
  expect(output).toEqual({ kind: 'replaced', current: { artifactId: artifact.digest, generation: 2 } });
  expect(deliveries).toBe(1);
  expect(JSON.stringify(rows)).toContain('"generation":2');
  expect(JSON.stringify(rows)).not.toContain(source);
  expect(await slot.snapshot().handler({ models: model, authority })).toBe('updated');
  expect(await sibling.snapshot().handler({ models: model, authority })).toBe('sibling');
});

test('rejects a scope other than the caller stack scope before delivery', async () => {
  const foreign = await Effect.runPromise(Scope.make());
  let deliveries = 0;
  const handle: MemberUpdateHandle = { workerId: 'worker-1', async deliver() {
    deliveries++; return { kind: 'restart-required', reason: 'process' };
  } };
  try {
    await expect(runInStack(handle, request(), true, false, foreign)).rejects.toThrow(/scope differs/i);
    expect(deliveries).toBe(0);
  } finally { await Effect.runPromise(Scope.close(foreign, Exit.void)); }
});

test('accepts an unchanged first generation when its initial artifact is worker-owned', async () => {
  const handle: MemberUpdateHandle = { workerId: 'worker-1', async deliver(input) {
    return { kind: 'unchanged', current: { artifactId: input.artifact.artifactId, generation: 1 } };
  } };
  const { output } = await runInStack(handle, { ...request(), expected: { artifactId: null, generation: 1 } });
  expect(output).toEqual({ kind: 'unchanged', current: { artifactId: 'new', generation: 1 } });
});

test('an aborted delivery cannot activate a handler after a delayed load', async () => {
  const slot = createMemberSlot<() => string, CallbackArtifact>({ compatibilityId: 'query-v1',
    initial: { artifactId: 'old', generation: 1, handler: () => 'old' } });
  let entered!: () => void, finish!: (handler: () => string) => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const load = new Promise<() => string>((resolve) => { finish = resolve; });
  const receive = fakeReceive(slot, () => { entered(); return load; }, () => true);
  const controller = new AbortController();
  const pending = receive(request(), controller.signal);
  await started;
  controller.abort(); finish(() => 'new');
  await expect(pending).rejects.toThrow(/owner is not current/);
  expect(slot.snapshot().artifactId).toBe('old');
});

test('closing the caller scope joins a dispatched delivery after interruption', async () => {
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  const handle: MemberUpdateHandle = { workerId: 'worker-1', async deliver() {
    entered(); await blocked; return { kind: 'restart-required', reason: 'process' };
  } };
  const { provider, scope } = await openProvider(new Map([[handle.workerId, handle]]));
  const controller = new AbortController();
  const fiber = Effect.runFork(reconcile(provider, 'query-update', request()), { signal: controller.signal });
  try {
    await started; controller.abort(); await Effect.runPromise(Fiber.await(fiber));
    let closed = false;
    const closing = Effect.runPromise(Scope.close(scope, Exit.void)).then(() => { closed = true; });
    await Promise.resolve(); await Promise.resolve();
    expect(closed).toBe(false);
    finish(); await closing; expect(closed).toBe(true);
  } finally { finish(); await Effect.runPromise(Scope.close(scope, Exit.void)); }
});

test('scope retirement reports a late delivery failure after interruption', async () => {
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  const handle: MemberUpdateHandle = { workerId: 'worker-1', async deliver() {
    entered(); await blocked; throw new Error('late delivery failure');
  } };
  const { provider, scope } = await openProvider(new Map([[handle.workerId, handle]]));
  const controller = new AbortController();
  const fiber = Effect.runFork(reconcile(provider, 'query', request()), { signal: controller.signal });
  try {
    await started; controller.abort(); await Effect.runPromise(Fiber.await(fiber));
    const closing = Effect.runPromise(Scope.close(scope, Exit.void));
    finish(); await expect(closing).rejects.toThrow(/late delivery failure/);
  } finally { finish(); await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => {}); }
});

test('a closing scope joins a delivery without reporting a late success', async () => {
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  const handle: MemberUpdateHandle = { workerId: 'worker-1', async deliver() {
    entered(); await blocked;
    return { kind: 'replaced', current: { artifactId: 'new', generation: 2 } };
  } };
  const { provider, scope } = await openProvider(new Map([[handle.workerId, handle]]));
  const pending = Effect.runPromise(reconcile(provider, 'query', request()));
  void pending.catch(() => {});
  try {
    await started;
    const closing = Effect.runPromise(Scope.close(scope, Exit.void));
    finish();
    await expect(pending).rejects.toThrow(/scope closed during delivery/i);
    await closing;
  } finally { finish(); await Effect.runPromise(Scope.close(scope, Exit.void)); }
});

test('independent worker handles can deliver concurrently in the same scope', async () => {
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  const first: MemberUpdateHandle = { workerId: 'worker-1', async deliver() {
    entered(); await blocked; return { kind: 'restart-required', reason: 'process' };
  } };
  const second: MemberUpdateHandle = { workerId: 'worker-2', async deliver() {
    return { kind: 'restart-required', reason: 'process' };
  } };
  const { provider, scope } = await openProvider(new Map([
    [first.workerId, first], [second.workerId, second],
  ]));
  const pending = Effect.runPromise(reconcile(provider, 'worker-1', request()));
  try {
    await started;
    expect(await Effect.runPromise(reconcile(provider, 'worker-2', { ...request(), workerId: 'worker-2' })))
      .toEqual({ kind: 'restart-required', reason: 'process' });
  } finally { finish(); await pending; await Effect.runPromise(Scope.close(scope, Exit.void)); }
});

test('a retired handle cannot report a successful update', async () => {
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  const old: MemberUpdateHandle = { workerId: 'worker-1', async deliver() {
    entered(); await blocked; return { kind: 'replaced', current: { artifactId: 'new', generation: 2 } };
  } };
  const handles = new Map([[old.workerId, old]]);
  const { provider, scope } = await openProvider(handles);
  const pending = Effect.runPromise(reconcile(provider, 'query', request()));
  try {
    await started;
    handles.delete(old.workerId);
    finish(); expect(await pending).toEqual({ kind: 'restart-required', reason: 'process',
      detail: 'worker handle changed during delivery' });
  } finally { finish(); await pending.catch(() => {}); await Effect.runPromise(Scope.close(scope, Exit.void)); }
});

test('an invalid acknowledgement becomes a process replacement and fences the handle', async () => {
  let deliveries = 0;
  const handle: MemberUpdateHandle = { workerId: 'worker-1', async deliver() {
    deliveries++; return { kind: 'replaced', current: { artifactId: 'unexpected', generation: 2 } };
  } };
  const { provider, scope } = await openProvider(new Map([[handle.workerId, handle]]));
  const apply = () => Effect.runPromise(reconcile(provider, 'query', request()));
  try {
    expect(await apply()).toEqual({ kind: 'restart-required', reason: 'process',
      detail: 'worker acknowledgement did not match the update' });
    expect(await apply()).toEqual({ kind: 'restart-required', reason: 'process',
      detail: 'update handle fenced after an earlier failed delivery' });
    expect(deliveries).toBe(1);
  } finally { await Effect.runPromise(Scope.close(scope, Exit.void)); }
});

test('rejects non-contiguous replaced generations and contradictory stale acknowledgements', async () => {
  const skippedGen: MemberUpdateHandle = { workerId: 'worker-1', async deliver() {
    return { kind: 'replaced', current: { artifactId: 'new', generation: 99 } };
  } };
  expect((await runInStack(skippedGen, request())).output).toEqual({
    kind: 'restart-required',
    reason: 'process',
    detail: 'worker acknowledgement did not match the update',
  });

  const contradictoryStale: MemberUpdateHandle = { workerId: 'worker-1', async deliver() {
    return { kind: 'stale', current: { artifactId: 'old', generation: 1 }, detail: 'contradictory stale' };
  } };
  expect((await runInStack(contradictoryStale, request())).output).toEqual({
    kind: 'restart-required',
    reason: 'process',
    detail: 'worker acknowledgement did not match the update',
  });
});

test('surfaces stale and incompatible updates without loading and works with the ambient scope', async () => {
  const slot = createMemberSlot<() => string, CallbackArtifact>({ compatibilityId: 'query-v1',
    initial: { artifactId: 'old', generation: 1, handler: () => 'old' } });
  let loads = 0;
  const receive = fakeReceive(slot, () => { loads++; return () => 'new'; }, () => true);
  const handle: MemberUpdateHandle = { workerId: 'worker-1', deliver: (value, signal) => receive(value, signal) };
  const stale = await runInStack(handle, { ...request(), expected: { artifactId: 'old', generation: 0 } }, false);
  expect(stale.output).toEqual({ kind: 'stale', current: { artifactId: 'old', generation: 1 },
    detail: 'expected generation 0, worker has 1' });
  const incompatible = await runInStack(handle, { ...request(), artifact: { ...request().artifact, compatibilityId: 'other' } });
  expect(incompatible.output).toEqual({ kind: 'restart-required', reason: 'compatibility', detail: 'compatibility changed' });
  expect(loads).toBe(0);
  expect(slot.snapshot().artifactId).toBe('old');
});

test('a restart-required result lets the caller replace the process and deliver to the new worker', async () => {
  const replaced = createMemberSlot<() => string, CallbackArtifact>({ compatibilityId: 'query-v1',
    initial: { artifactId: 'old', generation: 1, handler: () => 'old' } });
  const first: MemberUpdateHandle = { workerId: 'worker-1', async deliver() { return { kind: 'restart-required', reason: 'process' }; } };
  const receive = fakeReceive(replaced, () => () => 'new', () => true);
  const second: MemberUpdateHandle = { workerId: 'worker-2', deliver: (value, signal) => receive(value, signal) };
  const { outputs, rows } = await applyInStack([first, second], [request(), { ...request(), workerId: 'worker-2' }]);
  expect(outputs).toEqual([{ kind: 'restart-required', reason: 'process' },
    { kind: 'replaced', current: { artifactId: 'new', generation: 2 } }]);
  expect(JSON.stringify(rows)).toContain('"workerId":"worker-2"');
  expect(replaced.snapshot().handler()).toBe('new');
});

test('a missing handle is a process replacement output, while a rejected delivery fails the apply', async () => {
  const missing: MemberUpdateHandle = { workerId: 'worker-gone', async deliver() { throw new Error('not called'); } };
  const { output } = await runInStack(missing, request());
  expect(output).toEqual({ kind: 'restart-required', reason: 'process', detail: 'no live update handle for this worker' });
  const leaseLost: MemberUpdateHandle = { workerId: 'worker-1', async deliver() { throw new Error('lease lost'); } };
  await expect(runInStack(leaseLost, request())).rejects.toThrow(/lease lost/);
});
