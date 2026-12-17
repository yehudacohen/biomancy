import { lstat, mkdtemp, readlink, readdir, realpath, rmdir, symlink, unlink } from 'node:fs/promises';
import type { FSWatcher } from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';

// Identity is retained even if a caller changes an instance's prototype.
const watcherUncertainInstances = new WeakSet<object>();
export function isWatcherAcquisitionUncertainError(value: unknown): value is WatcherAcquisitionUncertainError {
  return value !== null && (typeof value === 'object' || typeof value === 'function') && watcherUncertainInstances.has(value);
}

/** An unreturned watcher or failed attachment cleanup leaves custody unknown. */
export class WatcherAcquisitionUncertainError extends Error {
  declare readonly stage: 'factory' | 'attachment';
  declare readonly cleanupCause: unknown;
  declare readonly watcher?: FSWatcher;
  constructor(cause: unknown, stage: 'factory' | 'attachment', cleanup: readonly unknown[], watcher?: FSWatcher) {
    super('Filesystem watcher acquisition is uncertain', { cause });
    Object.defineProperty(this, 'stage', { value: stage, enumerable: false });
    Object.defineProperty(this, 'cleanupCause', {
      value: cleanup.length === 1 ? cleanup[0] : new AggregateError(cleanup, 'Watcher acquisition cleanup failures'),
      enumerable: false,
    });
    if (watcher) Object.defineProperty(this, 'watcher', { value: watcher, enumerable: false });
    watcherUncertainInstances.add(this);
  }
}

/** Latch the first reported watcher failure and request the existing stop once. */
export function createWatchFailureLatch(
  stop: { requested: boolean; request?: () => void },
  noteFailure: () => void,
  noteSecondary: (error: unknown, phase: 'note' | 'stop') => void = () => {},
) {
  let first: { cause: unknown; alreadyStopping: boolean } | undefined;
  const intentionalClosures = new WeakSet<FSWatcher>();
  const onError = (cause: unknown) => {
    if (first) return;
    const alreadyStopping = stop.requested;
    first = { cause, alreadyStopping };
    stop.requested = true;
    // Secondary reporting/request errors cannot replace the first watcher error.
    // Settlement is still the caller's responsibility if either operation fails.
    try { noteFailure(); } catch (error) { try { noteSecondary(error, 'note'); } catch { /* Keep the first watcher error. */ } }
    if (!alreadyStopping) {
      try { stop.request?.(); } catch (error) { try { noteSecondary(error, 'stop'); } catch { /* Keep the first watcher error. */ } }
    }
  };
  const closeOwned = (watcher: FSWatcher): void => {
    intentionalClosures.add(watcher);
    try { watcher.close(); }
    catch (primary) {
      // Unref can avoid a lingering event-loop reference, but never proves
      // the watcher closed or permits the owner to release custody.
      try {
        if (typeof watcher.unref !== 'function') throw new Error('Filesystem watcher unref is unavailable');
        watcher.unref();
      } catch (cleanup) {
        throw new AggregateError([primary, cleanup], 'Filesystem watcher close and unref are uncertain', { cause: primary });
      }
      throw primary;
    }
  };
  return {
    attach(watcher: FSWatcher): FSWatcher {
      let attaching = true, hasEarly = false, early: unknown;
      const observe = (cause: unknown) => {
        if (!attaching) { onError(cause); return; }
        if (!hasEarly) { hasEarly = true; early = cause; }
      };
      try {
        watcher.on('error', observe);
        watcher.on('close', () => {
          if (!intentionalClosures.has(watcher)) observe(new Error('Filesystem watcher closed unexpectedly'));
        });
      } catch (primary) {
        const cleanup: unknown[] = [];
        const observedBeforeFailure = hasEarly;
        const earlier = early;
        try {
          closeOwned(watcher);
          // The failed registration cannot prove the close event was observed.
          cleanup.push(new Error('Watcher close settlement is unconfirmed'));
        } catch (error) { cleanup.push(error); }
        if (observedBeforeFailure) {
          // A reentrant watcher event preceded the attachment exception.
          throw new WatcherAcquisitionUncertainError(earlier, 'attachment', [primary, ...cleanup], watcher);
        }
        if (hasEarly) cleanup.unshift(early);
        throw new WatcherAcquisitionUncertainError(primary, 'attachment', cleanup, watcher);
      }
      attaching = false;
      if (hasEarly) onError(early);
      return watcher;
    },
    close: closeOwned,
    report: onError,
    first() { return first; },
  };
}

/** Retain the returned handle during listener setup; factory throws have unknown birth. */
export function createOwnedWatcher(latch: ReturnType<typeof createWatchFailureLatch>, factory: () => FSWatcher): FSWatcher {
  let watcher: FSWatcher;
  try { watcher = factory(); }
  catch (primary) {
    throw new WatcherAcquisitionUncertainError(primary, 'factory', [new Error('A watcher may have been created before the factory failed')]);
  }
  return latch.attach(watcher);
}

export interface RuntimeLaunch {
  readonly directory: string;
  readonly executable: string;
  readonly target: string;
  readonly directoryIdentity: string;
  readonly linkIdentity: string;
}

const identity = (value: { dev: number; ino: number; mode: number }) => [value.dev, value.ino, value.mode].join(':');

/** The original setup error remains the cause; cleanup details stay private. */
export class RuntimeLaunchSetupError extends Error {
  declare readonly cleanupCause: unknown;
  constructor(cause: unknown, cleanupCause: unknown) {
    super('Runtime launch setup failed and temporary cleanup is unconfirmed', { cause });
    Object.defineProperty(this, 'cleanupCause', { value: cleanupCause });
  }
}

