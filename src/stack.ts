import * as Alchemy from 'alchemy';
import * as Command from 'alchemy/Command';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as ChildProcessSpawner from 'effect/unstable/process/ChildProcessSpawner';
import type { Input } from 'alchemy/Input';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureSnapshot, verifySnapshot } from './snapshot.ts';
import { assertSupportedTsrs, compilerIdentity } from './compiler.ts';
import { createDirectAdapter } from './direct-adapter.ts';
import { TypeScriptProgram, programProvider, throwIfProgramInterrupted } from './program.ts';
import { localTarget } from './local-target.ts';
import { programFileCurrentness, sourceCurrentness, summarizeCapturedInputs } from './source-current.ts';
import { assertParserSelectionCurrent, captureParserSelection } from './parser-resolution.ts';
import { componentBuildArgv } from './runtime-launch.ts';
import { fileRegistrationClient, registeredSpawner } from './custody-client.ts';
import { watchedSelection } from './selection-binding.ts';
import { encodeState, localState, reviveState, State, StateStoreError, type PersistedState, type StateService } from 'alchemy/State';
import { isDeepStrictEqual } from 'node:util';

// Compare the representation that the pinned local store writes, without
// reporting its contents: Alchemy's codec may unwrap Redacted values.
function encodedJson(value: unknown): unknown {
  const bytes = JSON.stringify(encodeState(value));
  if (bytes === undefined) throw new Error('Unrepresentable state');
  return JSON.parse(bytes);
}

function captureExpected(value: unknown): { expected: unknown; snapshot: unknown } {
  const expected = encodedJson(value);
  const snapshot = JSON.parse(JSON.stringify(expected), reviveState);
  if (snapshot === undefined || !isDeepStrictEqual(expected, encodedJson(snapshot))) throw new Error('Inconsistent state codec');
  return { expected, snapshot };
}

function stateFailure(message: string, ...causes: [] | [unknown]): StateStoreError {
  const failure = new StateStoreError({ message });
  if (causes.length) {
    const cause = causes[0] instanceof Error ? causes[0] : new Error('Non-Error state operation failure', { cause: causes[0] });
    // State may contain plaintext, paths or credentials; diagnostics stay private.
    Object.defineProperty(failure, 'cause', { value: cause, enumerable: false });
  }
  return failure;
}
const cannotVerify = (...cause: [] | [unknown]) => stateFailure('State value or readback cannot be verified', ...cause);
const mismatch = () => stateFailure('State readback is missing or differs from the requested value');
const changed = (...cause: [] | [unknown]) => stateFailure('State value changed before verification completed', ...cause);

function capturedChange(value: unknown, expected: unknown): StateStoreError | undefined {
  try { return isDeepStrictEqual(expected, encodedJson(value)) ? undefined : changed(); }
  catch (cause) { return changed(cause); }
}

// Alchemy beta.74's LocalState treats NotFound from set/output writes as a
// successful absence and tries to remove its temporary on typed write errors.
// Map those filesystem failures to private defects while LocalState executes,
// then restore typed errors outside it. Other defects and interruptions remain
// in the structured cause. This is not a durability or atomic-path guarantee.
class LocalStateWriteFailure {
  declare readonly reason: Cause.Fail<unknown>;
  constructor(reason: Cause.Fail<unknown>) {
    Object.defineProperty(this, 'reason', { value: reason, enumerable: false });
  }
}
function retainLocalStateWriteFailures<A, E>(operation: Effect.Effect<A, E>): Effect.Effect<A, never> {
  return operation.pipe(Effect.catchCause((cause) => Effect.failCause(Cause.fromReasons(
    cause.reasons.map((reason) => Cause.isFailReason(reason)
      ? Cause.makeDieReason(new LocalStateWriteFailure(reason)) : reason),
  ))));
}
function guardedLocalStateFilesystem(delegate: FileSystem.FileSystem): FileSystem.FileSystem {
  return FileSystem.FileSystem.of({
    ...delegate,
    makeDirectory: (name, options) => retainLocalStateWriteFailures(delegate.makeDirectory(name, options)),
    writeFileString: (name, data, options) => retainLocalStateWriteFailures(delegate.writeFileString(name, data, options)),
    rename: (from, to) => retainLocalStateWriteFailures(delegate.rename(from, to)),
  });
}
function restoreLocalStateWriteFailures<A, R>(operation: Effect.Effect<A, StateStoreError, R>): Effect.Effect<A, StateStoreError, R> {
  return operation.pipe(Effect.catchCause((cause) => Effect.failCause(Cause.fromReasons(
    cause.reasons.map((reason) => {
      if (!Cause.isDieReason(reason) || !(reason.defect instanceof LocalStateWriteFailure)) return reason;
      const original = reason.defect.reason;
      const failure = stateFailure('Local state write failed; the write outcome is unconfirmed', original.error);
      // Keep the original Effect failure reason and its annotations private.
      Object.defineProperty(failure, 'stateWriteReason', { value: original, enumerable: false });
      return Cause.makeFailReason(failure);
    }),
  ))));
}
function sanitizeReadDefects<A, R>(operation: Effect.Effect<A, StateStoreError, R>): Effect.Effect<A, StateStoreError, R> {
  return operation.pipe(Effect.catchCause((cause) => Effect.failCause(Cause.fromReasons(
    cause.reasons.map((reason) => Cause.isDieReason(reason) ? Cause.makeFailReason(cannotVerify(reason.defect)) : reason),
  ))));
}

