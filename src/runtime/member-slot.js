/** @param {unknown} value */
function identity(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024;
}

/** @param {unknown} value */
function version(value) {
  if (!value || typeof value !== 'object') return false;
  const item = /** @type {Partial<import('./member-slot.js').MemberVersion>} */ (value);
  return typeof item.generation === 'number' && Number.isSafeInteger(item.generation) && item.generation >= 0 &&
    (item.artifactId === null || identity(item.artifactId));
}

/** @template Handler
 * @typedef {{ snapshot: Readonly<import('./member-slot.js').MemberSnapshot<Handler>>,
 * inFlight: number, retired: boolean, drained: Promise<void>, finish: () => void }} ActiveVersion */

/** @template {object} Closure, Handler
 * @typedef {import('./member-slot.js').MemberSlot<Handler, Closure>} CoreSlot */

/** @template Handler
 * @param {import('./member-slot.js').MemberSnapshot<Handler>} snapshot
 * @returns {ActiveVersion<Handler>} */
function activeVersion(snapshot) {
  /** @type {() => void} */
  let finish = () => {};
  /** @type {Promise<void>} */
  const drained = new Promise((resolve) => { finish = resolve; });
  return { snapshot: Object.freeze(snapshot), inFlight: 0, retired: false, drained, finish };
}

/**
 * @template {object} Closure, Handler
 * @implements {CoreSlot<Closure, Handler>}
 */
class MemberSlot {
  #compatibilityId;
  #current;

  /** @param {string} compatibilityId
   * @param {import('./member-slot.js').MemberSnapshot<Handler>} initial */
  constructor(compatibilityId, initial) {
    if (!identity(compatibilityId) || !version(initial) || initial.artifactId === null) {
      throw new Error('Invalid member slot');
    }
    this.#compatibilityId = compatibilityId;
    this.#current = activeVersion({ artifactId: initial.artifactId, generation: initial.generation, handler: initial.handler });
  }

  snapshot() { return this.#current.snapshot; }

  acquire() {
    const captured = this.#current;
    captured.inFlight++;
    let released = false;
    return Object.freeze({
      snapshot: captured.snapshot,
      release() {
        if (released) return;
        released = true;
        captured.inFlight--;
        if (captured.retired && captured.inFlight === 0) captured.finish();
      },
    });
  }

  /** @param {import('./member-slot.js').MemberVersion} expected
   * @param {Pick<import('./member-slot.js').MemberReplacement<Handler, Closure>['candidate'], 'artifactId' | 'compatibilityId'>} candidate
   * @param {() => boolean} isCurrent
   * @returns {{ result: import('./member-slot.js').MemberReplacementResult, priorState?: never, observed?: never } |
   * { result?: never, priorState: ActiveVersion<Handler>, observed: import('./member-slot.js').MemberVersion }} */
  #check(expected, candidate, isCurrent) {
    if (!version(expected) || !identity(candidate.artifactId) || !identity(candidate.compatibilityId)) {
      throw new Error('Invalid member replacement');
    }
    /** @type {unknown} */
    const currentness = isCurrent();
    if (currentness !== true) {
      if (currentness instanceof Promise) void currentness.catch(() => {});
      throw new Error('Member owner is not current');
    }
    const priorState = this.#current, prior = priorState.snapshot;
    const observed = Object.freeze({ artifactId: prior.artifactId, generation: prior.generation });
    if (observed.artifactId !== expected.artifactId || observed.generation !== expected.generation) {
      return { result: { kind: 'stale', current: observed,
        detail: `expected generation ${expected.generation}, worker has ${observed.generation}` } };
    }
    if (candidate.compatibilityId !== this.#compatibilityId) {
      return { result: { kind: 'restart-required', reason: 'compatibility', detail: 'compatibility changed' } };
    }
    if (observed.artifactId === candidate.artifactId) return { result: { kind: 'unchanged', current: observed } };
    if (observed.generation >= Number.MAX_SAFE_INTEGER) throw new Error('Member generation exhausted');
    return { priorState, observed };
  }

