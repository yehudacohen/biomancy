// Synthetic manifests and transports only. No host or child process is started.
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Exit from 'effect/Exit';
import * as Cause from 'effect/Cause';
import * as Option from 'effect/Option';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { declarationDigest } from '../src/compiler.ts';
import { createTransportAdapter, HostTransportHttpError, HostTransportUncertainError, type HostRequest, type HostTransport } from '../src/direct-adapter.ts';
import { ProgramInterruptedError, TypeScriptProgram, programProvider, type ProgramAdapter } from '../src/program.ts';

function latch<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function reached(promise: Promise<void>) {
  const result = await Effect.runPromise(Effect.promise(() => promise).pipe(Effect.timeoutOption(2_000)));
  if (Option.isNone(result)) throw new Error('Synthetic gate not reached');
}
async function interrupted(fiber: Fiber.Fiber<any, any>) {
  const result = await Effect.runPromise(Fiber.await(fiber).pipe(Effect.timeoutOption(2_000)));
  expect(Option.isSome(result)).toBe(true);
  if (Option.isNone(result)) throw new Error('Fiber did not settle');
  expect(Exit.isFailure(result.value)).toBe(true);
  if (Exit.isFailure(result.value)) expect(Cause.hasInterruptsOnly(result.value.cause)).toBe(true);
}
type Binding = { artifactId: string; generation: number; runtimeId: string; interfaceVersion: string };
async function harness() {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-interrupt-'));
  const active = new Map<string, Binding>();
  const calls: string[] = [];
  let requestHook: ((request: HostRequest, signal?: AbortSignal) => Promise<void>) | undefined;
  let guardHook: (() => Promise<void>) | undefined;
  let activationUncertain = false;
  const transport: HostTransport = { async request(request, signal) {
    calls.push(request.operation);
    await requestHook?.(request, signal); // Deliberately permitted to ignore cancellation.
    if (request.operation === 'status') return { protocolVersion: 'biomancy.host/v2',
      targetId: 'target', instanceId: 'boot', components: structuredClone(Object.fromEntries(active)) };
    const body = request.body as Record<string, any>;
    if (request.operation === 'prepare') return { targetId: body.targetId, instanceId: body.instanceId,
      component: body.component, artifactId: body.artifactId, prepared: true };
    const generation = body.expectedGeneration + 1;
    active.set(body.component, { artifactId: body.artifactId, generation,
      runtimeId: `${body.component}-${generation}`, interfaceVersion: 'biomancy.component/v1' });
    if (activationUncertain) throw new HostTransportUncertainError();
    return { targetId: body.targetId, instanceId: body.instanceId, component: body.component,
      artifactId: body.artifactId, generation, operationId: body.operationId };
  } };
  const beforeEffect = async () => { await guardHook?.(); };
  const adapter = createTransportAdapter({ projectDir: root, transport, exclusiveTarget: true,
    exclusiveWriter: true, beforeEffect });
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  async function build(component: string) {
    const directory = join(root, component);
    await mkdir(directory);
    const declarations = { 'index.d.ts': b64('export default function run(): Promise<string>;') };
    await writeFile(join(directory, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component,
      entry: 'index.js', files: { 'index.js': b64('export default async () => "ok";') },
      declarations, interfaceDigest: declarationDigest('index.js', declarations) }));
    const buildHash = await Effect.runPromise(hashDirectory({ cwd: directory, memo: { exclude: [], lockfile: false } })
      .pipe(Effect.provide(PlatformServices)));
    return { directory: component, buildHash };
  }
  return { root, adapter, active, calls, build, transport, beforeEffect,
    onRequest(hook?: typeof requestHook) { requestHook = hook; },
    onGuard(hook?: typeof guardHook) { guardHook = hook; },
    setActivationUncertain(value: boolean) { activationUncertain = value; },
  };
}
async function withHarness(f: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>) {
  const h = await harness();
  try { await f(h); } finally { await rm(h.root, { recursive: true, force: true }); }
}
const desired = (components: Record<string, { directory: string; buildHash: string }>) =>
  ({ targetId: 'target', programRevision: 'one', components });

test('actual Effect interruption during diff aborts its status signal and sends no later request', async () => {
  await withHarness(async (h) => {
    const props = desired({ a: await h.build('a') });
    const observation = await h.adapter.apply(props); // Direct callers need no signal.
    h.calls.length = 0;
    const entered = latch<void>(), release = latch<void>(), settled = latch<void>();
    let received: AbortSignal | undefined;
    h.onRequest(async (request, signal) => {
      if (request.operation === 'status') { received = signal; entered.resolve(); await release.promise; }
    });
    const tracked: ProgramAdapter = { apply: h.adapter.apply,
      async isCurrent(p, old, signal) { try { return await h.adapter.isCurrent(p, old, signal); }
        finally { settled.resolve(); } } };
    const provider = await Effect.runPromise(TypeScriptProgram.Provider.pipe(Effect.provide(programProvider(tracked))));
    const controller = new AbortController();
    const fiber = Effect.runFork(provider.diff!({ id: 'p', fqn: 'p', instanceId: 'i', olds: props,
      news: props, oldBindings: [], newBindings: [], output: { desired: props, observation } }), { signal: controller.signal });
    try {
      await reached(entered.promise);
      expect(received).toBeDefined();
      controller.abort();
      await interrupted(fiber);
      expect(received?.aborted).toBe(true);
      release.resolve();
      await reached(settled.promise);
      expect(h.calls).toEqual(['status']);
    } finally { controller.abort(); release.resolve(); await reached(settled.promise); }
  });
}, 10_000);