/** Wrap the pinned local store, whose set methods return the input value.
 * Other StateService implementations may have different return semantics.
 * Readback is not a durability or ownership proof.
 */
export function verifyStateWrites(delegate: StateService): StateService {
  return {
    ...delegate,
    set<V extends PersistedState>(request: { stack: string; stage: string; fqn: string; value: V }) {
      const { stack, stage, fqn, value } = request;
      let captured: ReturnType<typeof captureExpected>;
      try { captured = captureExpected(value); }
      catch (cause) { return Effect.fail(cannotVerify(cause)); }
      return Effect.gen(function* () {
        const beforeWrite = capturedChange(value, captured.expected);
        if (beforeWrite) return yield* Effect.fail(beforeWrite);
        yield* restoreLocalStateWriteFailures(delegate.set({ stack, stage, fqn, value: captured.snapshot as V }));
        const observed = yield* sanitizeReadDefects(delegate.get({ stack, stage, fqn }));
        let matches = false;
        try { matches = observed !== undefined && isDeepStrictEqual(captured.expected, encodedJson(observed)); }
        catch (cause) { return yield* Effect.fail(cannotVerify(cause)); }
        if (!matches) return yield* Effect.fail(mismatch());
        const afterReadback = capturedChange(value, captured.expected);
        if (afterReadback) return yield* Effect.fail(afterReadback);
        return value;
      });
    },
    setOutput(request) {
      const { stack, stage, value } = request;
      let captured: ReturnType<typeof captureExpected>;
      try { captured = captureExpected(value); }
      catch (cause) { return Effect.fail(cannotVerify(cause)); }
      return Effect.gen(function* () {
        const beforeWrite = capturedChange(value, captured.expected);
        if (beforeWrite) return yield* Effect.fail(beforeWrite);
        yield* restoreLocalStateWriteFailures(delegate.setOutput({ stack, stage, value: captured.snapshot }));
        const observed = yield* sanitizeReadDefects(delegate.getOutput({ stack, stage }));
        let matches = false;
        try { matches = observed !== undefined && isDeepStrictEqual(captured.expected, encodedJson(observed)); }
        catch (cause) { return yield* Effect.fail(cannotVerify(cause)); }
        if (!matches) return yield* Effect.fail(mismatch());
        const afterReadback = capturedChange(value, captured.expected);
        if (afterReadback) return yield* Effect.fail(afterReadback);
        return value;
      });
    },
  };
}

/** Preserve Alchemy's cached local store and wrap its public State service. */
export function verifiedLocalState() {
  const guardedFilesystem = Layer.effect(FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, guardedLocalStateFilesystem));
  return Layer.effect(State, Effect.map(State, (make) => Effect.map(make, (delegate) => verifyStateWrites(delegate)))).pipe(
    Layer.provide(localState().pipe(Layer.provide(guardedFilesystem))),
  );
}

