// Synthetic file errors only; no watcher, child process or actor.
import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { combineActorLockCleanupFailure, readOwnedFile } from '../src/cli.ts';

test('only module-created cleanup summaries carry safe detail through an outer failure', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-migration-detail-'));
  try {
    const file = path.join(root, 'synthetic.ts');
    await writeFile(file, 'synthetic');
    const primary = Object.assign(new Error('private synthetic detail'), { code:'EIO' });
    const branded = await readOwnedFile(file, 1024, {
      read: async () => { throw primary; },
      close: async (handle) => { await handle.close(); throw new Error('private close detail'); },
    }).then(() => undefined, (error: unknown) => error);
    expect(branded).toBeInstanceOf(AggregateError);
    const combined = combineActorLockCleanupFailure(branded, new Error('private lock detail'));
    expect(combined.cause).toBe(branded);
    expect(combined.message).toContain('EIO');
    expect(combined.message).toContain('handle close is uncertain');
    expect(combined.message).not.toContain('private');
    expect(combined.message).not.toContain(root);

    let getters = 0, traps = 0;
    const forged = Object.create(Object.getPrototypeOf(branded));
    Object.defineProperty(forged, 'message', { get() { getters++; return 'private forged detail'; } });
    Object.defineProperty(forged, 'errors', { get() { getters++; return []; } });
    const forgedResult = combineActorLockCleanupFailure(forged, new Error('private'));
    expect(forgedResult.message).toContain('non-Error failure');
    expect(forgedResult.message).not.toContain('private');
    expect(getters).toBe(0);
    const proxy = new Proxy(branded, { getPrototypeOf(target) { traps++; return Reflect.getPrototypeOf(target); },
      get(target, key, receiver) { traps++; return Reflect.get(target, key, receiver); } });
    expect(combineActorLockCleanupFailure(proxy, new Error('private')).message).toContain('uninspectable failure');
    expect(traps).toBe(0);
    const nested = new AggregateError([], 'private aggregate');
    Object.defineProperty(nested, 'errors', { value:new Proxy([], {
      getOwnPropertyDescriptor(target, key) { traps++; return Reflect.getOwnPropertyDescriptor(target, key); },
    }) });
    expect(combineActorLockCleanupFailure(nested, new Error('private')).message).toContain('uninspectable failure');
    expect(traps).toBe(0);
    const hostilePrototype = new Proxy(Error.prototype, {
      getPrototypeOf(target) { traps++; return Reflect.getPrototypeOf(target); },
      getOwnPropertyDescriptor(target, key) { traps++; return Reflect.getOwnPropertyDescriptor(target, key); },
    });
    const hostile = Object.assign(new Error('private prototype detail'), { code:'EIO' });
    Object.setPrototypeOf(hostile, hostilePrototype);
    const hostileCombined = combineActorLockCleanupFailure(hostile, new Error('private'));
    expect(hostileCombined.cause).toBe(hostile);
    expect(hostileCombined.message).toContain('uninspectable failure');
    expect(hostileCombined.message).not.toContain('private');
    expect(traps).toBe(0);
    const stripped = Object.assign(new Error('private stripped detail'), { code:'EIO' });
    Object.setPrototypeOf(stripped, null);
    const strippedCombined = combineActorLockCleanupFailure(stripped, new Error('private'));
    expect(strippedCombined.message).toContain('uninspectable failure');
    expect(strippedCombined.message).not.toContain('private');
    const reparentedAggregate = new AggregateError([Object.assign(new TypeError('private'), { code:'EIO' })], 'private');
    Object.setPrototypeOf(reparentedAggregate, Error.prototype);
    const aggregateCombined = combineActorLockCleanupFailure(reparentedAggregate, new Error('private'));
    expect(aggregateCombined.message).toContain('TypeError (EIO)');
    expect(aggregateCombined.message).not.toContain('private');
    const ordinary = Object.assign(new TypeError('private ordinary detail'), { code:'EIO' });
    Object.defineProperty(ordinary, Symbol.toStringTag, { get() { traps++; return 'Error'; } });
    const ordinaryCombined = combineActorLockCleanupFailure(ordinary, new Error('private'));
    expect(ordinaryCombined.message).toContain('TypeError (EIO)');
    expect(ordinaryCombined.message).not.toContain('private');
    expect(traps).toBe(0);
  } finally { await rm(root, { recursive:true, force:true }); }
});
