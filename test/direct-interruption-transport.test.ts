// This file replaces undici before importing the adapter. It uses no socket.
import { expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { declarationDigest } from '../src/compiler.ts';

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function reached(promise: Promise<void>) {
  const value = await Effect.runPromise(Effect.promise(() => promise).pipe(Effect.timeoutOption(2_000)));
  if (Option.isNone(value)) throw new Error('Synthetic gate not reached');
}

test('direct transport requests local abort but an unfinished dispatcher delays settlement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-direct-interrupt-'));
  const original = { ...await import('undici/index.js') };
  const entered = latch(), fetchAborted = latch(), cleanupEntered = latch(), cleanupRelease = latch();
  const controller = new AbortController();
  const calls: string[] = [];
  let requestSignal: AbortSignal | undefined;
  let holdCleanup = false;
  class FakeAgent {
    async destroy() {
      if (holdCleanup) { cleanupEntered.resolve(); await cleanupRelease.promise; }
    }
  }
  const fakeFetch = async (input: URL, init: { signal: AbortSignal; body?: string }) => {
    const operation = new URL(String(input)).pathname.split('/').at(-1)!;
    calls.push(operation);
    if (operation === 'status') return new Response(JSON.stringify({ protocolVersion: 'biomancy.host/v2',
      targetId: 'target', instanceId: 'boot', components: {} }), { status: 200 });
    const body = JSON.parse(String(init.body));
    if (operation === 'prepare') return new Response(JSON.stringify({ targetId: body.targetId,
      instanceId: body.instanceId, component: body.component, artifactId: body.artifactId, prepared: true }), { status: 200 });
    if (operation !== 'activate') throw new Error('Unexpected synthetic operation');
    requestSignal = init.signal;
    entered.resolve();
    return await new Promise<Response>((_resolve, reject) => {
      const abort = () => { holdCleanup = true; fetchAborted.resolve(); reject(new Error('synthetic abort')); };
      if (init.signal.aborted) abort(); else init.signal.addEventListener('abort', abort, { once: true });
    });
  };
  let outcome: Promise<unknown> | undefined;
  try {
    mock.module('undici/index.js', () => ({ ...original, Agent: FakeAgent, fetch: fakeFetch }));
    expect(Object.is((await import('undici/index.js')).fetch, fakeFetch)).toBe(true);
    // A unique module URL ensures the adapter imports the mocked module even
    // if a different test has already loaded the ordinary adapter module.
    const adapterModule = '../src/direct-adapter.ts?synthetic-interruption-test';
    const { createDirectAdapter, HostTransportUncertainError } = await import(adapterModule);
    const build = join(root, 'a');
    await mkdir(build);
    const b64 = (s: string) => Buffer.from(s).toString('base64');
    const declarations = { 'index.d.ts': b64('export default function run(): Promise<string>;') };
    await writeFile(join(build, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component: 'a',
      entry: 'index.js', files: { 'index.js': b64('export default async () => "ok";') },
      declarations, interfaceDigest: declarationDigest('index.js', declarations) }));
    const buildHash = await Effect.runPromise(hashDirectory({ cwd: build, memo: { exclude: [], lockfile: false } })
      .pipe(Effect.provide(PlatformServices)));
    const adapter = createDirectAdapter({ endpoint: 'http://127.0.0.1:1', token: 'synthetic',
      projectDir: root, timeoutMs: 2_000, exclusiveTarget: true });
    const running: Promise<unknown> = adapter.apply({ targetId: 'target', programRevision: 'one',
      components: { a: { directory: 'a', buildHash } } }, undefined, controller.signal)
      .then(() => undefined, (error: unknown) => error);
    outcome = running;
    await reached(entered.promise);
    expect(requestSignal).toBeDefined();
    expect(requestSignal?.aborted).toBe(false);
    controller.abort();
    await reached(fetchAborted.promise);
    await reached(cleanupEntered.promise);
    expect(requestSignal?.aborted).toBe(true);
    let finished = false;
    void running.then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    cleanupRelease.resolve();
    expect(await running).toBeInstanceOf(HostTransportUncertainError);
    expect(calls).toEqual(['status', 'prepare', 'activate']);
  } finally {
    controller.abort();
    cleanupRelease.resolve();
    if (outcome) await outcome;
    mock.module('undici/index.js', () => original);
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

test('oversized body cancellation can remain pending before dispatcher cleanup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-direct-oversize-'));
  const original = { ...await import('undici/index.js') };
  const cancelEntered = latch(), cancelRelease = latch();
  const controller = new AbortController();
  const calls: string[] = [];
  let activationStarted = false;
  let activationCleanupStarted = false;
  class FakeAgent {
    async destroy() { if (activationStarted) activationCleanupStarted = true; }
  }
  const fakeFetch = async (input: URL, init: { body?: string }) => {
    const operation = new URL(String(input)).pathname.split('/').at(-1)!;
    calls.push(operation);
    if (operation === 'status') return new Response(JSON.stringify({ protocolVersion: 'biomancy.host/v2',
      targetId: 'target', instanceId: 'boot', components: {} }), { status: 200 });
    const body = JSON.parse(String(init.body));
    if (operation === 'prepare') return new Response(JSON.stringify({ targetId: body.targetId,
      instanceId: body.instanceId, component: body.component, artifactId: body.artifactId, prepared: true }), { status: 200 });
    if (operation !== 'activate') throw new Error('Unexpected synthetic operation');
    activationStarted = true;
    return { ok: true, headers: new Headers(), body: { getReader: () => ({
      read: async () => ({ done: false, value: new Uint8Array(1024 * 1024 + 1) }),
      cancel: async () => { cancelEntered.resolve(); await cancelRelease.promise; },
    }) } };
  };
  let outcome: Promise<unknown> | undefined;
  try {
    mock.module('undici/index.js', () => ({ ...original, Agent: FakeAgent, fetch: fakeFetch }));
    expect(Object.is((await import('undici/index.js')).fetch, fakeFetch)).toBe(true);
    const adapterModule = '../src/direct-adapter.ts?synthetic-oversize-test';
    const { createDirectAdapter, HostTransportUnsettledEffectError } = await import(adapterModule);
    const build = join(root, 'a');
    await mkdir(build);
    const b64 = (s: string) => Buffer.from(s).toString('base64');
    const declarations = { 'index.d.ts': b64('export default function run(): Promise<string>;') };
    await writeFile(join(build, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component: 'a',
      entry: 'index.js', files: { 'index.js': b64('export default async () => "ok";') },
      declarations, interfaceDigest: declarationDigest('index.js', declarations) }));
    const buildHash = await Effect.runPromise(hashDirectory({ cwd: build, memo: { exclude: [], lockfile: false } })
      .pipe(Effect.provide(PlatformServices)));
    const adapter = createDirectAdapter({ endpoint: 'http://127.0.0.1:1', token: 'synthetic',
      projectDir: root, timeoutMs: 2_000, exclusiveTarget: true });
    const running: Promise<unknown> = adapter.apply({ targetId: 'target', programRevision: 'one',
      components: { a: { directory: 'a', buildHash } } }, undefined, controller.signal)
      .then(() => undefined, (error: unknown) => error);
    outcome = running;
    await reached(cancelEntered.promise);
    controller.abort();
    let finished = false;
    void running.then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(activationCleanupStarted).toBe(false);
    expect(calls).toEqual(['status', 'prepare', 'activate']);
    cancelRelease.resolve();
    const result = await running;
    expect(result).toBeInstanceOf(HostTransportUnsettledEffectError);
    expect(String((result as { cause: unknown }).cause)).toContain('Target response is too large');
    expect(activationCleanupStarted).toBe(true);
    expect(calls).toEqual(['status', 'prepare', 'activate']);
  } finally {
    controller.abort();
    cancelRelease.resolve();
    if (outcome) await outcome;
    mock.module('undici/index.js', () => original);
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

test('failed direct dispatcher cleanup prevents automatic observation for uncertain, 5xx, and interrupted activation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-direct-cleanup-'));
  const original = { ...await import('undici/index.js') };
  let mode: 'uncertain' | 'http-503' | 'success' | 'interrupted' = 'uncertain';
  let failCleanup = false;
  let controller = new AbortController();
  let cancelledFetchSignal = false;
  const calls: string[] = [];
  class FakeAgent {
    async destroy() { if (failCleanup) throw new Error('synthetic private cleanup detail'); }
  }
  const fakeFetch = async (input: URL, init: { signal: AbortSignal; body?: string }) => {
    const operation = new URL(String(input)).pathname.split('/').at(-1)!;
    calls.push(operation);
    if (operation === 'status') return new Response(JSON.stringify({ protocolVersion: 'biomancy.host/v2',
      targetId: 'target', instanceId: 'boot', components: {} }), { status: 200 });
    const body = JSON.parse(String(init.body));
    if (operation === 'prepare') return new Response(JSON.stringify({ targetId: body.targetId,
      instanceId: body.instanceId, component: body.component, artifactId: body.artifactId, prepared: true }), { status: 200 });
    if (operation !== 'activate') throw new Error('Unexpected synthetic operation');
    failCleanup = true;
    if (mode === 'interrupted') {
      controller.abort();
      cancelledFetchSignal = init.signal.aborted;
      throw new Error('synthetic interrupted request');
    }
    if (mode === 'uncertain') throw new Error('synthetic lost response');
    if (mode === 'http-503') return new Response('{}', { status: 503 });
    return new Response(JSON.stringify({ targetId: body.targetId, instanceId: body.instanceId,
      component: body.component, artifactId: body.artifactId, generation: 1, operationId: body.operationId }), { status: 200 });
  };
  try {
    mock.module('undici/index.js', () => ({ ...original, Agent: FakeAgent, fetch: fakeFetch }));
    expect(Object.is((await import('undici/index.js')).fetch, fakeFetch)).toBe(true);
    const adapterModule = '../src/direct-adapter.ts?synthetic-cleanup-test';
    const { createDirectAdapter, HostTransportCleanupError, HostTransportHttpError, AdapterOperationFencedError,
      HostTransportUncertainError, HostTransportUnsettledEffectError } = await import(adapterModule);
    const build = join(root, 'a');
    await mkdir(build);
    const b64 = (s: string) => Buffer.from(s).toString('base64');
    const declarations = { 'index.d.ts': b64('export default function run(): Promise<string>;') };
    await writeFile(join(build, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component: 'a',
      entry: 'index.js', files: { 'index.js': b64('export default async () => "ok";') },
      declarations, interfaceDigest: declarationDigest('index.js', declarations) }));
    const buildHash = await Effect.runPromise(hashDirectory({ cwd: build, memo: { exclude: [], lockfile: false } })
      .pipe(Effect.provide(PlatformServices)));
    for (const current of ['uncertain', 'http-503', 'success', 'interrupted'] as const) {
      const adapter = createDirectAdapter({ endpoint: 'http://127.0.0.1:1', token: 'synthetic',
        projectDir: root, timeoutMs: 2_000, exclusiveTarget: true });
      mode = current;
      failCleanup = false;
      calls.length = 0;
      controller = new AbortController();
      const error = await adapter.apply({ targetId: 'target', programRevision: 'one',
        components: { a: { directory: 'a', buildHash } } }, undefined, controller.signal)
        .then(() => undefined, (failure: unknown) => failure);
      expect(error).toBeInstanceOf(HostTransportCleanupError);
      if (!(error instanceof HostTransportCleanupError)) throw new Error('Cleanup error was not retained');
      const requestCause = (error as { cause: unknown }).cause;
      if (current === 'uncertain' || current === 'interrupted') expect(requestCause).toBeInstanceOf(HostTransportUncertainError);
      if (current === 'http-503') {
        expect(requestCause).toBeInstanceOf(HostTransportUnsettledEffectError);
        const statusCause = (requestCause as { cause: unknown }).cause;
        expect(statusCause).toBeInstanceOf(HostTransportHttpError);
        expect((statusCause as { status: number }).status).toBe(503);
      }
      if (current === 'success') expect(requestCause).toBeUndefined();
      if (current === 'interrupted') expect(cancelledFetchSignal).toBe(true);
      expect(String(error)).not.toContain('synthetic private cleanup detail');
      expect(calls).toEqual(['status', 'prepare', 'activate']);
      const retry = await adapter.apply({ targetId: 'target', programRevision: 'one',
        components: { a: { directory: 'a', buildHash } } }).then(() => undefined, (failure: unknown) => failure);
      expect(retry).toBeInstanceOf(AdapterOperationFencedError);
      expect(calls).toEqual(['status', 'prepare', 'activate']);
    }
  } finally {
    controller.abort();
    mock.module('undici/index.js', () => original);
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

test('invalid JSON after a direct activation is observed only after clean, uninterrupted cleanup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-direct-invalid-json-'));
  const original = { ...await import('undici/index.js') };
  const cleanupEntered = latch(), cleanupRelease = latch();
  const delayedEntered = latch(), delayedRelease = latch();
  const calls: string[] = [];
  type Mode = 'committed' | 'uncommitted' | 'wrong-target' | 'wrong-operation' | 'wrong-generation' | 'incomplete' |
    'status' | 'prepare' | 'no-body' | 'http-409' | 'cleanup-fails' | 'cleanup-delayed' | 'interrupted';
  type Binding = { artifactId: string; generation: number; runtimeId: string; interfaceVersion: string };
  let mode: Mode = 'committed';
  let live: Binding | undefined;
  let activationStarted = false;
  let controller = new AbortController();
  let pending: Promise<unknown> | undefined;

  class FakeAgent {
    async destroy() {
      if (activationStarted && mode === 'cleanup-fails') throw new Error('synthetic private cleanup detail');
      if (activationStarted && mode === 'interrupted') { cleanupEntered.resolve(); await cleanupRelease.promise; }
      if (activationStarted && mode === 'cleanup-delayed') { delayedEntered.resolve(); await delayedRelease.promise; }
    }
  }
  const fakeFetch = async (input: URL, init: { body?: string }) => {
    const operation = new URL(String(input)).pathname.split('/').at(-1)!;
    calls.push(operation);
    if (operation === 'status') {
      if (mode === 'status') return new Response('{', { status: 200 });
      return new Response(JSON.stringify({ protocolVersion: 'biomancy.host/v2', targetId: 'target',
        instanceId: 'boot', components: live ? { a: live } : {} }), { status: 200 });
    }
    const body = JSON.parse(String(init.body));
    if (operation === 'prepare') {
      if (mode === 'prepare') return new Response('{', { status: 200 });
      return new Response(JSON.stringify({ targetId: body.targetId, instanceId: body.instanceId,
        component: body.component, artifactId: body.artifactId, prepared: true }), { status: 200 });
    }
    if (operation !== 'activate') throw new Error('Unexpected synthetic operation');
    activationStarted = true;
    if (mode !== 'uncommitted') {
      live = { artifactId: body.artifactId, generation: body.expectedGeneration + 1,
        runtimeId: 'runtime-1', interfaceVersion: 'biomancy.component/v1' };
    }
    if (mode === 'no-body') return new Response(null, { status: 200 });
    if (mode === 'http-409') return new Response('{', { status: 409 });
    if (mode === 'wrong-target' || mode === 'wrong-operation' || mode === 'wrong-generation' || mode === 'incomplete') {
      const reply: Record<string, unknown> = { targetId: body.targetId, instanceId: body.instanceId,
        component: body.component, artifactId: body.artifactId, generation: body.expectedGeneration + 1,
        operationId: body.operationId };
      if (mode === 'wrong-target') reply.targetId = 'other';
      if (mode === 'wrong-operation') reply.operationId = 'other-operation';
      if (mode === 'wrong-generation') reply.generation = body.expectedGeneration + 2;
      if (mode === 'incomplete') delete reply.operationId;
      return new Response(JSON.stringify(reply), { status: 200 });
    }
    return new Response('{', { status: 200 });
  };
  try {
    mock.module('undici/index.js', () => ({ ...original, Agent: FakeAgent, fetch: fakeFetch }));
    expect(Object.is((await import('undici/index.js')).fetch, fakeFetch)).toBe(true);
    const adapterModule = '../src/direct-adapter.ts?synthetic-invalid-json-test';
    const { createDirectAdapter, HostTransportCleanupError, HostTransportUncertainError,
      HostTransportUnsettledEffectError } = await import(adapterModule);
    const build = join(root, 'a');
    await mkdir(build);
    const b64 = (s: string) => Buffer.from(s).toString('base64');
    const declarations = { 'index.d.ts': b64('export default function run(): Promise<string>;') };
    await writeFile(join(build, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component: 'a',
      entry: 'index.js', files: { 'index.js': b64('export default async () => "ok";') },
      declarations, interfaceDigest: declarationDigest('index.js', declarations) }));
    const buildHash = await Effect.runPromise(hashDirectory({ cwd: build, memo: { exclude: [], lockfile: false } })
      .pipe(Effect.provide(PlatformServices)));
    const createAdapter = () => createDirectAdapter({ endpoint: 'http://127.0.0.1:1', token: 'synthetic',
      projectDir: root, timeoutMs: 2_000, exclusiveTarget: true, beforeEffect: async () => {} });
    let adapter = createAdapter();
    const desired = { targetId: 'target', programRevision: 'one', components: { a: { directory: 'a', buildHash } } };
    const reset = (next: Mode) => {
      mode = next; live = undefined; activationStarted = false; calls.length = 0; controller = new AbortController();
      adapter = createAdapter();
    };

    reset('committed');
    const observed = await adapter.apply(desired, undefined, controller.signal) as { components: Record<string, Binding> };
    const observedLive = live as Binding | undefined;
    if (!observedLive) throw new Error('Synthetic activation did not create a binding');
    expect(observed.components.a.generation).toBe(1);
    expect(observed.components.a.artifactId).toBe(observedLive.artifactId);
    expect(calls).toEqual(['status', 'prepare', 'activate', 'status', 'status']);

    reset('uncommitted');
    await expect(adapter.apply(desired, undefined, controller.signal)).rejects.toThrow('Activation failed or its outcome is uncertain');
    expect(live).toBeUndefined();
    expect(calls).toEqual(['status', 'prepare', 'activate', 'status']);

    for (const current of ['wrong-target', 'wrong-operation', 'wrong-generation', 'incomplete'] as const) {
      reset(current);
      await expect(adapter.apply(desired, undefined, controller.signal)).rejects.toThrow(
        current === 'wrong-target' ? 'Target returned a mismatched operation receipt' : 'Target returned an invalid activation receipt');
      expect(calls).toEqual(['status', 'prepare', 'activate']);
    }

    for (const current of ['status', 'prepare'] as const) {
      reset(current);
      await expect(adapter.apply(desired, undefined, controller.signal)).rejects.toThrow('Target returned invalid JSON');
      expect(calls).toEqual(current === 'status' ? ['status'] : ['status', 'prepare']);
    }

    reset('no-body');
    const noBodyError = await adapter.apply(desired, undefined, controller.signal)
      .then(() => undefined, (failure: unknown) => failure);
    expect(noBodyError).toBeInstanceOf(HostTransportUnsettledEffectError);
    expect(String((noBodyError as { cause: unknown }).cause)).toContain('Target returned no response body');
    expect(calls).toEqual(['status', 'prepare', 'activate']);

    reset('http-409');
    await expect(adapter.apply(desired, undefined, controller.signal)).rejects.toThrow('Stale target binding');
    expect(calls).toEqual(['status', 'prepare', 'activate']);

    reset('cleanup-fails');
    const cleanupError = await adapter.apply(desired, undefined, controller.signal)
      .then(() => undefined, (failure: unknown) => failure);
    expect(cleanupError).toBeInstanceOf(HostTransportCleanupError);
    if (!(cleanupError instanceof HostTransportCleanupError)) throw new Error('Cleanup error was not retained');
    expect((cleanupError as { cause: unknown }).cause).toBeInstanceOf(HostTransportUncertainError);
    expect(String(cleanupError)).not.toContain('synthetic private cleanup detail');
    expect(calls).toEqual(['status', 'prepare', 'activate']);

    reset('cleanup-delayed');
    const delayed: Promise<unknown> = adapter.apply(desired, undefined, controller.signal)
      .then((value: unknown) => value, (failure: unknown) => failure);
    pending = delayed;
    await reached(delayedEntered.promise);
    expect(calls).toEqual(['status', 'prepare', 'activate']);
    let finished = false;
    void delayed.then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    delayedRelease.resolve();
    const delayedResult = await delayed as { components: Record<string, Binding> };
    expect(delayedResult.components.a.generation).toBe(1);
    expect(calls).toEqual(['status', 'prepare', 'activate', 'status', 'status']);

    reset('interrupted');
    const running: Promise<unknown> = adapter.apply(desired, undefined, controller.signal)
      .then(() => undefined, (failure: unknown) => failure);
    pending = running;
    await reached(cleanupEntered.promise);
    controller.abort();
    cleanupRelease.resolve();
    expect(await running).toBeInstanceOf(HostTransportUncertainError);
    expect(calls).toEqual(['status', 'prepare', 'activate']);
  } finally {
    controller.abort();
    cleanupRelease.resolve();
    delayedRelease.resolve();
    if (pending) await pending;
    mock.module('undici/index.js', () => original);
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);