interface ProgramStackOptions {
  name: string;
  programRevision: string;
  components: Readonly<Record<string, string>>;
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
async function digest(file: string) { return createHash('sha256').update(await readFile(file)).digest('hex'); }
const DRIVER_FILES = ['stack.ts', 'snapshot.ts', 'compiler.ts', 'compile-cli.ts', 'runtime/host.ts', 'runtime/member-slot.js'];
const LIFECYCLE_FILES = ['cli.ts', 'program.ts', 'direct-adapter.ts', 'local-target.ts', 'parser-resolution.ts', 'source-current.ts',
  'runtime-launch.ts', 'custody-parent.ts', 'custody-client.ts', 'selection-binding.ts'];

/** Hash only the curated snapshot, independently of ancestor .gitignore rules. */
export function componentBuildMemo() {
  return { include: ['src/**', 'package.json', 'tsconfig.json', 'bun.lock', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'],
    exclude: [] as string[], lockfile: false };
}

async function fileDigests(directory: string, files: string[]) {
  return Object.fromEntries(await Promise.all(files.map(async (name) => [name, await digest(path.join(directory, name))])));
}

/** The exact Build inputs; lifecycle-only code is tracked separately. */
export async function captureBuildInputs(directory: string, parserFile: string, acornFile: string) {
  const acornPackage = JSON.parse(await readFile(path.join(path.dirname(acornFile), '..', 'package.json'), 'utf8'));
  if (acornPackage.version !== '8.18.0') throw new Error('Acorn 8.18.0 is required');
  return {
    driver: await fileDigests(directory, DRIVER_FILES),
    parser: { version: '5.9.3', sha256: await digest(parserFile) },
    emittedCodeParser: { version: acornPackage.version as string, sha256: await digest(acornFile) },
  };
}

export async function assertBuildInputsCurrent(expected: Awaited<ReturnType<typeof captureBuildInputs>>, directory: string, parserFile: string, acornFile: string) {
  let actual: Awaited<ReturnType<typeof captureBuildInputs>>;
  try { actual = await captureBuildInputs(directory, parserFile, acornFile); }
  catch { throw new Error('Build driver or parser changed since capture; restart the environment'); }
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Build driver or parser changed since capture; restart the environment');
}

export async function captureLifecycleInputs(directory: string, selected = false) {
  return fileDigests(directory, selected ? [...LIFECYCLE_FILES, 'selection-watch.ts'] : LIFECYCLE_FILES);
}
export async function assertLifecycleCurrent(expected: Record<string, string>, directory: string, selected = false) {
  let actual: Record<string, string>;
  try { actual = await captureLifecycleInputs(directory, selected); }
  catch { throw new Error('Lifecycle implementation changed since capture; restart the environment'); }
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Lifecycle implementation changed since capture; restart the environment');
}

const runtimeStat = (value: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }) =>
  [value.dev, value.ino, value.size, value.mtimeMs, value.ctimeMs].join(':');

/** The captured Bun identity binds the resolved path, metadata and bytes. */
export async function assertRuntimeCurrent(file: string, expected: { path: string; stat: string; sha256: string }) {
  try {
    const actual = await realpath(file);
    const before = await stat(actual);
    if (actual !== expected.path || runtimeStat(before) !== expected.stat || !before.isFile()) throw new Error();
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(actual)) hash.update(chunk as Buffer);
    const after = await stat(actual);
    if (await realpath(file) !== actual || runtimeStat(after) !== expected.stat || hash.digest('hex') !== expected.sha256) throw new Error();
  } catch { throw new Error('Bun runtime changed since capture; restart the environment'); }
}

async function checkCompilerPath(compilerPath: string) {
  const info = await lstat(compilerPath);
  if (!info.isFile() || info.isSymbolicLink() || await realpath(compilerPath) !== compilerPath) {
    throw new Error('Compiler path must be a regular file without symlinks');
  }
}

/** Check the toolchain again immediately before reporting or delivering effects. */
export async function assertCompilerCurrent(compilerPath: string, expected: ReturnType<typeof compilerIdentity>, signal?: AbortSignal) {
  throwIfProgramInterrupted(signal);
  await checkCompilerPath(compilerPath);
  // checkCompilerPath yields; do not start the synchronous compiler probe if
  // this invocation was interrupted while that check was pending.
  throwIfProgramInterrupted(signal);
  const actual = compilerIdentity(compilerPath);
  await checkCompilerPath(compilerPath);
  if (actual.version !== expected.version || actual.sha256 !== expected.sha256 || actual.librariesSha256 !== expected.librariesSha256) {
    throw new Error('Compiler or libraries changed since capture; restart the environment');
  }
  throwIfProgramInterrupted(signal);
}

