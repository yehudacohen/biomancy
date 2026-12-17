import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, readSync, watch, writeSync, type FSWatcher, type Stats } from 'node:fs';
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, stat, symlink, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { types } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { localTarget } from './local-target.ts';
import { assertParserSelectionCurrent, captureParserSelection } from './parser-resolution.ts';
import { assertRuntimeLaunchCurrent, createOwnedWatcher, createWatchFailureLatch, prepareRuntimeLaunch, removeUnlaunchedRuntime,
  runtimeLaunchEnvironment, isWatcherAcquisitionUncertainError, WatcherAcquisitionUncertainError, type RuntimeLaunch } from './runtime-launch.ts';
import { CommandCustodyCleanupError, createCommandCustodyParent, isCommandCustodyCleanupError, type CommandCustodyParent, type CustodySummary } from './custody-parent.ts';

const EXCLUDED = new Set(['.git', '.alchemy', '.biomancy', 'node_modules', 'dist', 'build', 'coverage', 'generated', '.next', '.cache']);
const LOCKFILES = ['bun.lock', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];
const MAX_WATCH_MODULE_BYTES = 16 * 1024 * 1024;
const MAX_SOURCE_SCAN_ATTEMPTS = 3;
const usage = 'Usage: bun run src/cli.ts dev --project DIR --target URL --state-dir DIR --exclusive-target [--component-selection JSON]';
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const digestText = (value: string) => createHash('sha256').update(value).digest('hex');
const statIdentity = (value: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }) =>
  [value.dev, value.ino, value.size, value.mtimeMs, value.ctimeMs].join(':');

type EnvironmentMetadata = { schema: string; project: string; targetId: string; watchSha: string; wrapperSha: string };
type ActorLock = { handle: FileHandle; dev: number; ino: number; contents: string };
type OwnedFile = { text: string; identity: string };
/** Only synthetic tests replace these operations; the CLI supplies no hooks. */
type OwnedFileTestHooks = {
  read?: (handle: FileHandle, bytes: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number }>;
  close?: (handle: FileHandle) => Promise<void>;
};
/** Only synthetic tests supply these; the CLI supplies no mutation hooks. */
type MigrationTestHooks = {
  statStaged?: (handle: FileHandle) => Promise<Stats>;
  afterWrapperStage?: () => Promise<void>;
  afterWrapperRename?: () => Promise<void>;
  afterOwnerStage?: () => Promise<void>;
  unlinkTemp?: (file: string) => Promise<void>;
};
type MigrationOptions = { shouldStop?: () => boolean; testHooks?: MigrationTestHooks };
const ownedIdentity = (value: { dev: number; ino: number; mode: number; size: number; mtimeMs: number; ctimeMs: number }) =>
  [value.dev, value.ino, value.mode, value.size, value.mtimeMs, value.ctimeMs].join(':');

/** The exact wrapper emitted by the preceding environment version. */
export function legacyProgramWrapper(program: string): string {
  return `import { sourceFingerprint } from './watch-list.ts';\nimport stack from ${JSON.stringify(pathToFileURL(program).href)};\nvoid sourceFingerprint;\nexport default stack;\n`;
}

/** Capture the entry before its dynamic import and check it again afterward. */
export function guardedProgramWrapper(project: string, program: string, selection?: string): string {
  const helper = pathToFileURL(path.join(import.meta.dir, 'source-current.ts')).href;
  const binding = selection === undefined ? '' : `import { bindWatchedSelection } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dir, 'selection-binding.ts')).href)};\nbindWatchedSelection(${JSON.stringify(selection)});\n`;
  return `import { sourceFingerprint } from './watch-list.ts';\nimport { programFileCurrentness } from ${JSON.stringify(helper)};\n${binding}const checkProgram = await programFileCurrentness(${JSON.stringify(project)});\nconst programModule = await import(${JSON.stringify(pathToFileURL(program).href)});\nawait checkProgram();\nif (!Object.hasOwn(programModule, 'default')) throw new Error('Project program must export a default stack');\nvoid sourceFingerprint;\nexport default programModule.default;\n`;
}

export async function readOwnedFile(file: string, limit = 1024 * 1024, testHooks?: OwnedFileTestHooks): Promise<OwnedFile> {
  const before = await lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || !Number.isSafeInteger(before.size) || before.size < 0 || before.size > limit) {
    throw new Error('Managed actor file is unavailable');
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let readFailure: unknown;
  let readFailed = false;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || ownedIdentity(opened) !== ownedIdentity(before)) throw new Error('Managed actor file changed');
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = testHooks?.read ? await testHooks.read(handle, bytes, offset, bytes.length - offset, offset)
        : await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('Managed actor file changed');
      offset += bytesRead;
    }
    const tail = Buffer.alloc(1);
    const last = testHooks?.read ? await testHooks.read(handle, tail, 0, 1, offset) : await handle.read(tail, 0, 1, offset);
    if (last.bytesRead) throw new Error('Managed actor file changed');
    const after = await handle.stat(), current = await lstat(file);
    if (bytes.length !== opened.size || ownedIdentity(opened) !== ownedIdentity(after) ||
        ownedIdentity(after) !== ownedIdentity(current) || !current.isFile() || current.isSymbolicLink()) {
      throw new Error('Managed actor file changed');
    }
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('Managed actor file is not UTF-8');
    return { text, identity: ownedIdentity(after) };
  } catch (error) {
    readFailed = true;
    readFailure = error;
    throw error;
  } finally {
    try {
      if (testHooks?.close) await testHooks.close(handle); else await handle.close();
    } catch (error) {
      if (readFailed) {
        const summary = migrationFailureSummary(readFailure);
        throw rememberMigrationSummary(new OwnedFileCloseError([readFailure, error],
          `Managed actor file check failed (${summary}); handle close is uncertain`, { cause: readFailure }),
          `${summary}; handle close is uncertain`);
      }
      throw error;
    }
  }
}

/** Check the owned metadata and file pair before any refresh or migration. */
export async function inspectOwnedEnvironment(actor: string, project: string, targetId: string) {
  const ownerFile = path.join(actor, '.biomancy-environment.json');
  const ownerInfo = await lstat(ownerFile).catch((error: NodeJS.ErrnoException) =>
    error.code === 'ENOENT' ? undefined : Promise.reject(error));
  if (!ownerInfo?.isFile() || ownerInfo.isSymbolicLink()) throw new Error('Existing actor state lacks Biomancy ownership metadata');
  const ownerContent = (await readOwnedFile(ownerFile)).text;
  const metadata: EnvironmentMetadata = JSON.parse(ownerContent);
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) ||
      metadata.schema !== 'biomancy.environment/v1' || metadata.project !== project || metadata.targetId !== targetId) {
    throw new Error('Existing actor state belongs to another environment');
  }
  const watchText = (await readOwnedFile(path.join(actor, 'watch-list.ts'), MAX_WATCH_MODULE_BYTES)).text;
  const wrapperText = (await readOwnedFile(path.join(actor, 'alchemy.run.ts'))).text;
  if (digestText(watchText) !== metadata.watchSha || digestText(wrapperText) !== metadata.wrapperSha) {
    throw new Error('Managed actor file changed; refusing to overwrite it');
  }
  return { metadata, ownerContent, wrapperText };
}

const migrationMessages = new Set([
  'Actor directory changed', 'Managed actor file is unavailable', 'Managed actor file changed',
  'Managed actor file is not UTF-8', 'Legacy actor ownership or wrapper differs', 'Actor lock or directory changed',
  'Managed actor files changed during migration', 'Migration staging file changed',
  'Migrated actor wrapper differs', 'Migrated actor metadata differs', 'Environment stopped before actor wrapper replacement',
]);
const migrationErrorCodes = new Set([
  'EACCES', 'EPERM', 'EIO', 'ENOENT', 'ENOSPC', 'EDQUOT', 'EMFILE', 'ENFILE', 'EROFS', 'EEXIST',
  'EISDIR', 'ENOTDIR', 'ELOOP', 'EBADF', 'ENAMETOOLONG', 'EINTR', 'ETIMEDOUT', 'EFBIG',
]);
class ActorMigrationCleanupError extends AggregateError {}
class OwnedFileCloseError extends AggregateError {}
// Only summaries constructed in this module may be carried across cleanup layers.
const migrationSummaries = new WeakMap<object, string>();
function rememberMigrationSummary<T extends Error>(error: T, summary: string): T {
  migrationSummaries.set(error, summary);
  return error;
}
/** Detect an opaque prototype before any `instanceof` or inherited lookup. */
function hasOpaquePrototype(value: unknown): boolean {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    if (types.isProxy(value)) return true;
    const nativeError = types.isNativeError(value);
    let current: object | null = value, localErrorPrototype = false;
    for (let depth = 0; current !== null && depth < 32; depth++) {
      if (types.isProxy(current)) return true;
      if (current === Error.prototype) localErrorPrototype = true;
      current = Object.getPrototypeOf(current);
    }
    // A native error from another realm or with its local prototype removed
    // cannot be safely ruled out as a lifecycle marker by instanceof.
    return current !== null || (nativeError && !localErrorPrototype);
  } catch { return true; }
}

/** Preserve ordinary data-property messages without invoking a thrown-value getter. */
function safeFailureDetail(value: unknown): string | undefined {
  try {
    if (hasOpaquePrototype(value)) return undefined;
    if (types.isNativeError(value)) {
      const message = Object.getOwnPropertyDescriptor(value, 'message');
      if (!message) return '';
      return 'value' in message && typeof message.value === 'string' ? message.value : undefined;
    }
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return String(value);
  } catch { /* Keep the original thrown value. */ }
  return undefined;
}
/** Keep a useful fixed failure or OS code in the CLI message, not arbitrary paths or contents. */
function migrationFailureSummary(error: unknown): string {
  const seen = new Set<unknown>();
  try {
    let current = error;
    for (let depth = 0; depth < 32; depth++) {
      if (seen.has(current)) return 'uninspectable failure';
      seen.add(current);
      if (types.isProxy(current)) return 'uninspectable failure';
      if (!types.isNativeError(current)) return 'non-Error failure';
      if (hasOpaquePrototype(current)) return 'uninspectable failure';
      const own = (value: object, key: string) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor && !('value' in descriptor)) throw new Error('Uninspectable failure');
        return descriptor?.value;
      };
      let prototype: object | null = current, name: unknown, named = false;
      let aggregate = false, privateCleanup = false, level = 0;
      while (prototype !== null && level++ < 32) {
        if (types.isProxy(prototype)) return 'uninspectable failure';
        if (prototype === AggregateError.prototype) aggregate = true;
        if (prototype === ActorMigrationCleanupError.prototype || prototype === OwnedFileCloseError.prototype) privateCleanup = true;
        if (!named) {
          const descriptor = Object.getOwnPropertyDescriptor(prototype, 'name');
          if (descriptor) {
            if (!('value' in descriptor)) return 'uninspectable failure';
            name = descriptor.value; named = true;
          }
        }
        prototype = Object.getPrototypeOf(prototype);
      }
      if (prototype !== null) return 'uninspectable failure';
      const remembered = migrationSummaries.get(current);
      if (remembered !== undefined) return remembered;
      if (privateCleanup) return 'migration cleanup failure';
      const errorsDescriptor = Object.getOwnPropertyDescriptor(current, 'errors');
      if (aggregate || errorsDescriptor) {
        const errors = own(current, 'errors');
        if (!Array.isArray(errors) || types.isProxy(errors)) return 'uninspectable failure';
        const length = own(errors, 'length');
        if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return 'uninspectable failure';
        if (length > 0) { current = own(errors, '0'); continue; }
      }
      const message = own(current, 'message');
      if (typeof message === 'string' && migrationMessages.has(message)) return message;
      const code = own(current, 'code');
      const safeName = typeof name === 'string' && ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError'].includes(name) ? name : 'Error';
      return typeof code === 'string' && migrationErrorCodes.has(code) ? `${safeName} (${code})` : safeName;
    }
  } catch { /* Never replace the original failure while formatting it. */ }
  return 'uninspectable failure';
}

/** Preserve a previous failure if the actor lock cannot be settled. */
export function combineActorLockCleanupFailure(primary: unknown, cleanup: unknown): AggregateError {
  return new AggregateError([primary, cleanup],
    `Environment failed (${migrationFailureSummary(primary)}); actor lock cleanup is uncertain`, { cause: primary });
}

