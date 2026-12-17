import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { declarationDigest } from '../src/compiler.ts';
import { createTransportAdapter, type HostTransport } from '../src/direct-adapter.ts';
import { programFileCurrentness } from '../src/source-current.ts';
import { createProgramStack } from '../src/stack.ts';

test('a program edit after capture blocks preparation, activation and no-op reporting', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-program-current-'));
  try {
    const project = path.join(root, 'project'), build = path.join(root, 'builds/a');
    await mkdir(project);
    await mkdir(build, { recursive: true });
    const program = path.join(project, 'alchemy.run.ts');
    const oldProgram = 'export default "v1";\n', newProgram = 'export default "v2";\n';
    await writeFile(program, oldProgram);
    const files = { 'index.js': Buffer.from('export default async () => 1;').toString('base64') };
    const declarations = { 'index.d.ts': Buffer.from('export default function run(): Promise<number>;').toString('base64') };
    await writeFile(path.join(build, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component: 'a',
      entry: 'index.js', files, declarations, interfaceDigest: declarationDigest('index.js', declarations) }));
    const buildHash = await Effect.runPromise(hashDirectory({ cwd: build, memo: { exclude: [], lockfile: false } }).pipe(Effect.provide(PlatformServices)));
    const props = { targetId: 'fixture', programRevision: 'v1', components: { a: { directory: 'builds/a', buildHash } } };
    const operations: string[] = [];
    const active: Record<string, unknown> = {};
    let changeAt: 'status' | 'prepare' | undefined;
    const transport: HostTransport = { async request(request) {
      operations.push(request.operation);
      if (request.operation === 'status') {
        if (changeAt === 'status') await writeFile(program, newProgram);
        return { protocolVersion: 'biomancy.host/v2', targetId: 'fixture', instanceId: 'instance', components: active };
      }
      const body = request.body;
      if (request.operation === 'prepare') {
        if (changeAt === 'prepare') await writeFile(program, newProgram);
        return { targetId: 'fixture', instanceId: 'instance', component: body.component, artifactId: body.artifactId, prepared: true };
      }
      active.a = { artifactId: body.artifactId, generation: 1, runtimeId: 'runtime-a', interfaceVersion: 'biomancy.component/v1' };
      return { targetId: 'fixture', instanceId: 'instance', component: body.component, artifactId: body.artifactId,
        operationId: body.operationId, generation: 1 };
    } };
    async function adapter() {
      return createTransportAdapter({ projectDir: root, transport, exclusiveWriter: true, exclusiveTarget: true,
        beforeEffect: await programFileCurrentness(project) });
    }

    let current = await adapter();
    changeAt = 'status';
    await expect(current.apply(props)).rejects.toThrow('Alchemy program changed');
    expect(operations).toEqual(['status']);

    await writeFile(program, oldProgram);
    operations.length = 0;
    current = await adapter();
    changeAt = 'prepare';
    await expect(current.apply(props)).rejects.toThrow('Alchemy program changed');
    expect(operations).toEqual(['status', 'prepare']);

    await writeFile(program, oldProgram);
    operations.length = 0;
    current = await adapter();
    changeAt = undefined;
    const observed = await current.apply(props);
    expect(operations).toEqual(['status', 'prepare', 'activate', 'status']);
    operations.length = 0;
    changeAt = 'status';
    await expect(current.isCurrent(props, observed)).rejects.toThrow('Alchemy program changed');
    expect(operations).toEqual(['status']);

    await writeFile(program, oldProgram);
    operations.length = 0;
    current = await adapter();
    await expect(current.apply(props, observed)).rejects.toThrow('Alchemy program changed');
    expect(operations).toEqual(['status', 'status']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('program guards have independent baselines and reject replacement or disappearance', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-program-file-'));
  try {
    const file = path.join(root, 'alchemy.run.ts');
    await expect(programFileCurrentness(root)).rejects.toThrow('Cannot capture');
    await writeFile(file, 'export default 1;\n');
    const old = await programFileCurrentness(root);
    await old();
    await writeFile(file, 'export default 2;\n');
    const current = await programFileCurrentness(root);
    await expect(old()).rejects.toThrow('Alchemy program changed');
    await current();
    const replacement = path.join(root, 'replacement.ts');
    await writeFile(replacement, 'export default 2;\n');
    await rename(replacement, file);
    await expect(current()).rejects.toThrow('Alchemy program changed');
    const replaced = await programFileCurrentness(root);
    await unlink(file);
    await expect(replaced()).rejects.toThrow('Alchemy program changed');
    await symlink(replacement, file);
    await expect(programFileCurrentness(root)).rejects.toThrow('Cannot capture');
    await unlink(file);
    await writeFile(file, Buffer.alloc(1024 * 1024 + 1));
    await expect(programFileCurrentness(root)).rejects.toThrow('Cannot capture');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stack identity rejects coercing values before environment setup', async () => {
  const object = { toString: () => 'valid' } as unknown as string;
  await expect(createProgramStack({ name: object, programRevision: 'v1', components: { a: 'src/a.ts' } }))
    .rejects.toThrow('Invalid stack identity');
  await expect(createProgramStack({ name: 'valid', programRevision: object, components: { a: 'src/a.ts' } }))
    .rejects.toThrow('Invalid stack identity');
});