/** Run sequential checks without starting another after interruption. */
export async function runCurrentnessChecks(checks: readonly (() => Promise<void>)[], signal?: AbortSignal): Promise<void> {
  throwIfProgramInterrupted(signal);
  for (const check of checks) {
    await check(); // Preserve an actual error even when interruption races it.
    throwIfProgramInterrupted(signal);
  }
}

/** Resolve the selected component map before any stack effects or source capture. */
export async function selectStackComponents(text: unknown, components: Readonly<Record<string, string>>,
  marker?: unknown, bound = watchedSelection()) {
  if (bound === undefined && text === undefined && marker === undefined) return { entries: { ...components }, allowWorkspaceSource: false };
  if (bound === undefined || marker !== '1' || text !== bound) throw new Error('Component selection binding differs');
  const { assertSelection } = await import('./selection-watch.ts');
  const selection = assertSelection(text, components);
  return { entries: Object.freeze(Object.fromEntries(selection.entries)), allowWorkspaceSource: true };
}

/** Capture the entries selected by this stack and construct their currentness check. */
export async function captureStackSources(project: string, snapshots: string, entries: Readonly<Record<string, string>>,
  allowWorkspaceSource: boolean) {
  const captured = new Map<string, Awaited<ReturnType<typeof captureSnapshot>>>();
  for (const name of Object.keys(entries).sort()) {
    const snapshot = await captureSnapshot({ projectDir: project, destinationRoot: snapshots,
      entry: entries[name], allowWorkspaceSource });
    await verifySnapshot(snapshot);
    captured.set(name, snapshot);
  }
  return { captured, sourceInputs: summarizeCapturedInputs(entries, captured),
    checkSource: sourceCurrentness({ projectDir: project, destinationRoot: snapshots, entries, captured, allowWorkspaceSource }) };
}

/** Include each selected snapshot identity in the existing Build environment. */
export function componentBuildInputIdentity(identity: Record<string, unknown>, snapshotId: string, entry: string): string {
  return JSON.stringify({ ...identity, snapshotId, entry });
}