/** Create a private per-run command name without changing the selected runtime. */
export async function prepareRuntimeLaunch(actor: string, runtime: string): Promise<RuntimeLaunch> {
  if (!path.isAbsolute(actor) || actor.includes(path.delimiter) || await realpath(actor) !== actor ||
      !(await lstat(actor)).isDirectory()) throw new Error('Actor path cannot be used for runtime launch');
  if (!path.isAbsolute(runtime) || await realpath(runtime) !== runtime || !(await lstat(runtime)).isFile()) {
    throw new Error('Runtime path must name the captured regular executable');
  }
  const directory = await mkdtemp(path.join(actor, '.biomancy-bun-'));
  const created = await lstat(directory);
  if (!created.isDirectory() || created.isSymbolicLink() || (created.mode & 0o077) !== 0 ||
      typeof process.geteuid !== 'function' || created.uid !== process.geteuid()) {
    throw new Error('Unlaunched runtime directory ownership is unconfirmed');
  }
  const executable = path.join(directory, 'bun');
  let capturedLink: { dev: number; ino: number; mode: number; uid: number; gid: number } | undefined;
  let linkCreated = false;
  try {
    await symlink(runtime, executable);
    linkCreated = true;
    const link = await lstat(executable);
    if (!link.isSymbolicLink()) throw new Error('Runtime launch link changed during setup');
    capturedLink = link;
    const result = { directory, executable, target: runtime, directoryIdentity: identity(created), linkIdentity: identity(link) };
    await assertRuntimeLaunchCurrent(result);
    return result;
  } catch (error) {
    // No launch has been returned. Remove only our captured link in the same
    // private directory; unexpected or unidentified entries remain untouched.
    try {
      const now = await lstat(directory);
      if (!now.isDirectory() || now.isSymbolicLink() || identity(now) !== identity(created) ||
          now.uid !== created.uid || now.gid !== created.gid || await realpath(directory) !== directory) {
        throw new Error('Unlaunched runtime directory identity is unconfirmed');
      }
      const names = await readdir(directory);
      if (!names.length && linkCreated) throw new Error('Unlaunched runtime link disappeared during setup');
      if (names.length) {
        if (names.length !== 1 || names[0] !== 'bun' || !capturedLink) {
          throw new Error('Unlaunched runtime entries are not exclusively identified');
        }
        const current = await lstat(executable);
        if (!current.isSymbolicLink() || identity(current) !== identity(capturedLink) ||
            capturedLink.uid !== created.uid || current.uid !== capturedLink.uid || current.gid !== capturedLink.gid ||
            await readlink(executable) !== runtime) {
          throw new Error('Unlaunched runtime link identity is unconfirmed');
        }
        await unlink(executable);
        const after = await lstat(directory);
        if (!after.isDirectory() || after.isSymbolicLink() || identity(after) !== identity(created) ||
            after.uid !== created.uid || after.gid !== created.gid ||
            await realpath(directory) !== directory || (await readdir(directory)).length !== 0) {
          throw new Error('Unlaunched runtime directory changed during cleanup');
        }
      }
      await rmdir(directory);
    } catch (cleanup) { throw new RuntimeLaunchSetupError(error, cleanup); }
    throw error;
  }
}

/** A best-effort check within the trusted actor directory, not an atomic lease. */
export async function assertRuntimeLaunchCurrent(launch: RuntimeLaunch): Promise<void> {
  const directory = await lstat(launch.directory);
  const link = await lstat(launch.executable);
  if (!directory.isDirectory() || directory.isSymbolicLink() || identity(directory) !== launch.directoryIdentity ||
      await realpath(launch.directory) !== launch.directory ||
      path.dirname(launch.executable) !== launch.directory || path.basename(launch.executable) !== 'bun' ||
      !link.isSymbolicLink() || identity(link) !== launch.linkIdentity || await readlink(launch.executable) !== launch.target ||
      await realpath(launch.executable) !== launch.target || !(await lstat(launch.target)).isFile()) {
    throw new Error('Runtime launch link changed; stop and restart after custody is settled');
  }
}

/** Keep implicit cwd configuration and automatic package installation out of owned Bun starts. */
export const BUN_LAUNCH_FLAGS: readonly string[] = Object.freeze([
  '--no-install', '--no-env-file', `--config=${devNull}`,
]);

/** Carry the policy in Build argv as well as the inherited launcher environment. */
export function componentBuildArgv(runtime: string, entry: string, args: readonly string[]): string[] {
  return [runtime, ...BUN_LAUNCH_FLAGS, entry, ...args];
}

/** The installed Alchemy launcher and dev worker both resolve literal `bun`. */
export function runtimeLaunchEnvironment(launch: RuntimeLaunch, parentPath: string | undefined):
  { npm_execpath: string; PATH: string; BUN_OPTIONS: string } {
  return { npm_execpath: launch.executable,
    PATH: [launch.directory, path.dirname(launch.target), ...(parentPath ? [parentPath] : [])].join(path.delimiter),
    // Alchemy's launcher and dev worker inherit this environment even when
    // they start another Bun without forwarding the original arguments.
    BUN_OPTIONS: BUN_LAUNCH_FLAGS.join(' ') };
}

/** Remove only the exact private link and now-empty directory before launch. */
export async function removeUnlaunchedRuntime(launch: RuntimeLaunch): Promise<void> {
  await assertRuntimeLaunchCurrent(launch);
  const names = await readdir(launch.directory);
  if (names.length !== 1 || names[0] !== 'bun') throw new Error('Runtime launch directory is not exclusively owned');
  await unlink(launch.executable);
  const directory = await lstat(launch.directory);
  if (!directory.isDirectory() || directory.isSymbolicLink() || identity(directory) !== launch.directoryIdentity) {
    throw new Error('Runtime launch directory changed during cleanup');
  }
  await rmdir(launch.directory);
}
