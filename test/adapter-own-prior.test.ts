import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { declarationDigest } from '../src/compiler.ts';
import { createTransportAdapter, type HostTransport } from '../src/direct-adapter.ts';

test('adding a prototype-named component uses only owned prior bindings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-adapter-own-'));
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

  type Binding = { artifactId: string; generation: number; runtimeId: string; interfaceVersion: string };
  const active = new Map<string, Binding>();
  const calls: string[] = [];
  let instanceId = 'instance';
  const transport: HostTransport = {
    async request(request) {
      if (request.operation === 'status') {
        calls.push('status');
        return { protocolVersion: 'biomancy.host/v2', targetId: 'target', instanceId,
          components: Object.fromEntries(active) };
      }
      const body = request.body;
      if (typeof body.component !== 'string' || typeof body.artifactId !== 'string') throw new Error('Invalid fixture request');
      calls.push(`${request.operation}:${body.component}`);
      if (request.operation === 'prepare') {
        return { targetId: body.targetId, instanceId: body.instanceId, component: body.component,
          artifactId: body.artifactId, prepared: true };
      }
      const prior = active.get(body.component);
      if (body.expectedArtifactId !== (prior?.artifactId ?? null) ||
          body.expectedGeneration !== (prior?.generation ?? 0)) throw new Error('Unexpected fixture CAS');
      const generation = (prior?.generation ?? 0) + 1;
      active.set(body.component, { artifactId: body.artifactId, generation,
        runtimeId: `runtime-${body.component}-${generation}`, interfaceVersion: 'biomancy.component/v1' });
      return { targetId: body.targetId, instanceId: body.instanceId, component: body.component,
        artifactId: body.artifactId, generation, operationId: body.operationId };
    },
  };

  try {
    const catalog = await build('catalog');
    const constructor = await build('constructor');
    const adapter = createTransportAdapter({ projectDir: root, transport, exclusiveWriter: true,
      exclusiveTarget: true, beforeEffect: async () => {} });
    const first = { targetId: 'target', programRevision: 'one', components: { catalog } };
    const observed = await adapter.apply(first);
    const firstBindings = observed.components as Record<string, unknown>;
    const sibling = structuredClone(firstBindings.catalog);
    expect(Object.hasOwn(firstBindings, 'constructor')).toBe(false);

    const next = { ...first, components: { catalog, constructor } };
    const validPrior = firstBindings.catalog as Record<string, unknown>;
    const validDigest = validPrior.interfaceDigest as string;
    const inheritedDigest = Object.assign(Object.create({ interfaceDigest: validDigest }), {
      artifactId: 'sha256:' + 'a'.repeat(64), generation: 1, runtimeId: 'runtime', interfaceVersion: 'biomancy.component/v1',
    });
    const { artifactId, ...withoutArtifact } = validPrior;
    const inheritedArtifact = Object.assign(Object.create({ artifactId }), withoutArtifact);
    for (const bad of [null, undefined, { interfaceDigest: 'invalid' }, { interfaceDigest: validDigest },
      inheritedDigest, inheritedArtifact, { ...validPrior, generation: 0 }, { ...validPrior, generation: 1.5 },
      { ...validPrior, runtimeId: '' }, { ...validPrior, interfaceVersion: 'other' }]) {
      calls.length = 0;
      const malformed = { ...observed, components: { ...firstBindings, constructor: bad } };
      await expect(adapter.apply(next, malformed)).rejects.toThrow('Prior component observation is unverified');
      expect(calls).toEqual([]); // Invalid prior bindings are rejected before asynchronous work.
    }
    for (const invalidInstance of [undefined, null, '', 7]) {
      calls.length = 0;
      await expect(adapter.apply(next, { ...observed, instanceId: invalidInstance })).rejects.toThrow('Prior managed component ownership is unavailable');
      expect(calls).toEqual([]);
    }
    const inheritedInstance = Object.assign(Object.create({ instanceId: 'instance' }), {
      targetId: 'target', components: firstBindings,
    });
    await expect(adapter.apply(next, inheritedInstance)).rejects.toThrow('Prior managed component ownership is unavailable');
    expect(await adapter.isCurrent(first, { ...observed, instanceId: '' })).toBe(false);

    calls.length = 0;
    const updated = await adapter.apply(next, observed);
    expect(calls).toEqual(['status', 'prepare:constructor', 'activate:constructor', 'status']);
    const bindings = updated.components as Record<string, unknown>;
    expect(bindings.catalog).toEqual(sibling);
    expect(Object.hasOwn(bindings, 'constructor')).toBe(true);
    expect(await adapter.isCurrent(next, updated)).toBe(true);

    // An inherited, otherwise matching observation must not prove ownership.
    const inherited = Object.assign(Object.create({ constructor: bindings.constructor }), { catalog: bindings.catalog });
    expect(Object.hasOwn(inherited, 'constructor')).toBe(false);
    expect(await adapter.isCurrent(next, { ...updated, components: inherited })).toBe(false);
    expect(bindings.catalog).toEqual(sibling);

    // A complete prior observation may be reconciled onto a fresh host boot.
    active.clear();
    instanceId = 'new-instance';
    calls.length = 0;
    const restored = await adapter.apply(next, updated);
    expect(restored.instanceId).toBe('new-instance');
    expect(calls).toEqual(['status', 'prepare:catalog', 'prepare:constructor',
      'activate:catalog', 'activate:constructor', 'status']);
    expect(await adapter.isCurrent(next, restored)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 10000);
