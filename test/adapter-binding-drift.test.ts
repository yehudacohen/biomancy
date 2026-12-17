import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Output from 'alchemy/Output';
import { inMemoryState } from 'alchemy/State';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { declarationDigest } from '../src/compiler.ts';
import { createTransportAdapter, HostTransportHttpError, HostTransportUncertainError, type HostTransport } from '../src/direct-adapter.ts';
import type { ProgramObservation, ProgramProps } from '../src/program.ts';

type Binding = { artifactId: string; generation: number; runtimeId: string; interfaceVersion: string };

async function fixture(run: (h: Awaited<ReturnType<typeof makeHarness>>) => Promise<void>) {
  const h = await makeHarness();
  try { await run(h); } finally { await rm(h.root, { recursive: true, force: true }); }
}

async function makeHarness() {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-binding-drift-'));
  const active = new Map<string, Binding>();
  const calls: string[] = [];
  let instance = 'boot-1';
  let afterStatus: (() => void) | undefined;
  let afterActivation: (() => void) | undefined;
  let foreignConflict = false;
  let uncertainGenerationExtra: number | undefined;
  let guardCount = 0;
  let guardHook: { at: number; run: () => void } | undefined;
  const transport: HostTransport = {
    async request(request) {
      calls.push(request.operation);
      if (request.operation === 'status') {
        const snapshot = structuredClone(Object.fromEntries(active));
        const hook = afterStatus; afterStatus = undefined; hook?.();
        return { protocolVersion: 'biomancy.host/v2', targetId: 'target', instanceId: instance, components: snapshot };
      }
      const body = request.body as Record<string, any>;
      if (body.instanceId !== instance) throw new HostTransportHttpError(409);
      if (request.operation === 'prepare') return { targetId: body.targetId, instanceId: body.instanceId,
        component: body.component, artifactId: body.artifactId, prepared: true };
      const previous = active.get(body.component);
      if (body.expectedArtifactId !== (previous?.artifactId ?? null) ||
          body.expectedGeneration !== (previous?.generation ?? 0)) throw new HostTransportHttpError(409);
      const generation = (previous?.generation ?? 0) + 1 + (uncertainGenerationExtra ?? 0);
      active.set(body.component, { artifactId: body.artifactId, generation,
        runtimeId: `${body.component}-runtime-${generation}`, interfaceVersion: 'biomancy.component/v1' });
      const hook = afterActivation; afterActivation = undefined; hook?.();
      if (foreignConflict) throw new HostTransportHttpError(409);
      if (uncertainGenerationExtra !== undefined) throw new HostTransportUncertainError();
      return { targetId: body.targetId, instanceId: body.instanceId, component: body.component,
        artifactId: body.artifactId, generation, operationId: body.operationId };
    },
  };
  const adapter = createTransportAdapter({ projectDir: root, transport, exclusiveWriter: true,
    exclusiveTarget: true, beforeEffect: async () => {
      guardCount++;
      if (guardHook?.at === guardCount) { const hook = guardHook; guardHook = undefined; hook.run(); }
    } });
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  async function build(component: string, revision: string, declaration = 'export default function run(): Promise<number>;') {
    const name = `${component}-${revision}`;
    const directory = join(root, name);
    await mkdir(directory);
    const declarations = { 'index.d.ts': b64(declaration) };
    await writeFile(join(directory, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component,
      entry: 'index.js', files: { 'index.js': b64(`export default async () => ${JSON.stringify(revision)};`) },
      declarations, interfaceDigest: declarationDigest('index.js', declarations) }));
    const buildHash = await Effect.runPromise(hashDirectory({ cwd: directory, memo: { exclude: [], lockfile: false } })
      .pipe(Effect.provide(PlatformServices)));
    return { directory: name, buildHash };
  }
  const program = (components: Record<string, Awaited<ReturnType<typeof build>>>) =>
    ({ targetId: 'target', programRevision: 'program', components });
  return { root, active, calls, adapter, build, program,
    setInstance(value: string) { instance = value; },
    afterStatus(value: () => void) { afterStatus = value; },
    afterActivation(value: () => void) { afterActivation = value; },
    conflictWithForeignDesired() { foreignConflict = true; },
    uncertainWithExtraGenerations(value: number) { uncertainGenerationExtra = value; },
    onGuard(at: number, run: () => void) { guardCount = 0; guardHook = { at, run }; },
  };
}

