// This test replaces undici before importing the real direct adapter. No socket
// or real host is used. The late effect is a deliberately gated local promise.
import { expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { declarationDigest } from '../src/compiler.ts';

type Mode = 'activation-lost' | 'activation-503' | 'activation-read-failed' | 'activation-truncated' |
  'prepare-lost' | 'prepare-503' | 'prepare-read-failed' | 'status-lost' |
  'success' | 'invalid-json' | 'conflict' | 'cleanup-after-503' |
  'activation-missing' | 'activation-bad-length' | 'activation-large-header' |
  'activation-large-body' | 'activation-cancel-failed' | 'activation-bad-headers' | 'activation-reader-failed' | 'activation-bad-body' |
  'prepare-missing' | 'prepare-bad-length' | 'prepare-large-header' |
  'prepare-large-body' | 'prepare-cancel-failed' | 'prepare-bad-headers' | 'prepare-reader-failed' | 'prepare-bad-body' |
  'status-missing' | 'status-bad-length' | 'status-large-header' |
  'status-large-body' | 'status-cancel-failed' | 'status-bad-headers' | 'status-reader-failed' | 'status-bad-body';
type Binding = { artifactId: string; generation: number; runtimeId: string; interfaceVersion: string };

async function exercise(mode: Mode) {
  const fixtureBase = process.env.BIOMANCY_DIRECT_LATE_FIXTURES_ROOT;
  if (fixtureBase !== undefined && (!fixtureBase || !isAbsolute(fixtureBase))) {
    throw new Error('The owner-selected fixture directory must be absolute and nonempty');
  }
  const root = await mkdtemp(join(fixtureBase ?? tmpdir(), `biomancy-direct-late-${mode}-`));
  console.log('BIOMANCY_DIRECT_LATE_FIXTURE', JSON.stringify({ mode, root }));
  const original = { ...await import('undici/index.js') };
  const calls: string[] = [];
  let active: Binding | undefined;
  let latePrepared = false;
  let failCleanup = false;
  let releaseLate!: () => void;
  const permitLate = new Promise<void>((resolve) => { releaseLate = resolve; });
  let lateWork: Promise<void> = Promise.resolve();
  const cancelFailure = new Error('synthetic private cancellation failure');
  const responseReadFailure = new Error('synthetic private response access failure');
  const badResponse = (kind: Mode) => {
    if (kind.endsWith('-bad-headers')) return { ok: true, headers: { get: () => { throw responseReadFailure; } }, body: null };
    if (kind.endsWith('-bad-body')) return { ok: true, headers: new Headers(), get body() { throw responseReadFailure; } };
    if (kind.endsWith('-reader-failed')) return { ok: true, headers: new Headers(), body: {
      getReader: () => { throw responseReadFailure; },
    } };
    if (kind.endsWith('-missing')) return { ok: true, headers: new Headers(), body: null };
    if (kind.endsWith('-bad-length')) return { ok: true, headers: new Headers({ 'content-length': 'invalid' }), body: null };
    if (kind.endsWith('-large-header')) return { ok: true, headers: new Headers({ 'content-length': '1048577' }), body: null };
    if (kind.endsWith('-large-body') || kind.endsWith('-cancel-failed')) {
      return { ok: true, headers: new Headers(), body: { getReader: () => ({
        read: async () => ({ done: false, value: new Uint8Array(1024 * 1024 + 1) }),
        cancel: async () => { if (kind.endsWith('-cancel-failed')) throw cancelFailure; },
      }) } };
    }
    throw new Error('Unexpected synthetic response case');
  };
  class FakeAgent {
    async destroy() { if (failCleanup) throw new Error('private synthetic cleanup failure'); }
  }
  const fakeFetch = async (input: URL, init: { body?: string }) => {
    const operation = new URL(String(input)).pathname.split('/').at(-1)!;
    calls.push(operation);
    if (operation === 'status') {
      if (mode === 'status-lost') throw new Error('synthetic unavailable status');
      if (mode.startsWith('status-')) return badResponse(mode);
      return new Response(JSON.stringify({ protocolVersion: 'biomancy.host/v2', targetId: 'target',
        instanceId: 'instance', components: active ? { a: active } : {} }), { status: 200 });
    }
    const body = JSON.parse(String(init.body));
    if (operation === 'prepare') {
      if (mode.startsWith('prepare-')) {
        lateWork = permitLate.then(() => { latePrepared = true; });
        if (mode === 'prepare-lost') throw new Error('synthetic lost prepare');
        if (mode === 'prepare-503') return new Response('{}', { status: 503 });
        if (mode === 'prepare-read-failed') return { ok: true, headers: new Headers(), body: { getReader: () => ({
          read: async () => { throw new Error('synthetic stream failure'); },
        }) } };
        return badResponse(mode);
      }
      return new Response(JSON.stringify({ targetId: body.targetId, instanceId: body.instanceId,
        component: body.component, artifactId: body.artifactId, prepared: true }), { status: 200 });
    }
    if (operation !== 'activate') throw new Error('Unexpected synthetic operation');
    const next: Binding = { artifactId: body.artifactId, generation: body.expectedGeneration + 1,
      runtimeId: 'runtime-1', interfaceVersion: 'biomancy.component/v1' };
    if (mode === 'success' || mode === 'invalid-json') active = next;
    if (mode === 'success') return new Response(JSON.stringify({ targetId: body.targetId,
      instanceId: body.instanceId, component: body.component, artifactId: body.artifactId,
      generation: body.expectedGeneration + 1, operationId: body.operationId }), { status: 200 });
    if (mode === 'invalid-json') return new Response('{', { status: 200 });
    if (mode === 'conflict') return new Response('{}', { status: 409 });
    lateWork = permitLate.then(() => { active = next; });
    if (mode === 'activation-lost') throw new Error('synthetic lost activation');
    if (mode === 'activation-503' || mode === 'cleanup-after-503') {
      failCleanup = mode === 'cleanup-after-503';
      return new Response('{}', { status: 503 });
    }
    if (mode === 'activation-read-failed') return { ok: true, headers: new Headers(), body: { getReader: () => ({
      read: async () => { throw new Error('synthetic stream failure'); },
    }) } };
    if (mode === 'activation-truncated') {
      let first = true;
      return { ok: true, headers: new Headers({ 'content-length': '10' }), body: { getReader: () => ({
        read: async () => first ? (first = false, { done: false, value: new Uint8Array([123, 125]) }) : { done: true },
      }) } };
    }
    if (mode.startsWith('activation-')) return badResponse(mode);
    throw new Error('Unexpected synthetic mode');
  };
  try {
    mock.module('undici/index.js', () => ({ ...original, Agent: FakeAgent, fetch: fakeFetch }));
    expect(Object.is((await import('undici/index.js')).fetch, fakeFetch)).toBe(true);
    const moduleUrl = `../src/direct-adapter.ts?direct-late-${mode}`;
    const { createDirectAdapter, HostTransportUncertainError, HostTransportUnsettledEffectError,
      HostTransportCleanupError, HostTransportHttpError } = await import(moduleUrl);
    const build = join(root, 'out');
    await mkdir(build);
    const b64 = (s: string) => Buffer.from(s).toString('base64');
    const declarations = { 'index.d.ts': b64('export default function run(): Promise<string>;') };
    await writeFile(join(build, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component: 'a',
      entry: 'index.js', files: { 'index.js': b64('export default async () => "ok";') },
      declarations, interfaceDigest: declarationDigest('index.js', declarations) }));
    const buildHash = await Effect.runPromise(hashDirectory({ cwd: build, memo: { exclude: [], lockfile: false } })
      .pipe(Effect.provide(PlatformServices)));
    const adapter = createDirectAdapter({ endpoint: 'http://127.0.0.1:1', token: 'synthetic',
      projectDir: root, timeoutMs: 2_000, exclusiveTarget: true, beforeEffect: async () => {} });
    const desired = { targetId: 'target', programRevision: 'one', components: { a: { directory: 'out', buildHash } } };
    const result = await adapter.apply(desired).then((value: unknown) => value, (error: unknown) => error);
    const resultKind = result instanceof HostTransportUnsettledEffectError ? 'unsettled' :
      result instanceof HostTransportUncertainError ? 'uncertain' : result instanceof Error ? 'other-error' : 'value';
    // This fixed, nonsecret marker records behavior before any assertion can fail.
    console.log('BIOMANCY_DIRECT_LATE_RESULT', JSON.stringify({ mode, calls, resultKind }));
    if (mode === 'success' || mode === 'invalid-json') {
      expect((result as { components: Record<string, Binding> }).components.a.generation).toBe(1);
      expect(calls).toEqual(mode === 'success' ? ['status', 'prepare', 'activate', 'status'] :
        ['status', 'prepare', 'activate', 'status', 'status']);
    } else if (mode === 'status-lost') {
      expect(result).toBeInstanceOf(HostTransportUncertainError);
      expect(result).not.toBeInstanceOf(HostTransportUnsettledEffectError);
      expect(calls).toEqual(['status']);
    } else if (mode.startsWith('status-')) {
      expect(result).toBeInstanceOf(Error);
      expect(result).not.toBeInstanceOf(HostTransportUncertainError);
      if (mode.endsWith('-cancel-failed')) expect(result).toBe(cancelFailure);
      if (mode.endsWith('-bad-headers') || mode.endsWith('-reader-failed') || mode.endsWith('-bad-body')) {
        expect(result).toBe(responseReadFailure);
      }
      expect(calls).toEqual(['status']);
    } else if (mode === 'conflict') {
      expect(String(result)).toContain('Stale target binding');
      expect(calls).toEqual(['status', 'prepare', 'activate']);
    } else {
      let unsettled: unknown = result;
      if (mode === 'cleanup-after-503') {
        expect(result).toBeInstanceOf(HostTransportCleanupError);
        unsettled = (result as { cause: unknown }).cause;
        expect(String(result)).not.toContain('private synthetic cleanup failure');
      }
      expect(unsettled).toBeInstanceOf(HostTransportUnsettledEffectError);
      if (mode.endsWith('-bad-headers') || mode.endsWith('-reader-failed') || mode.endsWith('-bad-body')) {
        expect((unsettled as { cause: unknown }).cause).toBe(responseReadFailure);
      }
      if (['-missing', '-bad-length', '-large-header', '-large-body', '-cancel-failed']
          .some((suffix) => mode.endsWith(suffix))) {
        const reason = (unsettled as { cause: unknown }).cause;
        expect(reason).toBeInstanceOf(Error);
        expect(String(reason)).toContain(mode.endsWith('-missing') ?
          'Target returned no response body' : 'Target response is too large');
        if (mode.endsWith('-cancel-failed')) expect((reason as { cause: unknown }).cause).toBe(cancelFailure);
      }
      if (mode.endsWith('503')) {
        const cause = (unsettled as { cause: unknown }).cause;
        expect(cause).toBeInstanceOf(HostTransportHttpError);
        expect((cause as { status: number }).status).toBe(503);
      }
      const expectedCalls = mode.startsWith('prepare-') ? ['status', 'prepare'] : ['status', 'prepare', 'activate'];
      expect(calls).toEqual(expectedCalls);
      expect(active).toBeUndefined();
      expect(latePrepared).toBe(false);
      releaseLate();
      await lateWork;
      if (mode.startsWith('prepare-')) expect(latePrepared).toBe(true);
      else expect((active as Binding | undefined)?.generation).toBe(1);
      expect(calls).toEqual(expectedCalls);
    }
  } finally {
    releaseLate();
    await lateWork;
    mock.module('undici/index.js', () => original);
    if (fixtureBase === undefined) await rm(root, { recursive: true, force: true });
  }
}

for (const mode of ['activation-lost', 'activation-503', 'activation-read-failed', 'activation-truncated',
  'prepare-lost', 'prepare-503', 'prepare-read-failed', 'status-lost', 'success', 'invalid-json',
  'conflict', 'cleanup-after-503',
  'activation-missing', 'activation-bad-length', 'activation-large-header', 'activation-large-body', 'activation-cancel-failed',
  'activation-bad-headers', 'activation-reader-failed', 'activation-bad-body',
  'prepare-missing', 'prepare-bad-length', 'prepare-large-header', 'prepare-large-body', 'prepare-cancel-failed',
  'prepare-bad-headers', 'prepare-reader-failed', 'prepare-bad-body',
  'status-missing', 'status-bad-length', 'status-large-header', 'status-large-body', 'status-cancel-failed',
  'status-bad-headers', 'status-reader-failed', 'status-bad-body'] as const) {
  test(`direct transport ${mode}`, () => exercise(mode), 10_000);
}
