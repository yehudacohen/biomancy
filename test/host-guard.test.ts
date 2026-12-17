import { expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactId, startHost } from '../src/runtime/host.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test('host identity and validated options are captured before asynchronous startup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-host-options-'));
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    const options = { targetId: 'original-target', token: 'synthetic-token-1234', dataDir: root,
      hostname: '127.0.0.1', port: 0, loadTimeoutMs: 2000 };
    const starting = startHost(options);
    options.targetId = 'mutated-target';
    options.token = 'different-token-1234';
    options.dataDir = join(root, 'unexpected');
    options.port = -1;
    options.loadTimeoutMs = 0;
    host = await starting;
    const headers = { authorization: 'Bearer synthetic-token-1234', 'content-type': 'application/json' };
    const status = await fetch(host.url + '/v1/status', { headers });
    expect(status.status).toBe(200);
    expect((await status.json()).targetId).toBe('original-target');
    const files = { 'index.js': Buffer.from(`export const interfaceVersion = 'biomancy.component/v1';
export default async () => 'ok';`).toString('base64') };
    const id = artifactId('index.js', files);
    const prepare = (targetId: string) => fetch(host!.url + '/v1/prepare', { method: 'POST', headers,
      body: JSON.stringify({ targetId, instanceId: host!.instanceId, component: 'fixture', artifactId: id,
        entry: 'index.js', files }) });
    expect((await prepare('mutated-target')).status).toBe(409);
    expect((await prepare('original-target')).status).toBe(200);
  } finally {
    if (host) {
      const report = await host.stop();
      if (!report.trackedWorkSettled) await host.whenSettled();
    }
    await rm(root, { recursive: true, force: true });
  }
}, 10000);

for (const mode of ['stop', 'invalidate'] as const) {
  test(`${mode} between an async guard and its continuation prevents import`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'biomancy-guard-schedule-'));
    const triggered = deferred();
    const globalKey = `biomancy-import-${crypto.randomUUID()}`;
    const globals = globalThis as unknown as Record<string, unknown>;
    globals[globalKey] = false;
    let invalid = false, armed = false, checks = 0;
    let stopping: ReturnType<Awaited<ReturnType<typeof startHost>>['stop']> | undefined;
    let host: Awaited<ReturnType<typeof startHost>> | undefined;
    try {
      host = await startHost({ targetId: 'guard-target', token: 'synthetic-token-1234', dataDir: root,
        guardCurrent: () => !invalid,
        beforeRequest: async () => {
          if (armed && ++checks === 3) {
            queueMicrotask(() => queueMicrotask(() => {
              if (mode === 'stop') stopping = host!.stop();
              else invalid = true;
              triggered.resolve();
            }));
          }
        } });
      const targetId = 'guard-target', instanceId = host.instanceId;
      const files = { 'index.js': Buffer.from(`globalThis[${JSON.stringify(globalKey)}] = true;
export const interfaceVersion = 'biomancy.component/v1'; export default async () => 'ok';`).toString('base64') };
      const id = artifactId('index.js', files);
      const management = (path: string, body: unknown) => fetch(host!.url + path, { method: 'POST',
        headers: { authorization: 'Bearer synthetic-token-1234', 'content-type': 'application/json' },
        body: JSON.stringify(body) });
      expect((await management('/v1/prepare', { targetId, instanceId, component: 'fixture', artifactId: id,
        entry: 'index.js', files })).status).toBe(200);
      armed = true;
      const result = await management('/v1/activate', { targetId, instanceId, component: 'fixture', artifactId: id,
        expectedArtifactId: null, expectedGeneration: 0, operationId: `fixture-${mode}` }).catch(() => null);
      await triggered.promise;
      if (mode === 'stop') {
        if (!stopping) throw new Error('stop was not requested');
        await stopping;
        await host.whenSettled();
      } else {
        expect(result?.status).toBe(503);
      }
      expect(globals[globalKey]).toBe(false);
    } finally {
      if (host) {
        const report = await host.stop();
        if (!report.trackedWorkSettled) await host.whenSettled();
      }
      delete globals[globalKey];
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);
}

test('stop reports a stalled queued guard and the late guard cannot publish', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-guard-stop-'));
  const entered = deferred(), release = deferred();
  let checks = 0;
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    host = await startHost({ targetId: 'guard-target', token: 'synthetic-token-1234', dataDir: root,
      beforeRequest: async () => {
        if (++checks === 2) { entered.resolve(); await release.promise; }
      } });
    const files = { 'index.js': Buffer.from(`export const interfaceVersion = 'biomancy.component/v1';
export default async () => 'never-published';`).toString('base64') };
    const id = artifactId('index.js', files);
    const update = fetch(host.url + '/v1/prepare', { method: 'POST',
      headers: { authorization: 'Bearer synthetic-token-1234', 'content-type': 'application/json' },
      body: JSON.stringify({ targetId: 'guard-target', instanceId: host.instanceId, component: 'queued',
        artifactId: id, entry: 'index.js', files }) }).then((response) => response.status, () => null);
    await entered.promise;
    const stopping = Promise.all([host.stop(), host.stop()]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), 1000);
    });
    const result = await Promise.race([stopping.then((reports) => ({ kind: 'report' as const, reports })), timeout]);
    if (timer) clearTimeout(timer);
    if (result.kind === 'timeout') {
      release.resolve();
      await stopping;
      throw new Error('stop did not report its pending request');
    }
    for (const report of result.reports) {
      expect(report.trackedWorkSettled).toBe(false);
      expect(report.unsettledRequests).toBeGreaterThan(0);
    }
    release.resolve();
    await host.whenSettled();
    await update;
    expect(await readdir(join(root, `boot-${host.instanceId}`))).toEqual([]);
    expect((await host.stop()).trackedWorkSettled).toBe(true);
  } finally {
    release.resolve();
    if (host) {
      const report = await host.stop();
      if (!report.trackedWorkSettled) await host.whenSettled();
    }
    await rm(root, { recursive: true, force: true });
  }
}, 10000);

