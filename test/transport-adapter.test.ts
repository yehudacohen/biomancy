import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { declarationDigest } from '../src/compiler.ts';
import { createTransportAdapter, HostTransportHttpError, HostTransportUncertainError,
  type HostTransport } from '../src/direct-adapter.ts';

test('one program reconciliation works through an explicit transport and only observes uncertain delivery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-adapter-transport-'));
  const output = join(root, 'out');
  await mkdir(output);
  const b64 = (value: string) => Buffer.from(value).toString('base64');
  const declarations = { 'index.d.ts': b64('export default function run(): Promise<number>;') };
  async function props(code: string) {
    await writeFile(join(output, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component: 'a',
      entry: 'index.js', files: { 'index.js': b64(code) }, declarations,
      interfaceDigest: declarationDigest('index.js', declarations) }));
    const buildHash = await Effect.runPromise(hashDirectory({ cwd: output, memo: { exclude: [], lockfile: false } })
      .pipe(Effect.provide(PlatformServices)));
    return { targetId: 'target', programRevision: 'one', components: { a: { directory: 'out', buildHash } } };
  }

  let active: Record<string, unknown> = {};
  let lastStatus: Record<string, any> = {};
  let wrongTarget = false;
  let stale = false;
  let mode: 'normal' | 'uncertain-after-commit' | 'unauthorized' | 'conflict' | 'malformed' | 'stale-after-commit' = 'normal';
  const calls: string[] = [];
  let effectGuards = 0;
  const transport: HostTransport = {
    async request(request) {
      calls.push(`/v1/${request.operation}`);
      if (request.operation === 'status') {
        lastStatus = { protocolVersion: 'biomancy.host/v2', targetId: wrongTarget ? 'other' : 'target',
          instanceId: 'instance', components: structuredClone(active) };
        return lastStatus;
      }
      const body = request.body as Record<string, any>;
      if (request.operation === 'prepare') {
        const response = { targetId: body.targetId, instanceId: body.instanceId,
          component: body.component, artifactId: body.artifactId, prepared: true };
        if (mode === 'uncertain-after-commit') lastStatus.components.a.generation = 999;
        return response;
      }
      if (mode === 'unauthorized') throw new HostTransportHttpError(401);
      if (mode === 'conflict') throw new HostTransportHttpError(409);
      if (mode === 'malformed') return { targetId: 'target', instanceId: 'instance',
        component: 'a', artifactId: body.artifactId, operationId: 'wrong', generation: 999 };
      active = { a: { artifactId: body.artifactId, generation: body.expectedGeneration + 1,
        runtimeId: `runtime-${body.expectedGeneration + 1}`, interfaceVersion: 'biomancy.component/v1' } };
      if (mode === 'uncertain-after-commit') throw new HostTransportUncertainError();
      if (mode === 'stale-after-commit') stale = true;
      return { targetId: body.targetId, instanceId: body.instanceId, component: body.component,
        artifactId: body.artifactId, operationId: body.operationId, generation: body.expectedGeneration + 1 };
    },
  };
  const beforeEffect = async () => { effectGuards++; if (stale) throw new Error('Captured inputs changed'); };
  expect(() => createTransportAdapter({ projectDir: root, transport, beforeEffect } as any))
    .toThrow('Exclusive writer authority must be declared');
  expect(() => createTransportAdapter({ projectDir: root, transport, exclusiveWriter: true } as any))
    .toThrow('A source and tool currentness check is required');
  const adapter = createTransportAdapter({ projectDir: root, transport, exclusiveWriter: true, beforeEffect });
  transport.request = async () => { throw new Error('transport method was replaced'); };
  try {
    const first = await props('export default async () => 1;');
    const observed = await adapter.apply(first);
    expect((observed.components as any).a.generation).toBe(1);
    expect(calls).toEqual(['/v1/status', '/v1/prepare', '/v1/activate', '/v1/status']);
    expect(effectGuards).toBe(3);
    calls.length = 0;
    expect(await adapter.isCurrent(first, observed)).toBe(true);
    expect(calls).toEqual(['/v1/status']);
    stale = true;
    calls.length = 0;
    await expect(adapter.isCurrent(first, observed)).rejects.toThrow('Captured inputs changed');
    expect(calls).toEqual(['/v1/status']);
    stale = false;

    const second = await props('export default async () => 2;');
    mode = 'uncertain-after-commit';
    calls.length = 0;
    const recovered = await adapter.apply(second, observed);
    expect((recovered.components as any).a.generation).toBe(2);
    expect(calls).toEqual(['/v1/status', '/v1/prepare', '/v1/activate', '/v1/status', '/v1/status']);

    const third = await props('export default async () => 3;');
    for (mode of ['unauthorized', 'malformed', 'conflict'] as const) {
      calls.length = 0;
      await expect(adapter.apply(third, recovered)).rejects.toThrow(
        mode === 'unauthorized' ? 'Target request failed (401)' :
        mode === 'conflict' ? 'Stale target binding' : 'invalid activation receipt');
      expect(calls).toEqual(['/v1/status', '/v1/prepare', '/v1/activate']);
    }
    mode = 'stale-after-commit';
    calls.length = 0;
    await expect(adapter.apply(third, recovered)).rejects.toThrow('Captured inputs changed');
    expect(calls).toEqual(['/v1/status', '/v1/prepare', '/v1/activate', '/v1/status']);
    stale = false;
    mode = 'normal';
    calls.length = 0;
    // The activation happened, but this prior observation does not establish
    // who caused the changed live binding after persistence failed.
    await expect(adapter.apply(third, recovered)).rejects.toThrow('Target binding differs from recorded ownership');
    expect(calls).toEqual(['/v1/status']);
    wrongTarget = true;
    calls.length = 0;
    await expect(adapter.apply(third, recovered)).rejects.toThrow('Target identity or generation-aware protocol is invalid');
    expect(calls).toEqual(['/v1/status']);
    expect(() => new HostTransportHttpError(700)).toThrow('Invalid HTTP status');
  } finally { await rm(root, { recursive: true, force: true }); }
}, 10000);
