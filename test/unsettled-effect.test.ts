import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { declarationDigest } from '../src/compiler.ts';
import { createTransportAdapter, HostTransportHttpError, HostTransportUncertainError,
  HostTransportUnsettledEffectError, type HostTransport } from '../src/direct-adapter.ts';

type Mode = 'late' | 'uncertain-applied' | 'http503-applied' |
  'uncertain-not-applied' | 'http503-not-applied' | 'conflict';
type Binding = { artifactId: string; generation: number; runtimeId: string; interfaceVersion: string };

// Real adapter and build-output hash; synthetic in-memory transport. No socket,
// compiler subprocess, actor, or external target is used by this test.
async function scenario(mode: Mode, check: (state: {
  run(): Promise<unknown>; calls: string[]; unsettled: HostTransportUnsettledEffectError;
  finishLate(): Promise<void>; binding(): Binding | undefined;
}) => Promise<void>) {
  const fixtureBase = process.env.BIOMANCY_UNSETTLED_FIXTURES_ROOT;
  if (fixtureBase !== undefined && (!fixtureBase || !isAbsolute(fixtureBase))) {
    throw new Error('The owner-selected fixture directory must be absolute and nonempty');
  }
  const root = await mkdtemp(join(fixtureBase ?? tmpdir(), `biomancy-unsettled-${mode}-`));
  console.log('BIOMANCY_UNSETTLED_FIXTURE', JSON.stringify({ mode, root }));
  let releaseLate!: () => void;
  const permitLate = new Promise<void>((resolve) => { releaseLate = resolve; });
  let lateWork: Promise<void> = Promise.resolve();
  try {
    const output = join(root, 'out');
    await mkdir(output);
    const b64 = (value: string) => Buffer.from(value).toString('base64');
    const declarations = { 'index.d.ts': b64('export default function run(): Promise<number>;') };
    await writeFile(join(output, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component: 'a',
      entry: 'index.js', files: { 'index.js': b64('export default async () => 1;') }, declarations,
      interfaceDigest: declarationDigest('index.js', declarations) }));
    const buildHash = await Effect.runPromise(hashDirectory({ cwd: output, memo: { exclude: [], lockfile: false } })
      .pipe(Effect.provide(PlatformServices)));
    const desired = { targetId: 'target', programRevision: 'one', components: { a: { directory: 'out', buildHash } } };
    const calls: string[] = [];
    const unsettled = new HostTransportUnsettledEffectError();
    let active: Record<string, Binding> = {};
    const transport: HostTransport = {
      async request(request) {
        calls.push(request.operation);
        if (request.operation === 'status') {
          return { protocolVersion: 'biomancy.host/v2', targetId: 'target', instanceId: 'instance',
            components: structuredClone(active) };
        }
        const body = request.body as unknown as {
          targetId: string; instanceId: string; component: string; artifactId: string; expectedGeneration: number;
        };
        if (request.operation === 'prepare') {
          return { targetId: body.targetId, instanceId: body.instanceId, component: body.component,
            artifactId: body.artifactId, prepared: true };
        }
        const next: Binding = { artifactId: body.artifactId, generation: body.expectedGeneration + 1,
          runtimeId: 'runtime-1', interfaceVersion: 'biomancy.component/v1' };
        if (mode === 'late') {
          lateWork = permitLate.then(() => { active = { a: next }; });
          throw unsettled;
        }
        if (mode === 'uncertain-applied' || mode === 'http503-applied') active = { a: next };
        if (mode.startsWith('uncertain-')) throw new HostTransportUncertainError();
        if (mode.startsWith('http503-')) throw new HostTransportHttpError(503);
        throw new HostTransportHttpError(409);
      },
    };
    const adapter = createTransportAdapter({ projectDir: root, transport, exclusiveWriter: true,
      beforeEffect: async () => {} });
    await check({ run: () => adapter.apply(desired), calls, unsettled,
      async finishLate() { releaseLate(); await lateWork; }, binding: () => active.a });
  } finally {
    releaseLate();
    await lateWork;
    if (fixtureBase === undefined) await rm(root, { recursive: true, force: true });
  }
}

test('unsettled effect propagates unchanged and the adapter sends no later request', async () => {
  await scenario('late', async (h) => {
    expect(h.unsettled).toBeInstanceOf(HostTransportUncertainError);
    let caught: unknown;
    try { await h.run(); } catch (error) { caught = error; }
    expect(caught).toBe(h.unsettled);
    expect(h.calls).toEqual(['status', 'prepare', 'activate']);
    expect(h.binding()).toBeUndefined();
    // A later effect is possible after the rejected call; no status is issued.
    await h.finishLate();
    expect(h.binding()?.generation).toBe(1);
    expect(h.calls).toEqual(['status', 'prepare', 'activate']);
  });
});

for (const mode of ['uncertain-applied', 'http503-applied'] as const) {
  test(`${mode}: ordinary errors retain committed-effect observation`, async () => {
    await scenario(mode, async (h) => {
      const result = await h.run() as { components: Record<string, Binding> };
      expect(result.components.a?.generation).toBe(1);
      expect(h.calls).toEqual(['status', 'prepare', 'activate', 'status', 'status']);
    });
  });
}

for (const mode of ['uncertain-not-applied', 'http503-not-applied'] as const) {
  test(`${mode}: ordinary observation does not invent an effect`, async () => {
    await scenario(mode, async (h) => {
      await expect(h.run()).rejects.toThrow('Activation failed or its outcome is uncertain');
      expect(h.binding()).toBeUndefined();
      expect(h.calls).toEqual(['status', 'prepare', 'activate', 'status']);
    });
  });
}

test('an authenticated conflict remains a hard failure without re-observation', async () => {
  await scenario('conflict', async (h) => {
    await expect(h.run()).rejects.toThrow('Stale target binding');
    expect(h.calls).toEqual(['status', 'prepare', 'activate']);
  });
});
