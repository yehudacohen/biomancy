// In-process fake transport and private files only; no actor, socket or host.
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { declarationDigest } from '../src/compiler.ts';
import { ProgramInterruptedError } from '../src/program.ts';
import * as direct from '../src/direct-adapter.ts';
import type { HostTransport } from '../src/direct-adapter.ts';

const { AdapterOperationBusyError, AdapterOperationFencedError, HostTransportCleanupError,
  HostTransportUnsettledEffectError, createTransportAdapter } = direct;

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function reached(promise: Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Synthetic gate was not reached')), 2_000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
const rejection = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error);

async function fixture(run: (h: {
  adapter: ReturnType<typeof createTransportAdapter>;
  desired: { targetId: string; programRevision: string; components: { a: { directory: string; buildHash: string } } };
  calls: string[];
  onStatus: (hook?: () => Promise<void>) => void;
  onActivate: (hook?: (body: Record<string, unknown>) => Promise<unknown>) => void;
}) => Promise<void>) {
  const selectedRoot = process.env.BIOMANCY_ADAPTER_FENCE_FIXTURE_ROOT;
  if (selectedRoot !== undefined && (!selectedRoot || !isAbsolute(selectedRoot))) throw new Error('Fixture root must be absolute');
  const root = await mkdtemp(join(selectedRoot ?? tmpdir(), 'biomancy-adapter-fence-'));
  try {
    const output = join(root, 'out');
    await mkdir(output);
    const b64 = (value: string) => Buffer.from(value).toString('base64');
    const declarations = { 'index.d.ts': b64('export default function run(): Promise<string>;') };
    await writeFile(join(output, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component: 'a',
      entry: 'index.js', files: { 'index.js': b64('export default async () => "ok";') }, declarations,
      interfaceDigest: declarationDigest('index.js', declarations) }));
    const buildHash = await Effect.runPromise(hashDirectory({ cwd: output, memo: { exclude: [], lockfile: false } })
      .pipe(Effect.provide(PlatformServices)));
    const desired = { targetId: 'target', programRevision: 'one', components: { a: { directory: 'out', buildHash } } };
    const calls: string[] = [];
    let active: Record<string, unknown> = {};
    let statusHook: (() => Promise<void>) | undefined;
    let activateHook: ((body: Record<string, unknown>) => Promise<unknown>) | undefined;
    const transport: HostTransport = {
      async request(request) {
        calls.push(request.operation);
        if (request.operation === 'status') {
          await statusHook?.();
          return { protocolVersion: 'biomancy.host/v2', targetId: 'target', instanceId: 'instance',
            components: structuredClone(active) };
        }
        const body = request.body;
        if (request.operation === 'prepare') return { targetId: body.targetId, instanceId: body.instanceId,
          component: body.component, artifactId: body.artifactId, prepared: true };
        if (activateHook) return await activateHook(body);
        const generation = (body.expectedGeneration as number) + 1;
        active = { a: { artifactId: body.artifactId, generation, runtimeId: `runtime-${generation}`,
          interfaceVersion: 'biomancy.component/v1' } };
        return { targetId: body.targetId, instanceId: body.instanceId, component: body.component,
          artifactId: body.artifactId, operationId: body.operationId, generation };
      },
    };
    const adapter = createTransportAdapter({ projectDir: root, transport, exclusiveWriter: true, beforeEffect: async () => {} });
    await run({ adapter, desired, calls, onStatus: (hook) => { statusHook = hook; },
      onActivate: (hook) => { activateHook = hook; } });
  } finally { if (selectedRoot === undefined) await rm(root, { recursive: true, force: true }); }
}