  /** @param {import('./member-slot.js').MemberReplacement<Handler, Closure>} request
   * @returns {Promise<import('./member-slot.js').MemberReplacementResult>} */
  async replace(request) {
    if (!request || typeof request !== 'object' || !request.expected || !request.candidate ||
        !request.candidate.dependencyClosure ||
        !['object', 'function'].includes(typeof request.candidate.dependencyClosure) ||
        typeof request.isCurrent !== 'function' || typeof request.load !== 'function') {
      throw new Error('Invalid member replacement');
    }
    const expected = { artifactId: request.expected.artifactId, generation: request.expected.generation };
    const candidate = { artifactId: request.candidate.artifactId, compatibilityId: request.candidate.compatibilityId };
    const dependencyClosure = request.candidate.dependencyClosure, isCurrent = request.isCurrent, load = request.load;
    const before = this.#check(expected, candidate, isCurrent);
    if (before.result) return before.result;
    const handler = await load(dependencyClosure);
    const checked = this.#check(expected, candidate, isCurrent);
    if (checked.result) return checked.result;
    const { priorState, observed } = checked;
    const next = activeVersion({ artifactId: candidate.artifactId, generation: observed.generation + 1, handler });
    this.#current = next;
    priorState.retired = true;
    if (priorState.inFlight === 0) priorState.finish();
    return { kind: 'replaced', current: Object.freeze({ artifactId: next.snapshot.artifactId, generation: next.snapshot.generation }),
      drained: priorState.drained };
  }
}

/** @template Handler
 * @template {object} [Closure=object]
 * @param {import('./member-slot.js').MemberDefinition<Handler>} definition
 * @returns {import('./member-slot.js').MemberSlot<Handler, Closure>} */
export function createMemberSlot(definition) {
  if (!definition || typeof definition !== 'object') throw new Error('Invalid member slot');
  return new MemberSlot(definition.compatibilityId, definition.initial);
}

export class MemberLoadRefused extends Error {}

/** A short reason for a declined delivery; no module text or unexpected error values.
 * @param {unknown} error */
function refusal(error) {
  if (error instanceof MemberLoadRefused) {
    return typeof error.message === 'string' && error.message.length > 0
      ? error.message.slice(0, 200)
      : 'member load refused';
  }
  if (error instanceof Error && typeof error.message === 'string' && error.message === 'Member owner is not current') {
    return 'update channel no longer current';
  }
  if (error instanceof Error) {
    const safeName =
      typeof error.name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)
        ? error.name
        : 'Error';
    return `load failed: ${safeName}`;
  }
  return 'load failed';
}

/** @template Handler
 * @template {object} Closure
 * @param {import('./member-slot.js').MemberSlot<Handler, Closure>} slot
 * @param {import('./member-slot.js').MemberReplacement<Handler, Closure>} replacement
 * @returns {Promise<import('./member-slot.js').MemberReplacementResult>} */
export async function receiveMember(slot, replacement) {
  try { return await slot.replace(replacement); }
  catch (error) {
    return { kind: /** @type {const} */ ('restart-required'), reason: /** @type {const} */ ('process'), detail: refusal(error) };
  }
}

/** @template Handler
 * @template {object} Closure
 * @param {{ readonly slots: { get(memberId: string): import('./member-slot.js').MemberSlot<Handler, Closure> | undefined },
 *   readonly load: (closure: Closure) => Handler | Promise<Handler> }} options
 * @returns {import('./member-slot.js').MemberReceiver<Closure>} */
export function createMemberReceiver({ slots, load }) {
  if (!slots || typeof slots.get !== 'function' || typeof load !== 'function') throw new Error('Invalid member receiver');
  return Object.freeze({
    /** @param {import('./member-slot.js').MemberDelivery<Closure>} delivery
     * @param {() => boolean} isCurrent
     * @returns {Promise<import('./member-slot.js').MemberUpdateResult>} */
    async receive(delivery, isCurrent) {
      try {
        if (!delivery || typeof delivery !== 'object' || typeof delivery.memberId !== 'string') {
          return { kind: 'restart-required', reason: 'process', detail: 'member is not registered in this worker' };
        }
        let slot;
        try {
          slot = slots.get(delivery.memberId);
        } catch {
          return { kind: 'restart-required', reason: 'process', detail: 'slot registry lookup failed' };
        }
        if (!slot) return { kind: 'restart-required', reason: 'process', detail: 'member is not registered in this worker' };
        const result = await receiveMember(slot, { expected: delivery.expected, candidate: delivery.candidate, load, isCurrent });
        // The drain promise stays in the worker; the channel gets plain data.
        if (result.kind === 'replaced' || result.kind === 'unchanged') return { kind: result.kind, current: result.current };
        return result;
      } catch (error) {
        return { kind: 'restart-required', reason: 'process', detail: refusal(error) };
      }
    },
  });
}

/** @param {string} source */
export async function importModuleSource(source) {
  if (typeof source !== 'string' || !source.length) throw new MemberLoadRefused('module source is empty');
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
}
