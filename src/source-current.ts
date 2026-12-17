import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { captureSnapshot, verifySnapshot, type Snapshot } from './snapshot.ts';
import { throwIfProgramInterrupted, type ProgramAdapter } from './program.ts';

/** A caller may supply its invocation signal; existing zero-argument guards remain valid. */
export type BeforeEffect = (signal?: AbortSignal) => Promise<void>;

const MAX_PROGRAM_BYTES = 1024 * 1024;
const programStat = (value: Stats) =>
  [value.dev, value.ino, value.mode, value.size, value.mtimeMs, value.ctimeMs].join(':');

async function identifyProgramFile(projectDir: string) {
  const root = await realpath(projectDir);
  const file = path.join(root, 'alchemy.run.ts');
  const before = await lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || !Number.isSafeInteger(before.size) ||
      before.size < 0 || before.size > MAX_PROGRAM_BYTES) throw new Error('Unsupported program file');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (programStat(before) !== programStat(opened)) throw new Error('Program changed during capture');
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('Program changed during capture');
      offset += bytesRead;
    }
    const tail = Buffer.alloc(1);
    if ((await handle.read(tail, 0, 1, offset)).bytesRead) throw new Error('Program changed during capture');
    const after = await handle.stat();
    const current = await lstat(file);
    const resolved = await realpath(file);
    if (bytes.length !== opened.size || programStat(opened) !== programStat(after) ||
        programStat(after) !== programStat(current) || !current.isFile() || current.isSymbolicLink()) {
      throw new Error('Program changed during capture');
    }
    return { root, resolved, stat: programStat(after), sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    await handle.close();
  }
}

/**
 * Detect later edits to the program entry. This baseline is captured during
 * stack construction, after Bun has begun loading the program; it cannot
 * identify the bytes Bun loaded or cover program imports. Reads and subsequent
 * effects are not atomic.
 */
export async function programFileCurrentness(projectDir: string): Promise<() => Promise<void>> {
  if (typeof projectDir !== 'string' || !projectDir) throw new Error('Invalid program project');
  let expected: Awaited<ReturnType<typeof identifyProgramFile>>;
  try { expected = await identifyProgramFile(projectDir); }
  catch { throw new Error('Cannot capture the Alchemy program file'); }
  return async () => {
    try {
      const current = await identifyProgramFile(projectDir);
      if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('changed');
    } catch {
      throw new Error('Alchemy program changed or is unavailable since capture; retry');
    }
  };
}

interface CapturedInputSummary {
  entry: string;
  snapshotId: string;
  capturedFileCount: number;
}

/** Report existing capture identities without exposing source contents or absolute paths. */
export function summarizeCapturedInputs(entries: Readonly<Record<string, string>>,
  captured: ReadonlyMap<string, Snapshot>): Record<string, CapturedInputSummary> {
  return Object.fromEntries(Object.keys(entries).sort().map((name) => {
    const snapshot = captured.get(name);
    const entry = entries[name];
    if (!snapshot || typeof entry !== 'string' || !entry || entry.startsWith('/') ||
        entry.includes('\\') || entry.includes(':') || /[\x00-\x1f\x7f]/.test(entry) ||
        entry.split('/').some((part) => !part || part === '.' || part === '..') || !Array.isArray(snapshot.files) ||
        !snapshot.files.some((file) => file?.path === entry) || !/^sha256:[a-f0-9]{64}$/.test(snapshot.snapshotId)) {
      throw new Error(`Missing captured source for ${name}`);
    }
    return [name, { entry, snapshotId: snapshot.snapshotId, capturedFileCount: snapshot.files.length }];
  }));
}

/**
 * Compare selected source closures with the accepted immutable inputs before
 * each host effect. Sequential recapture is not atomic: edits after a check,
 * ABA changes, and concurrent edits between components remain possible.
 */
export function sourceCurrentness(options: {
  projectDir: string;
  destinationRoot: string;
  entries: Readonly<Record<string, string>>;
  captured: ReadonlyMap<string, Snapshot>;
  /** Used only when initial capture explicitly selected the same workspace subset. */
  allowWorkspaceSource?: boolean;
}): BeforeEffect {
  const workspaceOption = options.allowWorkspaceSource;
  if (workspaceOption !== undefined && typeof workspaceOption !== 'boolean') {
    throw new Error('Invalid workspace source option');
  }
  const allowWorkspaceSource = workspaceOption === true;
  return async (signal) => {
    throwIfProgramInterrupted(signal);
    for (const name of Object.keys(options.entries).sort()) {
      throwIfProgramInterrupted(signal);
      const expected = options.captured.get(name);
      if (!expected) throw new Error(`Missing captured source for ${name}`);
      await verifySnapshot(expected);
      throwIfProgramInterrupted(signal);
      const current = await captureSnapshot({ projectDir: options.projectDir, destinationRoot: options.destinationRoot,
        entry: options.entries[name], allowWorkspaceSource });
      if (current.snapshotId !== expected.snapshotId) throw new Error(`Source changed since capture for ${name}; retry`);
      throwIfProgramInterrupted(signal);
    }
  };
}

/** Guard no-op and converged returns too, including after a delivered effect. */
export function guardConvergence(adapter: ProgramAdapter, beforeEffect: BeforeEffect): ProgramAdapter {
  return {
    async isCurrent(desired, previous, signal) {
      throwIfProgramInterrupted(signal);
      const current = await adapter.isCurrent(desired, previous, signal);
      throwIfProgramInterrupted(signal);
      await beforeEffect(signal);
      throwIfProgramInterrupted(signal);
      return current;
    },
    async apply(desired, previous, signal) {
      throwIfProgramInterrupted(signal);
      const observed = await adapter.apply(desired, previous, signal);
      throwIfProgramInterrupted(signal);
      await beforeEffect(signal);
      throwIfProgramInterrupted(signal);
      return observed;
    },
  };
}