test('actual Effect interruption during prepare prevents later prepare or activation', async () => {
  await withHarness(async (h) => {
    const props = desired({ a: await h.build('a'), b: await h.build('b') });
    const entered = latch<void>(), release = latch<void>(), settled = latch<void>();
    let received: AbortSignal | undefined;
    h.onRequest(async (request, signal) => {
      if (request.operation === 'prepare') { received = signal; entered.resolve(); await release.promise; }
    });
    const tracked: ProgramAdapter = { isCurrent: h.adapter.isCurrent,
      async apply(p, old, signal) { try { return await h.adapter.apply(p, old, signal); }
        finally { settled.resolve(); } } };
    const provider = await Effect.runPromise(TypeScriptProgram.Provider.pipe(Effect.provide(programProvider(tracked))));
    const controller = new AbortController();
    const fiber = Effect.runFork(provider.reconcile({ id: 'p', fqn: 'p', instanceId: 'i', news: props,
      olds: undefined, output: undefined, session: undefined as any, bindings: [] }), { signal: controller.signal });
    try {
      await reached(entered.promise);
      expect(received).toBeDefined();
      controller.abort();
      await interrupted(fiber);
      expect(received?.aborted).toBe(true);
      release.resolve();
      await reached(settled.promise);
      expect(h.calls).toEqual(['status', 'prepare']);
      expect(h.active.size).toBe(0);
    } finally { controller.abort(); release.resolve(); await reached(settled.promise); }
  });
}, 10_000);

test('interruption during a currentness guard blocks the pending effect and converged return', async () => {
  await withHarness(async (h) => {
    const props = desired({ a: await h.build('a') });
    const entered = latch<void>(), release = latch<void>();
    h.onGuard(async () => { entered.resolve(); await release.promise; });
    const controller = new AbortController();
    const outcome = h.adapter.apply(props, undefined, controller.signal).then(() => undefined, (error) => error);
    await reached(entered.promise);
    controller.abort(); release.resolve();
    expect(await outcome).toBeInstanceOf(ProgramInterruptedError);
    expect(h.calls).toEqual(['status']);
    expect(h.active.size).toBe(0);
    h.onGuard();
    // Aborted apply fences the adapter instance; a fresh adapter established by the controller proceeds.
    await expect(h.adapter.apply(props)).rejects.toThrow(/adapter is fenced/i);
    const nextAdapter = createTransportAdapter({ projectDir: h.root, transport: h.transport, exclusiveTarget: true,
      exclusiveWriter: true, beforeEffect: h.beforeEffect });
    const observation = await nextAdapter.apply(props);
    const enteredFinal = latch<void>(), releaseFinal = latch<void>();
    h.onGuard(async () => { enteredFinal.resolve(); await releaseFinal.promise; });
    const currentController = new AbortController();
    const current = nextAdapter.isCurrent(props, observation, currentController.signal).then(() => undefined, (error) => error);
    await reached(enteredFinal.promise);
    currentController.abort(); releaseFinal.resolve();
    expect(await current).toBeInstanceOf(ProgramInterruptedError);
  });
}, 10_000);

test('a prior abort sends nothing and a guard failure is not masked by a later abort', async () => {
  await withHarness(async (h) => {
    const props = desired({ a: await h.build('a') });
    const already = new AbortController();
    already.abort();
    await expect(h.adapter.apply(props, undefined, already.signal)).rejects.toBeInstanceOf(ProgramInterruptedError);
    await expect(h.adapter.isCurrent(props, undefined, already.signal)).rejects.toBeInstanceOf(ProgramInterruptedError);
    expect(h.calls).toEqual([]);
    const entered = latch<void>(), release = latch<void>();
    const guardError = new Error('Captured source changed');
    h.onGuard(async () => { entered.resolve(); await release.promise; throw guardError; });
    const controller = new AbortController();
    const result = h.adapter.apply(props, undefined, controller.signal).then(() => undefined, (error) => error);
    await reached(entered.promise);
    controller.abort(); release.resolve();
    expect(await result).toBe(guardError);
    expect(h.calls).toEqual(['status']);
  });
}, 10_000);