const recorded = (observation: ProgramObservation, name: string) =>
  (observation.components as Record<string, Binding>)[name];

test('same-boot drift, including ABA and mutable prior input, cannot authorize an update', async () => {
  await fixture(async (h) => {
    const a1 = await h.build('a', 'one');
    const a2 = await h.build('a', 'two');
    const before = await h.adapter.apply(h.program({ a: a1 }));
    const old = structuredClone(h.active.get('a')!);
    const foreign = { ...old, artifactId: `sha256:${'f'.repeat(64)}`, generation: old.generation + 1, runtimeId: 'foreign' };
    for (const altered of [foreign, { ...old, generation: old.generation + 2, runtimeId: 'aba' },
      { ...old, runtimeId: 'other-runtime' }, undefined]) {
      if (altered) h.active.set('a', altered); else h.active.delete('a');
      h.calls.length = 0;
      await expect(h.adapter.apply(h.program({ a: a2 }), before)).rejects.toThrow('Target binding differs from recorded ownership');
      expect(h.calls).toEqual(['status']);
    }
    h.active.set('a', foreign);
    const mutable = structuredClone(before);
    h.afterStatus(() => Object.assign(recorded(mutable, 'a'), foreign));
    h.calls.length = 0;
    await expect(h.adapter.apply(h.program({ a: a2 }), mutable)).rejects.toThrow('Prior observation changed during reconciliation');
    expect(h.calls).toEqual(['status']);

    const aba = { ...old, generation: old.generation + 2, runtimeId: 'aba' };
    h.active.set('a', aba);
    h.calls.length = 0;
    await expect(h.adapter.apply(h.program({ a: a1 }), before)).rejects.toThrow('Target binding differs from recorded ownership');
    expect(h.calls).toEqual(['status']);
    const mutableCurrent = structuredClone(before);
    h.afterStatus(() => Object.assign(recorded(mutableCurrent, 'a'), aba));
    h.calls.length = 0;
    await expect(h.adapter.isCurrent(h.program({ a: a1 }), mutableCurrent)).rejects.toThrow('Prior observation changed during reconciliation');
    expect(h.calls).toEqual(['status']);

    h.active.set('a', old);
    const movingTarget = h.program({ a: a2 });
    h.calls.length = 0;
    const targetChange = h.adapter.apply(movingTarget, before);
    movingTarget.targetId = 'other';
    await expect(targetChange).rejects.toThrow('Desired program changed during reconciliation');
    expect(h.calls).toEqual([]);
    h.calls.length = 0;
    const updated = await h.adapter.apply(h.program({ a: a2 }), before);
    expect(recorded(updated, 'a').generation).toBe(old.generation + 1);
    expect(h.calls).toEqual(['status', 'prepare', 'activate', 'status']);
  });
}, 10000);

test('a different boot is restorable only when the whole target is empty', async () => {
  await fixture(async (h) => {
    const a1 = await h.build('a', 'one');
    const b1 = await h.build('b', 'one');
    const program = h.program({ a: a1, b: b1 });
    const before = await h.adapter.apply(program);
    const old = structuredClone(h.active.get('a')!);
    h.setInstance('boot-2');
    h.active.clear();
    for (const name of ['a', 'unrelated']) {
      h.active.set(name, old);
      h.calls.length = 0;
      await expect(h.adapter.apply(program, before)).rejects.toThrow('A new host instance must be empty');
      expect(h.calls).toEqual(['status']);
      h.active.clear();
    }
    const incompatible = await h.build('a', 'incompatible', 'export default function run(): Promise<string>;');
    h.calls.length = 0;
    await expect(h.adapter.apply(h.program({ a: incompatible, b: b1 }), before))
      .rejects.toThrow('Component interface change requires a compatibility plan');
    expect(h.calls).toEqual(['status']);
    expect(h.active.size).toBe(0);

    // A foreign binding arriving after the empty status must lose the CAS.
    h.afterStatus(() => h.active.set('a', { ...old, runtimeId: 'foreign-after-status' }));
    h.calls.length = 0;
    await expect(h.adapter.apply(program, before)).rejects.toThrow('Stale target binding');
    expect(h.calls).toEqual(['status', 'prepare', 'prepare', 'activate']);
    expect(h.active.get('a')?.runtimeId).toBe('foreign-after-status');
    h.active.clear();
    h.calls.length = 0;
    const restored = await h.adapter.apply(program, before);
    expect(restored.instanceId).toBe('boot-2');
    expect(h.calls).toEqual(['status', 'prepare', 'prepare', 'activate', 'activate', 'status']);
    expect(await h.adapter.isCurrent(program, restored)).toBe(true);
  });
}, 10000);

