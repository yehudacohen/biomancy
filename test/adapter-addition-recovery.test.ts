import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { declarationDigest } from '../src/compiler.ts';
import { createDirectAdapter, createTransportAdapter, type HostTransport } from '../src/direct-adapter.ts';

test('synthetic transport recovers exactly one caller-attested matching addition without effects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-addition-recovery-'));
  const b64 = (value: string) => Buffer.from(value).toString('base64');
  const declarations = { 'index.d.ts': b64('export default function run(): Promise<number>;') };
  async function build(name: string) {
    const directory = join(root, name);
    await mkdir(directory);
    await writeFile(join(directory, 'manifest.json'), JSON.stringify({
      schema: 'biomancy.build/v1', component: name, entry: 'index.js',
      files: { 'index.js': b64('export default async () => 1;') },
      declarations, interfaceDigest: declarationDigest('index.js', declarations),
    }));
    const buildHash = await Effect.runPromise(hashDirectory({
      cwd: directory, memo: { exclude: [], lockfile: false },
    }).pipe(Effect.provide(PlatformServices)));
    return { directory: name, buildHash };
  }

  type Binding = { artifactId: string; generation: number; runtimeId: string; activationCount: number; interfaceVersion: 'biomancy.component/v1' };
  const active = new Map<string, Binding>();
  const calls: string[] = [];
  let instanceId = 'synthetic-instance';
  let afterNextStatus: (() => void) | undefined;
  let sourceStale = false;
  let duringGuard: (() => void) | undefined;
  const beforeEffect = async () => {
    const hook = duringGuard; duringGuard = undefined; hook?.();
    if (sourceStale) throw new Error('Captured inputs changed');
  };
  const transport: HostTransport = {
    async request(request) {
      calls.push(request.operation);
      if (request.operation === 'status') {
        const components = structuredClone(Object.fromEntries(active));
        const hook = afterNextStatus;
        afterNextStatus = undefined;
        hook?.();
        return { protocolVersion: 'biomancy.host/v2', targetId: 'target', instanceId, components };
      }
      const body = request.body;
      if (typeof body.component !== 'string' || typeof body.artifactId !== 'string') throw new Error('Invalid synthetic request');
      if (request.operation === 'prepare') {
        return { targetId: body.targetId, instanceId: body.instanceId, component: body.component,
          artifactId: body.artifactId, prepared: true };
      }
      const prior = active.get(body.component);
      if (body.expectedArtifactId !== (prior?.artifactId ?? null) ||
          body.expectedGeneration !== (prior?.generation ?? 0)) throw new Error('Unexpected synthetic CAS');
      const generation = (prior?.generation ?? 0) + 1;
      active.set(body.component, { artifactId: body.artifactId, generation,
        activationCount: (prior?.activationCount ?? 0) + 1,
        runtimeId: 'synthetic-' + body.component + '-' + generation, interfaceVersion: 'biomancy.component/v1' });
      return { targetId: body.targetId, instanceId: body.instanceId, component: body.component,
        artifactId: body.artifactId, generation, operationId: body.operationId };
    },
  };
  const baseOptions = { projectDir: root, transport, exclusiveWriter: true as const,
    exclusiveTarget: true, beforeEffect };

  try {
    const catalog = await build('catalog');
    const added = await build('added');
    const extra = await build('extra');
    const initial = { targetId: 'target', programRevision: 'one', components: { catalog } };
    const desired = { ...initial, programRevision: 'two', components: { catalog, added } };
    const normal = createTransportAdapter(baseOptions);
    const previous = await normal.apply(initial);
    const oldSibling = structuredClone((previous.components as Record<string, Binding>).catalog);
    const liveSibling = structuredClone(active.get('catalog')!);

    // Simulate a successful activation whose resulting observation was not persisted.
    await normal.apply(desired, previous);
    const liveAdded = structuredClone(active.get('added')!);
    calls.length = 0;
    await expect(normal.apply(desired, previous)).rejects.toThrow('no verified prior ownership');
    expect(calls).toEqual(['status']);
    expect(await normal.isCurrent(desired, previous)).toBe(false);

    const attestation = { targetId: 'target', instanceId, component: 'added', ...liveAdded };
    expect(() => createTransportAdapter({ ...baseOptions, exclusiveTarget: false,
      recoverMatchingAddition: attestation })).toThrow('exclusive target authority');
    expect(() => createDirectAdapter({ endpoint: 'http://127.0.0.1', token: 'synthetic',
      projectDir: root, exclusiveTarget: true, recoverMatchingAddition: attestation })).toThrow('currentness check');
    expect(() => createTransportAdapter({ ...baseOptions, recoverMatchingAddition: {
      ...attestation, generation: 0,
    } })).toThrow('Invalid matching-addition attestation');

    for (const mismatch of [
      { targetId: 'other-target' }, { instanceId: 'other-instance' }, { component: 'other' },
      { artifactId: 'sha256:' + 'b'.repeat(64) }, { generation: liveAdded.generation + 1 },
      { runtimeId: 'other-runtime' },
    ]) {
      const wrong = createTransportAdapter({ ...baseOptions, recoverMatchingAddition: { ...attestation, ...mismatch } });
      calls.length = 0;
      await expect(wrong.apply(desired, previous)).rejects.toThrow('no verified prior ownership');
      expect(calls).toEqual(['status']);
    }

    const supplied = { ...attestation };
    const recovery = createTransportAdapter({ ...baseOptions, recoverMatchingAddition: supplied });
    // The adapter captures the attestation, not a subsequently mutable reference.
    supplied.artifactId = 'sha256:' + 'f'.repeat(64);
    calls.length = 0;
    const recovered = await recovery.apply(desired, previous);
    expect(calls).toEqual(['status', 'status']);
    expect((recovered.components as Record<string, Binding>).catalog).toEqual(oldSibling);
    expect((recovered.components as Record<string, Binding>).added).toMatchObject(liveAdded);
    expect(await recovery.isCurrent(desired, recovered)).toBe(true);

    async function refuse(props: typeof desired | typeof extended, message: string) {
      calls.length = 0;
      await expect(recovery.apply(props, previous)).rejects.toThrow(message);
      expect(calls.every((operation) => operation === 'status')).toBe(true);
    }
    const extended = { ...desired, components: { catalog, added, extra } };
    active.delete('added');
    await refuse(desired, 'fully converged target');
    active.set('added', liveAdded);
    await refuse(extended, 'fully converged target');

    active.set('unowned', { ...liveAdded, runtimeId: 'synthetic-unowned' });
    calls.length = 0;
    expect(await recovery.isCurrent(desired, recovered)).toBe(false);
    expect(calls).toEqual(['status']);
    // The opt-in fence must not change default adapter semantics.
    calls.length = 0;
    expect(await normal.isCurrent(desired, recovered)).toBe(true);
    expect(calls).toEqual(['status']);
    await refuse(desired, 'fully converged target');
    active.delete('unowned');
    calls.length = 0;
    expect(await recovery.isCurrent(desired, recovered)).toBe(true);
    expect(calls).toEqual(['status']);

    active.set('catalog', { ...liveSibling, generation: liveSibling.generation + 1 });
    await refuse(desired, 'unchanged owned siblings');
    active.set('catalog', liveSibling);

    const unexpectedBinding = { ...liveAdded, Type: 'synthetic', FQN: 'synthetic' };
    active.set('added', unexpectedBinding);
    await refuse(desired, 'Invalid recovery input');
    active.set('added', liveAdded);

    active.set('added', { ...liveAdded, artifactId: 'sha256:' + 'a'.repeat(64) });
    await refuse(desired, 'no verified prior ownership');
    active.set('added', liveAdded);

    instanceId = 'other-synthetic-instance';
    await refuse(desired, 'no verified prior ownership');
    instanceId = attestation.instanceId;

    calls.length = 0;
    afterNextStatus = () => active.set('added', { ...liveAdded, generation: liveAdded.generation + 1 });
    await expect(recovery.apply(desired, previous)).rejects.toThrow('binding changed during matching-addition recovery');
    expect(calls).toEqual(['status', 'status']);
    active.set('added', liveAdded);

    calls.length = 0;
    afterNextStatus = () => { sourceStale = true; };
    await expect(recovery.apply(desired, previous)).rejects.toThrow('Captured inputs changed');
    expect(calls).toEqual(['status', 'status']);
    sourceStale = false;

    // The persisted sibling is A; the live sibling is a different generation.
    // Mutating the caller-owned prior during status must not turn A into B.
    const mutablePrior = structuredClone(previous);
    const changedSibling = { ...liveSibling, generation: liveSibling.generation + 2, runtimeId: 'synthetic-aba' };
    active.set('catalog', changedSibling);
    afterNextStatus = () => {
      (mutablePrior.components as Record<string, Binding>).catalog = { ...oldSibling, ...changedSibling };
    };
    calls.length = 0;
    await expect(recovery.apply(desired, mutablePrior)).rejects.toThrow('unchanged owned siblings');
    expect(calls).toEqual(['status']);
    active.set('catalog', liveSibling);

    const changedAfterCall = structuredClone(previous);
    calls.length = 0;
    const pendingPrior = recovery.apply(desired, changedAfterCall);
    const priorBindings = changedAfterCall.components as Record<string, Binding>;
    priorBindings.catalog = { ...priorBindings.catalog, runtimeId: 'mutated-after-call' };
    await expect(pendingPrior).rejects.toThrow('Recovery inputs changed during reconciliation');
    expect(calls.every((operation) => operation === 'status')).toBe(true);

    const changedDesired = structuredClone(desired);
    calls.length = 0;
    const pendingDesired = recovery.apply(changedDesired, previous);
    changedDesired.components.catalog.buildHash = 'f'.repeat(64);
    await expect(pendingDesired).rejects.toThrow('Recovery inputs changed during reconciliation');
    expect(calls.every((operation) => operation === 'status')).toBe(true);

    const changedDuringGuard = structuredClone(desired);
    calls.length = 0;
    duringGuard = () => { changedDuringGuard.programRevision = 'mutated-during-guard'; };
    await expect(recovery.apply(changedDuringGuard, previous)).rejects.toThrow('Recovery inputs changed during reconciliation');
    expect(calls).toEqual(['status', 'status']);

    const currentPrior = structuredClone(recovered);
    calls.length = 0;
    const pendingCurrent = recovery.isCurrent(desired, currentPrior);
    const currentBindings = currentPrior.components as Record<string, Binding>;
    currentBindings.catalog = { ...currentBindings.catalog, runtimeId: 'changed-during-is-current' };
    await expect(pendingCurrent).rejects.toThrow('Recovery inputs changed during reconciliation');
    expect(calls).toEqual(['status']);

    calls.length = 0;
    await expect(recovery.isCurrent(desired, undefined)).rejects.toThrow('Invalid recovery input');
    expect(calls).toEqual([]);

    const withToJSON = structuredClone(desired);
    Object.defineProperty(withToJSON.components.catalog, 'toJSON', {
      value: () => ({ directory: 'other', buildHash: 'a'.repeat(64) }), enumerable: true,
    });
    calls.length = 0;
    await expect(recovery.apply(withToJSON, previous)).rejects.toThrow('Invalid recovery input');
    expect(calls).toEqual([]);

    const resourceShaped = { ...desired, components: { ...desired.components, Type: catalog, FQN: added } };
    calls.length = 0;
    await expect(recovery.apply(resourceShaped, previous)).rejects.toThrow('Invalid recovery input');
    expect(calls).toEqual([]);

    const inheritedResource = structuredClone(desired);
    Object.setPrototypeOf(inheritedResource.components.catalog, { Type: 'synthetic', FQN: 'synthetic' });
    calls.length = 0;
    await expect(recovery.apply(inheritedResource, previous)).rejects.toThrow('Invalid recovery input');
    expect(calls).toEqual([]);

    const hiddenBuild = structuredClone(desired);
    Object.defineProperty(hiddenBuild.components.catalog, 'buildHash', {
      value: hiddenBuild.components.catalog.buildHash, enumerable: false, configurable: true,
    });
    calls.length = 0;
    await expect(recovery.apply(hiddenBuild, previous)).rejects.toThrow('Invalid recovery input');
    expect(calls).toEqual([]);

    const hiddenRoot = structuredClone(desired);
    Object.defineProperty(hiddenRoot, 'targetId', { value: hiddenRoot.targetId, enumerable: false, configurable: true });
    calls.length = 0;
    await expect(recovery.apply(hiddenRoot, previous)).rejects.toThrow('Invalid recovery input');
    expect(calls).toEqual([]);

    const malformedPrior = { ...previous, components: { catalog: { interfaceDigest: 'bad' } } };
    calls.length = 0;
    await expect(recovery.apply(desired, malformedPrior)).rejects.toThrow('Invalid recovery input');
    expect(calls).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 10000);
