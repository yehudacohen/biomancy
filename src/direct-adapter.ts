import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
// Bun 1.3.10 maps the bare specifier to a compatibility shim rather than the
// installed dispatcher. This public package entry resolves the pinned module.
import { Agent, fetch as directFetch, type Response as DirectResponse } from 'undici/index.js';
import { declarationDigest } from './compiler.ts';
import { artifactId, type ArtifactFiles } from './runtime/host.ts';
import { ProgramInterruptedError, throwIfProgramInterrupted, type ProgramAdapter, type ProgramObservation, type ProgramProps } from './program.ts';
import { guardConvergence, type BeforeEffect } from './source-current.ts';

/** The host protocol is transport-neutral; callers must supply a trusted transport. */
export type HostRequest =
  | { operation: 'status'; expectedInstanceId?: string }
  | { operation: 'prepare'; body: Record<string, unknown> }
  | { operation: 'activate'; body: Record<string, unknown> };

export interface HostTransport {
  /** The transport owns authentication, route binding, timeouts and bounded response decoding. */
  request(request: HostRequest, signal?: AbortSignal): Promise<unknown>;
}

/** The request may have reached the host, but its outcome was not observed. */
export class HostTransportUncertainError extends Error {
  constructor() { super('Target request failed or timed out'); }
}

/** A dispatched effect may still finish; do not automatically re-observe it. */
export class HostTransportUnsettledEffectError extends HostTransportUncertainError {
  readonly cause?: unknown;
  constructor(cause?: unknown) {
    super();
    this.message = 'Target effect may still be in flight; retain custody until settled';
    this.cause = cause;
  }
}

/** Dispatcher cleanup failed; the adapter must not re-observe automatically. */
export class HostTransportCleanupError extends Error {
  readonly cause: unknown;
  constructor(requestError?: unknown) {
    super('Target transport cleanup failed; its settlement is unknown');
    this.cause = requestError;
  }
}

/** Another operation using this adapter instance has not settled. */
export class AdapterOperationBusyError extends Error {
  constructor() { super('Another operation in this adapter is still running'); }
}

/** This instance cannot be reused until its owner establishes a new operation. */
export class AdapterOperationFencedError extends Error {
  constructor() { super('This adapter is fenced; the owning controller must establish the next operation'); }
}