test('a competing 409 cannot be adopted, and unchanged siblings must remain unchanged', async () => {
  await fixture(async (h) => {
    const a1 = await h.build('a', 'one');
    const a2 = await h.build('a', 'two');
    const b1 = await h.build('b', 'one');
    const before = await h.adapter.apply(h.program({ a: a1, b: b1 }));
    h.afterActivation(() => {
      const b = h.active.get('b')!;
      h.active.set('b', { ...b, generation: b.generation + 1, runtimeId: 'changed-sibling' });
    });
    h.calls.length = 0;
    await expect(h.adapter.apply(h.program({ a: a2, b: b1 }), before)).rejects.toThrow('Target binding changed during reconciliation');
    expect(h.calls).toEqual(['status', 'prepare', 'activate', 'status']);
  });
  await fixture(async (h) => {
    const a1 = await h.build('a', 'one');
    const a2 = await h.build('a', 'two');
    const before = await h.adapter.apply(h.program({ a: a1 }));
    h.conflictWithForeignDesired();
    h.calls.length = 0;
    await expect(h.adapter.apply(h.program({ a: a2 }), before)).rejects.toThrow('Stale target binding');
    expect(h.calls).toEqual(['status', 'prepare', 'activate']);
  });
  await fixture(async (h) => {
    const a1 = await h.build('a', 'one');
    const a2 = await h.build('a', 'two');
    const before = await h.adapter.apply(h.program({ a: a1 }));
    h.afterActivation(() => {
      const a = h.active.get('a')!;
      h.active.set('a', { ...a, generation: a.generation + 1, runtimeId: 'foreign-after-activation' });
    });
    h.calls.length = 0;
    await expect(h.adapter.apply(h.program({ a: a2 }), before)).rejects.toThrow('Target binding changed during reconciliation');
    expect(h.calls).toEqual(['status', 'prepare', 'activate', 'status']);
  });
}, 10000);

