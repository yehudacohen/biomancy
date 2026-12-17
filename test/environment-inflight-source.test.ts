import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { captureSnapshot } from '../src/snapshot.ts';
import { sourceCurrentness } from '../src/source-current.ts';
import { createDirectAdapter } from '../src/direct-adapter.ts';
import { declarationDigest } from '../src/compiler.ts';

test('real snapshot guard blocks the next delivery effect after an in-flight edit', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-inflight-source-'));
  const project = path.join(root, 'project'), destination = path.join(root, 'snapshots'), builds = path.join(root, 'builds');
  await mkdir(path.join(project, 'src'), { recursive: true });
  await mkdir(destination);
  await mkdir(builds);
  await writeFile(path.join(project, 'package.json'), '{"name":"inflight-fixture","type":"module"}\n');
  await writeFile(path.join(project, 'tsconfig.json'), '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","target":"ESNext","types":[]}}\n');
  await writeFile(path.join(project, 'src/a.ts'), "import {helper} from './helper.js'; export const a = helper;\n");
  await writeFile(path.join(project, 'src/b.ts'), 'export const b = 1;\n');
  const helper = path.join(project, 'src/helper.ts');
  await writeFile(helper, 'export const helper = 1;\n');
  const entries = { a: 'src/a.ts', b: 'src/b.ts' };
  const captured = new Map();
  for (const name of ['a', 'b'] as const) captured.set(name, await captureSnapshot({ projectDir: project, destinationRoot: destination, entry: entries[name] }));
  const sourceGuard = sourceCurrentness({ projectDir: project, destinationRoot: destination, entries, captured });
  let guardCalls = 0;
  const beforeEffect = async () => { guardCalls++; await sourceGuard(); };
  const token = 'synthetic-inflight-token', targetId = 'fixture-target', instanceId = 'fixture-instance';
  const sequence: string[] = [];
  let prepareCount = 0;
  let mutateOnPrepare = 1;
  let statusCount = 0;
  let mutateOnStatus = 0;
  const active: Record<string, unknown> = {};
  // This server is an intentionally small protocol surrogate. This test checks
  // guard/adapter ordering; it is not a real-host or full-journey claim.
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.headers.get('authorization') !== `Bearer ${token}`) return Response.json({ error: 'auth' }, { status: 401 });
    const route = new URL(req.url).pathname;
    if (route === '/v1/status') {
      if (++statusCount === mutateOnStatus) await writeFile(helper, 'export const helper = 2;\n');
      return Response.json({ protocolVersion: 'biomancy.host/v2', targetId, instanceId, components: active });
    }
    const body = await req.json() as Record<string, string>;
    sequence.push(`${route}:${body.component}`);
    if (route === '/v1/prepare') {
      if (++prepareCount === mutateOnPrepare) await writeFile(helper, 'export const helper = 2;\n');
      return Response.json({ targetId, instanceId, component: body.component, artifactId: body.artifactId, prepared: true });
    }
    if (route === '/v1/activate') {
      active[body.component] = { artifactId: body.artifactId, generation: 1, runtimeId: `runtime-${body.component}`,
        interfaceVersion: 'biomancy.component/v1' };
      return Response.json({ targetId, instanceId, component: body.component, artifactId: body.artifactId,
        operationId: body.operationId, generation: 1 });
    }
    return Response.json({ error: 'unexpected effect' }, { status: 500 });
  } });
  try {
    const components: Record<string, { directory: string; buildHash: string }> = {};
    for (const name of ['a', 'b']) {
      const directory = path.join(builds, name);
      await mkdir(directory);
      const files = { 'index.js': Buffer.from('export default async () => 1;').toString('base64') };
      const declarations = { 'index.d.ts': Buffer.from('export default function run(x: unknown): Promise<unknown>;').toString('base64') };
      await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component: name,
        entry: 'index.js', files, declarations, interfaceDigest: declarationDigest('index.js', declarations) }));
      const buildHash = await Effect.runPromise(hashDirectory({ cwd: directory, memo: { exclude: [], lockfile: false } }).pipe(Effect.provide(PlatformServices)));
      components[name] = { directory: path.join('builds', name), buildHash };
    }
    const settings = { endpoint: `http://127.0.0.1:${server.port}`, token, projectDir: root,
      exclusiveTarget: true, beforeEffect };
    const adapter = createDirectAdapter(settings);
    settings.beforeEffect = async () => { throw new Error('Replacement guard must not run'); };
    await expect(adapter.apply({ targetId, programRevision: 'fixture', components })).rejects.toThrow('Source changed');
    expect(sequence).toEqual(['/v1/prepare:a']);
    // Change the helper during the final prepare. The next callback is
    // immediately before the first activation and must refuse it as stale.
    await writeFile(helper, 'export const helper = 1;\n');
    sequence.length = 0;
    prepareCount = 0;
    mutateOnPrepare = 2;
    await expect(adapter.apply({ targetId, programRevision: 'fixture', components })).rejects.toThrow('Source changed');
    expect(sequence).toEqual(['/v1/prepare:a', '/v1/prepare:b']);

    // After a clean convergence, mutate during the underlying no-op status
    // observation. The direct adapter must refuse to report that stale result current.
    await writeFile(helper, 'export const helper = 1;\n');
    mutateOnPrepare = 0;
    sequence.length = 0;
    const observed = await adapter.apply({ targetId, programRevision: 'fixture', components });
    expect(sequence).toEqual(['/v1/prepare:a', '/v1/prepare:b', '/v1/activate:a', '/v1/activate:b']);
    sequence.length = 0;
    let checks = guardCalls;
    expect(await adapter.isCurrent({ targetId, programRevision: 'fixture', components }, observed)).toBe(true);
    expect(guardCalls - checks).toBe(1);
    checks = guardCalls;
    await adapter.apply({ targetId, programRevision: 'fixture', components }, observed);
    expect(guardCalls - checks).toBe(1);
    mutateOnStatus = statusCount + 1;
    await expect(adapter.isCurrent({ targetId, programRevision: 'fixture', components }, observed)).rejects.toThrow('Source changed');
    expect(sequence).toEqual([]);

    // A no-pending apply has the same obligation before returning convergence.
    await writeFile(helper, 'export const helper = 1;\n');
    mutateOnStatus = statusCount + 1;
    await expect(adapter.apply({ targetId, programRevision: 'fixture', components }, observed)).rejects.toThrow('Source changed');
    expect(sequence).toEqual([]);

    // An edit after the activation receipts also makes this reconciliation
    // fail. A retry observes the already-applied artifacts instead of applying
    // them twice once the source again matches the captured inputs.
    await writeFile(helper, 'export const helper = 1;\n');
    for (const name of Object.keys(active)) delete active[name];
    sequence.length = 0;
    mutateOnStatus = statusCount + 2; // final observation after activations
    await expect(adapter.apply({ targetId, programRevision: 'fixture', components })).rejects.toThrow('Source changed');
    expect(sequence).toEqual(['/v1/prepare:a', '/v1/prepare:b', '/v1/activate:a', '/v1/activate:b']);
    await writeFile(helper, 'export const helper = 1;\n');
    sequence.length = 0;
    mutateOnStatus = 0;
    const recovered = await adapter.apply({ targetId, programRevision: 'fixture', components });
    expect(Object.keys(recovered.components as object).sort()).toEqual(['a', 'b']);
    expect(sequence).toEqual([]);
  } finally { server.stop(true); }
}, 10000);