/** Migrate only the exact previous wrapper under the held cooperative lock.
 * The wrapper and metadata are separate renames: a torn pair fails closed.
 */
export async function migrateLegacyProgramWrapper(actor: string, project: string, targetId: string, lock: ActorLock,
  options: MigrationOptions = {}) {
  const assertNotStopped = () => { if (options.shouldStop?.()) throw new Error('Environment stopped before actor wrapper replacement'); };
  assertNotStopped();
  const actorInfo = await lstat(actor);
  if (!actorInfo.isDirectory() || actorInfo.isSymbolicLink() || await realpath(actor) !== actor) throw new Error('Actor directory changed');
  const ownerFile = path.join(actor, '.biomancy-environment.json');
  const watchFile = path.join(actor, 'watch-list.ts');
  const wrapper = path.join(actor, 'alchemy.run.ts');
  const lockPath = path.join(actor, '.biomancy-dev.lock');
  const legacy = legacyProgramWrapper(path.join(project, 'alchemy.run.ts'));
  const next = guardedProgramWrapper(project, path.join(project, 'alchemy.run.ts'));
  const owner = await readOwnedFile(ownerFile), watchFileBefore = await readOwnedFile(watchFile, MAX_WATCH_MODULE_BYTES), wrapperBefore = await readOwnedFile(wrapper);
  const metadata: EnvironmentMetadata = JSON.parse(owner.text);
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) ||
      JSON.stringify(Object.keys(metadata).sort()) !== JSON.stringify(['project', 'schema', 'targetId', 'watchSha', 'wrapperSha']) ||
      metadata.schema !== 'biomancy.environment/v1' || metadata.project !== project || metadata.targetId !== targetId ||
      metadata.watchSha !== digestText(watchFileBefore.text) || metadata.wrapperSha !== digestText(legacy) || wrapperBefore.text !== legacy) {
    throw new Error('Legacy actor ownership or wrapper differs');
  }
  const nextMetadata = { ...metadata, wrapperSha: digestText(next) };
  const nextOwner = JSON.stringify(nextMetadata) + '\n';
  const temps: Array<{ file: string; dev?: number; ino?: number }> = [];
  async function checkActorAndLock() {
    const currentActor = await lstat(actor), opened = await lock.handle.stat(), currentLock = await readOwnedFile(lockPath);
    if (!currentActor.isDirectory() || currentActor.isSymbolicLink() || currentActor.dev !== actorInfo.dev || currentActor.ino !== actorInfo.ino ||
        await realpath(actor) !== actor || opened.dev !== lock.dev || opened.ino !== lock.ino ||
        currentLock.identity !== ownedIdentity(opened) || currentLock.text !== lock.contents) throw new Error('Actor lock or directory changed');
  }
  async function unchanged(file: string, expected: OwnedFile, limit?: number) {
    const current = await readOwnedFile(file, limit);
    if (current.identity !== expected.identity || current.text !== expected.text) throw new Error('Managed actor files changed during migration');
  }
  async function stage(text: string, honorStop: boolean) {
    const file = path.join(actor, `.biomancy-wrapper-migration-${randomUUID()}.tmp`);
    const handle = await open(file, 'wx', 0o600);
    // Record the birth before any fallible stat. An unknown inode is retained.
    const created: { file: string; dev?: number; ino?: number } = { file };
    temps.push(created);
    let stageFailure: unknown;
    let stageFailed = false;
    try {
      const info = options.testHooks?.statStaged ? await options.testHooks.statStaged(handle) : await handle.stat();
      created.dev = info.dev; created.ino = info.ino;
      if (honorStop) assertNotStopped();
      await handle.writeFile(text);
      if (honorStop) assertNotStopped();
      await handle.sync();
      if (honorStop) assertNotStopped();
    } catch (error) { stageFailed = true; stageFailure = error; throw error; }
    finally {
      try { await handle.close(); }
      catch (error) {
        if (stageFailed) throw new AggregateError([stageFailure, error],
          `Migration staging close failed after ${migrationFailureSummary(stageFailure)}`, { cause: stageFailure });
        throw error;
      }
    }
    const current = await lstat(file), saved = await readOwnedFile(file);
    if (current.dev !== created.dev || current.ino !== created.ino || saved.identity !== ownedIdentity(current) || saved.text !== text) {
      throw new Error('Migration staging file changed');
    }
    return { file, saved, created };
  }
  let migrationFailure: unknown;
  let migrationFailed = false;
  try {
    assertNotStopped();
    await checkActorAndLock();
    assertNotStopped();
    const wrapperTemp = await stage(next, true);
    await options.testHooks?.afterWrapperStage?.();
    assertNotStopped();
    await checkActorAndLock();
    assertNotStopped();
    await unchanged(ownerFile, owner); assertNotStopped();
    await unchanged(watchFile, watchFileBefore, MAX_WATCH_MODULE_BYTES); assertNotStopped();
    await unchanged(wrapper, wrapperBefore); assertNotStopped();
    await unchanged(wrapperTemp.file, wrapperTemp.saved);
    assertNotStopped();
    await rename(wrapperTemp.file, wrapper);
    // Once the first rename succeeds, finish the owned pair even if stop was
    // requested. Any error leaves a mismatched pair that startup refuses.
    await options.testHooks?.afterWrapperRename?.();
    const wrapperAfter = await readOwnedFile(wrapper);
    const wrapperInfo = await lstat(wrapper);
    if (wrapperInfo.dev !== wrapperTemp.created.dev || wrapperInfo.ino !== wrapperTemp.created.ino ||
        wrapperAfter.identity !== ownedIdentity(wrapperInfo) || wrapperAfter.text !== next) throw new Error('Migrated actor wrapper differs');
    const ownerTemp = await stage(nextOwner, false);
    await options.testHooks?.afterOwnerStage?.();
    await checkActorAndLock();
    await unchanged(ownerFile, owner); await unchanged(watchFile, watchFileBefore, MAX_WATCH_MODULE_BYTES); await unchanged(wrapper, wrapperAfter);
    await unchanged(ownerTemp.file, ownerTemp.saved);
    await rename(ownerTemp.file, ownerFile);
    const ownerAfter = await readOwnedFile(ownerFile);
    const ownerInfo = await lstat(ownerFile);
    if (ownerInfo.dev !== ownerTemp.created.dev || ownerInfo.ino !== ownerTemp.created.ino ||
        ownerAfter.identity !== ownedIdentity(ownerInfo) || ownerAfter.text !== nextOwner) throw new Error('Migrated actor metadata differs');
    return { metadata: nextMetadata, ownerContent: nextOwner };
  } catch (error) {
    migrationFailure = error;
    migrationFailed = true;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    const unknownStagingNames: string[] = [];
    for (const temp of temps) {
      try {
        if (temp.dev === undefined || temp.ino === undefined) {
          const name = path.basename(temp.file);
          if (/^\.biomancy-wrapper-migration-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/.test(name)) {
            unknownStagingNames.push(name);
          }
          throw new Error('Migration staging file identity is unknown; retained or unverified');
        }
        const info = await lstat(temp.file).catch((error: NodeJS.ErrnoException) =>
          error.code === 'ENOENT' ? undefined : Promise.reject(error));
        if (!info) continue;
        if (!info.isFile() || info.isSymbolicLink() || info.dev !== temp.dev || info.ino !== temp.ino) {
          throw new Error('Migration temporary file ownership changed');
        }
        if (options.testHooks?.unlinkTemp) await options.testHooks.unlinkTemp(temp.file);
        else await unlink(temp.file);
        const after = await lstat(temp.file).catch((error: NodeJS.ErrnoException) =>
          error.code === 'ENOENT' ? undefined : Promise.reject(error));
        if (after) throw new Error('Migration staging file removal is unverified');
      } catch (error) { cleanupErrors.push(error); }
    }
    const cleanupSummary = unknownStagingNames.length ? `staging file identity unknown; retained or unverified: ${unknownStagingNames.join(', ')}`
      : 'staging cleanup is uncertain';
    if (cleanupErrors.length) {
      const primarySummary = migrationFailed ? migrationFailureSummary(migrationFailure) : undefined;
      throw rememberMigrationSummary(new ActorMigrationCleanupError(
        migrationFailed ? [migrationFailure, ...cleanupErrors] : cleanupErrors,
        migrationFailed ? `Actor wrapper migration failed (${primarySummary}); ${cleanupSummary}`
          : `Actor wrapper migration ${cleanupSummary}`,
        migrationFailed ? { cause: migrationFailure } : undefined,
      ), migrationFailed ? `${primarySummary}; ${cleanupSummary}` : cleanupSummary);
    }
  }
}

async function runtimeIdentity() {
  const actual = await realpath(process.execPath);
  const before = await stat(actual);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(actual)) hash.update(chunk as Buffer);
  const after = await stat(actual);
  if (statIdentity(before) !== statIdentity(after) || await realpath(process.execPath) !== actual) throw new Error('Bun runtime changed during identification');
  return { sha256: hash.digest('hex'), stat: statIdentity(after), path: actual };
}

export function parse(args: string[]) {
  if (args.shift() !== 'dev') throw new Error(usage);
  const values: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--exclusive-target') {
      if (values[key]) throw new Error(usage);
      values[key] = 'true';
      continue;
    }
    const value = args[++i];
    if (!['--project', '--target', '--state-dir', '--component-selection'].includes(key) || !value || value.startsWith('--') || values[key]) throw new Error(usage);
    values[key] = value;
  }
  if (!values['--project'] || !values['--target'] || !values['--state-dir'] || !values['--exclusive-target']) throw new Error(usage);
  values['--target'] = localTarget(values['--target']);
  return values;
}

/** Prepare one explicit selection for both parent discovery and the child. */
export async function prepareCliSelection(text: unknown) {
  if (text === undefined) return undefined;
  const { parseSelection, prepareSelectionWatch } = await import('./selection-watch.ts');
  const selection = parseSelection(text);
  const components = Object.freeze(Object.fromEntries(selection.entries));
  return Object.freeze({ text: selection.text, components,
    async watch(project: string, assertCoverage?: () => void) {
      return (await prepareSelectionWatch(project, selection.text, components, undefined, assertCoverage)).module;
    },
  });
}

/** Do not enable selection through an unrelated inherited environment value. */
export function selectionEnvironment(base: NodeJS.ProcessEnv, selection?: { text: string }): NodeJS.ProcessEnv {
  const child = { ...base };
  if (selection === undefined) {
    delete child.BIOMANCY_COMPONENT_SELECTION;
    delete child.BIOMANCY_COMPONENT_SELECTION_REQUIRED;
  } else {
    child.BIOMANCY_COMPONENT_SELECTION = selection.text;
    child.BIOMANCY_COMPONENT_SELECTION_REQUIRED = '1';
  }
  return child;
}

/** Refuse selected legacy state before the ordinary migration can change it. */
export function existingWrapperDecision(existing: string, legacy: string, expected: string, selected: boolean): 'migrate' | 'matched' {
  if (existing === legacy) {
    if (selected) throw new Error('Selected components require a fresh or matching environment');
    return 'migrate';
  }
  if (existing !== expected) throw new Error('Managed actor program differs; refusing to overwrite it');
  return 'matched';
}

/** Only synthetic tests replace these traversal operations; the CLI supplies none. */
type SourceScanTestOperations = {
  readdir?: (directory: string) => Promise<string[]>;
  lstat?: (file: string) => Promise<Stats>;
};

/** Select only the same explicit workspace-entry shape supported by snapshot capture. */
function workspaceWatchRoot(entry: string): string {
  if (typeof entry !== 'string' || !entry || entry.length > 4096 || path.posix.isAbsolute(entry) ||
      entry.includes('\\') || entry.includes(':') || /[\x00-\x1f\x7f]/.test(entry)) throw new Error('Invalid workspace watch entry');
  const match = /^packages\/([A-Za-z0-9_-][A-Za-z0-9._-]*)\/src\//.exec(entry);
  const parts = entry.split('/');
  if (!match || parts.some((part) => !part || part === '.' || part === '..' || EXCLUDED.has(part.toLowerCase()) ||
      /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx)|id_rsa|(?:.*[._-])?(?:secret|credentials?|password|token|private[_-]?key)(?:[._-].*)?)$/i.test(part)) ||
      !/\.tsx?$/.test(entry) || entry.endsWith('.d.ts') || /(?:^|[._-])generated\.tsx?$/i.test(entry)) {
    throw new Error('Invalid workspace watch entry');
  }
  return `packages/${match[1]}/src`;
}

