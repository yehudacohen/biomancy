import { expect, test } from 'bun:test';
import { makeLocalState, State, StateStoreError, type CreatedResourceState, type ReplacingResourceState, type StateService } from 'alchemy/State';
import * as Duration from 'effect/Duration';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Path from 'effect/Path';
import * as PlatformError from 'effect/PlatformError';
import * as Redacted from 'effect/Redacted';
import { verifiedLocalState, verifyStateWrites } from '../src/stack.ts';

// Only the in-memory filesystem below receives the paths made by LocalState.
function fakeFilesystem() {
  const files = new Map<string, string>();
  let fault: 'none' | 'write' | 'rename' = 'none';
  let corruptReads = false;
  let writeCount = 0;
  let onWrite: (() => void) | undefined;
  const missing = (method: string, file: string) => PlatformError.systemError({
    _tag: 'NotFound', module: 'FileSystem', method, pathOrDescriptor: file,
  });
  const fs = FileSystem.makeNoop({
    makeDirectory: () => Effect.void,
    writeFileString: (file, value) => Effect.suspend(() => {
      writeCount++;
      if (fault === 'write') return Effect.fail(missing('writeFileString', file));
      return Effect.sync(() => { files.set(file, value); onWrite?.(); });
    }),
    rename: (from, to) => Effect.suspend(() => {
      if (fault === 'rename' || !files.has(from)) return Effect.fail(missing('rename', from));
      return Effect.sync(() => { files.set(to, files.get(from)!); files.delete(from); });
    }),
    readFile: (file) => Effect.suspend(() => {
      const value = files.get(file);
      if (value === undefined) return Effect.fail(missing('readFile', file));
      return Effect.succeed(Buffer.from(corruptReads ? '{"private":"synthetic-secret' : value));
    }),
    remove: (file) => Effect.sync(() => { files.delete(file); }),
  });
  const layer = Layer.merge(Path.layer, Layer.succeed(FileSystem.FileSystem, fs));
  return {
    layer,
    fault: (value: typeof fault) => { fault = value; },
    corruptReads: () => { corruptReads = true; },
    onWrite: (callback: (() => void) | undefined) => { onWrite = callback; },
    writes: () => writeCount,
  };
}

const row = (revision: string): CreatedResourceState => ({
  status: 'created', fqn: 'example', logicalId: 'example', instanceId: 'synthetic-instance',
  resourceType: 'Synthetic.Resource', providerVersion: 0, namespace: undefined,
  downstream: [], bindings: [], props: { revision }, attr: { revision },
});
const key = { stack: 'synthetic', stage: 'local', fqn: 'example' };
const outputKey = { stack: key.stack, stage: key.stage };

test('pinned LocalState can acknowledge missing write or rename; verified state refuses both', async () => {
  for (const failure of ['write', 'rename'] as const) {
    const fake = fakeFilesystem();
    const raw = await Effect.runPromise(makeLocalState().pipe(Effect.provide(fake.layer)));
    const checked = verifyStateWrites(raw);
    fake.fault(failure);
    expect(await Effect.runPromise(raw.set({ ...key, value: row('next') }))).toEqual(row('next'));
    expect(await Effect.runPromise(raw.get(key))).toBeUndefined();
    expect(await Effect.runPromise(raw.setOutput({ ...outputKey, value: { revision: 'next' } }))).toEqual({ revision: 'next' });
    expect(await Effect.runPromise(raw.getOutput(outputKey))).toBeUndefined();
    await expect(Effect.runPromise(checked.set({ ...key, value: row('next') }))).rejects.toThrow('State readback is missing or differs');
    await expect(Effect.runPromise(checked.setOutput({ ...outputKey, value: { revision: 'next' } }))).rejects.toThrow('State readback is missing or differs');
  }
});

