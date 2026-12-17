/** Biomancy's worker-side member replacement. No Alchemy, Effect or framework types. */

export interface MemberVersion {
  /** `null` only for an expected version whose artifact the caller did not record. */
  readonly artifactId: string | null;
  readonly generation: number;
}

export interface MemberSnapshot<Handler> extends MemberVersion {
  readonly artifactId: string;
  readonly handler: Handler;
}

/** Taken at request entry; release after all work using this handler settles. */
export interface MemberLease<Handler> {
  readonly snapshot: Readonly<MemberSnapshot<Handler>>;
  release(): void;
}

export interface MemberCandidate<Closure extends object> {
  readonly artifactId: string;
  readonly compatibilityId: string;
  /** Resolved and verified by the caller; opaque to the slot. */
  readonly dependencyClosure: Closure;
}

export interface MemberReplacement<Handler, Closure extends object> {
  readonly expected: MemberVersion;
  readonly candidate: MemberCandidate<Closure>;
  readonly load: (closure: Closure) => Handler | Promise<Handler>;
  /** Checked before loading and synchronously before switching. */
  readonly isCurrent: () => boolean;
}

/** A short plain-text reason for logs; never module text or values. */
export type MemberDetail = { readonly detail?: string };

export type MemberReplacementResult =
  | { readonly kind: 'replaced'; readonly current: MemberVersion; readonly drained: Promise<void> }
  | { readonly kind: 'unchanged'; readonly current: MemberVersion }
  | ({ readonly kind: 'stale'; readonly current: MemberVersion } & MemberDetail)
  | ({ readonly kind: 'restart-required'; readonly reason: 'process' | 'compatibility' } & MemberDetail);

/** The serializable form a delivery channel sends back. */
export type MemberUpdateResult =
  | Readonly<{ kind: 'replaced' | 'unchanged'; current: MemberVersion }>
  | (Readonly<{ kind: 'stale'; current: MemberVersion }> & MemberDetail)
  | (Readonly<{ kind: 'restart-required'; reason: 'process' | 'compatibility' }> & MemberDetail);

/** One callable in one worker. The worker supplies call arguments and context. */
export interface MemberSlot<Handler, Closure extends object = object> {
  snapshot(): Readonly<MemberSnapshot<Handler>>;
  acquire(): MemberLease<Handler>;
  /** Rejects on invalid input, owner loss or a failed load; reports stale generations. */
  replace(request: MemberReplacement<Handler, Closure>): Promise<MemberReplacementResult>;
}

export interface MemberDefinition<Handler> {
  readonly compatibilityId: string;
  readonly initial: MemberSnapshot<Handler>;
}

export declare function createMemberSlot<Handler, Closure extends object = object>(
  definition: MemberDefinition<Handler>,
): MemberSlot<Handler, Closure>;

/** Throw from a loader to decline with this message as the `detail`. */
export declare class MemberLoadRefused extends Error {}

/** `slot.replace` that never throws: any failure is `restart-required` (`process`) with a `detail`. */
export declare function receiveMember<Handler, Closure extends object>(
  slot: MemberSlot<Handler, Closure>,
  replacement: MemberReplacement<Handler, Closure>,
): Promise<MemberReplacementResult>;

/** One update as any delivery channel decodes it. */
export interface MemberDelivery<Closure extends object> {
  readonly memberId: string;
  readonly expected: MemberVersion;
  readonly candidate: MemberCandidate<Closure>;
}

export interface MemberReceiver<Closure extends object> {
  /** Never throws; the result is safe to serialize back over the channel. */
  receive(delivery: MemberDelivery<Closure>, isCurrent: () => boolean): Promise<MemberUpdateResult>;
}

/** The worker end of a delivery channel: finds the slot by member ID and loads through `load`. */
export declare function createMemberReceiver<Handler, Closure extends object>(options: {
  readonly slots: { get(memberId: string): MemberSlot<Handler, Closure> | undefined };
  readonly load: (closure: Closure) => Handler | Promise<Handler>;
}): MemberReceiver<Closure>;

/** Imports an import-free ES module from its source text (a `data:` URL). */
export declare function importModuleSource(source: string): Promise<Record<string, unknown>>;
