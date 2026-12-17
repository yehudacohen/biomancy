// Synthetic files, callbacks and transport only: no native child or network.
import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { declarationDigest } from '../src/compiler.ts';
import { createTransportAdapter, type HostTransport } from '../src/direct-adapter.ts';
import { assertFreshParserResolutionsCurrent, assertParserSelectionCurrent, captureParserSelection,
  type ParserSelection } from '../src/parser-resolution.ts';
import { ProgramInterruptedError, throwIfProgramInterrupted, type ProgramAdapter } from '../src/program.ts';
import { captureSnapshot } from '../src/snapshot.ts';
import { guardConvergence, sourceCurrentness } from '../src/source-current.ts';
import { assertCompilerCurrent, runCurrentnessChecks } from '../src/stack.ts';

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function reached(promise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Synthetic gate was not reached')), 2_000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

async function clean(root: string): Promise<void> {
  async function writable(dir: string): Promise<void> {
    await chmod(dir, 0o700);
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.isDirectory()) await writable(path.join(dir, item.name));
    }
  }
  await writable(root);
  await rm(root, { recursive: true, force: true });
}

async function snapshotFixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-signal-source-')));
  const projectDir = path.join(root, 'project'), destinationRoot = path.join(root, 'snapshots');
  await mkdir(path.join(projectDir, 'src'), { recursive: true });
  await mkdir(destinationRoot);
  await writeFile(path.join(projectDir, 'package.json'), '{"name":"fixture","private":true,"type":"module"}');
  await writeFile(path.join(projectDir, 'tsconfig.json'), '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"Bundler","strict":true,"types":[]}}');
  await writeFile(path.join(projectDir, 'src/a.ts'), 'export default async () => "first";\n');
  const snapshot = await captureSnapshot({ projectDir, destinationRoot, entry: 'src/a.ts' });
  return { root, projectDir, destinationRoot, snapshot };
}

test('interruption during snapshot verification prevents a later recapture', async () => {
  const f = await snapshotFixture();
  try {
    await writeFile(path.join(f.projectDir, 'src/a.ts'), 'export default async () => "changed";\n');
    const before = await readdir(f.destinationRoot);
    const guard = sourceCurrentness({ ...f, entries: { a: 'src/a.ts' }, captured: new Map([['a', f.snapshot]]) });
    const controller = new AbortController();
    const pending = guard(controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(ProgramInterruptedError);
    expect(await readdir(f.destinationRoot)).toEqual(before);
  } finally { await clean(f.root); }
});

test('a real snapshot verification failure is not replaced by a concurrent abort', async () => {
  const f = await snapshotFixture();
  try {
    await chmod(path.join(f.snapshot.projectDir, 'src/a.ts'), 0o600);
    await writeFile(path.join(f.snapshot.projectDir, 'src/a.ts'), 'changed');
    const guard = sourceCurrentness({ ...f, entries: { a: 'src/a.ts' }, captured: new Map([['a', f.snapshot]]) });
    const controller = new AbortController();
    const pending = guard(controller.signal).then(() => undefined, (error: unknown) => error);
    controller.abort();
    const error = await pending;
    expect(error).not.toBeInstanceOf(ProgramInterruptedError);
    expect(String(error)).toMatch(/read.only|changed/i);
  } finally { await clean(f.root); }
});

test('a pending source step blocks later checks, while its own error keeps precedence', async () => {
  for (const failure of [false, true]) {
    const controller = new AbortController(), entered = latch(), release = latch();
    const actual = new Error('synthetic source failure');
    let next = 0;
    const pending = runCurrentnessChecks([async () => {
      entered.resolve();
      await release.promise;
      if (failure) throw actual;
    }, async () => { next++; }], controller.signal).then(() => undefined, (error: unknown) => error);
    try {
      await reached(entered.promise);
      controller.abort();
      release.resolve();
      const error = await pending;
      if (failure) expect(error).toBe(actual);
      else expect(error).toBeInstanceOf(ProgramInterruptedError);
      expect(next).toBe(0);
    } finally { controller.abort(); release.resolve(); await pending; }
  }
});

test('abort during compiler path validation prevents the identity probe', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-signal-compiler-')));
  try {
    const compiler = path.join(root, 'not-executable');
    await writeFile(compiler, 'synthetic');
    // No tsrs libraries are present: even the old path cannot launch a child.
    const expected = { version: 'synthetic', sha256: 'x', librariesSha256: 'y' };
    const controller = new AbortController();
    const pending = assertCompilerCurrent(compiler, expected, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(ProgramInterruptedError);

    const failed = new AbortController();
    const missing = assertCompilerCurrent(path.join(root, 'missing'), expected, failed.signal)
      .then(() => undefined, (error: unknown) => error);
    failed.abort();
    const error = await missing;
    expect(error).not.toBeInstanceOf(ProgramInterruptedError);
    expect(String(error)).toContain('ENOENT');
  } finally { await clean(root); }
});

async function parserFixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-signal-parser-')));
  const importer = path.join(root, 'src');
  await mkdir(importer);
  const typescript = path.join(root, 'node_modules/typescript/lib/typescript.js');
  const acorn = path.join(root, 'node_modules/acorn/dist/acorn.mjs');
  await mkdir(path.dirname(typescript), { recursive: true });
  await mkdir(path.dirname(acorn), { recursive: true });
  await writeFile(path.join(root, 'node_modules/typescript/package.json'), '{"version":"5.9.3"}');
  await writeFile(path.join(root, 'node_modules/acorn/package.json'), '{"version":"8.18.0"}');
  await writeFile(typescript, '// synthetic parser');
  await writeFile(acorn, '// synthetic parser');
  const expected = await captureParserSelection(importer, { typescript, acorn });
  return { root, importer, expected };
}