test('stale rows and outputs fail, while identical old bytes cannot reveal a failed write', async () => {
  const fake = fakeFilesystem();
  const raw = await Effect.runPromise(makeLocalState().pipe(Effect.provide(fake.layer)));
  const checked = verifyStateWrites(raw);
  await Effect.runPromise(checked.set({ ...key, value: row('old') }));
  await Effect.runPromise(checked.setOutput({ ...outputKey, value: { revision: 'old' } }));
  fake.fault('write');
  await expect(Effect.runPromise(checked.set({ ...key, value: row('new') }))).rejects.toThrow('State readback is missing or differs');
  await expect(Effect.runPromise(checked.setOutput({ ...outputKey, value: { revision: 'new' } }))).rejects.toThrow('State readback is missing or differs');
  expect((await Effect.runPromise(checked.set({ ...key, value: row('old') }))).attr.revision).toBe('old');
  expect(await Effect.runPromise(checked.setOutput({ ...outputKey, value: { revision: 'old' } }))).toEqual({ revision: 'old' });
});

test('preserves typed read failures without substituting a different store error', async () => {
  const fake = fakeFilesystem();
  const raw = await Effect.runPromise(makeLocalState().pipe(Effect.provide(fake.layer)));
  const readError = new StateStoreError({ message: 'synthetic store unavailable' });
  const checked = verifyStateWrites({ ...raw, get: () => Effect.fail(readError), getOutput: () => Effect.fail(readError) });
  const outcome = <T>(effect: Effect.Effect<T, StateStoreError>) => Effect.runPromise(effect.pipe(Effect.match({
    onFailure: (error) => error,
    onSuccess: () => undefined,
  })));
  expect(await outcome(checked.set({ ...key, value: row('next') }))).toBe(readError);
  expect(await outcome(checked.setOutput({ ...outputKey, value: { revision: 'next' } }))).toBe(readError);
});

test('the actual local-state layer verifies JSON codec values without disclosing them', async () => {
  const fake = fakeFilesystem();
  const checked = await Effect.runPromise(Effect.gen(function* () {
    return yield* yield* State;
  }).pipe(Effect.provide(verifiedLocalState()), Effect.provide(fake.layer)));
  const value = { date: new Date('2026-01-02T03:04:05.000Z'), duration: Duration.seconds(3),
    secret: Redacted.make('synthetic-secret'), array: [1, null, 'three'], omitted: undefined };
  await Effect.runPromise(checked.setOutput({ ...outputKey, value }));
  const observed = await Effect.runPromise(checked.getOutput(outputKey)) as typeof value;
  expect(observed.date.toISOString()).toBe(value.date.toISOString());
  expect(Duration.toSeconds(observed.duration)).toBe(3);
  expect(Redacted.value(observed.secret)).toBe('synthetic-secret');
  expect(observed.array).toEqual(value.array);
  expect(Object.hasOwn(observed, 'omitted')).toBe(false);
  fake.corruptReads();
  try {
    await Effect.runPromise(checked.setOutput({ ...outputKey, value }));
    throw new Error('Expected invalid readback to fail');
  } catch (error) {
    expect(String(error)).toContain('State value or readback cannot be verified');
    expect(String(error)).not.toContain('synthetic-secret');
  }
});

test('rejects caller mutation before dispatch without writing or changing the captured key', async () => {
  const fake = fakeFilesystem();
  const raw = await Effect.runPromise(makeLocalState().pipe(Effect.provide(fake.layer)));
  const checked = verifyStateWrites(raw);
  const current = row('first');
  const request = { ...key, value: current };
  const pending = checked.set(request);
  request.fqn = 'other';
  current.attr.revision = 'changed';
  await expect(Effect.runPromise(pending)).rejects.toThrow('State value changed');
  expect(fake.writes()).toBe(0);
  expect(await Effect.runPromise(raw.get(key))).toBeUndefined();
  expect(await Effect.runPromise(raw.get({ ...key, fqn: 'other' }))).toBeUndefined();
  const output = { revision: 'first' };
  const outputPending = checked.setOutput({ ...outputKey, value: output });
  output.revision = 'changed';
  await expect(Effect.runPromise(outputPending)).rejects.toThrow('State value changed');
  expect(fake.writes()).toBe(0);
});

