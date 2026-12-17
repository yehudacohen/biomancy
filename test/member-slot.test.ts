import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemberReceiver, createMemberSlot, importModuleSource, MemberLoadRefused, receiveMember } from 'biomancy/member-slot';

type Handler = (input: string) => string;
const oldHandler: Handler = (input) => `old:${input}`;
const newHandler: Handler = (input) => `new:${input}`;
const initial = { artifactId: 'old', generation: 1, handler: oldHandler };
const dependencyClosure = { entry: 'new.js' };
const candidate = { artifactId: 'new', compatibilityId: 'query-v1', dependencyClosure };
const make = () => createMemberSlot<Handler, { entry: string }>({ compatibilityId: 'query-v1', initial });

test('rejects an unseeded slot and an invalid initial generation', () => {
  expect(() => createMemberSlot({ compatibilityId: 'query-v1', initial: undefined as any })).toThrow(/Invalid member slot/);
  expect(() => createMemberSlot({ compatibilityId: 'query-v1', initial: { ...initial, generation: -1 } })).toThrow(/Invalid member slot/);
  expect(createMemberSlot({ compatibilityId: 'query-v1', initial: { ...initial, generation: 0 } }).snapshot().generation).toBe(0);
});

test('a failed load leaves the previous binding in place', async () => {
  const slot = make();
  await expect(slot.replace({ expected: initial, candidate, load: () => { throw new Error('load failed'); },
    isCurrent: () => true })).rejects.toThrow('load failed');
  expect(slot.snapshot()).toEqual(initial);
});

test('a receiver loads a delivered module through its slot and keeps leased requests on the old handler', async () => {
  const slot = createMemberSlot<Handler, { module: string }>({ compatibilityId: 'query-v1', initial });
  const receiver = createMemberReceiver<Handler, { module: string }>({ slots: new Map([['query', slot]]),
    async load({ module }) {
      const loaded = await importModuleSource(module);
      if (typeof loaded.default !== 'function') throw new MemberLoadRefused('module has no default handler');
      return loaded.default as Handler;
    } });
  const module = 'export default value => "updated:" + value;';
  const leased = slot.acquire();
  const delivery = { memberId: 'query', expected: initial,
    candidate: { artifactId: 'updated', compatibilityId: 'query-v1', dependencyClosure: { module } } };
  expect(await receiver.receive(delivery, () => true)).toEqual({ kind: 'replaced', current: { artifactId: 'updated', generation: 2 } });
  expect(slot.snapshot().handler('input')).toBe('updated:input');
  expect(leased.snapshot.handler('input')).toBe('old:input');
  leased.release();
  const refusing = { ...delivery.candidate, dependencyClosure: { module: "throw new Error('Must not load')" } };
  expect(await receiver.receive({ ...delivery, candidate: refusing }, () => true)).toEqual({ kind: 'stale',
    current: { artifactId: 'updated', generation: 2 }, detail: 'expected generation 1, worker has 2' });
  expect(await receiver.receive({ ...delivery, expected: slot.snapshot(), candidate: { ...refusing, compatibilityId: 'other' } },
    () => true)).toEqual({ kind: 'restart-required', reason: 'compatibility', detail: 'compatibility changed' });
  expect(await receiver.receive({ ...delivery, memberId: 'missing' }, () => true)).toEqual({ kind: 'restart-required',
    reason: 'process', detail: 'member is not registered in this worker' });
});

test('receiveMember declines every failure with a short reason and keeps the current handler', async () => {
  const slot = make();
  const receive = (load: () => Handler | Promise<Handler>, isCurrent = () => true) =>
    receiveMember(slot, { expected: initial, candidate, load, isCurrent });
  expect(await receive(() => { throw new MemberLoadRefused('handler expects 2 bindings, worker supplied 1'); }))
    .toEqual({ kind: 'restart-required', reason: 'process', detail: 'handler expects 2 bindings, worker supplied 1' });
  expect(await receive(async () => (await importModuleSource('throw new TypeError("broken");')).default as Handler))
    .toEqual({ kind: 'restart-required', reason: 'process', detail: 'load failed: TypeError' });
  expect(await receive(() => newHandler, () => false))
    .toEqual({ kind: 'restart-required', reason: 'process', detail: 'update channel no longer current' });
  expect(slot.snapshot()).toEqual(initial);
});