test('an interrupted uncertain activation preserves its error and never re-observes or activates a sibling', async () => {
  await withHarness(async (h) => {
    const props = desired({ a: await h.build('a'), b: await h.build('b') });
    const entered = latch<void>(), release = latch<void>();
    let received: AbortSignal | undefined;
    h.setActivationUncertain(true);
    h.onRequest(async (request, signal) => {
      if (request.operation === 'activate') { received = signal; entered.resolve(); await release.promise; }
    });
    const controller = new AbortController();
    const outcome = h.adapter.apply(props, undefined, controller.signal).then(() => undefined, (error) => error);
    await reached(entered.promise);
    controller.abort(); release.resolve();
    expect(received).toBe(controller.signal);
    expect(await outcome).toBeInstanceOf(HostTransportUncertainError);
    expect(h.calls).toEqual(['status', 'prepare', 'prepare', 'activate']);
    expect(h.active.has('a')).toBe(true); // The remote activation may already have happened.
    expect(h.active.has('b')).toBe(false);
  });
}, 10_000);

test('a completed late activation is not followed by another request', async () => {
  await withHarness(async (h) => {
    const props = desired({ a: await h.build('a'), b: await h.build('b') });
    const entered = latch<void>(), release = latch<void>();
    h.onRequest(async (request) => {
      if (request.operation === 'activate') { entered.resolve(); await release.promise; }
    });
    const controller = new AbortController();
    const outcome = h.adapter.apply(props, undefined, controller.signal).then(() => undefined, (error) => error);
    await reached(entered.promise);
    controller.abort(); release.resolve();
    expect(await outcome).toBeInstanceOf(ProgramInterruptedError);
    expect(h.calls).toEqual(['status', 'prepare', 'prepare', 'activate']);
    expect(h.active.has('a')).toBe(true);
    expect(h.active.has('b')).toBe(false);
  });
}, 10_000);

test('a request rejection is not replaced by a concurrent interruption', async () => {
  await withHarness(async (h) => {
    const props = desired({ a: await h.build('a') });
    const entered = latch<void>(), release = latch<void>();
    h.onRequest(async (request) => {
      if (request.operation === 'activate') {
        entered.resolve(); await release.promise; throw new HostTransportHttpError(409);
      }
    });
    const controller = new AbortController();
    const outcome = h.adapter.apply(props, undefined, controller.signal).then(() => undefined, (error) => error);
    await reached(entered.promise);
    controller.abort(); release.resolve();
    const error = await outcome;
    expect(error).toBeInstanceOf(HostTransportHttpError);
    expect(error.status).toBe(409);
    expect(h.calls).toEqual(['status', 'prepare', 'activate']);
  });
}, 10_000);

test('the optional recovery wrapper forwards interruption across its final guard', async () => {
  await withHarness(async (h) => {
    const props = desired({ a: await h.build('a'), b: await h.build('b') });
    const complete = await h.adapter.apply(props);
    const previous = structuredClone(complete);
    delete (previous.components as Record<string, unknown>).b;
    const b = h.active.get('b')!;
    const recovery = createTransportAdapter({ projectDir: h.root, transport: h.transport,
      exclusiveWriter: true, exclusiveTarget: true, beforeEffect: h.beforeEffect,
      recoverMatchingAddition: { targetId: 'target', instanceId: 'boot', component: 'b',
        artifactId: b.artifactId, generation: b.generation, runtimeId: b.runtimeId,
        interfaceVersion: 'biomancy.component/v1' } });
    const entered = latch<void>(), release = latch<void>();
    h.onGuard(async () => { entered.resolve(); await release.promise; });
    h.calls.length = 0;
    const controller = new AbortController();
    const result = recovery.apply(props, previous, controller.signal).then(() => undefined, (error) => error);
    await reached(entered.promise);
    controller.abort(); release.resolve();
    expect(await result).toBeInstanceOf(ProgramInterruptedError);
    expect(h.calls).toEqual(['status', 'status']);
  });
}, 10_000);

test('one invocation’s abort does not cancel a concurrent call', async () => {
  await withHarness(async (h) => {
    const props = desired({ a: await h.build('a') });
    const observation = await h.adapter.apply(props);
    const entered = latch<void>(), release = latch<void>();
    let count = 0;
    h.onRequest(async (request) => {
      if (request.operation === 'status' && ++count === 1) { entered.resolve(); await release.promise; }
    });
    const first = new AbortController(), second = new AbortController();
    const firstResult = h.adapter.isCurrent(props, observation, first.signal).then(() => undefined, (error) => error);
    await reached(entered.promise);
    await expect(h.adapter.isCurrent(props, observation, second.signal)).rejects.toThrow(/still running/i);
    const siblingAdapter = createTransportAdapter({ projectDir: h.root, transport: h.transport, exclusiveTarget: true,
      exclusiveWriter: true, beforeEffect: h.beforeEffect });
    expect(await siblingAdapter.isCurrent(props, observation, second.signal)).toBe(true);
    first.abort(); release.resolve();
    expect(await firstResult).toBeInstanceOf(ProgramInterruptedError);
    expect(second.signal.aborted).toBe(false);
  });
}, 10_000);