// Only an own data-property ENOENT is sufficient for a retry or optional absence.
function isMissing(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || types.isProxy(error)) return false;
  try {
    const code = Object.getOwnPropertyDescriptor(error, 'code');
    return !!code && 'value' in code && code.value === 'ENOENT';
  } catch { return false; }
}

async function scanSourcePaths(project: string, testOperations?: SourceScanTestOperations,
  assertWatchCoverage?: () => void, workspaceEntry?: string, includeShape = false): Promise<{ files: string[]; workspaceShape?: string }> {
  const readDirectory = testOperations?.readdir ?? readdir;
  const inspectEntry = testOperations?.lstat ?? lstat;
  const workspaceRoot = workspaceEntry === undefined ? undefined : workspaceWatchRoot(workspaceEntry);
  const workspacePackage = workspaceRoot ? path.posix.dirname(workspaceRoot) : undefined;
  if (includeShape && !workspaceRoot && (!path.isAbsolute(project) || path.normalize(project) !== project ||
      await realpath(project) !== project)) throw new Error('Selected source watch requires a canonical project');
  type WorkspaceObservation = { directories: readonly { name: string; dev: number; ino: number }[]; metadata: string };
  type WorkspaceDirectoryObservation = { directory: string; nested: boolean; dev: number; ino: number; names: readonly string[] };
  type WorkspaceFileObservation = { file: string; identity: string };
  let observation: WorkspaceObservation | undefined;
  let workspaceDirectories: readonly WorkspaceDirectoryObservation[] | undefined;
  let rootDirectories: readonly WorkspaceDirectoryObservation[] | undefined;
  let rootFiles: readonly WorkspaceFileObservation[] | undefined;
  let workspaceFiles: readonly WorkspaceFileObservation[] | undefined;

  async function inspectWorkspace(): Promise<WorkspaceObservation> {
    if (!workspaceRoot || !workspacePackage || !path.isAbsolute(project) || path.normalize(project) !== project ||
        await realpath(project) !== project) throw new Error('Workspace watch requires a canonical project');
    const directories: { name: string; dev: number; ino: number }[] = [];
    for (const name of ['packages', workspacePackage, workspaceRoot]) {
      const directory = path.join(project, ...name.split('/'));
      const info = await inspectEntry(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Workspace watch directory is unavailable');
      const canonical = await realpath(directory);
      if (!canonical.startsWith(project + path.sep) || path.relative(project, canonical).split(path.sep)
        .some((part) => EXCLUDED.has(part.toLowerCase()))) throw new Error('Excluded or external workspace watch directory');
      directories.push({ name, dev: info.dev, ino: info.ino });
    }
    const ancestor = path.join(project, 'packages/package.json');
    const ancestorInfo = await inspectEntry(ancestor).catch((error: unknown) => { if (isMissing(error)) return undefined; throw error; });
    if (ancestorInfo) throw new Error('Workspace watch ancestor metadata is unsupported');
    const file = path.join(project, ...workspacePackage.split('/'), 'package.json');
    const info = await inspectEntry(file);
    if (!info.isFile() || info.isSymbolicLink() || !Number.isSafeInteger(info.size) || info.size < 0 || info.size > 1024 * 1024) {
      throw new Error('Workspace package metadata is unavailable');
    }
    return { directories, metadata: ownedIdentity(info) };
  }
  const sameWorkspace = (left: WorkspaceObservation, right: WorkspaceObservation) =>
    JSON.stringify(left) === JSON.stringify(right);
  // Private identity markers cannot be forged by an arbitrary thrown value.
  const vanishedEntries = new WeakMap<object, unknown>();
  const vanished = (original: unknown) => { const marker = {}; vanishedEntries.set(marker, original); return marker; };
  async function inspectWorkspaceDirectory(directory: string, nested: boolean): Promise<Stats> {
    try {
      const info = await inspectEntry(directory);
      if (!info.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== directory) {
        throw new Error('Workspace source directory changed during scan');
      }
      return info;
    } catch (error) {
      if (nested && isMissing(error)) throw vanished(error);
      throw error;
    }
  }
  async function checkWorkspaceDirectories(directories: readonly WorkspaceDirectoryObservation[]): Promise<void> {
    let entries = 0;
    for (const observed of directories) {
      const before = await inspectWorkspaceDirectory(observed.directory, observed.nested);
      if (before.dev !== observed.dev || before.ino !== observed.ino) throw new Error('Workspace source directory changed during scan');
      let names: string[];
      try { names = await readDirectory(observed.directory); }
      catch (error) {
        if (observed.nested && isMissing(error)) throw vanished(error);
        throw error;
      }
      entries += names.length;
      if (entries > 8192) throw new Error('Workspace source watch has too many entries');
      names.sort();
      const after = await inspectWorkspaceDirectory(observed.directory, observed.nested);
      if (after.dev !== observed.dev || after.ino !== observed.ino || names.length !== observed.names.length ||
          names.some((name, index) => name !== observed.names[index])) {
        throw new Error('Workspace source directory changed during scan');
      }
    }
  }
  async function checkWorkspaceFiles(files: readonly WorkspaceFileObservation[]): Promise<void> {
    for (const observed of files) {
      try {
        const info = await inspectEntry(observed.file);
        if (!info.isFile() || info.isSymbolicLink() || ownedIdentity(info) !== observed.identity ||
            await realpath(observed.file) !== observed.file) throw new Error('Workspace source file changed during scan');
      } catch (error) {
        if (isMissing(error)) throw vanished(error);
        throw error;
      }
    }
  }
  async function scanSourceTree(): Promise<string[]> {
    // A discarded attempt must not contribute files or bytes to the next scan.
    const files: string[] = [];
    const directories: WorkspaceDirectoryObservation[] = [];
    const rootShapeDirectories: WorkspaceDirectoryObservation[] = [];
    const rootShapeFiles: WorkspaceFileObservation[] = [];
    const selectedFiles: WorkspaceFileObservation[] = [];
    let bytes = 0, workspaceEntries = 0, rootShapeEntries = 0;
    async function visit(dir: string, nested: boolean, workspace: boolean): Promise<void> {
      const before = workspace || includeShape ? await inspectWorkspaceDirectory(dir, nested) : undefined;
      let names: string[];
      try { names = await readDirectory(dir); }
      catch (error) {
        // The root itself is required. Only a directory already identified
        // from its parent's listing may be retried as a vanished entry.
        if (nested && isMissing(error)) throw vanished(error);
        throw error;
      }
      if (workspace) {
        workspaceEntries += names.length;
        if (workspaceEntries > 8192) throw new Error('Workspace source watch has too many entries');
      } else if (includeShape) {
        rootShapeEntries += names.length;
        if (rootShapeEntries > 8192) throw new Error('Root source watch has too many entries');
      }
      names.sort();
      if (before) {
        const after = await inspectWorkspaceDirectory(dir, nested);
        if (before.dev !== after.dev || before.ino !== after.ino) throw new Error('Workspace source directory changed during scan');
        (workspace ? directories : rootShapeDirectories).push({ directory: dir, nested, dev: before.dev, ino: before.ino, names: [...names] });
      }
      for (const name of names) {
        if (EXCLUDED.has(workspace ? name.toLowerCase() : name)) continue;
        if (workspace && /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx)|id_rsa|(?:.*[._-])?(?:secret|credentials?|password|token|private[_-]?key)(?:[._-].*)?)$/i.test(name)) {
          throw new Error('Secret-like workspace source names are unsupported');
        }
        const file = path.join(dir, name);
        let info: Stats;
        try { info = await inspectEntry(file); }
        catch (error) {
          if (isMissing(error)) throw vanished(error);
          throw error;
        }
        if (info.isSymbolicLink()) throw new Error('Source watch does not follow symlinks');
        if ((workspace ? name.toLowerCase() : name) === 'package.json') throw new Error('Nested package metadata is unsupported');
        if (info.isDirectory()) await visit(file, true, workspace);
        else if (info.isFile() && /\.tsx?$/.test(name)) {
          if (/^(?:\.env(?:\..*)?|(?:.*[._-])?(?:secret|credentials?|password|token|private[_-]?key)(?:[._-].*)?)$/i.test(name)) {
            throw new Error('Secret-like source names are unsupported by the watch subset');
          }
          bytes += info.size;
          if (info.size > 1024 * 1024 || bytes > 16 * 1024 * 1024 || files.length >= 1024) throw new Error('Source watch exceeds local limits');
          if (workspace) selectedFiles.push({ file, identity: ownedIdentity(info) });
          else if (includeShape) rootShapeFiles.push({ file, identity: ownedIdentity(info) });
          files.push(file);
        }
      }
    }
    await visit(path.join(project, 'src'), false, false);
    if (includeShape) {
      rootDirectories = rootShapeDirectories;
      rootFiles = rootShapeFiles;
    }
    if (workspaceRoot && workspacePackage && workspaceEntry) {
      const before = await inspectWorkspace();
      const meta = path.join(project, ...workspacePackage.split('/'), 'package.json');
      const metaInfo = await inspectEntry(meta);
      bytes += metaInfo.size;
      if (bytes > 16 * 1024 * 1024 || files.length >= 1024) throw new Error('Source watch exceeds local limits');
      files.push(meta);
      await visit(path.join(project, ...workspaceRoot.split('/')), false, true);
      if (!files.includes(path.join(project, ...workspaceEntry.split('/')))) throw new Error('Selected workspace entry is unavailable');
      const after = await inspectWorkspace();
      if (!sameWorkspace(before, after)) throw new Error('Workspace watch inputs changed during scan');
      if (includeShape) await checkWorkspaceDirectories(rootShapeDirectories);
      await checkWorkspaceDirectories(directories);
      if (includeShape) await checkWorkspaceFiles(rootShapeFiles);
      await checkWorkspaceFiles(selectedFiles);
      observation = after;
      workspaceDirectories = directories;
      workspaceFiles = selectedFiles;
    } else if (includeShape) {
      await checkWorkspaceDirectories(rootShapeDirectories);
      await checkWorkspaceFiles(rootShapeFiles);
    }
    return files;
  }
  let files: string[] | undefined;
  const attempts = assertWatchCoverage ? MAX_SOURCE_SCAN_ATTEMPTS : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const scanned = await scanSourceTree();
      // The root entry is separate from the existing src count and byte budgets.
      const program = path.join(project, 'alchemy.run.ts');
      const programInfo = await lstat(program);
      if (!programInfo.isFile() || programInfo.isSymbolicLink() || !Number.isSafeInteger(programInfo.size) ||
          programInfo.size < 0 || programInfo.size > 1024 * 1024) {
        throw new Error('Project program must be a regular file of at most 1 MiB');
      }
      scanned.push(program);
      const binaryLock = await lstat(path.join(project, 'bun.lockb')).catch((error: unknown) => { if (isMissing(error)) return undefined; throw error; });
      if (binaryLock) throw new Error('Binary lockfiles are unsupported');
      for (const name of ['package.json', 'tsconfig.json', ...LOCKFILES]) {
        const file = path.join(project, name);
        const info = await lstat(file).catch((error: unknown) => { if (isMissing(error)) return undefined; throw error; });
        if (info?.isFile() && !info.isSymbolicLink()) scanned.push(file);
      }
      if (workspaceRoot) {
        if (!observation || !workspaceDirectories || !workspaceFiles || !sameWorkspace(observation, await inspectWorkspace())) {
          throw new Error('Workspace watch inputs changed during scan');
        }
        if (includeShape) {
          if (!rootDirectories || !rootFiles) throw new Error('Root source shape is unavailable');
          await checkWorkspaceDirectories(rootDirectories);
          await checkWorkspaceFiles(rootFiles);
        }
        await checkWorkspaceDirectories(workspaceDirectories);
        await checkWorkspaceFiles(workspaceFiles);
      } else if (includeShape) {
        if (!rootDirectories || !rootFiles) throw new Error('Root source shape is unavailable');
        await checkWorkspaceDirectories(rootDirectories);
        await checkWorkspaceFiles(rootFiles);
      }
      files = scanned;
      break;
    }
    catch (error) {
      if (typeof error !== 'object' || error === null || !vanishedEntries.has(error)) throw error;
      if (attempt === attempts - 1) throw vanishedEntries.get(error);
      assertWatchCoverage!();
    }
  }
  if (!files) throw new Error('Source scan did not complete');
  const workspaceShape = includeShape && workspaceRoot && workspaceEntry && workspaceDirectories && rootDirectories
    ? createHash('sha256').update(JSON.stringify({ entry: workspaceEntry,
      rootDirectories: rootDirectories.map(({ directory, names }) =>
        [path.relative(project, directory).split(path.sep).join('/'), names]),
      workspaceDirectories: workspaceDirectories.map(({ directory, names }) =>
        [path.relative(project, directory).split(path.sep).join('/'), names]) })).digest('hex')
    : includeShape && !workspaceRoot && rootDirectories
    ? createHash('sha256').update(JSON.stringify({ schema: 'biomancy.root-source-shape/v1',
      rootDirectories: rootDirectories.map(({ directory, names }) =>
        [path.relative(project, directory).split(path.sep).join('/'), names]) })).digest('hex')
    : undefined;
  return { files: files.sort(), workspaceShape };
}