test('a mutation during the write cannot alter the captured value that was stored', async () => {
  const fake = fakeFilesystem();
  const raw = await Effect.runPromise(makeLocalState().pipe(Effect.provide(fake.layer)));
  const checked = verifyStateWrites(raw);
  const current = row('first');
  const pending = checked.set({ ...key, value: current });
  fake.onWrite(() => { current.attr.revision = 'changed'; });
  await expect(Effect.runPromise(pending)).rejects.toThrow('State value changed');
  expect((await Effect.runPromise(raw.get(key)) as CreatedResourceState).attr.revision).toBe('first');
  const output = { revision: 'first' };
  const outputPending = checked.setOutput({ ...outputKey, value: output });
  fake.onWrite(() => { output.revision = 'changed'; });
  await expect(Effect.runPromise(outputPending)).rejects.toThrow('State value changed');
  expect(await Effect.runPromise(raw.getOutput(outputKey))).toEqual({ revision: 'first' });
});

test('unchanged replacement-shaped state and output retain their original return identity', async () => {
  const fake = fakeFilesystem();
  const raw = await Effect.runPromise(makeLocalState().pipe(Effect.provide(fake.layer)));
  const checked = verifyStateWrites(raw);
  const replacement: ReplacingResourceState = { ...row('next'), status: 'replacing', old: row('old'), deleteFirst: false };
  const request = { ...key, value: replacement };
  const pending = checked.set(request);
  request.fqn = 'other';
  expect(await Effect.runPromise(pending)).toBe(replacement);
  expect((await Effect.runPromise(raw.get(key)))?.status).toBe('replacing');
  expect(await Effect.runPromise(raw.get({ ...key, fqn: 'other' }))).toBeUndefined();
  const output = { revision: 'next' };
  expect(await Effect.runPromise(checked.setOutput({ ...outputKey, value: output }))).toBe(output);
});

test('unsupported undefined and inconsistent marker shapes are refused before writing', async () => {
  const fake = fakeFilesystem();
  const raw = await Effect.runPromise(makeLocalState().pipe(Effect.provide(fake.layer)));
  const checked = verifyStateWrites(raw);
  await expect(Effect.runPromise(checked.setOutput({ ...outputKey, value: undefined }))).rejects.toThrow('State value or readback cannot be verified');
  await expect(Effect.runPromise(checked.setOutput({ ...outputKey, value: { __redacted__: 'synthetic-secret', other: 'lost' } })))
    .rejects.toThrow('State value or readback cannot be verified');
  const cyclic: { next?: unknown } = {};
  cyclic.next = cyclic;
  await expect(Effect.runPromise(checked.setOutput({ ...outputKey, value: cyclic }))).rejects.toThrow('State value or readback cannot be verified');
  expect(fake.writes()).toBe(0);
});

