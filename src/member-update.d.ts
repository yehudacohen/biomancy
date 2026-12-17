/** Biomancy's stack-side member update: an Alchemy resource in the caller's stack. */
import type * as Effect from 'effect/Effect';
import type * as Layer from 'effect/Layer';
import type * as Scope from 'effect/Scope';
import type { PropsInput } from 'alchemy/Input';
import type { Provider } from 'alchemy/Provider';
import type { Resource, ResourceClass } from 'alchemy/Resource';
import type { MemberUpdateResult, MemberVersion } from './runtime/member-slot.js';

export type { MemberUpdateResult, MemberVersion } from './runtime/member-slot.js';

/** Resource properties: plain data only. The artifact is a reference the caller's
 * handle resolves to verified bytes; module bytes never enter state. */
export interface MemberUpdateRequest {
  readonly workerId: string;
  readonly memberId: string;
  readonly expected: MemberVersion;
  readonly artifact: Readonly<{ artifactId: string; compatibilityId: string; reference: string }>;
}

/** The caller's live delivery capability for one worker incarnation. Never in state.
 * Reject only when the caller has lost authority; ordinary declines are results. */
export interface MemberUpdateHandle {
  readonly workerId: string;
  deliver(update: MemberUpdateRequest, signal: AbortSignal): Promise<MemberUpdateResult>;
}

export interface MemberUpdateHandles {
  get(workerId: string): MemberUpdateHandle | undefined;
}

export type MemberUpdateResource = Resource<'Biomancy.MemberUpdate', MemberUpdateRequest, MemberUpdateResult>;

export declare const MemberUpdate: ResourceClass<MemberUpdateResource>;
/** Declare one update in the caller's current apply. A supplied scope must be the current one. */
export declare function memberUpdate(id: string, props: PropsInput<MemberUpdateRequest>, options?: {
  readonly scope?: Scope.Scope;
}): Effect.Effect<MemberUpdateResource, never, Provider<MemberUpdateResource> | Scope.Scope>;
/** The provider layer to merge into the caller's stack providers. */
export declare function memberUpdateProvider(handles: MemberUpdateHandles): Layer.Layer<Provider<MemberUpdateResource>>;
