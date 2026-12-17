import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import * as Effect from 'effect/Effect';
import { systemError } from 'effect/PlatformError';
import * as ChildProcessSpawner from 'effect/unstable/process/ChildProcessSpawner';

/** A cooperative registration protocol; it is not process-group custody. */
export interface RegistrationClient {
  beforeSpawn(): Promise<string>;
  afterSpawn(id: string, pid: number): Promise<void>;
}

type Intent = { version: 1; id: string; phase: 'intent' };
type Started = { version: 1; id: string; phase: 'started'; pid: number };
type Payload = Intent | Started;
type DirectoryIdentity = { real: string; dev: number; ino: number };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_RECORD_BYTES = 256;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 60_000;
const POLL_MS = 25;

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sameFile = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) =>
  a.dev === b.dev && a.ino === b.ino;

// A caller may supply another RegistrationClient implementation. Do not let a
// stuck implementation make the protected post-spawn region unbounded.
async function boundedClientCall<A>(operation: () => Promise<A>): Promise<A> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Registration deadline exceeded; outcome remains unknown')), MAX_TIMEOUT_MS);
  });
  try { return await Promise.race([Promise.resolve().then(operation), deadline]); }
  finally { if (timer) clearTimeout(timer); }
}

/**
 * Publish complete immutable JSON lines and wait for matching parent ACKs.
 * `root` must be an existing, privately controlled per-run directory. This is
 * a same-user cooperative protocol: another writer with access can forge ACKs.
 * Nothing here signals processes, removes a request, or settles an actor lock.
 */