/** An HTTP response to this operation from the transport's authenticated route. */
export class HostTransportHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Target request failed (${status})`);
    if (!Number.isInteger(status) || status < 100 || status > 599) throw new TypeError('Invalid HTTP status');
    this.status = status;
  }
}

/** A caller-attested exact live binding eligible for observation-only recovery. */
interface MatchingAdditionRecovery {
  readonly targetId: string;
  readonly instanceId: string;
  readonly component: string;
  readonly artifactId: string;
  readonly generation: number;
  readonly runtimeId: string;
  readonly interfaceVersion: "biomancy.component/v1";
}

/**
 * Direct target only; the host must implement generation-aware CAS protocol v2.
 * The output workspace is trusted, exclusively owned, and has no concurrent
 * writers during a reconcile. Path rechecks are not a hostile-writer sandbox.
 */
interface DirectAdapterOptions {
  endpoint: string;
  token: string;
  projectDir: string;
  timeoutMs?: number;
  /** Required to recover an initial partial apply from matching live artifacts. */
  exclusiveTarget?: boolean;
  /** Best-effort source-currentness check; it cannot make effects atomic. */
  beforeEffect?: BeforeEffect;
  /** Explicit caller attestation for a matching unrecorded addition. */
  recoverMatchingAddition?: MatchingAdditionRecovery;
}

/**
 * Reconciliation using an explicitly trusted host-protocol transport. The
 * caller owns its authentication, route binding, timeouts and error meaning.
 */
interface TransportAdapterOptions {
  projectDir: string;
  transport: HostTransport;
  /** Caller declares it has established exclusive authority to update the target. */
  exclusiveWriter: true;
  exclusiveTarget?: boolean;
  /** Check captured source and tool inputs before effects and before returning convergence. */
  beforeEffect: BeforeEffect;
  /** Explicit caller attestation for a matching unrecorded addition. */
  recoverMatchingAddition?: MatchingAdditionRecovery;
}

type AdapterCoreOptions = Omit<TransportAdapterOptions, 'exclusiveWriter' | 'beforeEffect'> & {
  beforeEffect?: BeforeEffect;
};

type Binding = {
  artifactId: string;
  generation: number;
  runtimeId: string;
  interfaceVersion: string;
};
type Status = {
  protocolVersion: 'biomancy.host/v2';
  targetId: string;
  instanceId: string;
  components: Record<string, Binding>;
};
type Candidate = {
  component: string;
  root: string;
  directory: string;
  directories: DirectoryIdentity[];
  buildHash: string;
  entry: string;
  files: ArtifactFiles;
  artifactId: string;
  interfaceDigest: string;
  manifestDigest: string;
};
type DirectoryIdentity = { path: string; dev: number; ino: number };
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const namePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Only complete, owned prior fields can establish a managed observation. */
function isPriorBinding(value: unknown): value is Binding & { interfaceDigest: string } {
  return isObject(value) && ['artifactId', 'generation', 'runtimeId', 'interfaceVersion', 'interfaceDigest']
    .every((name) => Object.hasOwn(value, name)) &&
    typeof value.artifactId === 'string' && digestPattern.test(value.artifactId) &&
    Number.isSafeInteger(value.generation) && (value.generation as number) >= 1 &&
    typeof value.runtimeId === 'string' && !!value.runtimeId &&
    value.interfaceVersion === 'biomancy.component/v1' &&
    typeof value.interfaceDigest === 'string' && digestPattern.test(value.interfaceDigest);
}

function captureRecovery(value: unknown): MatchingAdditionRecovery | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value) || !['targetId', 'instanceId', 'component', 'artifactId', 'generation', 'runtimeId', 'interfaceVersion']
    .every((name) => Object.hasOwn(value, name))) throw new Error('Invalid matching-addition attestation');
  // Copy primitive values so mutating the caller's object cannot change its scope.
  const result = { targetId: value.targetId, instanceId: value.instanceId, component: value.component,
    artifactId: value.artifactId, generation: value.generation, runtimeId: value.runtimeId, interfaceVersion: value.interfaceVersion };
  if (typeof result.targetId !== 'string' || !result.targetId ||
      typeof result.instanceId !== 'string' || !result.instanceId ||
      typeof result.component !== 'string' || !namePattern.test(result.component) ||
      typeof result.artifactId !== 'string' || !digestPattern.test(result.artifactId) ||
      !Number.isSafeInteger(result.generation) || (result.generation as number) < 1 ||
      typeof result.runtimeId !== 'string' || !result.runtimeId ||
      result.interfaceVersion !== 'biomancy.component/v1') throw new Error('Invalid matching-addition attestation');
  return result as MatchingAdditionRecovery;
}

function sameBinding(left: Binding, right: Binding | undefined): boolean {
  return !!right && left.artifactId === right.artifactId && left.generation === right.generation &&
    left.runtimeId === right.runtimeId && left.interfaceVersion === right.interfaceVersion;
}

type CapturedPrior = { targetId: string; instanceId: string;
  components: Record<string, Binding & { interfaceDigest: string }> };

/** Copy persisted ownership synchronously, before any caller can mutate it across an await. */
function capturePrior(value: ProgramObservation | undefined, targetId: string): CapturedPrior | undefined {
  if (value === undefined) return undefined;
  const invalidRoot = () => new Error('Prior managed component ownership is unavailable');
  const invalidBinding = () => new Error('Prior component observation is unverified');
  const own = (record: Record<string, unknown>, name: string, invalid: () => Error): unknown => {
    const item = Object.getOwnPropertyDescriptor(record, name);
    if (!item || !item.enumerable || !Object.hasOwn(item, 'value')) throw invalid();
    return item.value;
  };
  if (!isObject(value)) throw invalidRoot();
  const target = own(value, 'targetId', invalidRoot);
  const instance = own(value, 'instanceId', invalidRoot);
  const components = own(value, 'components', invalidRoot);
  if (target !== targetId || typeof instance !== 'string' || !instance || !isObject(components)) throw invalidRoot();
  const names = Object.keys(components).sort();
  if (names.length > 128 || names.some((name) => !namePattern.test(name)) ||
      Object.getOwnPropertyNames(components).length !== names.length || Object.getOwnPropertySymbols(components).length) {
    throw invalidRoot();
  }
  const bindings: Array<[string, Binding & { interfaceDigest: string }]> = [];
  for (const name of names) {
    const entry = own(components, name, invalidBinding);
    if (!isObject(entry)) throw invalidBinding();
    const binding = { artifactId: own(entry, 'artifactId', invalidBinding), generation: own(entry, 'generation', invalidBinding),
      runtimeId: own(entry, 'runtimeId', invalidBinding), interfaceVersion: own(entry, 'interfaceVersion', invalidBinding),
      interfaceDigest: own(entry, 'interfaceDigest', invalidBinding) };
    if (!isPriorBinding(binding)) throw invalidBinding();
    bindings.push([name, binding]);
  }
  return { targetId, instanceId: instance, components: Object.fromEntries(bindings) };
}

// Recovery accepts only plain serializable records so Alchemy state encoding
// cannot classify them as resources or invoke caller-supplied toJSON methods.
function ordinaryRecord(value: unknown): value is Record<string, unknown> {
  if (!isObject(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownedData(record: Record<string, unknown>, name: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, name);
  if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error('Invalid recovery input');
  return descriptor.value;
}

function ownedNames(record: Record<string, unknown>): string[] {
  const names = Object.keys(record).sort();
  if (Object.getOwnPropertyNames(record).length !== names.length || Object.getOwnPropertySymbols(record).length !== 0) {
    throw new Error('Invalid recovery input');
  }
  return names;
}

function requireKeys(record: Record<string, unknown>, required: string[], optional: string[] = []): string[] {
  const names = ownedNames(record);
  if (required.some((name) => !names.includes(name)) ||
      names.some((name) => !required.includes(name) && !optional.includes(name))) throw new Error('Invalid recovery input');
  return names;
}

/** Capture only the serializable values that determine the desired program. */
function captureDesiredInputs(value: ProgramProps) {
  try {
    if (!ordinaryRecord(value)) throw new Error();
    requireKeys(value, ['targetId', 'programRevision', 'components']);
    const targetId = ownedData(value, 'targetId');
    const programRevision = ownedData(value, 'programRevision');
    const components = ownedData(value, 'components');
    if (typeof targetId !== 'string' || !targetId || typeof programRevision !== 'string' || !programRevision ||
        !ordinaryRecord(components)) throw new Error();
    const names = ownedNames(components);
    if (!names.length || names.length > 128 || names.some((name) => !namePattern.test(name)) ||
        (names.includes('Type') && names.includes('FQN'))) throw new Error();
    const builds: Array<[string, { directory: string; buildHash: string }]> = [];
    for (const name of names) {
      const entry = ownedData(components, name);
      if (!ordinaryRecord(entry)) throw new Error();
      requireKeys(entry, ['directory', 'buildHash']);
      const directory = ownedData(entry, 'directory');
      const buildHash = ownedData(entry, 'buildHash');
      if (typeof directory !== 'string' || !directory || typeof buildHash !== 'string' || !/^[a-f0-9]{64}$/.test(buildHash)) {
        throw new Error();
      }
      builds.push([name, { directory, buildHash }]);
    }
    return { desired: { targetId, programRevision, components: Object.fromEntries(builds) } as ProgramProps,
      signature: JSON.stringify([targetId, programRevision, builds]) };
  } catch {
    throw new Error('Invalid desired program');
  }
}

function assertDesiredInputsCurrent(value: ProgramProps, signature: string): void {
  let current: ReturnType<typeof captureDesiredInputs>;
  try { current = captureDesiredInputs(value); }
  catch { throw new Error('Desired program changed during reconciliation'); }
  if (current.signature !== signature) throw new Error('Desired program changed during reconciliation');
}

function priorSignature(value: CapturedPrior | undefined): string {
  return JSON.stringify(value === undefined ? null : [value.targetId, value.instanceId,
    Object.entries(value.components).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]);
}

function assertPriorInputsCurrent(value: ProgramObservation | undefined, targetId: string, signature: string): void {
  let current: CapturedPrior | undefined;
  try { current = capturePrior(value, targetId); }
  catch { throw new Error('Prior observation changed during reconciliation'); }
  if (priorSignature(current) !== signature) throw new Error('Prior observation changed during reconciliation');
}

// The final source-currentness callback runs outside the core. Check inputs
// after that callback too, without substituting for the per-effect checks.
function guardProgramInputs(adapter: ProgramAdapter): ProgramAdapter {
  return {
    async isCurrent(desired, previous, signal) {
      throwIfProgramInterrupted(signal);
      const input = captureDesiredInputs(desired);
      let prior: CapturedPrior | undefined;
      try { prior = capturePrior(previous, input.desired.targetId); } catch { return false; }
      const signature = priorSignature(prior);
      const current = await adapter.isCurrent(desired, previous, signal);
      throwIfProgramInterrupted(signal);
      assertDesiredInputsCurrent(desired, input.signature);
      assertPriorInputsCurrent(previous, input.desired.targetId, signature);
      return current;
    },
    async apply(desired, previous, signal) {
      throwIfProgramInterrupted(signal);
      const input = captureDesiredInputs(desired);
      const prior = capturePrior(previous, input.desired.targetId);
      const signature = priorSignature(prior);
      const result = await adapter.apply(desired, previous, signal);
      throwIfProgramInterrupted(signal);
      assertDesiredInputsCurrent(desired, input.signature);
      assertPriorInputsCurrent(previous, input.desired.targetId, signature);
      return result;
    },
  };
}

function assertRecoveryStatus(status: Status): void {
  for (const binding of Object.values(status.components)) {
    if (!ordinaryRecord(binding)) throw new Error('Invalid recovery input');
    const keys = requireKeys(binding, ['artifactId', 'generation', 'runtimeId', 'interfaceVersion'], ['activationCount']);
    if (keys.includes('activationCount')) {
      const count = ownedData(binding, 'activationCount');
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) throw new Error('Invalid recovery input');
    }
  }
}

function captureRecoveryInputs(desired: ProgramProps, previous: ProgramObservation | undefined) {
  if (!ordinaryRecord(desired) || !ordinaryRecord(previous)) throw new Error('Invalid recovery input');
  requireKeys(desired, ['targetId', 'programRevision', 'components']);
  requireKeys(previous, ['targetId', 'instanceId', 'components']);
  const targetId = ownedData(desired, 'targetId');
  const programRevision = ownedData(desired, 'programRevision');
  const components = ownedData(desired, 'components');
  const previousTargetId = ownedData(previous, 'targetId');
  const instanceId = ownedData(previous, 'instanceId');
  const managed = ownedData(previous, 'components');
  if (typeof targetId !== 'string' || !targetId || typeof programRevision !== 'string' || !programRevision ||
      typeof previousTargetId !== 'string' || !previousTargetId || typeof instanceId !== 'string' || !instanceId ||
      !ordinaryRecord(components) || !ordinaryRecord(managed)) throw new Error('Invalid recovery input');
  const names = ownedNames(components);
  const priorNames = ownedNames(managed);
  if (!names.length || names.length > 128 || priorNames.length > 128 ||
      [...names, ...priorNames].some((name) => !namePattern.test(name)) ||
      (names.includes('Type') && names.includes('FQN')) ||
      (priorNames.includes('Type') && priorNames.includes('FQN'))) throw new Error('Invalid recovery input');
  const builds: Array<[string, { directory: string; buildHash: string }]> = [];
  for (const name of names) {
    const item = ownedData(components, name);
    if (!ordinaryRecord(item)) throw new Error('Invalid recovery input');
    requireKeys(item, ['directory', 'buildHash']);
    const directory = ownedData(item, 'directory');
    const buildHash = ownedData(item, 'buildHash');
    if (typeof directory !== 'string' || !directory || typeof buildHash !== 'string' || !/^[a-f0-9]{64}$/.test(buildHash)) {
      throw new Error('Invalid recovery input');
    }
    builds.push([name, { directory, buildHash }]);
  }
  const bindings: Array<[string, Binding & { interfaceDigest: string; activationCount?: number }]> = [];
  for (const name of priorNames) {
    const item = ownedData(managed, name);
    if (!ordinaryRecord(item)) throw new Error('Invalid recovery input');
    const keys = requireKeys(item, ['artifactId', 'generation', 'runtimeId', 'interfaceVersion', 'interfaceDigest'], ['activationCount']);
    const binding = { artifactId: ownedData(item, 'artifactId'), generation: ownedData(item, 'generation'),
      runtimeId: ownedData(item, 'runtimeId'), interfaceVersion: ownedData(item, 'interfaceVersion'),
      interfaceDigest: ownedData(item, 'interfaceDigest') };
    if (!isPriorBinding(binding)) throw new Error('Invalid recovery input');
    let activationCount: number | undefined;
    if (keys.includes('activationCount')) {
      const count = ownedData(item, 'activationCount');
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) throw new Error('Invalid recovery input');
      activationCount = count;
    }
    bindings.push([name, { ...binding, ...(activationCount === undefined ? {} : { activationCount }) }]);
  }
  const snapshotDesired: ProgramProps = { targetId, programRevision, components: Object.fromEntries(builds) };
  const snapshotPrevious: ProgramObservation = { targetId: previousTargetId, instanceId, components: Object.fromEntries(bindings) };
  return { desired: snapshotDesired, previous: snapshotPrevious,
    signature: JSON.stringify([targetId, programRevision, builds, previousTargetId, instanceId, bindings]) };
}

function assertRecoveryInputsCurrent(desired: ProgramProps, previous: ProgramObservation | undefined, signature: string): void {
  let current: ReturnType<typeof captureRecoveryInputs>;
  try { current = captureRecoveryInputs(desired, previous); }
  catch { throw new Error('Recovery inputs changed during reconciliation'); }
  if (current.signature !== signature) throw new Error('Recovery inputs changed during reconciliation');
}

// Guard the complete operation, including the final source-currentness check.
function guardRecoveryInputs(adapter: ProgramAdapter): ProgramAdapter {
  return {
    async isCurrent(desired, previous, signal) {
      throwIfProgramInterrupted(signal);
      const captured = captureRecoveryInputs(desired, previous);
      const current = await adapter.isCurrent(captured.desired, captured.previous, signal);
      throwIfProgramInterrupted(signal);
      assertRecoveryInputsCurrent(desired, previous, captured.signature);
      return current;
    },
    async apply(desired, previous, signal) {
      throwIfProgramInterrupted(signal);
      const captured = captureRecoveryInputs(desired, previous);
      const observed = await adapter.apply(captured.desired, captured.previous, signal);
      throwIfProgramInterrupted(signal);
      assertRecoveryInputsCurrent(desired, previous, captured.signature);
      return observed;
    },
  };
}

function checkedEndpoint(input: string): URL {
  if (typeof input !== 'string') throw new Error('Invalid direct target endpoint');
  let url: URL;
  try { url = new URL(input); } catch { throw new Error('Invalid direct target endpoint'); }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Direct target endpoint must be an origin without credentials');
  }
  // URL parsing canonicalizes shorthand numeric hosts such as 127.1. Check
  // the caller's original spelling so the direct boundary is truly literal.
  const localLiteral = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?\/?$/.test(input);
  if (url.protocol !== 'http:' || !localLiteral || !['127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Direct target is limited to literal loopback HTTP until HTTPS hostname verification is supported');
  }
  return url;
}

async function readLimitedResponse(response: DirectResponse, signal: AbortSignal, operation: HostRequest['operation']): Promise<unknown> {
  const uncertainRead = () => operation === 'status'
    ? new HostTransportUncertainError() : new HostTransportUnsettledEffectError();
  // A successful effect response is not an effect-settlement receipt when
  // its body is missing or cannot be consumed within the response limit.
  // Preserve the original reason as a cause without re-observing the target.
  const responseFailure = (cause: Error) => operation === 'status'
    ? cause : new HostTransportUnsettledEffectError(cause);
  const responseRead = <T>(read: () => T): T => {
    try { return read(); }
    catch (cause) {
      if (operation === 'status') throw cause;
      throw new HostTransportUnsettledEffectError(cause);
    }
  };
  const length = responseRead(() => response.headers.get('content-length'));
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) {
    throw responseFailure(new Error('Target response is too large'));
  }
  const reader = responseRead(() => response.body?.getReader());
  if (!reader) throw responseFailure(new Error('Target returned no response body'));
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
        if (signal.aborted) return reject(uncertainRead());
        const abort = () => reject(uncertainRead());
        signal.addEventListener('abort', abort, { once: true });
        reader.read().then(
          (result) => { signal.removeEventListener('abort', abort); resolve(result); },
          () => { signal.removeEventListener('abort', abort); reject(uncertainRead()); },
        );
      });
    }
    catch { throw uncertainRead(); }
    if (next.done) break;
    total += next.value.length;
    if (total > MAX_RESPONSE_BYTES) {
      const tooLarge = new Error('Target response is too large');
      try { await reader.cancel(); }
      catch (cause) {
        // Status has no dispatched effect; retain its existing cancellation
        // failure. For effects, retain both the limit and cancellation cause.
        if (operation === 'status') throw cause;
        throw responseFailure(Object.assign(tooLarge, { cause }));
      }
      throw responseFailure(tooLarge);
    }
    chunks.push(next.value);
  }
  if (length && total !== Number(length)) throw uncertainRead();
  let text: string;
  try { text = Buffer.concat(chunks).toString('utf8'); }
  catch { throw new Error('Target returned invalid JSON'); }
  try { return JSON.parse(text); }
  catch (error) {
    // A successful activation may already have committed even when its
    // response cannot be parsed. The caller may only observe it under the
    // existing exclusive-writer and target-identity assumptions.
    if (operation === 'activate' && error instanceof SyntaxError) throw new HostTransportUncertainError();
    throw new Error('Target returned invalid JSON');
  }
}

function parseStatus(value: unknown, targetId: string): Status {
  if (!isObject(value) || value.protocolVersion !== 'biomancy.host/v2' ||
      value.targetId !== targetId || typeof value.instanceId !== 'string' || !value.instanceId ||
      !isObject(value.components)) {
    throw new Error('Target identity or generation-aware protocol is invalid');
  }
  const components: Record<string, Binding> = Object.create(null);
  for (const [name, value2] of Object.entries(value.components)) {
    if (!namePattern.test(name) || !isObject(value2) ||
        typeof value2.artifactId !== 'string' || !digestPattern.test(value2.artifactId) ||
        !Number.isSafeInteger(value2.generation) || (value2.generation as number) < 1 ||
        typeof value2.runtimeId !== 'string' || !value2.runtimeId ||
        value2.interfaceVersion !== 'biomancy.component/v1') {
      throw new Error('Target returned an invalid binding');
    }
    components[name] = value2 as Binding;
  }
  return { protocolVersion: 'biomancy.host/v2', targetId, instanceId: value.instanceId, components };
}

async function readManifestFile(file: string): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) throw new Error('Invalid build manifest file');
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error('Build manifest changed while reading');
      offset += bytesRead;
    }
    const tail = Buffer.alloc(1);
    if ((await handle.read(tail, 0, 1, offset)).bytesRead) throw new Error('Build manifest changed while reading');
    return data;
  } finally { await handle.close(); }
}

function inside(root: string, path: string): boolean {
  const diff = relative(root, path);
  return diff === '' || (!isAbsolute(diff) && diff !== '..' && !diff.startsWith(`..${sep}`));
}

async function directoryIdentities(root: string, directory: string): Promise<DirectoryIdentity[]> {
  if (!inside(root, directory)) throw new Error('Build output directory is outside the project');
  const result: DirectoryIdentity[] = [];
  const segments = relative(root, directory).split(sep).filter(Boolean);
  let current = root;
  for (const segment of ['', ...segments]) {
    if (segment) current = join(current, segment);
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Build output path must use real directories');
    result.push({ path: current, dev: stat.dev, ino: stat.ino });
  }
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    const last = result[result.length - 1];
    if (!stat.isDirectory() || stat.dev !== last.dev || stat.ino !== last.ino) {
      throw new Error('Build output directory changed during inspection');
    }
  } finally { await handle.close(); }
  if (await realpath(directory) !== directory) throw new Error('Build output path changed during inspection');
  return result;
}

function sameDirectories(left: DirectoryIdentity[], right: DirectoryIdentity[]): boolean {
  return left.length === right.length && left.every((item, i) =>
    item.path === right[i].path && item.dev === right[i].dev && item.ino === right[i].ino);
}

/**
 * Scope this guard to the adapter object, never to a target name or process.
 * A pending Promise retains the slot even if its caller stops waiting. A
 * known-unsettled effect, cleanup failure, or interrupted apply permanently
 * fences this instance; creating another is not evidence of remote settlement.
 */
function guardAdapterOperations(adapter: ProgramAdapter): ProgramAdapter {
  let busy = false;
  let fenced = false;
  const begin = (signal?: AbortSignal) => {
    throwIfProgramInterrupted(signal);
    if (fenced) throw new AdapterOperationFencedError();
    if (busy) throw new AdapterOperationBusyError();
    busy = true;
  };
  const failed = (error: unknown, write: boolean, signal?: AbortSignal) => {
    if (error instanceof HostTransportUnsettledEffectError || error instanceof HostTransportCleanupError ||
        (write && (error instanceof ProgramInterruptedError || signal?.aborted === true))) fenced = true;
  };
  return {
    async isCurrent(desired, previous, signal) {
      begin(signal);
      try {
        const result = await adapter.isCurrent(desired, previous, signal);
        throwIfProgramInterrupted(signal);
        return result;
      } catch (error) { failed(error, false, signal); throw error; }
      finally { busy = false; }
    },
    async apply(desired, previous, signal) {
      begin(signal);
      try {
        const result = await adapter.apply(desired, previous, signal);
        throwIfProgramInterrupted(signal);
        return result;
      } catch (error) { failed(error, true, signal); throw error; }
      finally { busy = false; }
    },
  };
}

export function createDirectAdapter(options: DirectAdapterOptions): ProgramAdapter {
  const origin = checkedEndpoint(options.endpoint);
  const token = options.token;
  const timeout = options.timeoutMs ?? 5000;
  const beforeEffect = options.beforeEffect;
  const recovery = captureRecovery(options.recoverMatchingAddition);
  if (!token || /[\r\n]/.test(token) || token.length > 8000) throw new Error('A valid target token is required');
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30000) throw new Error('Invalid target timeout');
  if (beforeEffect !== undefined && typeof beforeEffect !== 'function') throw new Error('Invalid source and tool currentness check');

  const transport: HostTransport = { async request(request, callerSignal): Promise<unknown> {
    throwIfProgramInterrupted(callerSignal);
    const path = `/v1/${request.operation}`;
    const body = request.operation === 'status' ? undefined : request.body;
    // Never use Bun's global fetch here: in Bun 1.3.10 it may forward even a
    // loopback Authorization header through an ambient HTTP proxy. An explicit
    // undici Agent uses direct sockets for both HTTP and HTTPS. A fresh Agent
    // per request prevents global-dispatcher or cross-environment pool reuse.
    const dispatcher = new Agent({ connect: { rejectUnauthorized: true } });
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    callerSignal?.addEventListener('abort', onAbort, { once: true });
    if (callerSignal?.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), timeout);
    const signal = controller.signal;
    let failed = false;
    let requestError: unknown;
    try {
      throwIfProgramInterrupted(callerSignal);
      let response: DirectResponse;
      try {
        response = await directFetch(new URL(path, origin), {
          method: body === undefined ? 'GET' : 'POST',
          headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          dispatcher, redirect: 'error', signal,
        });
      } catch {
        // The request may have reached the host before the local fetch failed.
        // A status read cannot drain a prepare or activation still in flight.
        if (request.operation !== 'status') throw new HostTransportUnsettledEffectError();
        throw new HostTransportUncertainError();
      }
      if (!response.ok) {
        const httpError = new HostTransportHttpError(response.status);
        // A server error does not prove that an effect or background load has
        // settled. Keep its status as the cause for diagnostics.
        if (request.operation !== 'status' && response.status >= 500) {
          throw new HostTransportUnsettledEffectError(httpError);
        }
        throw httpError;
      }
      return await readLimitedResponse(response, signal, request.operation);
    } catch (error) {
      failed = true;
      requestError = error;
      throw error;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onAbort);
      // A failed destroy leaves local settlement unknown. Keep that distinct
      // from request uncertainty so reconcile does not issue another request.
      try { await dispatcher.destroy(); }
      catch { throw new HostTransportCleanupError(failed ? requestError : undefined); }
    }
  } };
  const adapter = createAdapterCore({ projectDir: options.projectDir, transport,
    exclusiveTarget: options.exclusiveTarget, beforeEffect, recoverMatchingAddition: recovery });
  const guarded = beforeEffect ? guardConvergence(adapter, beforeEffect) : adapter;
  const inputGuarded = guardProgramInputs(guarded);
  return guardAdapterOperations(recovery ? guardRecoveryInputs(inputGuarded) : inputGuarded);
}

/** The caller must bind this adapter to an authenticated, verified target. */
export function createTransportAdapter(options: TransportAdapterOptions): ProgramAdapter {
  const { projectDir, transport, exclusiveTarget, exclusiveWriter, beforeEffect, recoverMatchingAddition } = options;
  if (exclusiveWriter !== true) throw new Error('Exclusive writer authority must be declared');
  if (typeof beforeEffect !== 'function') throw new Error('A source and tool currentness check is required');
  const recovery = captureRecovery(recoverMatchingAddition);
  const guarded = guardConvergence(createAdapterCore({ projectDir, transport, exclusiveTarget, beforeEffect,
    recoverMatchingAddition: recovery }), beforeEffect);
  const inputGuarded = guardProgramInputs(guarded);
  return guardAdapterOperations(recovery ? guardRecoveryInputs(inputGuarded) : inputGuarded);
}

function createAdapterCore(options: AdapterCoreOptions): ProgramAdapter {
  const { transport, projectDir, exclusiveTarget, beforeEffect } = options;
  const recovery = captureRecovery(options.recoverMatchingAddition);
  if (recovery && (exclusiveTarget !== true || typeof beforeEffect !== 'function')) {
    throw new Error('Matching-addition recovery requires exclusive target authority and a currentness check');
  }
  const send = transport?.request;
  if (typeof send !== 'function') throw new Error('A host transport is required');
  const requestTransport = send.bind(transport);
  async function request(path: 'status' | 'prepare' | 'activate', body: Record<string, unknown> | undefined,
    signal?: AbortSignal): Promise<unknown> {
    throwIfProgramInterrupted(signal);
    // Do not give a caller-provided transport mutable references to the
    // candidate or retain mutable response objects owned by that transport.
    const copy = body === undefined ? undefined : JSON.parse(JSON.stringify(body));
    const outgoing: HostRequest = path === 'status' ? { operation: 'status' } :
      path === 'prepare' ? { operation: 'prepare', body: copy } : { operation: 'activate', body: copy };
    const value = await requestTransport(outgoing, signal);
    throwIfProgramInterrupted(signal);
    let encoded: string | undefined;
    try { encoded = JSON.stringify(value); } catch { throw new Error('Target returned invalid JSON'); }
    if (encoded === undefined || Buffer.byteLength(encoded) > MAX_RESPONSE_BYTES) {
      throw new Error('Target returned invalid or oversized JSON');
    }
    return JSON.parse(encoded);
  }
  async function status(targetId: string, signal?: AbortSignal): Promise<Status> {
    return parseStatus(await request('status', undefined, signal), targetId);
  }
  async function load(desired: ProgramProps): Promise<Candidate[]> {
    if (!desired.targetId || !isObject(desired.components)) throw new Error('Invalid desired program');
    const names = Object.keys(desired.components).sort();
    if (!names.length || names.length > 128 || names.some((name) => !namePattern.test(name))) {
      throw new Error('Invalid program components');
    }
    const root = await realpath(projectDir);
    return Promise.all(names.map(async (component): Promise<Candidate> => {
      const item = desired.components[component];
      if (!item || typeof item.directory !== 'string' || !item.directory ||
          typeof item.buildHash !== 'string' || !/^[a-f0-9]{64}$/.test(item.buildHash)) {
        throw new Error('Component has no valid Alchemy build output');
      }
      const directory = resolve(root, item.directory);
      const directories = await directoryIdentities(root, directory);
      const bytes = await readManifestFile(join(directory, 'manifest.json'));
      let manifest: unknown;
      try { manifest = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('Invalid build manifest'); }
      if (!isObject(manifest) || manifest.schema !== 'biomancy.build/v1' || manifest.component !== component ||
          typeof manifest.entry !== 'string' || !isObject(manifest.files) ||
          Object.values(manifest.files).some((content) => typeof content !== 'string') ||
          !isObject(manifest.declarations) || Object.values(manifest.declarations).some((content) => typeof content !== 'string') ||
          typeof manifest.interfaceDigest !== 'string' || !digestPattern.test(manifest.interfaceDigest)) {
        throw new Error('Invalid build manifest');
      }
      const runtimeFiles = manifest.files as ArtifactFiles;
      const declarations = manifest.declarations as Record<string, string>;
      if (!manifest.entry.endsWith('.js') || !Object.hasOwn(declarations, manifest.entry.replace(/\.js$/, '.d.ts'))) {
        throw new Error('Build declaration for the component entry is missing');
      }
      if (Object.keys(declarations).some((path) => Object.hasOwn(runtimeFiles, path))) {
        throw new Error('Declaration and runtime artifact paths overlap');
      }
      if (declarationDigest(manifest.entry, manifest.declarations as Record<string, string>) !== manifest.interfaceDigest) {
        throw new Error('Build declaration digest does not match its declarations');
      }
      // Bind the declarations to the exact artifact identity observed by the
      // host, so an identical already-active artifact proves the same bytes.
      const files: ArtifactFiles = { ...runtimeFiles, ...declarations };
      return { component, root, directory, directories, buildHash: item.buildHash, entry: manifest.entry, files,
        artifactId: artifactId(manifest.entry, files), interfaceDigest: manifest.interfaceDigest,
        manifestDigest: createHash('sha256').update(bytes).digest('hex') };
    }));
  }
  async function unchanged(candidates: Candidate[]): Promise<void> {
    for (const candidate of candidates) {
      const path = join(candidate.directory, 'manifest.json');
      if (!sameDirectories(candidate.directories, await directoryIdentities(candidate.root, candidate.directory))) {
        throw new Error('Build output directory changed during reconciliation');
      }
      const before = await readManifestFile(path);
      if (createHash('sha256').update(before).digest('hex') !== candidate.manifestDigest) {
        throw new Error('Build manifest changed during activation');
      }
      // Match the actual beta.74 Command.Build output-hash operation and its
      // exact options; this checks integrity and creates no separate cache.
      const actual = await Effect.runPromise(hashDirectory({
        cwd: candidate.directory, memo: { exclude: [], lockfile: false },
      }).pipe(Effect.provide(PlatformServices)));
      const after = await readManifestFile(path);
      if (actual !== candidate.buildHash || createHash('sha256').update(after).digest('hex') !== candidate.manifestDigest ||
          !sameDirectories(candidate.directories, await directoryIdentities(candidate.root, candidate.directory))) {
        throw new Error('Build output no longer matches Alchemy state');
      }
    }
  }
  function sameInstance(current: Status, expected: Status): void {
    if (current.instanceId !== expected.instanceId) throw new Error('Target restarted during reconciliation');
  }
  function converged(current: Status, candidates: Candidate[]): boolean {
    return candidates.every((candidate) => current.components[candidate.component]?.artifactId === candidate.artifactId);
  }
  function checkedReply(value: unknown, initial: Status, candidate: Candidate): Record<string, unknown> {
    if (!isObject(value) || value.targetId !== initial.targetId || value.instanceId !== initial.instanceId ||
        value.component !== candidate.component || value.artifactId !== candidate.artifactId) {
      throw new Error('Target returned a mismatched operation receipt');
    }
    return value;
  }
  return {
    async isCurrent(desiredInput, previous, signal) {
      throwIfProgramInterrupted(signal);
      const input = captureDesiredInputs(desiredInput);
      const desired = input.desired;
      const targetId = desired.targetId;
      let captured: CapturedPrior | undefined;
      try { captured = capturePrior(previous, targetId); } catch { return false; }
      if (!captured) return false;
      const signature = priorSignature(captured);
      const assertInputs = () => {
        assertDesiredInputsCurrent(desiredInput, input.signature);
        assertPriorInputsCurrent(previous, targetId, signature);
      };
      const candidates = await load(desired);
      throwIfProgramInterrupted(signal);
      assertInputs();
      const observed = await status(targetId, signal);
      if (recovery) assertRecoveryStatus(observed);
      await unchanged(candidates);
      throwIfProgramInterrupted(signal);
      assertInputs();
      if (captured.targetId !== observed.targetId || captured.instanceId !== observed.instanceId ||
          !converged(observed, candidates)) return false;
      // Recovery requires an exact target, including the absence of unrelated
      // live bindings; preserve ordinary adapter currentness semantics.
      if (recovery && Object.keys(observed.components).length !== candidates.length) return false;
      const managed = captured.components;
      const desiredNames = new Set(candidates.map(({ component }) => component));
      if (Object.keys(managed).some((name) => !desiredNames.has(name))) return false;
      return candidates.every(({ component, interfaceDigest }) => {
        if (!Object.hasOwn(managed, component)) return false;
        const prior = managed[component];
        const live = observed.components[component];
        return isPriorBinding(prior) && prior.artifactId === live.artifactId && prior.generation === live.generation &&
          prior.runtimeId === live.runtimeId && prior.interfaceVersion === live.interfaceVersion &&
          prior.interfaceDigest === interfaceDigest;
      });
    },
    async apply(desiredInput, previous, signal): Promise<ProgramObservation> {
      throwIfProgramInterrupted(signal);
      const input = captureDesiredInputs(desiredInput);
      const desired = input.desired;
      const targetId = desired.targetId;
      const priorState = capturePrior(previous, targetId);
      const signature = priorSignature(priorState);
      const assertInputs = () => {
        assertDesiredInputsCurrent(desiredInput, input.signature);
        assertPriorInputsCurrent(previous, targetId, signature);
      };
      const candidates = await load(desired);
      throwIfProgramInterrupted(signal);
      assertInputs();
      // A removed component still has a live binding; ownership cannot be
      // released or that binding destroyed by this initial adapter.
      const managed = priorState?.components;
      const desiredNames = new Set(candidates.map(({ component }) => component));
      if (managed && Object.keys(managed).some((name) => !desiredNames.has(name))) {
        throw new Error('Removing a managed component is not supported');
      }
      await unchanged(candidates);
      throwIfProgramInterrupted(signal);
      const initial = await status(targetId, signal);
      if (recovery) assertRecoveryStatus(initial);
      assertInputs();
      if (priorState && priorState.instanceId !== initial.instanceId && Object.keys(initial.components).length) {
        if (recovery) throw new Error('A live component has no verified prior ownership or interface');
        throw new Error('A new host instance must be empty before restoring managed components');
      }
      if (!managed) {
        if (Object.keys(initial.components).length && exclusiveTarget !== true) {
          throw new Error('Recovery of an unrecorded initial apply requires an exclusive target');
        }
        for (const [name, binding] of Object.entries(initial.components)) {
          const desiredCandidate = candidates.find((candidate) => candidate.component === name);
          if (!desiredCandidate || binding.artifactId !== desiredCandidate.artifactId) {
            throw new Error('A live component has no verified prior ownership or matching artifact');
          }
        }
      }
      const recovered: string[] = [];
      for (const candidate of candidates) {
        const hasPrior = managed !== undefined && Object.hasOwn(managed, candidate.component);
        const prior = hasPrior ? managed![candidate.component] : undefined;
        if (hasPrior) {
          if (!isPriorBinding(prior)) {
            throw new Error('Prior component observation is unverified');
          }
          if (priorState!.instanceId === initial.instanceId && !sameBinding(prior, initial.components[candidate.component])) {
            if (recovery) throw new Error('Matching-addition recovery requires a fully converged target with unchanged owned siblings');
            throw new Error('Target binding differs from recorded ownership');
          }
          if (prior.interfaceDigest !== candidate.interfaceDigest) {
            throw new Error('Component interface change requires a compatibility plan');
          }
          // Equal declarations only detect a narrow class of change; they do
          // not establish semantic or payload compatibility.
        } else if (managed && initial.components[candidate.component]) {
          const live = initial.components[candidate.component];
          if (!recovery || recovery.targetId !== initial.targetId || recovery.instanceId !== initial.instanceId ||
              priorState?.instanceId !== initial.instanceId || recovery.component !== candidate.component ||
              recovery.artifactId !== candidate.artifactId || !sameBinding(recovery, live)) {
            throw new Error('A live component has no verified prior ownership or interface');
          }
          recovered.push(candidate.component);
        }
      }
      const pending = candidates.filter((candidate) => initial.components[candidate.component]?.artifactId !== candidate.artifactId);
      if (recovery && (recovered.length !== 1 || pending.length !== 0 ||
          Object.keys(initial.components).length !== candidates.length ||
          candidates.some(({ component }) => {
            if (!Object.hasOwn(managed!, component)) return false;
            const prior = managed![component];
            return !isPriorBinding(prior) || !sameBinding(prior, initial.components[component]);
          }))) {
        throw new Error('Matching-addition recovery requires a fully converged target with unchanged owned siblings');
      }
      const live = Object.entries(initial.components);
      const matchingPartialCreate = exclusiveTarget === true &&
        pending.every((candidate) => !Object.hasOwn(initial.components, candidate.component)) &&
        live.every(([name, binding]) => {
          const candidate = candidates.find((item) => item.component === name);
          return !!candidate && binding.artifactId === candidate.artifactId &&
            (!managed || Object.hasOwn(managed, name));
        }) &&
        (!managed || candidates.every((candidate) => Object.hasOwn(managed, candidate.component)));
      if (pending.length > 1 && live.length > 0 && !matchingPartialCreate) {
        throw new Error('Multiple component changes require a compatibility plan');
      }
      // Empty or safely matching exclusive partial targets can create multiple
      // bindings, but activation is sequential and can leave a partial app.
      // Complete every prepare before activating any binding.
      for (const candidate of pending) {
        throwIfProgramInterrupted(signal);
        await unchanged(candidates);
        throwIfProgramInterrupted(signal);
        await beforeEffect?.(signal);
        throwIfProgramInterrupted(signal);
        assertInputs();
        const reply = checkedReply(await request('prepare', {
          targetId: initial.targetId, instanceId: initial.instanceId, component: candidate.component,
          artifactId: candidate.artifactId, entry: candidate.entry, files: candidate.files,
        }, signal), initial, candidate);
        if (reply.prepared !== true) throw new Error('Target did not prepare the artifact');
      }
      await unchanged(candidates);
      throwIfProgramInterrupted(signal);
      for (const candidate of pending) {
        throwIfProgramInterrupted(signal);
        await unchanged(candidates);
        throwIfProgramInterrupted(signal);
        await beforeEffect?.(signal);
        throwIfProgramInterrupted(signal);
        assertInputs();
        const prior = initial.components[candidate.component];
        const expectedGeneration = prior?.generation ?? 0;
        const operationId = randomUUID();
        try {
          const reply = checkedReply(await request('activate', {
            targetId: initial.targetId, instanceId: initial.instanceId, component: candidate.component,
            artifactId: candidate.artifactId, expectedArtifactId: prior?.artifactId ?? null,
            expectedGeneration, operationId,
          }, signal), initial, candidate);
          if (reply.operationId !== operationId || reply.generation !== expectedGeneration + 1) {
            throw new Error('Target returned an invalid activation receipt');
          }
        } catch (error) {
          // Do not issue a later observation or retry after interruption. In
          // particular, preserve an uncertain in-flight activation error.
          if (signal?.aborted) throw error;
          // A status read cannot establish the outcome of an effect which may
          // still complete after that observation. Preserve the exact error.
          if (error instanceof HostTransportUnsettledEffectError) throw error;
          // A CAS conflict can be another writer installing exactly the desired
          // artifact; matching live bytes do not establish our ownership.
          if (error instanceof HostTransportHttpError && error.status === 409) {
            throw new Error('Stale target binding; reconcile the latest desired state');
          }
          // Observation of an uncertain delivery still relies on the caller's
          // independently established exclusive-writer authority.
          if (!(error instanceof HostTransportUncertainError) &&
              !(error instanceof HostTransportHttpError && error.status >= 500)) throw error;
          const now = await status(targetId, signal);
          sameInstance(now, initial);
          assertInputs();
          const binding = now.components[candidate.component];
          if (!binding || binding.artifactId !== candidate.artifactId || binding.generation !== expectedGeneration + 1) {
            throw new Error('Activation failed or its outcome is uncertain');
          }
        }
      }
      await unchanged(candidates);
      throwIfProgramInterrupted(signal);
      const observed = await status(targetId, signal);
      if (recovery) assertRecoveryStatus(observed);
      sameInstance(observed, initial);
      await unchanged(candidates);
      throwIfProgramInterrupted(signal);
      assertInputs();
      if (!converged(observed, candidates)) throw new Error('Target did not converge to the desired artifacts');
      if (recovered.length && (Object.keys(observed.components).length !== candidates.length ||
          candidates.some(({ component }) => !sameBinding(initial.components[component], observed.components[component])))) {
        throw new Error('Target binding changed during matching-addition recovery');
      }
      const changedNames = new Set(pending.map(({ component }) => component));
      if (candidates.some(({ component }) => {
        const before = initial.components[component];
        const after = observed.components[component];
        return changedNames.has(component) ? after.generation !== (before?.generation ?? 0) + 1 : !sameBinding(before, after);
      })) throw new Error('Target binding changed during reconciliation');
      const components = Object.fromEntries(candidates.map(({ component, interfaceDigest }) =>
        [component, { ...observed.components[component], interfaceDigest }]));
      return { targetId: observed.targetId, instanceId: observed.instanceId, components };
    },
  };
}