test('an unsettled activation excludes overlapping calls and permanently fences this adapter', async () => {
  await fixture(async ({ adapter, desired, calls, onActivate }) => {
    const entered = latch(), release = latch(), lateRelease = latch(), lateDone = latch();
    let lateEffect = false;
    const original = new HostTransportUnsettledEffectError(new Error('synthetic late effect'));
    onActivate(async () => {
      entered.resolve();
      await release.promise;
      void lateRelease.promise.then(() => { lateEffect = true; lateDone.resolve(); });
      throw original;
    });
    const first = rejection(adapter.apply(desired));
    try {
      await reached(entered.promise);
      const overlapping = await rejection(adapter.apply({ ...desired, targetId: 'other' }));
      expect(calls).toEqual(['status', 'prepare', 'activate']);
      expect(overlapping).toBeInstanceOf(AdapterOperationBusyError);
      expect(await rejection(adapter.isCurrent(desired))).toBeInstanceOf(AdapterOperationBusyError);
      expect(calls).toEqual(['status', 'prepare', 'activate']);
      release.resolve();
      expect(await first).toBe(original);
      expect(await rejection(adapter.apply(desired))).toBeInstanceOf(AdapterOperationFencedError);
      expect(await rejection(adapter.isCurrent(desired))).toBeInstanceOf(AdapterOperationFencedError);
      expect(calls).toEqual(['status', 'prepare', 'activate']);
      lateRelease.resolve();
      await reached(lateDone.promise);
      expect(lateEffect).toBe(true);
      expect(await rejection(adapter.apply(desired))).toBeInstanceOf(AdapterOperationFencedError);
    } finally { release.resolve(); lateRelease.resolve(); await first; }
  });
}, 10_000);

test('a pending status read excludes updates but a successful read releases the slot', async () => {
  await fixture(async ({ adapter, desired, calls, onStatus }) => {
    const observed = await adapter.apply(desired);
    const entered = latch(), release = latch();
    onStatus(async () => { entered.resolve(); await release.promise; });
    calls.length = 0;
    const pending = adapter.isCurrent(desired, observed);
    try {
      await reached(entered.promise);
      expect(await rejection(adapter.apply(desired, observed))).toBeInstanceOf(AdapterOperationBusyError);
      expect(calls).toEqual(['status']);
      release.resolve();
      expect(await pending).toBe(true);
      onStatus();
      expect(await adapter.isCurrent(desired, observed)).toBe(true);
      expect(calls).toEqual(['status', 'status']);
    } finally { release.resolve(); await pending; }
  });
}, 10_000);

test('an interrupted apply remains busy until its ignored transport settles, then fences', async () => {
  await fixture(async ({ adapter, desired, calls, onActivate }) => {
    const entered = latch(), release = latch();
    const controller = new AbortController();
    onActivate(async (body) => {
      entered.resolve();
      await release.promise; // Deliberately ignores cancellation.
      return { targetId: body.targetId, instanceId: body.instanceId, component: body.component,
        artifactId: body.artifactId, operationId: body.operationId, generation: 1 };
    });
    const pending = rejection(adapter.apply(desired, undefined, controller.signal));
    try {
      await reached(entered.promise);
      controller.abort();
      expect(await rejection(adapter.apply(desired))).toBeInstanceOf(AdapterOperationBusyError);
      expect(calls).toEqual(['status', 'prepare', 'activate']);
      release.resolve();
      expect(await pending).toBeInstanceOf(ProgramInterruptedError);
      expect(await rejection(adapter.apply(desired))).toBeInstanceOf(AdapterOperationFencedError);
      expect(calls).toEqual(['status', 'prepare', 'activate']);
    } finally { release.resolve(); await pending; }
  });
}, 10_000);

test('a pre-aborted call does not occupy or fence the adapter, while failed cleanup does', async () => {
  await fixture(async ({ adapter, desired, calls, onStatus }) => {
    const controller = new AbortController();
    controller.abort();
    expect(await rejection(adapter.apply(desired, undefined, controller.signal))).toBeInstanceOf(ProgramInterruptedError);
    expect(calls).toEqual([]);
    const observed = await adapter.apply(desired);
    calls.length = 0;
    const cleanup = new HostTransportCleanupError(new Error('synthetic cause'));
    onStatus(async () => { throw cleanup; });
    expect(await rejection(adapter.isCurrent(desired, observed))).toBe(cleanup);
    expect(await rejection(adapter.apply(desired, observed))).toBeInstanceOf(AdapterOperationFencedError);
    expect(calls).toEqual(['status']);
  });
}, 10_000);