// Appended only to the selected staged tests; the filesystem is in memory.
function localStateWriteFaultFilesystem() {
  const files = new Map<string, string>();
  let failure: 'none' | 'mkdir' | 'write' | 'rename' | 'denied-rename' | 'mixed' = 'none';
  let lastError: PlatformError.PlatformError | undefined;
  let reads = 0, removals = 0;
  const missing = (method: string, file: string, tag: 'NotFound' | 'PermissionDenied' = 'NotFound') => {
    lastError = PlatformError.systemError({ _tag: tag, module: 'FileSystem', method, pathOrDescriptor: file });
    return lastError;
  };
  const fs = FileSystem.makeNoop({
    makeDirectory: (name) => Effect.suspend(() => failure === 'mkdir'
      ? Effect.fail(missing('makeDirectory', name)) : Effect.void),
    writeFileString: (name, data) => Effect.suspend(() => {
      if (failure === 'write') return Effect.fail(missing('writeFileString', name));
      if (failure === 'mixed') return Effect.failCause(Cause.combine(
        Cause.fail(missing('writeFileString', name)), Cause.interrupt()));
      return Effect.sync(() => { files.set(name, data); });
    }),
    rename: (from, to) => Effect.suspend(() => {
      if (failure === 'rename') return Effect.fail(missing('rename', from));
      if (failure === 'denied-rename') return Effect.fail(missing('rename', from, 'PermissionDenied'));
      const value = files.get(from);
      if (value === undefined) return Effect.fail(missing('rename', from));
      return Effect.sync(() => { files.set(to, value); files.delete(from); });
    }),
    readFile: (name) => Effect.suspend(() => {
      reads++;
      const value = files.get(name);
      return value === undefined ? Effect.fail(missing('readFile', name)) : Effect.succeed(Buffer.from(value));
    }),
    remove: (name) => Effect.sync(() => { removals++; files.delete(name); }),
  });
  return {
    layer: Layer.merge(Path.layer, Layer.succeed(FileSystem.FileSystem, fs)),
    fail(value: typeof failure) { failure = value; lastError = undefined; },
    lastError: () => lastError,
    reads: () => reads,
    removals: () => removals,
    temporaryCount: () => [...files.keys()].filter((name) => name.endsWith('.tmp')).length,
  };
}

test('verified LocalState rejects failed writes even when old state is identical and retains the original error', async () => {
  for (const fault of ['mkdir', 'write', 'rename'] as const) {
    for (const target of ['row', 'output'] as const) {
      const fake = localStateWriteFaultFilesystem();
      const raw = await Effect.runPromise(makeLocalState().pipe(Effect.provide(fake.layer)));
      await Effect.runPromise(raw.set({ ...key, value: row('same') }));
      await Effect.runPromise(raw.setOutput({ ...outputKey, value: { revision: 'same' } }));
      const checked = await Effect.runPromise(Effect.gen(function* () { return yield* yield* State; }).pipe(
        Effect.provide(verifiedLocalState()), Effect.provide(fake.layer)));
      fake.fail(fault);
      const readsBefore = fake.reads(), removalsBefore = fake.removals();
      const operation: Effect.Effect<unknown, StateStoreError> = target === 'row'
        ? checked.set({ ...key, value: row('same') })
        : checked.setOutput({ ...outputKey, value: { revision: 'same' } });
      const error = await Effect.runPromise(operation.pipe(Effect.match({
        onFailure: (cause) => cause, onSuccess: () => undefined,
      })));
      expect(error).toBeInstanceOf(StateStoreError);
      expect(error?.message).toBe('Local state write failed; the write outcome is unconfirmed');
      expect(error?.cause).toBe(fake.lastError());
      expect(Object.getOwnPropertyDescriptor(error!, 'cause')?.enumerable).toBe(false);
      expect(fake.reads()).toBe(readsBefore);
      expect(fake.removals()).toBe(removalsBefore);
      if (fault === 'rename') expect(fake.temporaryCount()).toBe(1);
    }
  }
});

test('state write failures preserve a combined interruption without running cleanup', async () => {
  const fake = localStateWriteFaultFilesystem();
  const checked = await Effect.runPromise(Effect.gen(function* () { return yield* yield* State; }).pipe(
    Effect.provide(verifiedLocalState()), Effect.provide(fake.layer)));
  fake.fail('mixed');
  const result = await Effect.runPromiseExit(checked.setOutput({ ...outputKey, value: { revision: 'same' } }));
  if (!Exit.isFailure(result)) throw new Error('Expected state write failure');
  expect(Cause.hasInterrupts(result.cause)).toBe(true);
  const reason = result.cause.reasons.find(Cause.isFailReason);
  expect(reason?.error).toBeInstanceOf(StateStoreError);
  expect(reason?.error.cause).toBe(fake.lastError());
  expect(fake.removals()).toBe(0);
});