/** Construct a real Alchemy stack for the initial trusted local component subset. */
export async function createProgramStack(options: ProgramStackOptions) {
  const { name: stackName, programRevision } = options;
  if (typeof stackName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(stackName) ||
      typeof programRevision !== 'string' || !programRevision) throw new Error('Invalid stack identity');
  if (!options.components || typeof options.components !== 'object' || Array.isArray(options.components)) throw new Error('Invalid components');
  const selected = await selectStackComponents(process.env.BIOMANCY_COMPONENT_SELECTION, options.components,
    process.env.BIOMANCY_COMPONENT_SELECTION_REQUIRED);
  const entries = selected.entries;
  const names = Object.keys(entries).sort();
  if (!names.length || names.some((name) => !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name) ||
      typeof entries[name] !== 'string' || !entries[name])) throw new Error('Invalid component names or entries');
  if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) throw new Error('Ambiguous component names');
  // Alchemy beta.74 interprets an object with both keys as a resource.
  if (Object.hasOwn(entries, 'Type') && Object.hasOwn(entries, 'FQN')) {
    throw new Error('Component names Type and FQN cannot be used together');
  }
  if (process.env.BIOMANCY_HOST_TRANSPORT !== undefined) throw new Error('Unknown host transport selection');
  const project = env('BIOMANCY_PROJECT_DIR');
  const state = env('BIOMANCY_ACTOR_DIR');
  const snapshots = path.join(state, 'snapshots');
  const outputRoot = path.join(state, 'workspace');
  const compilerPath = path.resolve(env('BIOMANCY_TSRS'));
  const targetId = env('BIOMANCY_TARGET_ID');
  const endpoint = localTarget(env('BIOMANCY_TARGET_URL'));
  const exclusiveTarget = env('BIOMANCY_EXCLUSIVE_TARGET') === '1';
  if (!exclusiveTarget) throw new Error('Explicit exclusive target declaration is required');
  const direct = { endpoint, token: env('BIOMANCY_UPDATE_TOKEN'), exclusiveTarget };
  await checkCompilerPath(compilerPath);
  const compiler = compilerIdentity(compilerPath);
  assertSupportedTsrs(compiler);
  await checkCompilerPath(compilerPath);
  const custodyDirectory = env('BIOMANCY_COMMAND_CUSTODY_DIR');
  const checkCustodyDirectory = async () => {
    const info = await lstat(custodyDirectory);
    if (!path.isAbsolute(custodyDirectory) || !info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 ||
        await realpath(custodyDirectory) !== custodyDirectory || path.dirname(custodyDirectory) !== await realpath(state) ||
        !path.basename(custodyDirectory).startsWith('.biomancy-command-custody-')) {
      throw new Error('Command custody directory is unavailable');
    }
  };
  await checkCustodyDirectory();
  const checkProgram = await programFileCurrentness(project);
  const parserFile = fileURLToPath(import.meta.resolve('typescript'));
  const acornFile = fileURLToPath(import.meta.resolve('acorn'));
  const parserSelection = await captureParserSelection(import.meta.dir, { typescript: parserFile, acorn: acornFile });
  const buildInputs = await captureBuildInputs(import.meta.dir, parserFile, acornFile);
  const lifecycleInputs = await captureLifecycleInputs(import.meta.dir, selected.allowWorkspaceSource);
  const runtime = { path: env('BIOMANCY_BUN_PATH'), stat: env('BIOMANCY_BUN_STAT'), sha256: env('BIOMANCY_BUN_SHA256') };
  const identity = {
    compiler,
    ...buildInputs,
    parserPackages: {
      typescript: { metadataSha256: parserSelection.typescript.metadataSha256 },
      acorn: { metadataSha256: parserSelection.acorn.metadataSha256 },
    },
    runtime: { version: Bun.version, sha256: runtime.sha256 },
  };
  await assertRuntimeCurrent(process.execPath, runtime);
  const { captured, sourceInputs, checkSource } =
    await captureStackSources(project, snapshots, entries, selected.allowWorkspaceSource);
  const beforeEffect = (signal?: AbortSignal) => runCurrentnessChecks([
    checkCustodyDirectory,
    () => checkSource(signal),
    () => assertCompilerCurrent(compilerPath, compiler, signal),
    () => assertBuildInputsCurrent(buildInputs, import.meta.dir, parserFile, acornFile),
    () => assertLifecycleCurrent(lifecycleInputs, import.meta.dir, selected.allowWorkspaceSource),
    () => assertParserSelectionCurrent(parserSelection, import.meta.dir,
      [process.cwd(), ...[...captured.values()].map((snapshot) => snapshot.projectDir)], () => throwIfProgramInterrupted(signal)),
    () => assertRuntimeCurrent(process.execPath, runtime),
    checkProgram,
  ], signal);
  // Refuse a mixed or already obsolete set before launching builds as well as
  // immediately before each adapter prepare/activation. This remains a
  // sequential check, not an atomic filesystem transaction.
  await beforeEffect();
  const adapter = createDirectAdapter({ ...direct, projectDir: state, beforeEffect });
  const programLayer = programProvider(adapter);
  const registration = fileRegistrationClient(custodyDirectory);
  const registeredSpawnerLayer = Layer.effect(ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (delegate) => registeredSpawner(delegate, registration)));
  const commandProviders = Command.providers().pipe(Layer.provide(registeredSpawnerLayer));
  const baseProviders = Layer.mergeAll(commandProviders, programLayer);
  return Alchemy.Stack(stackName, {
    providers: baseProviders,
    state: verifiedLocalState(),
  }, Effect.gen(function* () {
    // Alchemy resolves these output expressions before the program provider sees them.
    const components: Record<string, { directory: Input<string>; buildHash: Input<string | undefined> }> = {};
    for (const name of names) {
      const snapshot = captured.get(name)!;
      const output = path.join(outputRoot, '.biomancy', 'build', name);
      const argv = componentBuildArgv(process.execPath, path.join(import.meta.dir, 'compile-cli.ts'),
        ['--project', snapshot.projectDir, '--output-root', outputRoot, '--entry', entries[name],
          '--component', name, '--compiler', compilerPath]);
      const build = yield* Command.Build(`build-${name}`, {
        cwd: snapshot.projectDir,
        command: argv.map(quote).join(' '),
        shell: true,
        outdir: output,
        env: { BIOMANCY_UPDATE_TOKEN: '', BIOMANCY_BUILD_INPUT_IDENTITY: componentBuildInputIdentity(identity, snapshot.snapshotId, entries[name]) },
        memo: componentBuildMemo(),
      });
      components[name] = { directory: build.outdir, buildHash: build.hash.output };
    }
    const program = yield* TypeScriptProgram('application', { targetId, programRevision, components });
    return { program, sourceInputs };
  }));
}
