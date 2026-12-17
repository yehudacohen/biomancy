import assert from 'node:assert/strict';
import { createMemberReceiver, createMemberSlot, importModuleSource } from 'biomancy';
import { shared } from 'shared-package';

let started, finish;
const entered = new Promise((resolve) => { started = resolve; });
const blocked = new Promise((resolve) => { finish = resolve; });
const original = async (context) => {
  if (context.wait) { started(); await blocked; }
  return ['old', context.models, context.authority, shared];
};
const edited = createMemberSlot({ compatibilityId: 'query-v1', initial: { artifactId: 'old', generation: 1, handler: original } });
const sibling = createMemberSlot({ compatibilityId: 'query-v1', initial: { artifactId: 'sibling', generation: 1, handler: () => 'sibling' } });
const invoke = async (slot, context) => {
  const request = slot.acquire();
  assert.ok(request);
  try { return await request.snapshot.handler(context); }
  finally { request.release(); }
};

// A delivered import-free module receives the worker's existing values; nothing
// is resolved from disk.
const receiver = createMemberReceiver({ slots: new Map([['edited', edited], ['sibling', sibling]]),
  async load({ module }) { return (await importModuleSource(module)).default(shared); } });
const module = 'export default shared => context => ["new", context.models, context.authority, shared];';
const delivery = { memberId: 'edited', candidate: { artifactId: 'new', compatibilityId: 'query-v1', dependencyClosure: { module } } };

const context = { models: {}, authority: {}, wait: true };
const inFlight = invoke(edited, context);
await entered;
const replaced = await receiver.receive({ ...delivery, expected: { artifactId: 'old', generation: 1 } }, () => true);
assert.deepEqual(replaced, { kind: 'replaced', current: { artifactId: 'new', generation: 2 } });
const updated = await invoke(edited, context);
assert.equal(updated[0], 'new');
assert.equal(updated[1], context.models);
assert.equal(updated[2], context.authority);
assert.equal(updated[3], shared);
assert.equal(await invoke(sibling, {}), 'sibling');

const refused = { ...delivery.candidate, dependencyClosure: { module: 'throw new Error("must not load")' } };
assert.equal((await receiver.receive({ ...delivery, candidate: refused, expected: { artifactId: 'old', generation: 1 } },
  () => true)).kind, 'stale');
assert.equal((await receiver.receive({ ...delivery, candidate: { ...refused, compatibilityId: 'other-v1' },
  expected: replaced.current }, () => true)).kind, 'restart-required');
finish();
assert.deepEqual(await inFlight, ['old', context.models, context.authority, shared]);