test('state codec failures keep the private original cause and a generic message', async () => {
  const fake = localStateWriteFaultFilesystem();
  const checked = await Effect.runPromise(Effect.gen(function* () { return yield* yield* State; }).pipe(
    Effect.provide(verifiedLocalState()), Effect.provide(fake.layer)));
  const original = new Error('synthetic-private-state');
  const value = Object.defineProperty({}, 'field', { enumerable: true, get() { throw original; } });
  const error = await Effect.runPromise(checked.setOutput({ ...outputKey, value }).pipe(Effect.match({
    onFailure: (cause) => cause, onSuccess: () => undefined,
  })));
  expect(error?.cause).toBe(original);
  expect(Object.getOwnPropertyDescriptor(error!, 'cause')?.enumerable).toBe(false);
  expect(String(error)).not.toContain('synthetic-private-state');
  expect(JSON.stringify(error)).not.toContain('synthetic-private-state');
});

test('readback defects keep the private original cause for row and output writes', async () => {
  for (const target of ['row', 'output'] as const) {
    const fake = localStateWriteFaultFilesystem();
    const raw = await Effect.runPromise(makeLocalState().pipe(Effect.provide(fake.layer)));
    const original = new Error('synthetic-private-readback');
    const checked = verifyStateWrites({ ...raw, get: () => Effect.die(original), getOutput: () => Effect.die(original) });
    const operation: Effect.Effect<unknown, StateStoreError> = target === 'row'
      ? checked.set({ ...key, value: row('same') })
      : checked.setOutput({ ...outputKey, value: { revision: 'same' } });
    const error = await Effect.runPromise(operation.pipe(Effect.match({
      onFailure: (cause) => cause, onSuccess: () => undefined,
    })));
    expect(error?.cause).toBe(original);
    expect(Object.getOwnPropertyDescriptor(error!, 'cause')?.enumerable).toBe(false);
    expect(String(error)).not.toContain('synthetic-private-readback');
    expect(JSON.stringify(error)).not.toContain('synthetic-private-readback');
  }
});

test('guarded LocalState preserves successful row and output writes', async () => {
  const fake = localStateWriteFaultFilesystem();
  const checked = await Effect.runPromise(Effect.gen(function* () { return yield* yield* State; }).pipe(
    Effect.provide(verifiedLocalState()), Effect.provide(fake.layer)));
  const current = row('success'), output = { revision: 'success' };
  expect(await Effect.runPromise(checked.set({ ...key, value: current }))).toBe(current);
  expect((await Effect.runPromise(checked.get(key)) as CreatedResourceState).attr.revision).toBe('success');
  expect(await Effect.runPromise(checked.setOutput({ ...outputKey, value: output }))).toBe(output);
  expect(await Effect.runPromise(checked.getOutput(outputKey))).toEqual(output);
  expect(fake.removals()).toBe(0);
});

test('guarded LocalState retains the original permission error and failed-rename temporary', async () => {
  const fake = localStateWriteFaultFilesystem();
  const checked = await Effect.runPromise(Effect.gen(function* () { return yield* yield* State; }).pipe(
    Effect.provide(verifiedLocalState()), Effect.provide(fake.layer)));
  fake.fail('denied-rename');
  const error = await Effect.runPromise(checked.setOutput({ ...outputKey, value: { revision: 'same' } }).pipe(Effect.match({
    onFailure: (cause) => cause, onSuccess: () => undefined,
  })));
  expect(error).toBeInstanceOf(StateStoreError);
  expect(error?.cause).toBe(fake.lastError());
  expect(fake.lastError()?.reason._tag).toBe('PermissionDenied');
  expect(fake.temporaryCount()).toBe(1);
  expect(fake.removals()).toBe(0);
});