export async function sourcePaths(project: string, testOperations?: SourceScanTestOperations,
  assertWatchCoverage?: () => void, workspaceEntry?: string): Promise<string[]> {
  return (await scanSourcePaths(project, testOperations, assertWatchCoverage, workspaceEntry)).files;
}

/** Provide a sampled root-source membership identity for an explicit selection. */
export async function rootSourcePaths(project: string, testOperations?: SourceScanTestOperations,
  assertWatchCoverage?: () => void): Promise<{ files: string[]; workspaceShape: string }> {
  const result = await scanSourcePaths(project, testOperations, assertWatchCoverage, undefined, true);
  if (!result.workspaceShape) throw new Error('Root source shape is unavailable');
  return { files: result.files, workspaceShape: result.workspaceShape };
}

/** Provide a sampled directory-membership identity for one explicit workspace entry. */
export async function workspaceSourcePaths(project: string, workspaceEntry: string,
  testOperations?: SourceScanTestOperations, assertWatchCoverage?: () => void): Promise<{ files: string[]; workspaceShape: string }> {
  workspaceWatchRoot(workspaceEntry);
  const result = await scanSourcePaths(project, testOperations, assertWatchCoverage, workspaceEntry, true);
  if (!result.workspaceShape) throw new Error('Workspace source shape is unavailable');
  return { files: result.files, workspaceShape: result.workspaceShape };
}

export function watchModule(files: string[], workspaceShape?: string): string {
  if (workspaceShape !== undefined && (typeof workspaceShape !== 'string' || !/^[0-9a-f]{64}$/.test(workspaceShape))) {
    throw new Error('Invalid workspace source shape');
  }
  const declarations = files.map((file, i) => `import f${i} from ${JSON.stringify(pathToFileURL(file).href)} with { type: "text" };`).join('\n');
  const names = [...files.map((_file, i) => `f${i}`), ...(workspaceShape === undefined ? [] : [JSON.stringify(workspaceShape)])].join(',');
  return `${declarations}\nimport { createHash } from 'node:crypto';\nexport const sourceFingerprint = createHash('sha256').update(JSON.stringify([${names}])).digest('hex');\n`;
}

/** The caller has already attached the shared error/close latch to the watcher. */
export function bindProjectWatcher(watcher: FSWatcher, failure: ReturnType<typeof createWatchFailureLatch>) {
  let active = true;
  return {
    active: () => active && !failure.first(),
    close() { active = false; failure.close(watcher); },
  };
}

/** Serialize the existing debounced refreshes and stop admitting them before cleanup. */
export function createWatchRefreshQueue(refresh: () => Promise<void>, report: (error: unknown) => void, delayMs = 100) {
  let tail: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let accepting = true, failed = false;
  let firstFailure: unknown;
  function enqueue(): Promise<void> {
    if (!accepting || failed) return Promise.resolve();
    const result = tail.then(async () => { if (accepting && !failed) await refresh(); });
    tail = result.catch((error) => {
      if (failed) return;
      failed = true; firstFailure = error;
      try { report(error); } catch { /* Keep the original refresh failure. */ }
    });
    return result;
  }
  return {
    runNow: enqueue,
    schedule() {
      if (!accepting || failed) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = undefined; void enqueue().catch(() => {}); }, delayMs);
    },
    async stopAndSettle() {
      accepting = false;
      if (timer) clearTimeout(timer);
      timer = undefined;
      await tail;
    },
    failure: () => failed ? { error: firstFailure } : undefined,
  };
}

/** Use the already-observed watcher for the serialized post-attachment scan. */
export function startProjectWatch(watcher: FSWatcher, failure: ReturnType<typeof createWatchFailureLatch>,
  queue: ReturnType<typeof createWatchRefreshQueue>) {
  const binding = bindProjectWatcher(watcher, failure);
  return { binding, initial: queue.runNow() };
}

/** Keep watcher coverage until all admitted refresh work has settled. */
export async function settleRefreshBeforeClosing(queue: ReturnType<typeof createWatchRefreshQueue> | undefined,
  closers: readonly (() => void)[]): Promise<void> {
  await queue?.stopAndSettle();
  const failures: unknown[] = [];
  for (const close of closers) try { close(); } catch (error) { failures.push(error); }
  if (failures.length) throw new AggregateError(failures, 'Watcher cleanup is uncertain', { cause: failures[0] });
}

/** Check the held descriptor, named inode and exact lock bytes before any release. */
export async function settleActorLock(lock: Pick<FileHandle, 'stat' | 'close'>, lockPath: string,
  expected: { dev: number; ino: number; contents: string }, mayRelease: boolean): Promise<void> {
  let primary: unknown, failed = false, verifiedIdentity: string | undefined;
  try {
    const opened = await lock.stat();
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino) {
      throw new Error('Actor lock changed; custody is uncertain');
    }
    const observed = await readOwnedFile(lockPath, 4096);
    if (observed.identity !== ownedIdentity(opened) || observed.text !== expected.contents) {
      throw new Error('Actor lock changed; custody is uncertain');
    }
    verifiedIdentity = observed.identity;
  } catch (error) {
    failed = true;
    primary = (error as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? new Error('Actor lock is missing; custody is uncertain', { cause: error }) : error;
  }
  try { await lock.close(); }
  catch (cleanup) {
    if (failed) throw new AggregateError([primary, cleanup], 'Actor lock check and descriptor close are uncertain', { cause: primary });
    throw cleanup;
  }
  if (failed) throw primary;
  const current = await lstat(lockPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error('Actor lock is missing; custody is uncertain', { cause: error });
    throw error;
  });
  if (!current.isFile() || current.isSymbolicLink() || ownedIdentity(current) !== verifiedIdentity) {
    throw new Error('Actor lock changed; custody is uncertain');
  }
  // This narrows ordinary races but is not an atomic check-and-unlink against
  // a non-cooperative same-user writer.
  if (mayRelease) await unlink(lockPath);
}

/** A failed initial stat never authorizes unlinking an unidentified new lock. */
export async function identifyCreatedActorLock(lock: Pick<FileHandle, 'stat' | 'close'>): Promise<Stats> {
  try { return await lock.stat(); }
  catch (primary) {
    try { await lock.close(); }
    catch (cleanup) { throw new AggregateError([primary, cleanup], 'Actor lock stat and descriptor close are uncertain', { cause: primary }); }
    throw primary;
  }
}

export function combineEnvironmentCleanupFailure(primary: unknown, cleanup: readonly unknown[]): AggregateError {
  return new AggregateError([primary, ...cleanup],
    `Environment failed (${migrationFailureSummary(primary)}); cleanup is uncertain`, { cause: primary });
}

type RuntimeCleanupTestOperations = {
  remove?: (launch: RuntimeLaunch) => Promise<void>;
  report?: (message: string) => void;
};

// The module's genuine markers retain their identity even if their prototype changes.
const custodyUnsettledInstances = new WeakSet<object>();
const classificationUncertainInstances = new WeakSet<object>();
const watchRefreshStoppedInstances = new WeakSet<object>();
class WatchRefreshStoppedError extends Error {
  constructor() { super('Environment stopped during source refresh'); watchRefreshStoppedInstances.add(this); }
}
const isKnownInstance = (set: WeakSet<object>, value: unknown) => value !== null &&
  (typeof value === 'object' || typeof value === 'function') && set.has(value);

/** A producer summary is not proof that an acknowledged command has stopped. */
export class CommandCustodyUnsettledError extends Error {
  declare readonly summary: CustodySummary | undefined;
  declare readonly launchAttempted: boolean;
  constructor(summary: CustodySummary | undefined, launchAttempted: boolean) {
    super('Command custody is unsettled');
    Object.defineProperty(this, 'summary', { value: summary, enumerable: false });
    Object.defineProperty(this, 'launchAttempted', { value: launchAttempted, enumerable: false });
    custodyUnsettledInstances.add(this);
  }
}

/** Classification failed without establishing which custody component was involved. */
export class FailureClassificationUncertainError extends Error {
  constructor() { super('Failure classification is uncertain'); classificationUncertainInstances.add(this); }
}

/** Uninspectable thrown values conservatively retain custody. */
export function classifyCaughtEnvironmentFailure(error: unknown, parentReturned: boolean,
  launchAttempted: boolean, secondary: unknown[]): boolean {
  let custody = false, watcher = false, uncertain = false;
  const pending: unknown[] = [error], seen = new Set<unknown>();
  while (pending.length) {
    if (seen.size >= 128) { uncertain = true; break; }
    const error = pending.shift();
    if (seen.has(error)) continue;
    seen.add(error);
    const knownCustody = isCommandCustodyCleanupError(error), knownWatcher = isWatcherAcquisitionUncertainError(error);
    if (knownCustody) custody = true;
    if (knownWatcher) watcher = true;
    const opaque = hasOpaquePrototype(error);
    if (opaque) {
      uncertain = true;
      if (types.isProxy(error) || error === null || (typeof error !== 'object' && typeof error !== 'function')) continue;
    }
    try {
      if (!opaque) {
        const custodyPrototype = error instanceof CommandCustodyCleanupError;
        const watcherPrototype = error instanceof WatcherAcquisitionUncertainError;
        if ((!knownCustody && custodyPrototype) || (!knownWatcher && watcherPrototype)) uncertain = true;
        const knownUnsettled = isKnownInstance(custodyUnsettledInstances, error);
        const knownClassification = isKnownInstance(classificationUncertainInstances, error);
        if (knownUnsettled || knownClassification || error instanceof CommandCustodyUnsettledError ||
            error instanceof FailureClassificationUncertainError) uncertain = true;
        if (isKnownInstance(watchRefreshStoppedInstances, error) !== (error instanceof WatchRefreshStoppedError)) uncertain = true;
      }
      if (error === null || (typeof error !== 'object' && typeof error !== 'function')) continue;
      for (const key of ['cause', 'cleanupCause']) {
        const cause = Object.getOwnPropertyDescriptor(error, key);
        if ((cause && !('value' in cause)) || (!cause && !opaque && key in error)) uncertain = true;
        else if (cause?.value !== undefined) pending.push(cause.value);
      }
      const entries = Object.getOwnPropertyDescriptor(error, 'errors');
      if ((!opaque && error instanceof AggregateError) || entries) {
        if (!entries || !('value' in entries) || !Array.isArray(entries.value) || types.isProxy(entries.value)) {
          uncertain = true; continue;
        }
        const length = Object.getOwnPropertyDescriptor(entries.value, 'length')?.value;
        if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) { uncertain = true; continue; }
        const available = Math.max(0, 128 - seen.size - pending.length);
        if (length > available) uncertain = true;
        for (let index = 0; index < Math.min(length, available); index++) {
          const entry = Object.getOwnPropertyDescriptor(entries.value, String(index));
          if (!entry || !('value' in entry)) { uncertain = true; continue; }
          pending.push(entry.value);
        }
      }
    } catch { uncertain = true; }
  }
  if (custody && !parentReturned) secondary.push(new CommandCustodyUnsettledError(undefined, launchAttempted));
  if (uncertain) secondary.push(new FailureClassificationUncertainError());
  return custody || watcher || uncertain;
}