test('abort during parser capture is preserved outside parser-error normalization', async () => {
  const f = await parserFixture();
  try {
    const controller = new AbortController();
    // No contexts are supplied, so this synthetic case cannot start a resolver child.
    const pending = assertParserSelectionCurrent(f.expected, f.importer, [], () => throwIfProgramInterrupted(controller.signal));
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(ProgramInterruptedError);

    const failed = new AbortController();
    const invalid = { ...f.expected, typescript: { ...f.expected.typescript, entry: path.join(f.root, 'missing') } };
    const result = assertParserSelectionCurrent(invalid, f.importer, [], () => throwIfProgramInterrupted(failed.signal))
      .then(() => undefined, (error: unknown) => error);
    failed.abort();
    const error = await result;
    expect(error).not.toBeInstanceOf(ProgramInterruptedError);
    expect(String(error)).toContain('Parser package or resolution changed');
  } finally { await clean(f.root); }
});

test('parser loop stops between contexts and keeps an actual resolution failure', async () => {
  const selection = (typescript: string, acorn: string): ParserSelection => ({
    typescript: { logicalPackage: 't', packageRoot: 't', metadata: 't', metadataSha256: 't', entry: typescript, entrySha256: 't' },
    acorn: { logicalPackage: 'a', packageRoot: 'a', metadata: 'a', metadataSha256: 'a', entry: acorn, entrySha256: 'a' },
  });
  for (const failure of [false, true]) {
    const controller = new AbortController(), entered = latch(), release = latch();
    const calls: string[] = [];
    const pending = assertFreshParserResolutionsCurrent(selection('ts-entry', 'acorn-entry'), ['first', 'second'],
      (cwd) => { calls.push(cwd); return { typescript: 'ts-entry', acorn: 'acorn-entry' }; },
      async (file) => {
        if (file === 'ts-entry') {
          entered.resolve(); await release.promise;
          if (failure) throw new Error('synthetic path failure');
        }
        return file;
      }, () => throwIfProgramInterrupted(controller.signal)).then(() => undefined, (error: unknown) => error);
    try {
      await reached(entered.promise);
      controller.abort(); release.resolve();
      const error = await pending;
      if (failure) {
        expect(error).not.toBeInstanceOf(ProgramInterruptedError);
        expect(String(error)).toContain('Parser package or resolution changed');
      } else expect(error).toBeInstanceOf(ProgramInterruptedError);
      expect(calls).toEqual(['first']);
    } finally { controller.abort(); release.resolve(); await pending; }
  }
});

test('convergence forwards its invocation signal and still accepts zero-argument guards', async () => {
  const props = { targetId: 'target', programRevision: 'one', components: {} };
  const adapter: ProgramAdapter = {
    async isCurrent() { return true; },
    async apply() { return { targetId: 'target' }; },
  };
  let zeroArgumentCalls = 0;
  const ordinary = guardConvergence(adapter, async () => { zeroArgumentCalls++; });
  const controller = new AbortController();
  expect(await ordinary.isCurrent(props, undefined, controller.signal)).toBe(true);
  expect(await ordinary.apply(props, undefined, controller.signal)).toEqual({ targetId: 'target' });
  expect(zeroArgumentCalls).toBe(2);
  const seen: (AbortSignal | undefined)[] = [];
  const forwarded = guardConvergence(adapter, async (signal) => { seen.push(signal); });
  await forwarded.isCurrent(props, undefined, controller.signal);
  await forwarded.apply(props, undefined, controller.signal);
  expect(seen).toEqual([controller.signal, controller.signal]);
});

test('per-effect guard receives the signal and abort prevents prepare', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-signal-adapter-')));
  const entered = latch(), release = latch(), controller = new AbortController();
  let pending: Promise<unknown> | undefined;
  try {
    const build = path.join(root, 'a');
    await mkdir(build);
    const b64 = (value: string) => Buffer.from(value).toString('base64');
    const declarations = { 'index.d.ts': b64('export default function run(): Promise<string>;') };
    await writeFile(path.join(build, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component: 'a',
      entry: 'index.js', files: { 'index.js': b64('export default async () => "ok";') },
      declarations, interfaceDigest: declarationDigest('index.js', declarations) }));
    const buildHash = await Effect.runPromise(hashDirectory({ cwd: build, memo: { exclude: [], lockfile: false } })
      .pipe(Effect.provide(PlatformServices)));
    const calls: string[] = [];
    const transport: HostTransport = { async request(request) {
      calls.push(request.operation);
      if (request.operation !== 'status') throw new Error('Unexpected synthetic effect');
      return { protocolVersion: 'biomancy.host/v2', targetId: 'target', instanceId: 'boot', components: {} };
    } };
    let seen: AbortSignal | undefined;
    const adapter = createTransportAdapter({ projectDir: root, transport, exclusiveWriter: true, exclusiveTarget: true,
      beforeEffect: async (signal) => { seen = signal; entered.resolve(); await release.promise; throwIfProgramInterrupted(signal); } });
    pending = adapter.apply({ targetId: 'target', programRevision: 'one', components: { a: { directory: 'a', buildHash } } },
      undefined, controller.signal).then(() => undefined, (error: unknown) => error);
    await reached(entered.promise);
    controller.abort(); release.resolve();
    expect(await pending).toBeInstanceOf(ProgramInterruptedError);
    expect(seen).toBe(controller.signal);
    expect(calls).toEqual(['status']);
  } finally { controller.abort(); release.resolve(); if (pending) await pending; await clean(root); }
});
