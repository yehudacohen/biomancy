import * as Effect from 'effect/Effect';
import { havePropsChanged, isResolved } from 'alchemy/Diff';
import * as Provider from 'alchemy/Provider';
import { Resource, type Resource as AlchemyResource } from 'alchemy/Resource';

/** Alchemy's build output hash is an input to the runtime adapter, not the host artifact ID. */
export interface ComponentBuild {
  readonly directory: string;
  readonly buildHash: string | undefined;
}
export interface ProgramProps {
  readonly targetId: string;
  readonly programRevision: string;
  readonly components: Readonly<Record<string, ComponentBuild>>;
}
export interface ProgramObservation {
  readonly targetId: string;
  readonly [key: string]: unknown;
}
/** The caller supplies authenticated target observation and update operations.
 *  Credentials belong to the adapter, never the resource properties or state.
 */
export interface ProgramAdapter {
  isCurrent(desired: ProgramProps, previous?: ProgramObservation, signal?: AbortSignal): Promise<boolean>;
  apply(desired: ProgramProps, previous?: ProgramObservation, signal?: AbortSignal): Promise<ProgramObservation>;
}
/** Interruption stops later requests, but a dispatched effect may still complete. */
export class ProgramInterruptedError extends Error {
  constructor() { super('Program reconciliation interrupted; a dispatched request may still have reached the target'); }
}
/** A conflicting operation is still running in this provider instance. */
export class ProgramOperationBusyError extends Error {
  constructor() { super('Another operation in this program provider is still running'); }
}
/** This instance cannot start another adapter operation without its owner. */
export class ProgramOperationFencedError extends Error {
  constructor() { super('This program provider is fenced; the owning controller must establish the next operation'); }
}
export function throwIfProgramInterrupted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ProgramInterruptedError();
}
interface ProgramResource extends AlchemyResource<
  'Biomancy.TypeScriptProgram', ProgramProps,
  { readonly desired: ProgramProps; readonly observation: ProgramObservation }
> {}
export const TypeScriptProgram = Resource<ProgramResource>('Biomancy.TypeScriptProgram');

export function programProvider(adapter: ProgramAdapter) {
  // This is a local overlap fence, not writer authority or proof that a
  // remote effect or a state commit has settled. In particular, a new
  // provider instance does not inherit this instance's pending operations.
  // The adapter may encapsulate one transport shared by more than one target
  // name. Guard the whole instance rather than treating input strings as
  // proof that two calls reach different actors.
  const state = { readers: 0, writer: false, fenced: false };
  const begin = (write: boolean) => {
    if (state.fenced) throw new ProgramOperationFencedError();
    if (state.writer || state.readers > 0) throw new ProgramOperationBusyError();
    if (write) state.writer = true; else state.readers++;
    let ended = false;
    return {
      fence: () => { state.fenced = true; },
      end: () => {
        if (ended) return;
        ended = true;
        if (write) state.writer = false; else state.readers--;
      },
    };
  };
  return Provider.succeed(TypeScriptProgram, {
    list: () => Effect.succeed([]),
    diff: ({ olds, news, output }) => {
      if (!output || !isResolved(news)) return Effect.succeed(undefined);
      if (havePropsChanged(olds, news)) return Effect.succeed({ action: 'update' as const });
      return Effect.tryPromise({
        try: async (signal) => {
          throwIfProgramInterrupted(signal);
          const operation = begin(false);
          try {
            const current = await adapter.isCurrent(news as ProgramProps, output.observation, signal);
            throwIfProgramInterrupted(signal);
            return current;
          } finally { operation.end(); }
        },
        catch: (cause) => cause,
      }).pipe(Effect.map((current) => ({ action: current ? 'noop' as const : 'update' as const })));
    },
    reconcile: ({ news, output }) => Effect.tryPromise({
      try: async (signal) => {
        throwIfProgramInterrupted(signal);
        const operation = begin(true);
        let dispatched = false;
        try {
          for (const [name, component] of Object.entries(news.components)) {
            if (!component.buildHash) throw new Error(`Missing Alchemy build output hash for ${name}`);
          }
          dispatched = true;
          const observation = await adapter.apply(news, output?.observation, signal);
          throwIfProgramInterrupted(signal);
          if (observation.targetId !== news.targetId) throw new Error('Observed target does not match configured target');
          return { desired: news, observation };
        } catch (error) {
          if (dispatched) operation.fence();
          throw error;
        } finally { operation.end(); }
      },
      catch: (cause) => cause,
    }),
    // Removing state must not silently abandon live components.
    delete: () => Effect.fail(new Error('Program deletion is not supported')),
  });
}