/** Track whether the stop log actually returned with a custody summary. */
export function createCustodyStopReport() {
  let reported = false;
  return {
    emit(summary: CustodySummary | undefined, write: () => void) {
      write();
      if (summary) reported = true;
    },
    reported() { return reported; },
  };
}

/** Report unobserved work unless a stop summary was successfully emitted. */
export async function settleCommandCustody(parent: Pick<CommandCustodyParent, 'close'>,
  launchAttempted: boolean, cleanupFailures: unknown[], stopSummaryReported = false): Promise<void> {
  let summary: CustodySummary | undefined;
  try { summary = await parent.close(); }
  catch (error) {
    cleanupFailures.push(error);
    if (!stopSummaryReported) cleanupFailures.push(new CommandCustodyUnsettledError(undefined, launchAttempted));
    return;
  }
  if (summary?.scanSettled !== true || summary.failed !== false ||
      ((!launchAttempted || !stopSummaryReported) &&
        (summary.intentsAcknowledged !== 0 || summary.pidsRegistered !== 0 || summary.acknowledgedWithoutPid !== 0))) {
    cleanupFailures.push(new CommandCustodyUnsettledError(summary, launchAttempted));
  }
}

/** Record runtime and reporting failures without skipping the actor-lock settlement. */
export async function settleRuntimeAndActorLock(options: {
  launchAttempted: boolean; runtimeLaunch?: RuntimeLaunch; lock: Pick<FileHandle, 'stat' | 'close'>; lockPath: string;
  lockStat: { dev: number; ino: number; contents: string }; publicationUnsettled: boolean; cleanupFailures: unknown[];
}, testOperations?: RuntimeCleanupTestOperations): Promise<void> {
  const { launchAttempted, runtimeLaunch, lock, lockPath, lockStat, publicationUnsettled, cleanupFailures } = options;
  if (!launchAttempted && runtimeLaunch) {
    try { await (testOperations?.remove ?? removeUnlaunchedRuntime)(runtimeLaunch); }
    catch (error) {
      cleanupFailures.push(error);
      try { (testOperations?.report ?? console.error)('Unlaunched runtime directory was retained because ownership could not be verified'); }
      catch (reportError) { cleanupFailures.push(reportError); }
    }
  }
  try {
    await settleActorLock(lock, lockPath, lockStat,
      !launchAttempted && !publicationUnsettled && cleanupFailures.length === 0);
  } catch (error) { cleanupFailures.push(error); }
}

/** Preserve the first asynchronous cause when setup later exits or cleanup fails. */
export function createFirstFailureCapture() {
  let recorded = false, first: unknown;
  const later: unknown[] = [];
  return {
    remember(error: unknown) {
      if (!recorded) { recorded = true; first = error; }
      else if (error !== first && !later.includes(error)) later.push(error);
    },
    firstOr(fallback: unknown) { return recorded ? first : fallback; },
    hasFailure() { return recorded; },
    all() { return recorded ? [first, ...later] : []; },
  };
}

/** Include failures observed while final settlement was still awaiting work. */
export function finalizeEnvironmentFailures(options: {
  runFailed: boolean; runFailure: unknown; asynchronous: readonly unknown[];
  secondary: readonly unknown[]; cleanup: readonly unknown[];
}): { error: unknown } | undefined {
  const hasPrimary = options.runFailed || options.asynchronous.length > 0;
  const primary = options.runFailed ? options.runFailure : options.asynchronous[0];
  const seen = new Set<unknown>();
  if (hasPrimary) seen.add(primary);
  const later: unknown[] = [];
  for (const error of [...options.asynchronous, ...options.secondary, ...options.cleanup]) {
    if (seen.has(error)) continue;
    seen.add(error); later.push(error);
  }
  if (hasPrimary) {
    if (later.length) return { error: combineEnvironmentCleanupFailure(primary, later) };
    return options.runFailed ? undefined : { error: primary };
  }
  return later.length ? { error: new AggregateError(later, 'Environment cleanup is uncertain', { cause: later[0] }) } : undefined;
}

/** Completion logging must not mask errors already collected during settlement. */
export function reportSettledEnvironmentStop(report: () => void, failures: unknown[], markUncertain: () => void): void {
  if (failures.length) markUncertain();
  try { report(); } catch (error) { failures.push(error); markUncertain(); }
  if (failures.length) throw new AggregateError(failures, 'Environment stop is uncertain', { cause: failures[0] });
}

type FailureSecondaryPhase = 'remember' | 'log' | 'stop';
/** Reporting failures are secondary and never escape a watcher/owner callback. */
export function logWatchFailureAndStop(log: () => void, stop: () => void,
  secondary: (error: unknown, phase: FailureSecondaryPhase) => void = () => {}): void {
  const note = (error: unknown, phase: FailureSecondaryPhase) => { try { secondary(error, phase); } catch { /* Keep the first failure. */ } };
  try { log(); } catch (error) { note(error, 'log'); }
  try { stop(); } catch (error) { note(error, 'stop'); }
}

/** The same first-cause, logging and stop path is used by production callbacks. */
export function notifyEnvironmentFailure(primary: unknown, actions: {
  remember: (error: unknown) => void; log: () => void; stop: () => void;
  secondary: (error: unknown, phase: FailureSecondaryPhase) => void;
}): void {
  try { actions.remember(primary); }
  catch (error) { try { actions.secondary(error, 'remember'); } catch { /* Keep the first failure. */ } }
  logWatchFailureAndStop(actions.log, actions.stop, actions.secondary);
}

type WatchPairTestOperations = {
  write?: (fd: number, bytes: Buffer, offset: number, length: number, position: number) => number;
  close?: (fd: number) => void;
};

/** Publish to the existing inodes without yielding between the health check and writes.
 * The watch/owner pair is not transactional; any attempted mutation or failed
 * close followed by an error retains custody. Test operations are synthetic.
 */
export function publishWatchPairSync(options: {
  watchFile: string; ownerFile: string; expectedWatch: string; expectedOwner: string;
  nextWatch: string; nextOwner: string; assertCoverage: () => void; retainCustody: () => void;
}, testOperations?: WatchPairTestOperations): void {
  const descriptors: number[] = [];
  let mutated = false, failed = false, primary: unknown;
  const cleanup: unknown[] = [];
  const readOwned = (fd: number, file: string, limit: number): Buffer => {
    const before = fstatSync(fd), named = lstatSync(file);
    if (!before.isFile() || named.isSymbolicLink() || !named.isFile() ||
        ownedIdentity(before) !== ownedIdentity(named) || !Number.isSafeInteger(before.size) ||
        before.size < 0 || before.size > limit) throw new Error('Managed actor file is unavailable');
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error('Managed actor file changed');
      offset += count;
    }
    const extra = Buffer.alloc(1);
    if (readSync(fd, extra, 0, 1, offset)) throw new Error('Managed actor file changed');
    const after = fstatSync(fd), current = lstatSync(file);
    if (ownedIdentity(before) !== ownedIdentity(after) || ownedIdentity(after) !== ownedIdentity(current)) {
      throw new Error('Managed actor files changed; refusing to overwrite them');
    }
    return bytes;
  };
  const openOwned = (file: string, limit: number, expected: string) => {
    const fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    descriptors.push(fd);
    if (!readOwned(fd, file, limit).equals(Buffer.from(expected, 'utf8'))) {
      throw new Error('Managed actor files changed; refusing to overwrite them');
    }
    return fd;
  };
  const replace = (fd: number, text: string) => {
    const bytes = Buffer.from(text, 'utf8');
    ftruncateSync(fd, 0);
    let offset = 0;
    while (offset < bytes.length) {
      const count = (testOperations?.write ?? writeSync)(fd, bytes, offset, bytes.length - offset, offset);
      if (!Number.isSafeInteger(count) || count <= 0 || count > bytes.length - offset) throw new Error('Managed actor write was incomplete');
      offset += count;
    }
  };
  try {
    if (Buffer.byteLength(options.nextWatch, 'utf8') > MAX_WATCH_MODULE_BYTES ||
        Buffer.byteLength(options.nextOwner, 'utf8') > 1024 * 1024) throw new Error('Managed actor file is too large');
    const watchFd = openOwned(options.watchFile, MAX_WATCH_MODULE_BYTES, options.expectedWatch);
    const ownerFd = openOwned(options.ownerFile, 1024 * 1024, options.expectedOwner);
    options.assertCoverage();
    mutated = true;
    replace(watchFd, options.nextWatch);
    options.assertCoverage();
    replace(ownerFd, options.nextOwner);
    options.assertCoverage();
    if (!readOwned(watchFd, options.watchFile, MAX_WATCH_MODULE_BYTES).equals(Buffer.from(options.nextWatch, 'utf8')) ||
        !readOwned(ownerFd, options.ownerFile, 1024 * 1024).equals(Buffer.from(options.nextOwner, 'utf8'))) {
      throw new Error('Managed actor file readback differs');
    }
    options.assertCoverage();
  } catch (error) { failed = true; primary = error; }
  for (const fd of descriptors.reverse()) {
    try { (testOperations?.close ?? closeSync)(fd); } catch (error) { cleanup.push(error); }
  }
  if ((failed && mutated) || cleanup.length) options.retainCustody();
  if (failed && cleanup.length) throw new AggregateError([primary, ...cleanup], 'Watch publication and descriptor cleanup are uncertain', { cause: primary });
  if (failed) throw primary;
  if (cleanup.length) throw new AggregateError(cleanup, 'Watch publication descriptor cleanup is uncertain');
}

async function groupAlive(pid: number): Promise<boolean> {
  try { process.kill(-pid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true; // Unknown custody is not a clean stop.
    throw error;
  }
}

function signalOwnedGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH' && code !== 'EPERM') throw error;
  }
}

async function compilerPathIdentity(file: string): Promise<string> {
  const entries: string[] = [];
  for (let current = file;; current = path.dirname(current)) {
    const info = await lstat(current);
    if (info.isSymbolicLink() || (current === file ? !info.isFile() : !info.isDirectory())) {
      throw new Error('Compiler path must be a regular file without symlinks');
    }
    entries.push([current, info.dev, info.ino, info.mode,
      ...(current === file ? [info.size, info.mtimeMs, info.ctimeMs] : [])].join(':'));
    if (path.dirname(current) === current) break;
  }
  if (await realpath(file) !== file) throw new Error('Compiler path must be a regular file without symlinks');
  return entries.join('\n');
}

async function dependencyIdentity(file: string): Promise<{ actual: string; fingerprint: string; sha256: string }> {
  const actual = await realpath(file);
  const before = await stat(actual);
  if (!before.isFile()) throw new Error('Build driver or parser is not a regular file');
  const contents = await readFile(actual);
  const after = await stat(actual);
  if (statIdentity(before) !== statIdentity(after) || contents.length !== after.size || await realpath(file) !== actual) {
    throw new Error('Build driver or parser changed during setup; restart the environment');
  }
  return { actual, fingerprint: statIdentity(after), sha256: createHash('sha256').update(contents).digest('hex') };
}

type StopControl = { requested: boolean; request?: () => void };

/** Only a safely identified intentional stop may suppress refresh failure reporting. */
export function reportWatchRefreshFailure(error: unknown, actions: {
  stopping: () => boolean; uncertain: () => void; signal: (error: unknown) => void;
  secondary: (error: unknown) => void;
}): void {
  let stopped = false, unknown = false;
  try {
    // Reuse the bounded classifier so wrapped lifecycle markers remain visible.
    unknown = classifyCaughtEnvironmentFailure(error, true, false, []);
    if (hasOpaquePrototype(error)) unknown = true;
    else {
      const knownStop = isKnownInstance(watchRefreshStoppedInstances, error);
      const stopPrototype = error instanceof WatchRefreshStoppedError;
      stopped = knownStop && stopPrototype;
      if (knownStop !== stopPrototype) unknown = true;
    }
  } catch { unknown = true; }
  if (unknown) {
    try { actions.uncertain(); }
    catch (failure) { try { actions.secondary(failure); } catch { /* Preserve the refresh failure. */ } }
  }
  if (stopped && !unknown && actions.stopping()) return;
  actions.signal(error);
}

