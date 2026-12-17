import * as Effect from 'effect/Effect';
import { havePropsChanged, isResolved } from 'alchemy/Diff';
import * as Provider from 'alchemy/Provider';
import { Resource } from 'alchemy/Resource';

/** @param {unknown} value */
function identity(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\0\r\n]/.test(value);
}

/** @param {import('./member-update.js').MemberUpdateRequest} request
 * @returns {import('./member-update.js').MemberUpdateRequest} */
function copyMemberUpdate(request) {
  if (!request || typeof request !== 'object' || !identity(request.workerId) || !identity(request.memberId) ||
      !request.expected || !Number.isSafeInteger(request.expected.generation) || request.expected.generation < 0 ||
      !(request.expected.artifactId === null || identity(request.expected.artifactId)) ||
      !request.artifact || !identity(request.artifact.artifactId) || !identity(request.artifact.compatibilityId) ||
      !identity(request.artifact.reference)) throw new Error('Invalid member update');
  return Object.freeze({ workerId: request.workerId, memberId: request.memberId,
    expected: Object.freeze({ artifactId: request.expected.artifactId, generation: request.expected.generation }),
    artifact: Object.freeze({ artifactId: request.artifact.artifactId, compatibilityId: request.artifact.compatibilityId,
      reference: request.artifact.reference }) });
}

/** The ordinary outcome for anything this worker cannot install in place.
 * @param {string} detail a short reason the caller can log
 * @returns {import('./member-update.js').MemberUpdateResult} */
const replaceProcess = (detail) => ({ kind: 'restart-required', reason: 'process', detail });

/** @param {unknown} value */
function detailOf(value) {
  const detail = value && typeof value === 'object' ? Reflect.get(value, 'detail') : undefined;
  return typeof detail === 'string' && detail.length ? { detail: detail.slice(0, 200) } : {};
}

/** A copy of a consistent acknowledgement, or undefined for one this request cannot have produced.
 * @param {import('./member-update.js').MemberUpdateRequest} request
 * @param {unknown} value
 * @returns {import('./member-update.js').MemberUpdateResult | undefined} */
function memberUpdateResult(request, value) {
  const result = /** @type {Partial<{ kind: string, reason: string, current: { artifactId: unknown, generation: unknown } }>} */ (value);
  if (result?.kind === 'restart-required' && (result.reason === 'process' || result.reason === 'compatibility')) {
    return { kind: result.kind, reason: result.reason, ...detailOf(result) };
  }
  if (result?.kind !== 'replaced' && result?.kind !== 'unchanged' && result?.kind !== 'stale') return undefined;
  const current = result.current;
  if (!current || typeof current.generation !== 'number' || !Number.isSafeInteger(current.generation) || current.generation < 0 ||
      !(current.artifactId === null || identity(current.artifactId))) return undefined;
  const artifactId = /** @type {string | null} */ (current.artifactId), generation = current.generation;
  if (result.kind === 'replaced' && (artifactId !== request.artifact.artifactId ||
      generation !== request.expected.generation + 1)) return undefined;
  if (result.kind === 'unchanged' && (artifactId !== request.artifact.artifactId ||
      (request.expected.artifactId !== null && artifactId !== request.expected.artifactId) ||
      generation !== request.expected.generation)) return undefined;
  if (result.kind === 'stale' && artifactId === request.expected.artifactId &&
      generation === request.expected.generation) return undefined;
  return { kind: result.kind, current: { artifactId, generation }, ...(result.kind === 'stale' ? detailOf(result) : {}) };
}

/** @type {import('alchemy/Resource').ResourceClass<import('./member-update.js').MemberUpdateResource>} */
export const MemberUpdate = Resource('Biomancy.MemberUpdate');

/** Register inside the caller's existing stack and, if supplied, its exact scope.
 * @param {string} id
 * @param {import('alchemy/Input').PropsInput<import('./member-update.js').MemberUpdateRequest>} props
 * @param {{ readonly scope?: import('effect/Scope').Scope }} [options] */
export function memberUpdate(id, props, options) {
  return Effect.gen(function* () {
    if (options?.scope && (yield* Effect.scope) !== options.scope) throw new Error('Member update scope differs from the caller stack scope');
    return yield* MemberUpdate(id, props);
  });
}

/** The caller owns the live handle registry; handles never enter properties or state.
 * @param {import('./member-update.js').MemberUpdateHandles} handles */
export function memberUpdateProvider(handles) {
  if (!handles || typeof handles.get !== 'function') throw new Error('Invalid member update handles');
  return Provider.effect(MemberUpdate, Effect.gen(function* () {
    let closed = false;
    /** @type {WeakMap<import('./member-update.js').MemberUpdateHandle, { busy: boolean, fenced: boolean }>} */
    const states = new WeakMap();
    /** @type {Set<Promise<unknown>>} */
    const pending = new Set();
    yield* Effect.addFinalizer(() => Effect.promise(async () => {
      closed = true;
      const results = await Promise.allSettled([...pending]);
      const failure = results.find((result) => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
    }));
    return {
      diff: ({ olds, news, output }) => Effect.succeed(!output || !isResolved(news) ? undefined
        : { action: havePropsChanged(olds, news) ? /** @type {const} */ ('update') : /** @type {const} */ ('noop') }),
      // Ordinary outcomes are resource output, because a failed apply poisons the
      // caller's stack. Only invalid properties, interruption, scope closure and a
      // rejected delivery (the caller's lease loss) fail the apply.
      reconcile: ({ news }) => Effect.tryPromise({
        try: async (signal) => {
          const request = copyMemberUpdate(news);
          if (closed) throw new Error('Member update scope is closed');
          if (signal.aborted) throw new Error('Member update interrupted before delivery');
          const handle = handles.get(request.workerId);
          if (!handle || handle.workerId !== request.workerId || typeof handle.deliver !== 'function') {
            return replaceProcess('no live update handle for this worker');
          }
          const state = states.get(handle) ?? { busy: false, fenced: false };
          states.set(handle, state);
          if (state.fenced) return replaceProcess('update handle fenced after an earlier failed delivery');
          if (state.busy) return replaceProcess('update handle busy with another delivery');
          state.busy = true;
          const deliver = handle.deliver.bind(handle);
          const work = Promise.resolve().then(() => {
            if (closed) throw new Error('Member update scope is closed');
            if (signal.aborted) throw new Error('Member update interrupted before delivery');
            return handles.get(request.workerId) === handle ? deliver(request, signal) : undefined;
          });
          pending.add(work);
          /** @type {import('./member-update.js').MemberUpdateResult | undefined} */
          let accepted;
          let declined = 'worker handle changed during delivery';
          try {
            const result = await work;
            if (closed) throw new Error('Member update scope closed during delivery');
            if (signal.aborted) throw new Error('Member update interrupted after delivery');
            if (handles.get(request.workerId) === handle) {
              accepted = memberUpdateResult(request, result);
              declined = 'worker acknowledgement did not match the update';
            }
          } finally {
            // A handle that gave no usable answer is never trusted again.
            if (!accepted) state.fenced = true;
            state.busy = false; pending.delete(work);
          }
          return accepted ?? replaceProcess(declined);
        },
        catch: (cause) => cause,
      }),
      // The caller owns the worker and its lifetime; deletion only retires this state row.
      delete: () => Effect.void,
    };
  }));
}
