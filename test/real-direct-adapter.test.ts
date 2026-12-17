import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { assertSupportedTsrs, buildComponent, compilerIdentity } from '../src/compiler.ts';
import { createDirectAdapter } from '../src/direct-adapter.ts';
import { captureSnapshot, verifySnapshot, type Snapshot } from '../src/snapshot.ts';
import { programFileCurrentness, sourceCurrentness } from '../src/source-current.ts';
import { assertCompilerCurrent } from '../src/stack.ts';
import { localRequest } from './journey/local-http.ts';

type Binding = { artifactId: string; runtimeId: string; generation: number; activationCount: number; interfaceVersion: string };
type Status = { protocolVersion: string; targetId: string; instanceId: string; components: Record<string, Binding> };

async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

// Manual direct-host feedback. It does not launch Alchemy or establish watch/M1.
test('real tsrs artifacts converge through the direct adapter on a separate host', async () => {
  const configuredCompiler = process.env.BIOMANCY_TSRS;
  if (!configuredCompiler) throw new Error('SETUP: BIOMANCY_TSRS must name the pinned compiler');
  const compilerPath = await realpath(configuredCompiler);
  const compiler = compilerIdentity(compilerPath);
  assertSupportedTsrs(compiler);
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-real-direct-')));
  console.log(JSON.stringify({ event: 'owned-direct-root', root, testPid: process.pid }));
  const project = path.join(root, 'project'), snapshots = path.join(root, 'snapshots');
  const workspace = path.join(root, 'workspace'), hostData = path.join(root, 'host');
  await cp(path.join(import.meta.dir, 'journey/fixture'), project, { recursive: true });
  await cp(path.join(import.meta.dir, 'journey/alchemy.run.ts'), path.join(project, 'alchemy.run.ts'));
  await mkdir(snapshots);
  await mkdir(workspace);
  const entries = { catalog: 'src/catalog.ts', inventory: 'src/inventory.ts' };
  const capture = async () => {
    const result = new Map<string, Snapshot>();
    for (const name of ['catalog', 'inventory'] as const) {
      const snapshot = await captureSnapshot({ projectDir: project, destinationRoot: snapshots, entry: entries[name] });
      await verifySnapshot(snapshot);
      result.set(name, snapshot);
    }
    return result;
  };
  const compileCalls: string[] = [];
  async function compile(name: keyof typeof entries, snapshot: Snapshot) {
    compileCalls.push(name);
    console.log(JSON.stringify({ event: 'manual-compile-start', component: name, snapshotId: snapshot.snapshotId }));
    const built = await buildComponent({ projectDir: snapshot.projectDir, entry: entries[name],
      compilerPath, workDir: root });
    console.log(JSON.stringify({ event: 'manual-compile-returned', component: name, snapshotId: snapshot.snapshotId }));
    const output = path.join(workspace, '.biomancy/build', name);
    await mkdir(output, { recursive: true });
    // The test assembles the existing manifest contract; it does not claim a
    // compile-cli or Alchemy Command.Build execution.
    const manifest = { schema: 'biomancy.build/v1', component: name, entry: built.entry,
      files: built.files, declarations: built.declarations, interfaceDigest: built.interfaceDigest,
      inputs: built.inputs, compiler: built.compiler };
    await writeFile(path.join(output, 'manifest.json'), JSON.stringify(manifest) + '\n', { mode: 0o600 });
    expect(manifest.compiler).toEqual(compiler);
    const buildHash = await Effect.runPromise(hashDirectory({ cwd: output, memo: { exclude: [], lockfile: false } })
      .pipe(Effect.provide(PlatformServices)));
    return { directory: path.relative(workspace, output), buildHash, manifest };
  }

  const initialSnapshots = await capture();
  const initialCatalog = await compile('catalog', initialSnapshots.get('catalog')!);
  const initialInventory = await compile('inventory', initialSnapshots.get('inventory')!);
  expect(Object.keys(initialCatalog.manifest.files)).toContain('src/greeting.js');
  expect(Object.keys(initialCatalog.manifest.files)).toContain('src/greeting.js.map');

  const token = `${randomUUID()}${randomUUID()}`, targetId = `real-direct-${randomUUID()}`;
  let stderr: Promise<void> | undefined;
  let stderrFailure: string | undefined;
  let stderrState: 'not-started' | 'reading' | 'complete' | 'incomplete' = 'not-started';
  const stopEvents: Record<string, unknown>[] = [];
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let result: Record<string, unknown> | undefined;
  let stopReport: Record<string, unknown> | undefined;
  let behaviorStage = 'host-setup';
  const child: Bun.PipedSubprocess = Bun.spawn([process.execPath, path.join(import.meta.dir, '../src/host-cli.ts')], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', detached: false, env: { ...process.env, BIOMANCY_UPDATE_TOKEN: token,
      BIOMANCY_TARGET_ID: targetId, BIOMANCY_HOST_DATA_DIR: hostData, BIOMANCY_HOST_PORT: '0' },
  });
  try {
    console.log(JSON.stringify({ event: 'owned-host-spawn', pid: child.pid, root }));
    await writeFile(path.join(root, 'host-start.json'), JSON.stringify({ pid: child.pid, at: new Date().toISOString() }) + '\n',
      { mode: 0o600, flag: 'wx' });
    // Drain and bound stderr while the host is running. Retain only known
    // control fields, including on a later host-exit timeout.
    stderrState = 'reading';
    stderr = (async () => {
      const control = child.stderr.getReader();
      const decoder = new TextDecoder();
      let text = '', size = 0;
      try {
        for (;;) {
          const part = await control.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 65_536) throw new Error('Host stderr limit exceeded');
          text += decoder.decode(part.value, { stream: true });
          while (text.includes('\n')) {
            const index = text.indexOf('\n');
            const line = text.slice(0, index);
            text = text.slice(index + 1);
            let value: Record<string, unknown>;
            try { value = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
            if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.event !== 'string' ||
                !['host-stop', 'host-settled', 'host-stop-failed'].includes(value.event)) continue;
            if (stopEvents.length >= 8) throw new Error('Too many host stop events');
            const event: Record<string, unknown> = { event: value.event };
            for (const name of ['listenerStopRequested', 'listenerStopped', 'listenerStopFailed',
              'unsettledLoads', 'unsettledRequests', 'trackedWorkSettled']) {
              const field = value[name];
              if (typeof field === 'boolean' || (typeof field === 'number' && Number.isSafeInteger(field))) event[name] = field;
            }
            stopEvents.push(event);
          }
        }
        if (text.length) throw new Error('Incomplete host stderr line');
        stderrState = 'complete';
      } catch { stderrFailure = 'host-stderr-incomplete'; stderrState = 'incomplete'; }
      finally { control.releaseLock(); }
    })();
    reader = child.stdout.getReader();
    child.stdin.end();
    let buffer = '';
    async function nextLine() {
      while (!buffer.includes('\n')) {
        const part = await reader!.read();
        if (part.done) throw new Error('Host exited before startup');
        buffer += new TextDecoder().decode(part.value);
      }
      const index = buffer.indexOf('\n');
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      return line;
    }
    const host = JSON.parse(await within(nextLine(), 8000, 'Host startup')) as { url: string; instanceId: string; pid: number; targetId: string };
    expect(host.pid).toBe(child.pid);
    expect(host.targetId).toBe(targetId);
    expect(typeof host.instanceId).toBe('string');
    expect(host.instanceId.length).toBeGreaterThan(0);
    expect(child.exitCode).toBeNull();
    const target = new URL(host.url);
    expect(target.protocol).toBe('http:');
    expect(target.hostname).toBe('127.0.0.1');
    expect(target.pathname).toBe('/');
    async function request(route: string, method = 'GET', body?: unknown, bearer = token) {
      const response = await localRequest(target, route, method, body, bearer);
      return response;
    }
    async function status(): Promise<Status> {
      const response = await request('/v1/status');
      expect(response.status).toBe(200);
      const value = response.body as Status;
      expect(value.protocolVersion).toBe('biomancy.host/v2');
      expect(value.targetId).toBe(targetId);
      expect(value.instanceId).toBe(host.instanceId);
      return value;
    }
    async function invoke(message: string) {
      const response = await request('/invoke/catalog', 'POST', { input: { sku: 'A-1' } });
      expect(response.status).toBe(200);
      expect((response.body as { result: unknown }).result).toEqual({ message, inventory: { sku: 'A-1', available: 7 } });
    }
    async function adapter(captured: Map<string, Snapshot>) {
      const checkSource = sourceCurrentness({ projectDir: project, destinationRoot: snapshots, entries, captured });
      const checkProgram = await programFileCurrentness(project);
      return createDirectAdapter({ endpoint: host.url, token, projectDir: workspace, exclusiveTarget: true,
        beforeEffect: async () => { await checkSource(); await assertCompilerCurrent(compilerPath, compiler); await checkProgram(); } });
    }
    const props = { targetId, programRevision: 'fixture-v1', components: {
      catalog: { directory: initialCatalog.directory, buildHash: initialCatalog.buildHash },
      inventory: { directory: initialInventory.directory, buildHash: initialInventory.buildHash },
    } };
    const empty = await status();
    expect(Object.keys(empty.components)).toEqual([]);
    expect(child.exitCode).toBeNull();
    behaviorStage = 'initial-apply';
    const firstAdapter = await adapter(initialSnapshots);
    const firstObservation = await firstAdapter.apply(props);
    expect(firstObservation.targetId).toBe(targetId);
    expect(firstObservation.instanceId).toBe(host.instanceId);
    const before = await status();
    await invoke('hello from version one');
    const unauthorized = createDirectAdapter({ endpoint: host.url, token: 'wrong-synthetic-token', projectDir: workspace, exclusiveTarget: true });
    await expect(unauthorized.isCurrent(props, firstObservation)).rejects.toThrow('Target request failed (401)');
    await expect(firstAdapter.isCurrent({ ...props, targetId: 'other-target' }, { ...firstObservation, targetId: 'other-target' }))
      .rejects.toThrow('Target identity or generation-aware protocol is invalid');
    expect((await status()).components).toEqual(before.components);

    behaviorStage = 'stale-source-check';
    await writeFile(path.join(project, 'src/greeting.ts'), "export function greeting(): string { return 'hello from version two'; }\n");
    await expect(firstAdapter.apply(props, firstObservation)).rejects.toThrow('Source changed since capture');
    expect((await status()).components).toEqual(before.components);
    await invoke('hello from version one');

    const nextSnapshots = await capture();
    expect(nextSnapshots.get('catalog')!.snapshotId).not.toBe(initialSnapshots.get('catalog')!.snapshotId);
    expect(nextSnapshots.get('inventory')!.snapshotId).toBe(initialSnapshots.get('inventory')!.snapshotId);
    expect(nextSnapshots.get('inventory')!.reused).toBe(true);
    const nextCatalog = await compile('catalog', nextSnapshots.get('catalog')!);
    const nextProps = { ...props, components: { ...props.components,
      catalog: { directory: nextCatalog.directory, buildHash: nextCatalog.buildHash } } };
    await expect(firstAdapter.apply(nextProps, firstObservation)).rejects.toThrow('Source changed since capture');
    expect((await status()).components).toEqual(before.components);
    await invoke('hello from version one');
    behaviorStage = 'changed-apply';
    const nextAdapter = await adapter(nextSnapshots);
    const nextObservation = await nextAdapter.apply(nextProps, firstObservation);
    expect(nextObservation.targetId).toBe(targetId);
    expect(nextObservation.instanceId).toBe(host.instanceId);
    const after = await status();
    await invoke('hello from version two');
    expect(after.instanceId).toBe(before.instanceId);
    expect(after.components.catalog.artifactId).not.toBe(before.components.catalog.artifactId);
    expect(after.components.catalog.runtimeId).not.toBe(before.components.catalog.runtimeId);
    expect(after.components.catalog.generation).toBe(before.components.catalog.generation + 1);
    expect(after.components.catalog.activationCount).toBe(before.components.catalog.activationCount + 1);
    expect(after.components.inventory).toEqual(before.components.inventory);
    expect(compileCalls).toEqual(['catalog', 'inventory', 'catalog']);
    behaviorStage = 'cas-and-convergence';
    const stale = await request('/v1/activate', 'POST', { targetId, instanceId: host.instanceId, component: 'catalog',
      artifactId: after.components.catalog.artifactId, expectedArtifactId: before.components.catalog.artifactId,
      expectedGeneration: before.components.catalog.generation, operationId: randomUUID() });
    expect(stale.status).toBe(409);
    expect((await status()).components).toEqual(after.components);
    expect(await nextAdapter.isCurrent(nextProps, nextObservation)).toBe(true);
    expect((await status()).components).toEqual(after.components);
    expect(child.exitCode).toBeNull();
    const emittedSha = (manifest: typeof initialCatalog.manifest, file: string) =>
      createHash('sha256').update(Buffer.from(manifest.files[file], 'base64')).digest('hex');
    result = { scope: 'manual-real-tsrs-direct-adapter', hostPid: host.pid, targetId, instanceId: host.instanceId,
      compiler, snapshots: { before: Object.fromEntries([...initialSnapshots].map(([name, value]) => [name, value.snapshotId])),
        after: Object.fromEntries([...nextSnapshots].map(([name, value]) => [name, value.snapshotId])) },
      catalogBefore: before.components.catalog, catalogAfter: after.components.catalog,
      inventory: after.components.inventory,
      buildOutputHashes: { catalogBefore: initialCatalog.buildHash, catalogAfter: nextCatalog.buildHash,
        inventory: initialInventory.buildHash },
      greetingJsSha256: { before: emittedSha(initialCatalog.manifest, 'src/greeting.js'),
        after: emittedSha(nextCatalog.manifest, 'src/greeting.js') },
      greetingMapSha256: { before: emittedSha(initialCatalog.manifest, 'src/greeting.js.map'),
        after: emittedSha(nextCatalog.manifest, 'src/greeting.js.map') },
      manuallyInvokedCompiles: compileCalls };
    // Preserve completed behavior evidence even if the separately checked host
    // shutdown later fails; this is not a host custody receipt.
    await writeFile(path.join(root, 'behavior.json'), JSON.stringify({ event: 'journey-observed-awaiting-settlement',
      ...result }) + '\n', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    // Preserve the first body failure independently of cleanup, without
    // copying bearer values, component payloads, or arbitrary error text.
    const location = error instanceof Error ? error.stack?.match(/real-direct-adapter\.test\.ts:(\d+):(\d+)/) : undefined;
    const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name) ? error.name : 'UnknownError';
    const firstFailure = { event: 'behavior-check-failed', stage: behaviorStage, name,
      line: location ? Number(location[1]) : null, column: location ? Number(location[2]) : null,
      messageSha256: error instanceof Error ? createHash('sha256').update(error.message).digest('hex') : null };
    console.error(JSON.stringify(firstFailure));
    await writeFile(path.join(root, 'behavior-failure.json'), JSON.stringify(firstFailure) + '\n',
      { mode: 0o600, flag: 'wx' }).catch(() => {
        console.error(JSON.stringify({ event: 'behavior-failure-record-unavailable' }));
      });
    throw error;
  } finally {
    let exit: number;
    try {
      if (child.exitCode === null) child.kill('SIGTERM');
      exit = await within(child.exited, 10000, 'Host stop');
    } catch (error) {
      await writeFile(path.join(root, 'host-custody-unverified.json'), JSON.stringify({ pid: child.pid,
        reason: 'host-exit-not-observed', stopEvents, stderrState, stderrFailure: stderrFailure ?? null }) + '\n',
        { mode: 0o600, flag: 'wx' }).catch(() => {});
      throw error;
    }
    try {
      if (!stderr) throw new Error('Host stderr capture did not start');
      await within(stderr, 3000, 'Host stderr');
      if (stderrFailure || stopEvents.length !== 2 || stopEvents[0].event !== 'host-stop' ||
          stopEvents[1].event !== 'host-settled') throw new Error('Host settlement report was not observed');
      stopReport = stopEvents[1];
      if (reader) await reader.cancel();
      // Keep the observed report even when it is missing or provisional so a
      // failed custody check is diagnosable without guessing from exit status.
      await writeFile(path.join(root, 'host-stop-observed.json'), JSON.stringify({ pid: child.pid, exit,
        stopEvents, stderrState, stderrFailure: stderrFailure ?? null }) + '\n', { mode: 0o600, flag: 'wx' });
      if (exit !== 0 || stopReport?.listenerStopRequested !== true || stopReport.listenerStopped !== true || stopReport.trackedWorkSettled !== true ||
          stopReport.listenerStopFailed !== false || stopReport.unsettledLoads !== 0 || stopReport.unsettledRequests !== 0) {
        throw new Error('Owned host did not report a settled stop');
      }
      await writeFile(path.join(root, 'host-terminal.json'), JSON.stringify({ pid: child.pid, exit, stopReport }) + '\n',
        { mode: 0o600, flag: 'wx' });
      const receipt = process.env.BIOMANCY_DIRECT_RECEIPT;
      if (receipt) {
        const resolved = path.resolve(receipt);
        if (path.basename(resolved) !== 'biomancy-host-terminal.json' ||
            await realpath(path.dirname(resolved)) !== await realpath(tmpdir())) throw new Error('Invalid host receipt destination');
        await writeFile(resolved, JSON.stringify({ root, pid: child.pid, exit, stopReport }) + '\n',
          { mode: 0o600, flag: 'wx' });
      }
    } catch (error) {
      await writeFile(path.join(root, 'host-custody-unverified.json'), JSON.stringify({ pid: child.pid, exit,
        reason: 'settled-stop-not-observed', stopEvents, stderrState, stderrFailure: stderrFailure ?? null }) + '\n',
        { mode: 0o600, flag: 'wx' }).catch(() => {});
      throw error;
    }
  }
  if (!result) throw new Error('No direct-host result was observed');
  console.log(JSON.stringify({ ...result, hostStop: stopReport }));
}, 180000);