/** Reject a watched scan or publication after any observed stop or watcher failure. */
export function assertProjectWatchCoverage(projectWatch: ReturnType<typeof bindProjectWatcher> | undefined,
  failure: ReturnType<typeof createWatchFailureLatch>, stop: StopControl, closing: boolean): void {
  const first = failure.first();
  if (first && !first.alreadyStopping) throw new Error('Filesystem watcher failed during source refresh', { cause: first.cause });
  if (closing || stop.requested) throw new WatchRefreshStoppedError();
  if (!projectWatch?.active()) throw new Error('Project watch coverage is unavailable');
}

function assertDirectWatchTransport(mode: string | undefined): void {
  if (mode === undefined) return;
  if (mode === 'parent-ipc-v1') {
    throw new Error('The development watch does not support parent-IPC actor transport');
  }
  throw new Error('Unknown host transport selection');
}

async function run(opts: Record<string, string>, stop: StopControl) {
  // The watch always supplies direct target settings. The stack's parent-IPC
  // mode rejects those settings and requires a separately owned channel.
  // Refuse the incompatible inherited mode before touching actor state.
  assertDirectWatchTransport(process.env.BIOMANCY_HOST_TRANSPORT);
  const componentSelection = await prepareCliSelection(opts['--component-selection']);
  for (const name of ['BIOMANCY_UPDATE_TOKEN', 'BIOMANCY_TARGET_ID', 'BIOMANCY_TSRS']) if (!process.env[name]) throw new Error(`Missing ${name}`);
  const compilerFile = path.resolve(process.env.BIOMANCY_TSRS!);
  const compilerPathBefore = await compilerPathIdentity(compilerFile);
  const project = await realpath(opts['--project']);
  await mkdir(opts['--state-dir'], { recursive: true, mode: 0o700 });
  const state = await realpath(opts['--state-dir']);
  if (state === project || state.startsWith(project + path.sep) || project.startsWith(state + path.sep)) throw new Error('Project and state directories must be separate');
  const program = path.join(project, 'alchemy.run.ts');
  if (!(await lstat(program)).isFile()) throw new Error('Project requires alchemy.run.ts');
  const wrapperText = guardedProgramWrapper(project, program, componentSelection?.text);
  const legacyWrapperText = legacyProgramWrapper(program);
  const actor = path.join(state, 'actor');
  let freshActor = false;
  try { await mkdir(actor, { mode: 0o700 }); freshActor = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const actorStat = await lstat(actor);
  if (!actorStat.isDirectory() || actorStat.isSymbolicLink()) throw new Error('Actor state is not an owned directory');
  const lockPath = path.join(actor, '.biomancy-dev.lock');
  const lock = await open(lockPath, 'wx', 0o600);
  const lockStat = await identifyCreatedActorLock(lock);
  let lockContents = '';
  let watcher: FSWatcher | undefined;
  let compilerWatcher: FSWatcher | undefined;
  const compilerAncestors: FSWatcher[] = [];
  let runtimeWatcher: FSWatcher | undefined;
  let runtimeLaunchWatcher: FSWatcher | undefined;
  let runtimeLaunchParentWatcher: FSWatcher | undefined;
  let runtimeLaunch: RuntimeLaunch | undefined;
  let commandCustody: CommandCustodyParent | undefined;
  const dependencyWatchers: FSWatcher[] = [];
  let child: ChildProcess | undefined;
  let launchAttempted = false;
  let cleanGroup = false;
  let restartRequired = false;
  let publicationUnsettled = false;
  let refreshClosing = false;
  let projectWatch: ReturnType<typeof bindProjectWatcher> | undefined;
  let refreshQueue: ReturnType<typeof createWatchRefreshQueue> | undefined;
  let stopOwned: (() => Promise<void>) | undefined;
  const custodyStopReport = createCustodyStopReport();
  const secondaryFailures: unknown[] = [];
  const asynchronousFailure = createFirstFailureCapture();
  const requestStop = () => { stop.requested = true; stop.request?.(); };
  const noteSecondary = (error: unknown, phase: FailureSecondaryPhase) => {
    secondaryFailures.push(error);
    if (phase === 'stop') {
      publicationUnsettled = true;
      // A failed stop callback cannot release process or lock custody.
      if (stopOwned) {
        try { void stopOwned().catch((failure) => { secondaryFailures.push(failure); }); }
        catch (failure) { secondaryFailures.push(failure); }
      }
    }
  };
  const signalFailure = (primary: unknown, message: string | (() => string)) => {
    restartRequired = true;
    notifyEnvironmentFailure(primary, { remember: asynchronousFailure.remember,
      log: () => console.error(typeof message === 'string' ? message : message()), stop: requestStop, secondary: noteSecondary });
  };
  const watchFailure = createWatchFailureLatch(stop, () => {
    restartRequired = true;
    const first = watchFailure.first();
    if (first && !first.alreadyStopping) asynchronousFailure.remember(new Error('Filesystem watcher failed', { cause: first.cause }));
    try { console.error('A filesystem watcher failed; stop and restart after custody is settled'); }
    catch (error) { noteSecondary(error, 'log'); }
  }, (error, phase) => noteSecondary(error, phase === 'stop' ? 'stop' : 'log'));
  const assertSetupCanContinue = () => {
    if (!stop.requested) return;
    const failure = watchFailure.first();
    if (failure && !failure.alreadyStopping) {
      throw new Error('Filesystem watcher failed before Alchemy launch', { cause: failure.cause });
    }
    throw new Error('Environment stopped before Alchemy launch');
  };
  let lastList = '';
  let toolRevision = 0;
  let runFailed = false;
  let runFailure: unknown;
  const assertWatchCoverage = () => assertProjectWatchCoverage(projectWatch, watchFailure, stop, refreshClosing);
  let closeRefreshWatchersPromise: Promise<void> | undefined;
  function closeRefreshWatchers(): Promise<void> {
    return closeRefreshWatchersPromise ??= (async () => {
      refreshClosing = true;
      const closers: Array<() => void> = [];
      if (projectWatch) closers.push(() => projectWatch!.close());
      else if (watcher) closers.push(() => watchFailure.close(watcher!));
      if (compilerWatcher) closers.push(() => watchFailure.close(compilerWatcher!));
      for (const item of compilerAncestors) closers.push(() => watchFailure.close(item));
      if (runtimeWatcher) closers.push(() => watchFailure.close(runtimeWatcher!));
      if (runtimeLaunchWatcher) closers.push(() => watchFailure.close(runtimeLaunchWatcher!));
      if (runtimeLaunchParentWatcher) closers.push(() => watchFailure.close(runtimeLaunchParentWatcher!));
      for (const item of dependencyWatchers) closers.push(() => watchFailure.close(item));
      try { await settleRefreshBeforeClosing(refreshQueue, closers); }
      catch (error) { publicationUnsettled = true; throw error; }
    })();
  }
  try {
    const markerName = `.biomancy-command-custody-${randomUUID()}.json`;
    lockContents = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), commandCustodyMarker: markerName }) + '\n';
    await lock.writeFile(lockContents);
    await lock.sync();
    const ownerFile = path.join(actor, '.biomancy-environment.json');
    const watchFile = path.join(actor, 'watch-list.ts');
    const wrapper = path.join(actor, 'alchemy.run.ts');
    let metadata: EnvironmentMetadata;
    let ownerContent = '';
    if (freshActor) {
      metadata = { schema: 'biomancy.environment/v1', project, targetId: process.env.BIOMANCY_TARGET_ID!, watchSha: '', wrapperSha: '' };
    } else {
      const owned = await inspectOwnedEnvironment(actor, project, process.env.BIOMANCY_TARGET_ID!);
      metadata = owned.metadata;
      ownerContent = owned.ownerContent;
      const existingWrapper = owned.wrapperText;
      if (existingWrapperDecision(existingWrapper, legacyWrapperText, wrapperText, componentSelection !== undefined) === 'migrate') {
        // A previous launch leaves the actor lock in place until its owner has
        // established custody. Reaching here requires acquiring a fresh lock.
        const migrated = await migrateLegacyProgramWrapper(actor, project, process.env.BIOMANCY_TARGET_ID!,
          { handle: lock, dev: lockStat.dev, ino: lockStat.ino, contents: lockContents },
          { shouldStop: () => stop.requested });
        metadata = migrated.metadata;
        ownerContent = migrated.ownerContent;
        if (stop.requested) throw new Error('Environment stopped after actor wrapper migration');
      }
    }
    for (const dir of ['snapshots', 'workspace']) {
      const full = path.join(actor, dir);
      try { await mkdir(full, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      const info = await lstat(full);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Actor workspace is not an owned directory');
    }
    const packages = await realpath(path.join(import.meta.dir, '..', 'node_modules'));
    const link = path.join(actor, 'node_modules');
    try { await symlink(packages, link, 'dir'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await lstat(link)).isSymbolicLink() || await realpath(link) !== packages) {
        throw new Error('Actor package link is owned by another installation');
      }
    }
    const bun = await runtimeIdentity();
    runtimeLaunch = await prepareRuntimeLaunch(actor, bun.path);
    commandCustody = await createCommandCustodyParent(actor, (cause) => {
      signalFailure(new Error('Command registration is unavailable', { cause }),
        'Command registration is unavailable; stop and retain actor state');
    });
    await commandCustody.recordLaunch({ environmentPid: process.pid, markerName,
      actorLock: { device: lockStat.dev, inode: lockStat.ino, contents: lockContents }, runtime: bun,
      project, targetId: process.env.BIOMANCY_TARGET_ID! });
    console.log(JSON.stringify({ type: 'biomancy-command-registration-ready', environmentPid: process.pid,
      actorDir: actor, commandCustody: commandCustody.identity }));
    console.error('Biomancy dev supports trusted, synthetic, secret-free local projects only.');
    async function refresh(watched = false) {
      const watchSource = componentSelection
        ? await componentSelection.watch(project, watched ? assertWatchCoverage : undefined)
        : watchModule(await sourcePaths(project, undefined, watched ? assertWatchCoverage : undefined));
      const next = `${watchSource}// tool revision ${toolRevision}\n`;
      if (watched) assertWatchCoverage();
      if (next !== lastList) {
        if (!freshActor && (digestText(await readFile(watchFile, 'utf8')) !== metadata.watchSha || await readFile(ownerFile, 'utf8') !== ownerContent)) {
          throw new Error('Managed actor files changed; refusing to overwrite them');
        }
        const nextMetadata = { ...metadata, watchSha: digestText(next) };
        if (watched) {
          if (freshActor) throw new Error('Watched refresh requires initialized actor metadata');
          const nextOwner = JSON.stringify(nextMetadata) + '\n';
          publishWatchPairSync({ watchFile, ownerFile, expectedWatch: lastList, expectedOwner: ownerContent,
            nextWatch: next, nextOwner, assertCoverage: assertWatchCoverage,
            retainCustody: () => { publicationUnsettled = true; } });
          lastList = next; metadata = nextMetadata; ownerContent = nextOwner;
        } else {
          // Initial setup is fail-fast. A partial watch/metadata pair must keep
          // its lock even when Alchemy has not yet been launched.
          publicationUnsettled = true;
          await writeFile(watchFile, next, { mode: 0o600, ...(freshActor ? { flag: 'wx' } : {}) });
          lastList = next; metadata = nextMetadata;
          if (!freshActor) {
            ownerContent = JSON.stringify(metadata) + '\n';
            await writeFile(ownerFile, ownerContent, { mode: 0o600 });
            publicationUnsettled = false;
          }
        }
      }
    }
    await refresh();
    if (freshActor) {
      await writeFile(wrapper, wrapperText, { mode: 0o600, flag: 'wx' });
      metadata.wrapperSha = digestText(wrapperText);
      ownerContent = JSON.stringify(metadata) + '\n';
      await writeFile(ownerFile, ownerContent, { mode: 0o600, flag: 'wx' });
      freshActor = false;
      publicationUnsettled = false;
    } else if (metadata.wrapperSha !== digestText(wrapperText)) throw new Error('Managed actor program differs; refusing to overwrite it');
    refreshQueue = createWatchRefreshQueue(() => refresh(true), (error) => reportWatchRefreshFailure(error, {
      stopping: () => refreshClosing || stop.requested,
      uncertain: () => { publicationUnsettled = true; secondaryFailures.push(new FailureClassificationUncertainError()); },
      signal: (failure) => signalFailure(failure, () => `Source watch: ${safeFailureDetail(failure) ?? 'uninspectable failure'}; stop and restart after custody is settled`),
      secondary: (failure) => noteSecondary(failure, 'log'),
    }));
    function scheduleRefresh(toolChanged = false) {
      if (toolChanged) toolRevision++;
      refreshQueue?.schedule();
    }
    watcher = createOwnedWatcher(watchFailure, () => watch(project, { recursive: true }, () => scheduleRefresh()));
    const startedProjectWatch = startProjectWatch(watcher, watchFailure, refreshQueue);
    projectWatch = startedProjectWatch.binding;
    // The original scan ran before the watcher existed. Rescan through the
    // same serialized queue so changes in that gap are not silently omitted.
    await startedProjectWatch.initial;
    assertSetupCanContinue();
    compilerWatcher = createOwnedWatcher(watchFailure, () => watch(path.dirname(compilerFile), (_event, filename) => {
      const name = filename?.toString();
      if (!name || name === path.basename(compilerFile)) {
        signalFailure(new Error('Compiler executable changed'),
          'Compiler executable changed; stop and restart the environment after custody is settled');
      } else if (/^lib(?:\..+)?\.d\.ts$/.test(name)) scheduleRefresh(true);
    }));
    // Watching only the compiler's parent follows its inode after a rename.
    // Also watch every containing directory for replacement of a path segment.
    for (let segment = path.dirname(compilerFile); path.dirname(segment) !== segment; segment = path.dirname(segment)) {
      const childName = path.basename(segment);
      compilerAncestors.push(createOwnedWatcher(watchFailure, () => watch(path.dirname(segment), (_event, filename) => {
        const name = filename?.toString();
        if (!name || name === childName) {
          signalFailure(new Error('Compiler path changed'),
            'Compiler path changed; stop and restart the environment after custody is settled');
        }
      })));
    }
    const runtimeFile = await realpath(process.execPath);
    runtimeWatcher = createOwnedWatcher(watchFailure, () => watch(path.dirname(runtimeFile), (_event, filename) => {
      const name = filename?.toString();
      if (!name || name === path.basename(runtimeFile)) {
        signalFailure(new Error('Bun runtime changed'),
          'Bun runtime changed; stop and restart the environment after custody is settled');
      }
    }));
    const capturedLaunch = runtimeLaunch;
    const launchChanged = () => {
      signalFailure(new Error('Runtime launch link changed'),
        'Runtime launch link changed; stop and restart after custody is settled');
    };
    runtimeLaunchWatcher = createOwnedWatcher(watchFailure, () => watch(capturedLaunch.directory, (_event, filename) => {
      const name = filename?.toString();
      if (!name || name === 'bun') launchChanged();
    }));
    runtimeLaunchParentWatcher = createOwnedWatcher(watchFailure, () => watch(actor, (_event, filename) => {
      const name = filename?.toString();
      if (!name || name === path.basename(capturedLaunch.directory)) launchChanged();
    }));
    await assertRuntimeLaunchCurrent(capturedLaunch);
    const parserFile = fileURLToPath(import.meta.resolve('typescript'));
    const acornFile = fileURLToPath(import.meta.resolve('acorn'));
    const parserSelection = await captureParserSelection(import.meta.dir, { typescript: parserFile, acorn: acornFile });
    const dependencyFiles = [
      ...['cli.ts', 'stack.ts', 'snapshot.ts', 'compiler.ts', 'compile-cli.ts', 'source-current.ts', 'runtime-launch.ts',
        'custody-parent.ts', 'custody-client.ts', 'local-target.ts',
        'runtime/host.ts', 'runtime/member-slot.js', 'program.ts', 'direct-adapter.ts', 'parser-resolution.ts', 'selection-binding.ts',
        ...(componentSelection ? ['selection-watch.ts'] : [])].map((name) => path.join(import.meta.dir, name)),
      parserFile, acornFile,
      path.join(parserSelection.typescript.logicalPackage, 'package.json'),
      path.join(parserSelection.typescript.logicalPackage, 'lib/typescript.js'),
      path.join(parserSelection.acorn.logicalPackage, 'package.json'),
      path.join(parserSelection.acorn.logicalPackage, 'dist/acorn.mjs'),
    ];
    const dependencies: Array<{ file: string; baseline: Awaited<ReturnType<typeof dependencyIdentity>> }> = [];
    const watchPlan = new Map<string, Set<string>>();
    function includePath(file: string) {
      for (let item = path.resolve(file); path.dirname(item) !== item; item = path.dirname(item)) {
        const parent = path.dirname(item), name = path.basename(item);
        const names = watchPlan.get(parent) ?? new Set<string>();
        names.add(name);
        watchPlan.set(parent, names);
      }
    }
    for (const file of dependencyFiles) {
      const baseline = await dependencyIdentity(file);
      dependencies.push({ file, baseline });
      // Monitor both the requested path and resolved target, including parent
      // replacements, so symlink retargets do not strand a watcher on old code.
      includePath(file);
      includePath(baseline.actual);
    }
    includePath(process.execPath);
    includePath(bun.path);
    // A new nearer node_modules directory can change a fresh importer's
    // package selection. This subset refuses it and watches for its creation.
    includePath(path.join(import.meta.dir, 'node_modules'));
    for (const [directory, names] of watchPlan) {
      dependencyWatchers.push(createOwnedWatcher(watchFailure, () => watch(directory, (_event, filename) => {
        const name = filename?.toString();
        if (!name || names.has(name)) {
          signalFailure(new Error('Build driver or parser changed'),
            'Build driver or parser changed; stop and restart the environment after custody is settled');
        }
      })));
    }
    // These reads also close the gap between initial capture and installing
    // the watchers. Source/FS changes after the check remain non-atomic.
    for (const { file, baseline } of dependencies) {
      const current = await dependencyIdentity(file);
      if (current.actual !== baseline.actual || current.fingerprint !== baseline.fingerprint || current.sha256 !== baseline.sha256) {
        throw new Error('Build driver or parser changed during setup; restart the environment');
      }
    }
    assertSetupCanContinue();
    await assertParserSelectionCurrent(parserSelection, import.meta.dir, [project], assertSetupCanContinue);
    assertSetupCanContinue();
    const currentBun = await runtimeIdentity();
    if (currentBun.path !== bun.path || currentBun.stat !== bun.stat || currentBun.sha256 !== bun.sha256) {
      throw new Error('Bun runtime changed during setup; restart the environment');
    }
    const stackModule = pathToFileURL(path.join(import.meta.dir, 'stack.ts')).href;
    // Signals and watcher requests are recorded from the beginning of main.
    // Do not launch Alchemy after an interruption received during setup.
    if (await compilerPathIdentity(compilerFile) !== compilerPathBefore) throw new Error('Compiler path changed during setup; restart');
    await assertRuntimeLaunchCurrent(capturedLaunch);
    await commandCustody.assertCurrent();
    assertSetupCanContinue();
    // Environment may have changed while asynchronous setup was in flight.
    // Refuse before spawning; normal cleanup retains any uncertain custody.
    assertDirectWatchTransport(process.env.BIOMANCY_HOST_TRANSPORT);
    // A thrown or interrupted spawn may not establish whether a child was
    // created. Retain the actor lock and launch directory after any attempt.
    launchAttempted = true;
    child = spawn(process.execPath, ['run', path.join(packages, 'alchemy', 'bin', 'cli.js'), 'dev', wrapper, '--stage', 'biomancy'], {
      cwd: actor,
      detached: true,
      stdio: 'inherit',
      env: { ...selectionEnvironment(process.env, componentSelection), ALCHEMY_PLAIN: '1', BIOMANCY_PROJECT_DIR: project, BIOMANCY_ACTOR_DIR: actor,
        // Alchemy's installed launcher uses these signals to select Bun for
        // its child; direct `bun run /path/file.ts` does not always set them.
        ...runtimeLaunchEnvironment(capturedLaunch, process.env.PATH),
        BIOMANCY_COMMAND_CUSTODY_DIR: commandCustody.directory,
        BIOMANCY_TARGET_URL: opts['--target'], BIOMANCY_EXCLUSIVE_TARGET: '1', BIOMANCY_STACK_MODULE: stackModule,
        BIOMANCY_BUN_SHA256: bun.sha256, BIOMANCY_BUN_STAT: bun.stat, BIOMANCY_BUN_PATH: bun.path },
    });
    const exited = new Promise<number>((resolve, reject) => {
      child!.once('error', reject);
      child!.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
    if (!child.pid) {
      // The spawn error is emitted asynchronously; observe it before leaving.
      await exited;
      throw new Error('Alchemy dev failed to launch');
    }
    const pid = child.pid;
    let closing: Promise<void> | undefined;
    let startedRecord: Promise<boolean> | undefined;
    function stopGroup() {
      return closing ??= (async () => {
        const failures: unknown[] = [];
        try { commandCustody?.stopAccepting(); } catch (error) { failures.push(error); }
        try { await closeRefreshWatchers(); } catch (error) { failures.push(error); }
        try {
          if (await groupAlive(pid)) signalOwnedGroup(pid, 'SIGTERM');
          for (let i = 0; i < 15 && await groupAlive(pid); i++) await wait(100);
          if (await groupAlive(pid)) signalOwnedGroup(pid, 'SIGKILL');
          for (let i = 0; i < 10 && await groupAlive(pid); i++) await wait(100);
          cleanGroup = !(await groupAlive(pid));
        } catch (error) { failures.push(error); }
        let recordTimer: ReturnType<typeof setTimeout> | undefined;
        let launchRecordSettled = false;
        try {
          launchRecordSettled = startedRecord ? await Promise.race([startedRecord, new Promise<false>((resolve) => {
            recordTimer = setTimeout(() => resolve(false), 2000);
          })]) : false;
        } catch (error) { failures.push(error); }
        finally { if (recordTimer) clearTimeout(recordTimer); }
        let commandRegistration: Awaited<ReturnType<CommandCustodyParent['close']>> | undefined;
        try { commandRegistration = await commandCustody?.close(); } catch (error) { failures.push(error); }
        if (!launchRecordSettled || !commandRegistration || !commandRegistration.launchIntentRecorded ||
            commandRegistration.alchemyLeaderPid !== pid || !commandRegistration.scanSettled ||
            commandRegistration.failed || commandRegistration.acknowledgedWithoutPid !== 0) restartRequired = true;
        reportSettledEnvironmentStop(() => custodyStopReport.emit(commandRegistration, () => console.log(JSON.stringify({ type: 'biomancy-environment-stop', alchemyGroup: pid, groupStopped: cleanGroup,
          buildCustody: 'unverified-lock-retained', restartRequired, launchRecordSettled, commandRegistration }))),
        failures, () => { restartRequired = true; publicationUnsettled = true; });
      })();
    }
    stopOwned = stopGroup;
    stop.request = () => {
      void stopGroup().catch((error) => {
        publicationUnsettled = true;
        asynchronousFailure.remember(error);
        secondaryFailures.push(error);
        try { console.error('Environment stop is uncertain; retain actor state'); }
        catch (logError) { noteSecondary(logError, 'log'); }
      });
    };
    startedRecord = commandCustody.recordStarted(pid).then(() => true, (cause) => {
      signalFailure(new Error('Alchemy leader registration is unavailable', { cause }),
        'Alchemy leader registration is unavailable; stop and retain actor state');
      return false;
    });
    if (stop.requested) stop.request();
    if (!stop.requested) console.log(JSON.stringify({ type: 'biomancy-environment-start', environmentPid: process.pid, alchemyGroup: pid, actorDir: actor }));
    const code = await exited;
    await stopGroup();
    if (!cleanGroup) throw new Error('Alchemy process group has not settled; retain actor state and lock');
    if (asynchronousFailure.hasFailure()) throw asynchronousFailure.firstOr(undefined);
    process.exitCode = restartRequired || stop.requested ? 1 : code;
  } catch (error) {
    runFailed = true;
    runFailure = asynchronousFailure.firstOr(error);
    if (runFailure !== error) secondaryFailures.push(error);
    if (classifyCaughtEnvironmentFailure(error, commandCustody !== undefined, launchAttempted, secondaryFailures)) publicationUnsettled = true;
    throw runFailure;
  } finally {
    const cleanupFailures: unknown[] = [];
    try { await closeRefreshWatchers(); } catch (error) { cleanupFailures.push(error); }
    if (child && !cleanGroup && stopOwned) {
      try { await stopOwned(); } catch (error) { cleanupFailures.push(error); }
    }
    if (child?.pid && !cleanGroup && !stopOwned) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { cleanupFailures.push(error); }
    }
    if (commandCustody) {
      await settleCommandCustody(commandCustody, launchAttempted, cleanupFailures, custodyStopReport.reported());
    }
    stop.request = undefined;
    // Command.Build can launch detached groups whose lifetime is not proven by
    // the Alchemy group's exit. Retain this actor lock after any child launch;
    // its owner must establish all build-process custody before releasing it.
    await settleRuntimeAndActorLock({ launchAttempted, runtimeLaunch, lock, lockPath,
      lockStat: { dev: lockStat.dev, ino: lockStat.ino, contents: lockContents },
      publicationUnsettled, cleanupFailures });
    const finalFailure = finalizeEnvironmentFailures({ runFailed, runFailure, asynchronous: asynchronousFailure.all(),
      secondary: secondaryFailures, cleanup: cleanupFailures });
    if (finalFailure) throw finalFailure.error;
  }
}