test('a fenced guard stops queued preparation and a completed load from activating', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-guard-'));
  const started = deferred(), release = deferred(), queued = deferred();
  const globalKey = `biomancy-test-${crypto.randomUUID()}`;
  const globals = globalThis as unknown as Record<string, unknown>;
  globals[globalKey] = { start: started.resolve, wait: release.promise };
  let invalid = false;
  let notifyGuard: (() => void) | undefined;
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    host = await startHost({ targetId: 'guard-target', token: 'synthetic-token-1234', dataDir: root,
      loadTimeoutMs: 10000, beforeRequest: async () => {
        notifyGuard?.(); notifyGuard = undefined;
        if (invalid) throw new Error('synthetic guard failure');
      } });
    const targetId = 'guard-target', instanceId = host.instanceId;
    const management = (path: string, body?: unknown) => fetch(host!.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer synthetic-token-1234', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const slowFiles = { 'index.js': Buffer.from(`globalThis[${JSON.stringify(globalKey)}].start();
await globalThis[${JSON.stringify(globalKey)}].wait;
export const interfaceVersion = 'biomancy.component/v1'; export default async () => 'slow';`).toString('base64') };
    const queuedFiles = { 'index.js': Buffer.from(`export const interfaceVersion = 'biomancy.component/v1';
export default async () => 'queued';`).toString('base64') };
    const slowId = artifactId('index.js', slowFiles), queuedId = artifactId('index.js', queuedFiles);
    expect((await management('/v1/prepare', { targetId, instanceId, component: 'slow', artifactId: slowId,
      entry: 'index.js', files: slowFiles })).status).toBe(200);
    const activateSlow = management('/v1/activate', { targetId, instanceId, component: 'slow', artifactId: slowId,
      expectedArtifactId: null, expectedGeneration: 0, operationId: 'slow-1' });
    await started.promise;
    notifyGuard = queued.resolve;
    const prepareQueued = management('/v1/prepare', { targetId, instanceId, component: 'queued', artifactId: queuedId,
      entry: 'index.js', files: queuedFiles });
    await queued.promise;
    invalid = true;
    expect((await management('/v1/status')).status).toBe(503);
    release.resolve();
    expect((await activateSlow).status).toBe(503);
    expect((await prepareQueued).status).toBe(503);
    // The test hook can be reset only to inspect the resulting state; the real actor guard latches.
    invalid = false;
    const state = await (await management('/v1/status')).json();
    expect(state.components).toEqual({});
    expect((await management('/v1/activate', { targetId, instanceId, component: 'queued', artifactId: queuedId,
      expectedArtifactId: null, expectedGeneration: 0, operationId: 'queued-1' })).status).toBe(404);
  } finally {
    release.resolve();
    if (host) {
      const report = await host.stop();
      if (!report.trackedWorkSettled) await host.whenSettled();
    }
    delete globals[globalKey];
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test('a guard invalidated after request entry prevents component execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-guard-body-'));
  const globalKey = `biomancy-invocations-${crypto.randomUUID()}`;
  const globals = globalThis as unknown as Record<string, unknown>;
  globals[globalKey] = 0;
  let invalid = false;
  let invalidateAfterEntry = false;
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    host = await startHost({ targetId: 'guard-target', token: 'synthetic-token-1234', dataDir: root,
      beforeRequest: async () => {
        if (invalid) throw new Error('synthetic guard failure');
        if (invalidateAfterEntry) { invalidateAfterEntry = false; invalid = true; }
      } });
    const targetId = 'guard-target', instanceId = host.instanceId;
    const management = (path: string, body: unknown) => fetch(host!.url + path, {
      method: 'POST', headers: { authorization: 'Bearer synthetic-token-1234', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const files = { 'index.js': Buffer.from(`export const interfaceVersion = 'biomancy.component/v1';
export default async () => { globalThis[${JSON.stringify(globalKey)}]++; return 'ok'; };`).toString('base64') };
    const id = artifactId('index.js', files);
    expect((await management('/v1/prepare', { targetId, instanceId, component: 'live', artifactId: id,
      entry: 'index.js', files })).status).toBe(200);
    expect((await management('/v1/activate', { targetId, instanceId, component: 'live', artifactId: id,
      expectedArtifactId: null, expectedGeneration: 0, operationId: 'live-1' })).status).toBe(200);
    const body = '{"input":"hello"}';
    invalidateAfterEntry = true;
    expect((await fetch(host.url + '/invoke/live', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body })).status).toBe(503);
    expect(globals[globalKey]).toBe(0);
    invalid = false;
    expect((await fetch(host.url + '/invoke/live', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body })).status).toBe(200);
    expect(globals[globalKey]).toBe(1);
  } finally {
    if (host) {
      const report = await host.stop();
      if (!report.trackedWorkSettled) await host.whenSettled();
    }
    delete globals[globalKey];
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