export function fileRegistrationClient(root: string, timeoutMs = DEFAULT_TIMEOUT_MS): RegistrationClient {
  if (typeof root !== 'string' || !root || root.includes('\0')) throw new Error('Invalid registration root');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error('Registration timeout must be an integer from 1 to 60000 ms');
  }
  const requestedRoot = path.resolve(root);
  let identityPromise: Promise<DirectoryIdentity> | undefined;
  const acknowledgedIntents = new Set<string>();

  async function captureDirectory(): Promise<DirectoryIdentity> {
    const before = await lstat(requestedRoot);
    if (!before.isDirectory() || before.isSymbolicLink()) throw new Error('Registration root must be a real directory');
    const real = await realpath(requestedRoot);
    const after = await lstat(requestedRoot);
    const actual = await lstat(real);
    if (!after.isDirectory() || after.isSymbolicLink() || !actual.isDirectory() ||
        actual.isSymbolicLink() || !sameFile(before, after) || !sameFile(before, actual)) {
      throw new Error('Registration root changed during capture');
    }
    return { real, dev: before.dev, ino: before.ino };
  }

  async function checkedDirectory(): Promise<DirectoryIdentity> {
    const expected = await (identityPromise ??= captureDirectory());
    const requested = await lstat(requestedRoot);
    const actual = await lstat(expected.real);
    if (!requested.isDirectory() || requested.isSymbolicLink() || !actual.isDirectory() ||
        actual.isSymbolicLink() || !sameFile(requested, expected) || !sameFile(actual, expected) ||
        await realpath(requestedRoot) !== expected.real) {
      throw new Error('Registration root changed');
    }
    return expected;
  }

  async function publish(payload: Payload): Promise<void> {
    const directory = await checkedDirectory();
    const temporary = path.join(directory.real, `.tmp-${randomUUID()}`);
    const destination = path.join(directory.real, `${payload.id}.${payload.phase}.json`);
    const contents = `${JSON.stringify(payload)}\n`;
    if (Buffer.byteLength(contents) > MAX_RECORD_BYTES) throw new Error('Registration record is too large');
    const file = await open(temporary, 'wx', 0o600);
    let owned: { dev: number; ino: number } | undefined;
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error('Registration temporary file is not regular');
      owned = { dev: info.dev, ino: info.ino };
      await file.writeFile(contents, 'utf8');
      await file.sync();
      await checkedDirectory();
      // A hard link publishes only complete bytes and fails if the final name
      // already exists; rename could silently replace an existing record.
      await link(temporary, destination);
    } finally {
      try { await file.close(); }
      finally {
        // A stale temp may be retained. Never remove an entry not still known
        // to be the one this call created; final records are never removed.
        if (owned) {
          try {
            const now = await lstat(temporary);
            if (now.isFile() && !now.isSymbolicLink() && sameFile(now, owned)) await unlink(temporary);
          } catch { /* A missing or unverifiable temporary file is retained. */ }
        }
      }
    }
  }

  async function hasAck(payload: Payload): Promise<boolean> {
    const directory = await checkedDirectory();
    const filename = path.join(directory.real, `${payload.id}.${payload.phase}.ack`);
    if (typeof constants.O_NOFOLLOW !== 'number' || typeof constants.O_NONBLOCK !== 'number') {
      throw new Error('Non-following, nonblocking acknowledgment reads are unsupported');
    }
    let file: Awaited<ReturnType<typeof open>>;
    try { file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      if (!missing(error)) throw error;
      await checkedDirectory();
      return false;
    }
    try {
      const before = await file.stat();
      if (!before.isFile() || before.size < 1 || before.size > MAX_RECORD_BYTES) throw new Error('Invalid registration ACK file');
      const bytes = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        const read = await file.read(bytes, offset, bytes.length - offset, offset);
        if (read.bytesRead === 0) throw new Error('Incomplete registration ACK');
        offset += read.bytesRead;
      }
      const after = await file.stat();
      const named = await lstat(filename);
      if (!named.isFile() || named.isSymbolicLink() || !sameFile(before, after) || !sameFile(before, named) ||
          before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
        throw new Error('Registration ACK changed during read');
      }
      await checkedDirectory();
      const text = bytes.toString('utf8');
      let value: unknown;
      try { value = JSON.parse(text); }
      catch { throw new Error('Invalid registration ACK JSON'); }
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          `${JSON.stringify(value)}\n` !== text) throw new Error('Invalid registration ACK encoding');
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      const expectedKeys = payload.phase === 'intent' ? ['version', 'id', 'phase'] : ['version', 'id', 'phase', 'pid'];
      if (keys.length !== expectedKeys.length || expectedKeys.some((key) => !Object.hasOwn(record, key)) ||
          record.version !== 1 || record.id !== payload.id || record.phase !== payload.phase ||
          (payload.phase === 'started' && record.pid !== payload.pid)) {
        throw new Error('Registration ACK does not match its request');
      }
      return true;
    } finally { await file.close(); }
  }

  async function exchange(payload: Payload): Promise<void> {
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new Error('Registration deadline exceeded; outcome remains unknown'));
      }, timeoutMs);
    });
    const work = (async () => {
      await publish(payload);
      while (!expired) {
        if (await hasAck(payload)) return true;
        if (!expired) await delay(POLL_MS);
      }
      return false;
    })();
    try {
      if (!await Promise.race([work, deadline]) || expired) throw new Error('Registration deadline exceeded; outcome remains unknown');
    } finally {
      expired = true;
      if (timer) clearTimeout(timer);
    }
    // In-flight filesystem operations cannot be cancelled by this deadline.
    // A late publication remains conservative unknown; it does not start work.
  }

  return {
    async beforeSpawn() {
      const payload: Intent = { version: 1, id: randomUUID(), phase: 'intent' };
      await exchange(payload);
      acknowledgedIntents.add(payload.id);
      return payload.id;
    },
    async afterSpawn(id, pid) {
      if (typeof id !== 'string' || !UUID.test(id) || !Number.isSafeInteger(pid) || pid <= 1) {
        throw new Error('Invalid registration identity or process ID');
      }
      if (!acknowledgedIntents.delete(id)) throw new Error('Registration intent was not acknowledged');
      await exchange({ version: 1, id, phase: 'started', pid });
    },
  };
}

/** Wrap the real spawner without constructing or replacing its handle. */
export function registeredSpawner(
  delegate: ChildProcessSpawner.ChildProcessSpawner['Service'],
  client: RegistrationClient,
): ChildProcessSpawner.ChildProcessSpawner['Service'] {
  const failure = (method: string, cause: unknown) => systemError({
    _tag: 'Unknown', module: 'BiomancyRegistration', method,
    description: 'Parent registration failed; outcome remains unknown', cause,
  });
  return ChildProcessSpawner.make((command) => Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const id = yield* restore(Effect.tryPromise({
        try: () => boundedClientCall(() => client.beforeSpawn()), catch: (error) => failure('beforeSpawn', error),
      }));
      // Interruption while the delegate is spawning can leave a child without
      // a report. The already acknowledged intent is deliberately retained as
      // unknown. Restore keeps the delegate's scoped interruption behavior.
      const handle = yield* restore(delegate.spawn(command));
      // Once a handle is received, protect the bounded report and ACK before
      // returning it, so an Effect interruption cannot drop the observed PID.
      yield* Effect.tryPromise({
        try: () => boundedClientCall(() => client.afterSpawn(id, handle.pid)), catch: (error) => failure('afterSpawn', error),
      });
      return handle;
    }),
  ));
}