test('desired and prior inputs are fenced before effects and after the final currentness guard', async () => {
  await fixture(async (h) => {
    const a1 = await h.build('a', 'one');
    const a2 = await h.build('a', 'two');
    const first = h.program({ a: a1 });
    const before = await h.adapter.apply(first);

    const immediate = h.program({ a: a2 });
    h.calls.length = 0;
    const pending = h.adapter.apply(immediate, before);
    immediate.components.a = a1;
    await expect(pending).rejects.toThrow('Desired program changed during reconciliation');
    expect(h.calls).toEqual([]);

    const duringStatus = h.program({ a: a2 });
    h.afterStatus(() => { duringStatus.components.a = a1; });
    h.calls.length = 0;
    await expect(h.adapter.apply(duringStatus, before)).rejects.toThrow('Desired program changed during reconciliation');
    expect(h.calls).toEqual(['status']);

    const duringGuard = h.program({ a: a2 });
    h.onGuard(1, () => { duringGuard.components.a = a1; });
    h.calls.length = 0;
    await expect(h.adapter.apply(duringGuard, before)).rejects.toThrow('Desired program changed during reconciliation');
    expect(h.calls).toEqual(['status']);
    expect(h.active.get('a')?.generation).toBe(1);

    const beforeActivation = h.program({ a: a2 });
    h.onGuard(2, () => { beforeActivation.programRevision = 'new-revision'; });
    h.calls.length = 0;
    await expect(h.adapter.apply(beforeActivation, before)).rejects.toThrow('Desired program changed during reconciliation');
    expect(h.calls).toEqual(['status', 'prepare']);
    expect(h.active.get('a')?.generation).toBe(1);

    const mutablePrior = structuredClone(before);
    h.onGuard(1, () => { recorded(mutablePrior, 'a').runtimeId = 'prior-mutated-before-prepare'; });
    h.calls.length = 0;
    await expect(h.adapter.apply(h.program({ a: a2 }), mutablePrior)).rejects.toThrow('Prior observation changed during reconciliation');
    expect(h.calls).toEqual(['status']);

    const check = h.program({ a: a1 });
    h.afterStatus(() => { check.components.a = a2; });
    h.calls.length = 0;
    await expect(h.adapter.isCurrent(check, before)).rejects.toThrow('Desired program changed during reconciliation');
    expect(h.calls).toEqual(['status']);

    const noOp = h.program({ a: a1 });
    h.onGuard(1, () => { noOp.programRevision = 'new-revision'; });
    h.calls.length = 0;
    await expect(h.adapter.isCurrent(noOp, before)).rejects.toThrow('Desired program changed during reconciliation');
    expect(h.calls).toEqual(['status']);

    const applied = h.program({ a: a2 });
    h.onGuard(3, () => { applied.programRevision = 'new-revision'; });
    h.calls.length = 0;
    await expect(h.adapter.apply(applied, before)).rejects.toThrow('Desired program changed during reconciliation');
    expect(h.calls).toEqual(['status', 'prepare', 'activate', 'status']);
    expect(h.active.get('a')?.generation).toBe(2);
  });
  await fixture(async (h) => {
    const a1 = await h.build('a', 'one');
    const a2 = await h.build('a', 'two');
    const before = await h.adapter.apply(h.program({ a: a1 }));
    h.onGuard(3, () => { recorded(before, 'a').runtimeId = 'mutated-prior'; });
    h.calls.length = 0;
    await expect(h.adapter.apply(h.program({ a: a2 }), before)).rejects.toThrow('Prior observation changed during reconciliation');
    expect(h.calls).toEqual(['status', 'prepare', 'activate', 'status']);
    expect(h.active.get('a')?.generation).toBe(2);
  });
}, 10000);

test('an uncertain delivery with a later matching generation does not prove our activation', async () => {
  await fixture(async (h) => {
    const a1 = await h.build('a', 'one');
    const a2 = await h.build('a', 'two');
    const before = await h.adapter.apply(h.program({ a: a1 }));
    h.uncertainWithExtraGenerations(1);
    h.calls.length = 0;
    await expect(h.adapter.apply(h.program({ a: a2 }), before)).rejects.toThrow('Activation failed or its outcome is uncertain');
    expect(h.calls).toEqual(['status', 'prepare', 'activate', 'status']);
    expect(h.active.get('a')?.generation).toBe(3);
  });
}, 10000);

test('Alchemy resolves ordinary program input expressions into accepted data records', async () => {
  await fixture(async (h) => {
    const a = await h.build('a', 'one');
    // Synthetic literal Outputs exercise the pinned evaluator's record shape;
    // they do not claim that a real Alchemy Build or watch has run.
    const expression = { targetId: 'target', programRevision: 'program', components: {
      a: { directory: Output.literal(a.directory), buildHash: Output.literal(a.buildHash) },
    } } as unknown as ProgramProps;
    const resolved = await Effect.runPromise(Output.evaluate(expression, {}).pipe(Effect.provide(inMemoryState())));
    expect(Object.getPrototypeOf(resolved)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(resolved.components.a)).toBe(Object.prototype);
    expect(resolved.components.a).toEqual(a);
    const observed = await h.adapter.apply(resolved);
    expect(recorded(observed, 'a').generation).toBe(1);
  });
}, 10000);