async function main() {
  const opts = parse(process.argv.slice(2));
  const stop: StopControl = { requested: false };
  const onSignal = () => { stop.requested = true; stop.request?.(); };
  // Install before any asynchronous setup and retain through lock cleanup.
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  try { await run(opts, stop); }
  finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
  }
}

/** Report bounded custody observations without serializing private evidence. */
export function reportCliFailure(error: unknown, write: (message: string) => void = (message) => console.error(message)) {
  const pending: unknown[] = [error], seen = new Set<unknown>(), reportingFailures: unknown[] = [];
  const custody: CommandCustodyUnsettledError[] = [];
  const custodyCleanup: CommandCustodyCleanupError[] = [];
  const watcher: WatcherAcquisitionUncertainError[] = [];
  let discoveryUncertain = false, classificationUncertain = false;
  while (pending.length) {
    if (seen.size >= 128) { discoveryUncertain = true; break; }
    try {
      // Earlier queued siblings keep priority over newly discovered children.
      const candidate = pending.shift();
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      const knownCustody = isKnownInstance(custodyUnsettledInstances, candidate);
      const knownCleanup = isCommandCustodyCleanupError(candidate);
      if (knownCleanup) custodyCleanup.push(candidate as CommandCustodyCleanupError);
      const knownWatcher = isWatcherAcquisitionUncertainError(candidate);
      const knownClassification = isKnownInstance(classificationUncertainInstances, candidate);
      if (hasOpaquePrototype(candidate)) {
        discoveryUncertain = true;
        if (knownCustody) custody.push(candidate as CommandCustodyUnsettledError);
        if (knownWatcher) watcher.push(candidate as WatcherAcquisitionUncertainError);
        if (knownClassification) classificationUncertain = true;
        // A non-Proxy Error can still have a safely readable own cause or
        // aggregate entries even when a later prototype is opaque.
        if (!types.isProxy(candidate) && candidate !== null &&
            (typeof candidate === 'object' || typeof candidate === 'function')) {
          for (const key of ['cause', 'cleanupCause']) {
            const cause = Object.getOwnPropertyDescriptor(candidate, key);
            if (cause && 'value' in cause && cause.value !== undefined) pending.push(cause.value);
          }
          const children = Object.getOwnPropertyDescriptor(candidate, 'errors');
          if (children && 'value' in children && Array.isArray(children.value) && !types.isProxy(children.value)) {
            const length = Object.getOwnPropertyDescriptor(children.value, 'length')?.value;
            if (typeof length === 'number' && Number.isSafeInteger(length) && length >= 0) {
              const available = Math.max(0, 128 - pending.length);
              for (let index = 0; index < Math.min(length, available); index++) {
                const item = Object.getOwnPropertyDescriptor(children.value, String(index));
                if (item && 'value' in item) pending.push(item.value);
              }
            }
          }
        }
        continue;
      }
      if (knownCustody) custody.push(candidate as CommandCustodyUnsettledError);
      if (knownWatcher) watcher.push(candidate as WatcherAcquisitionUncertainError);
      if (knownClassification) classificationUncertain = true;
      // Unbranded lookalikes do not supply marker fields, but their safe own graph remains visible.
      if ((!knownCustody && candidate instanceof CommandCustodyUnsettledError) ||
          (!knownWatcher && candidate instanceof WatcherAcquisitionUncertainError) ||
          (!knownClassification && candidate instanceof FailureClassificationUncertainError) ||
          knownCleanup || candidate instanceof CommandCustodyCleanupError) discoveryUncertain = true;
      if (isKnownInstance(watchRefreshStoppedInstances, candidate) !== (candidate instanceof WatchRefreshStoppedError)) discoveryUncertain = true;
      if (candidate !== null && (typeof candidate === 'object' || typeof candidate === 'function')) {
        for (const key of ['cause', 'cleanupCause']) {
          const cause = Object.getOwnPropertyDescriptor(candidate, key);
          if ((cause && !('value' in cause)) || (!cause && key in candidate)) discoveryUncertain = true;
          else if (cause?.value !== undefined) pending.push(cause.value);
        }
        const descriptor = Object.getOwnPropertyDescriptor(candidate, 'errors');
        // A genuine AggregateError can lose its recognizable prototype while
        // retaining a safely readable own errors array.
        if (candidate instanceof AggregateError || descriptor) {
          if (!descriptor || !('value' in descriptor) || !Array.isArray(descriptor.value)) { discoveryUncertain = true; continue; }
          // A proxy can hide entries or mutate process state during descriptor traps.
          if (types.isProxy(descriptor.value)) { discoveryUncertain = true; continue; }
          const length = Object.getOwnPropertyDescriptor(descriptor.value, 'length')?.value;
          if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) { discoveryUncertain = true; continue; }
          const available = Math.max(0, 128 - pending.length);
          if (length > available) discoveryUncertain = true;
          for (let index = 0; index < Math.min(length, available); index++) {
            try {
              const entry = Object.getOwnPropertyDescriptor(descriptor.value, String(index));
              if (!entry || !('value' in entry)) { discoveryUncertain = true; continue; }
              pending.push(entry.value);
            } catch (failure) { discoveryUncertain = true; reportingFailures.push(failure); }
          }
        }
      }
    } catch (failure) { discoveryUncertain = true; reportingFailures.push(failure); }
  }
  const ordinaryDetail = custody.length || watcher.length || discoveryUncertain || classificationUncertain ? undefined : safeFailureDetail(error);
  if (!custody.length && !watcher.length && !discoveryUncertain && !classificationUncertain && ordinaryDetail === undefined) discoveryUncertain = true;
  type Report = 'not-needed' | 'local-call-returned' | 'unknown-local-call-returned' | 'unavailable' | 'failed';
  function emitStatus(build: () => object, unknownStatus: object, unknown: boolean): Report {
    let report: Report = 'not-needed';
    let status: string | undefined;
    try { status = JSON.stringify(build()); }
    catch (failure) {
      reportingFailures.push(failure); unknown = true;
      try { status = JSON.stringify(unknownStatus); }
      catch (fallbackFailure) { report = 'unavailable'; reportingFailures.push(fallbackFailure); }
    }
    if (status !== undefined) {
      try { write(status); report = unknown ? 'unknown-local-call-returned' : 'local-call-returned'; }
      catch (failure) { report = 'failed'; reportingFailures.push(failure); }
    } else report = 'unavailable';
    if (report === 'failed' || report === 'unavailable') {
      try { write('Lifecycle status could not be reported; retain the actor lock and inspect private evidence'); }
      catch (fallbackFailure) { reportingFailures.push(fallbackFailure); }
    }
    return report;
  }
  const boundedCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1024 ? value : null;
  const knownBoolean = (value: unknown) => value === true ? true : value === false ? false : null;
  const custodyUnknown = { type: 'biomancy-command-custody-unknown', launchAttempted: null,
    scanSettled: null, failed: null, intentsAcknowledged: null, pidsRegistered: null, acknowledgedWithoutPid: null,
    observationOnly: true, buildCustody: 'unverified', actorLock: 'retention-required' };
  const watcherUnknown = { type: 'biomancy-watcher-acquisition-uncertain', stage: null,
    watcherSettlement: 'unverified', actorLock: 'retention-required' };
  const discoveryUnknown = { type: 'biomancy-lifecycle-details-unknown', observationOnly: true, actorLock: 'retention-required' };
  // Read only own data fields; a Proxy or accessor cannot supply status.
  const ownStatusField = (value: unknown, key: string): unknown => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function') || types.isProxy(value)) {
      throw new Error('Lifecycle status data is uninspectable');
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && !('value' in descriptor)) throw new Error('Lifecycle status data is uninspectable');
    return descriptor?.value;
  };
  const combineReport = (previous: Report, next: Report): Report => {
    if (previous === 'failed' || next === 'failed') return 'failed';
    if (previous === 'unavailable' || next === 'unavailable') return 'unavailable';
    if (previous === 'unknown-local-call-returned' || next === 'unknown-local-call-returned') return 'unknown-local-call-returned';
    return previous === 'local-call-returned' || next === 'local-call-returned' ? 'local-call-returned' : 'not-needed';
  };
  let custodyReport: Report = 'not-needed';
  for (const marker of custody) custodyReport = combineReport(custodyReport, emitStatus(() => {
    const summary = ownStatusField(marker, 'summary');
    const field = (key: string) => summary === undefined || summary === null ? undefined : ownStatusField(summary, key);
    return { type: 'biomancy-command-custody-unsettled',
      launchAttempted: knownBoolean(ownStatusField(marker, 'launchAttempted')), scanSettled: knownBoolean(field('scanSettled')),
      failed: knownBoolean(field('failed')), intentsAcknowledged: boundedCount(field('intentsAcknowledged')),
      pidsRegistered: boundedCount(field('pidsRegistered')), acknowledgedWithoutPid: boundedCount(field('acknowledgedWithoutPid')),
      observationOnly: true, buildCustody: 'unverified', actorLock: 'retention-required' };
  }, custodyUnknown, false));
  // A genuine cleanup marker itself means command custody remains uncertain.
  for (const _marker of custodyCleanup) custodyReport = combineReport(custodyReport, emitStatus(() => custodyUnknown, custodyUnknown, true));
  let watcherReport: Report = 'not-needed';
  for (const marker of watcher) watcherReport = combineReport(watcherReport, emitStatus(() => {
    const stage = ownStatusField(marker, 'stage');
    return { ...watcherUnknown, stage: stage === 'factory' || stage === 'attachment' ? stage : null };
  }, watcherUnknown, false));
  const discoveryReport: Report = discoveryUncertain || classificationUncertain ? emitStatus(() => discoveryUnknown, discoveryUnknown, true) : 'not-needed';
  try { write(custody.length || watcher.length || discoveryUncertain || classificationUncertain ? 'Environment failed; lifecycle custody requires review' : ordinaryDetail!); }
  catch (failure) { reportingFailures.push(failure); }
  // A returned logging call is not proof of durable delivery or receipt.
  return { error, custodyReport, watcherReport, discoveryReport, reportingFailures };
}

/** Distinguish an unreportable lifecycle status from ordinary failure. */
export function reportCliFailureExitCode(error: unknown, write?: (message: string) => void): 1 | 2 {
  const reports = reportCliFailure(error, write);
  return [reports.custodyReport, reports.watcherReport, reports.discoveryReport]
    .some((report) => report === 'failed' || report === 'unavailable') ? 2 : 1;
}

if (import.meta.main) main().catch((error) => {
  process.exitCode = 1;
  try { process.exitCode = reportCliFailureExitCode(error); } catch { /* Retain the earlier nonzero exit. */ }
});