test('receiveMember never leaks unexpected error.message values and survives non-string messages', async () => {
  const slot = make();
  const leaked = await receiveMember(slot, {
    expected: initial,
    candidate,
    load: () => { throw new Error('SECRET_TOKEN_12345'); },
    isCurrent: () => true,
  });
  expect(leaked).toEqual({ kind: 'restart-required', reason: 'process', detail: 'load failed: Error' });
  expect(leaked.kind === 'restart-required' ? leaked.detail : '').not.toContain('SECRET_TOKEN_12345');

  const controlled = await receiveMember(slot, {
    expected: initial,
    candidate,
    load: () => { throw new MemberLoadRefused('invalid export shape'); },
    isCurrent: () => true,
  });
  expect(controlled).toEqual({ kind: 'restart-required', reason: 'process', detail: 'invalid export shape' });

  class NonStringMessageError extends Error {
    override message = 42 as unknown as string;
  }
  const nonString = await receiveMember(slot, {
    expected: initial,
    candidate,
    load: () => { throw new NonStringMessageError(); },
    isCurrent: () => true,
  });
  expect(nonString).toEqual({ kind: 'restart-required', reason: 'process', detail: 'load failed: Error' });

  const nonStringRefusal = await receiveMember(slot, {
    expected: initial,
    candidate,
    load: () => {
      const err = new MemberLoadRefused();
      (err as unknown as { message: unknown }).message = 42;
      throw err;
    },
    isCurrent: () => true,
  });
  expect(nonStringRefusal).toEqual({ kind: 'restart-required', reason: 'process', detail: 'member load refused' });

  const throwingObject = await receiveMember(slot, {
    expected: initial,
    candidate,
    load: () => { throw { message: 42 }; },
    isCurrent: () => true,
  });
  expect(throwingObject).toEqual({ kind: 'restart-required', reason: 'process', detail: 'load failed' });
});

test('createMemberReceiver never throws when slots.get throws or delivery accessors fail', async () => {
  const receiver = createMemberReceiver<Handler, { entry: string }>({
    slots: {
      get() { throw new Error('REGISTRY_SECRET_999'); },
    },
    load: () => newHandler,
  });
  const outcome = await receiver.receive(
    { memberId: 'query', expected: initial, candidate },
    () => true,
  );
  expect(outcome).toEqual({ kind: 'restart-required', reason: 'process', detail: 'slot registry lookup failed' });
  expect(outcome.kind === 'restart-required' ? outcome.detail : '').not.toContain('REGISTRY_SECRET_999');

  const throwingDelivery = Object.defineProperty({}, 'memberId', {
    get() { throw new Error('DELIVERY_SECRET_888'); },
  }) as unknown as Parameters<typeof receiver.receive>[0];
  const badDeliveryOutcome = await receiver.receive(throwingDelivery, () => true);
  expect(badDeliveryOutcome).toEqual({ kind: 'restart-required', reason: 'process', detail: 'load failed: Error' });
  expect(badDeliveryOutcome.kind === 'restart-required' ? badDeliveryOutcome.detail : '').not.toContain('DELIVERY_SECRET_888');
});

test('restores a retained handler with a new fenced generation', async () => {
  const slot = make(), previous = slot.snapshot();
  expect((await slot.replace({ expected: initial, candidate, load: () => newHandler, isCurrent: () => true })).kind).toBe('replaced');
  const rollback = await slot.replace({ expected: { artifactId: 'new', generation: 2 },
    candidate: { artifactId: previous.artifactId, compatibilityId: 'query-v1', dependencyClosure },
    load: () => previous.handler, isCurrent: () => true });
  expect(rollback).toMatchObject({ kind: 'replaced', current: { artifactId: 'old', generation: 3 } });
  expect(slot.snapshot().handler('input')).toBe('old:input');
});

test('rejects missing dependency closures and exhausted generations before loading', async () => {
  const slot = make(); let loaded = false;
  const load = () => { loaded = true; return newHandler; };
  await expect(slot.replace({ expected: initial, candidate: { artifactId: 'new', compatibilityId: 'query-v1' },
    load, isCurrent: () => true } as any)).rejects.toThrow(/Invalid member replacement/);
  const full = createMemberSlot({ compatibilityId: 'query-v1', initial: { ...initial, generation: Number.MAX_SAFE_INTEGER } });
  await expect(full.replace({ expected: full.snapshot(), candidate, load, isCurrent: () => true }))
    .rejects.toThrow(/generation exhausted/);
  expect(loaded).toBe(false);
});

test('an ordinary Node worker receives a delivered module and replaces one member in process', () => {
  const root = mkdtempSync(join(tmpdir(), 'biomancy-slot-consumer-'));
  try {
    const packageRoot = join(root, 'node_modules', 'biomancy');
    const runtime = join(packageRoot, 'src', 'runtime');
    mkdirSync(runtime, { recursive: true });
    copyFileSync(new URL('../package.json', import.meta.url), join(packageRoot, 'package.json'));
    copyFileSync(new URL('../src/runtime/member-slot.js', import.meta.url), join(runtime, 'member-slot.js'));
    copyFileSync(new URL('../src/runtime/member-slot.d.ts', import.meta.url), join(runtime, 'member-slot.d.ts'));
    const dependency = join(root, 'node_modules', 'shared-package');
    mkdirSync(dependency, { recursive: true });
    writeFileSync(join(dependency, 'package.json'), '{"type":"module","exports":"./index.js"}');
    writeFileSync(join(dependency, 'index.js'), 'export const shared = {};');
    copyFileSync(new URL('./neutral-member-worker.mjs', import.meta.url), join(root, 'worker.mjs'));
    const child = spawnSync('node', ['worker.mjs'], { cwd: root, encoding: 'utf8', timeout: 5_000 });
    expect(child.stderr).toBe('');
    expect(child.status).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
