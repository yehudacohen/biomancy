// In-process synthetic files and dynamic imports only. No host or child process.
import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { combineActorLockCleanupFailure, guardedProgramWrapper, inspectOwnedEnvironment, legacyProgramWrapper,
  migrateLegacyProgramWrapper, readOwnedFile, sourcePaths, watchModule } from '../src/cli.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function reached(promise: Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Synthetic gate was not reached')), 2_000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-wrapper-')));
  const project = path.join(root, 'project "quoted" #'), actor = path.join(root, 'actor');
  await mkdir(project); await mkdir(actor);
  const program = path.join(project, 'alchemy.run.ts'), wrapper = path.join(actor, 'alchemy.run.ts');
  const watch = path.join(actor, 'watch-list.ts'), owner = path.join(actor, '.biomancy-environment.json');
  await writeFile(program, 'export default "initial";\n');
  const watchText = 'export const sourceFingerprint = "synthetic";\n';
  const oldText = legacyProgramWrapper(program);
  await writeFile(watch, watchText); await writeFile(wrapper, oldText);
  const metadata = { schema: 'biomancy.environment/v1', project, targetId: 'fixture', watchSha: sha(watchText), wrapperSha: sha(oldText) };
  await writeFile(owner, JSON.stringify(metadata) + '\n');
  const lockPath = path.join(actor, '.biomancy-dev.lock');
  const handle = await open(lockPath, 'wx', 0o600), contents = 'synthetic owned lock\n';
  await handle.writeFile(contents);
  const info = await handle.stat();
  const lock = { handle, dev: info.dev, ino: info.ino, contents };
  return { root, project, actor, program, wrapper, watch, owner, lockPath, lock, watchText, oldText, metadata };
}

test('a stable wrapper loads the synthetic program through the checked window', async () => {
  const f = await fixture();
  try {
    await writeFile(f.wrapper, guardedProgramWrapper(f.project, f.program));
    const module = await import(`${pathToFileURL(f.wrapper).href}?test=${randomUUID()}`);
    expect(module.default).toBe('initial');
  } finally { await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('an entry edit during its dynamic import rejects before returning the old value', async () => {
  const f = await fixture(), entered = latch(), release = latch();
  const key = `__biomancy_wrapper_${randomUUID().replaceAll('-', '')}`;
  const globals = globalThis as unknown as Record<string, unknown>;
  let pending: Promise<unknown> | undefined;
  try {
    globals[key] = async () => { entered.resolve(); await release.promise; };
    await writeFile(f.program, `await globalThis[${JSON.stringify(key)}]();\nexport default "old";\n`);
    await writeFile(f.wrapper, guardedProgramWrapper(f.project, f.program));
    pending = import(`${pathToFileURL(f.wrapper).href}?test=${randomUUID()}`)
      .then(() => undefined, (error: unknown) => error);
    await reached(entered.promise);
    await writeFile(f.program, 'export default "new";\n');
    release.resolve();
    expect(String(await pending)).toContain('Alchemy program changed');
  } finally {
    release.resolve();
    if (pending) await pending;
    delete globals[key];
    await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true });
  }
});

test('an import failure remains the program failure', async () => {
  const f = await fixture();
  try {
    await writeFile(f.program, 'throw new Error("synthetic program failure");\nexport default null;\n');
    await writeFile(f.wrapper, guardedProgramWrapper(f.project, f.program));
    const pending = import(`${pathToFileURL(f.wrapper).href}?test=${randomUUID()}`);
    await expect(pending).rejects.toThrow('synthetic program failure');
  } finally { await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('a missing default is rejected after the dynamically imported module has run', async () => {
  const f = await fixture();
  const key = `__biomancy_missing_default_${randomUUID().replaceAll('-', '')}`;
  const globals = globalThis as unknown as Record<string, unknown>;
  try {
    globals[key] = false;
    await writeFile(f.program, `globalThis[${JSON.stringify(key)}] = true;\nexport const value = 1;\n`);
    await writeFile(f.wrapper, guardedProgramWrapper(f.project, f.program));
    await expect(import(`${pathToFileURL(f.wrapper).href}?test=${randomUUID()}`)).rejects.toThrow('Project program must export a default stack');
    expect(globals[key]).toBe(true);
  } finally { delete globals[key]; await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('the root program is an additional, separately bounded text-watch entry', async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.project, 'src'));
    const source = path.join(f.project, 'src/a.ts');
    await writeFile(source, 'export const value = 1;\n');
    const files = await sourcePaths(f.project);
    expect(files).toEqual([f.program, source].sort());
    expect(watchModule(files)).toContain(`from ${JSON.stringify(pathToFileURL(f.program).href)} with { type: "text" }`);
    await writeFile(f.program, Buffer.alloc(1024 * 1024 + 1));
    await expect(sourcePaths(f.project)).rejects.toThrow('at most 1 MiB');
    await unlink(f.program); await symlink(source, f.program);
    await expect(sourcePaths(f.project)).rejects.toThrow('regular file');
  } finally { await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('the exact legacy wrapper migrates while preserving the lock and watch file', async () => {
  const f = await fixture();
  try {
    const result = await migrateLegacyProgramWrapper(f.actor, f.project, 'fixture', f.lock);
    const next = guardedProgramWrapper(f.project, f.program);
    expect(await readFile(f.wrapper, 'utf8')).toBe(next);
    expect(await readFile(f.watch, 'utf8')).toBe(f.watchText);
    expect(JSON.parse(await readFile(f.owner, 'utf8'))).toEqual({ ...f.metadata, wrapperSha: sha(next) });
    expect(result.ownerContent).toBe(await readFile(f.owner, 'utf8'));
    expect((await f.lock.handle.stat()).ino).toBe(f.lock.ino);
    expect((await readdir(f.actor)).some((name) => name.startsWith('.biomancy-wrapper-migration-'))).toBe(false);
  } finally { await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('migration accepts a matching legacy watch module larger than 1 MiB', async () => {
  const f = await fixture();
  try {
    const largeWatch = 'x'.repeat(1024 * 1024 + 10);
    await writeFile(f.watch, largeWatch);
    await writeFile(f.owner, JSON.stringify({ ...f.metadata, watchSha: sha(largeWatch) }) + '\n');
    await migrateLegacyProgramWrapper(f.actor, f.project, 'fixture', f.lock);
    expect(await readFile(f.watch, 'utf8')).toBe(largeWatch);
    expect(await readFile(f.wrapper, 'utf8')).toBe(guardedProgramWrapper(f.project, f.program));
  } finally { await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('unknown, changed, torn, or unlocked actor states are preserved and refused', async () => {
  for (const mode of ['unknown', 'watch', 'owner', 'torn', 'lock'] as const) {
    const f = await fixture();
    try {
      if (mode === 'unknown') {
        const unknown = '// unrelated wrapper\n';
        await writeFile(f.wrapper, unknown);
        await writeFile(f.owner, JSON.stringify({ ...f.metadata, wrapperSha: sha(unknown) }) + '\n');
      } else if (mode === 'watch') await writeFile(f.watch, '// changed watch\n');
      else if (mode === 'owner') await writeFile(f.owner, JSON.stringify({ ...f.metadata, targetId: 'other' }) + '\n');
      else if (mode === 'torn') await writeFile(f.wrapper, guardedProgramWrapper(f.project, f.program));
      else {
        await unlink(f.lockPath);
        await writeFile(f.lockPath, 'replacement lock\n', { flag: 'wx' });
      }
      const before = await Promise.all([f.owner, f.watch, f.wrapper].map((file) => readFile(file, 'utf8')));
      await expect(migrateLegacyProgramWrapper(f.actor, f.project, 'fixture', f.lock)).rejects.toThrow();
      expect(await Promise.all([f.owner, f.watch, f.wrapper].map((file) => readFile(file, 'utf8')))).toEqual(before);
      expect((await readdir(f.actor)).some((name) => name.startsWith('.biomancy-wrapper-migration-'))).toBe(false);
    } finally { await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true }); }
  }
});

test('a failed initial staging stat retains the unidentified file and original error', async () => {
  const f = await fixture();
  try {
    const primary = Object.assign(new Error('private synthetic detail'), { code: 'EIO' });
    const error = await migrateLegacyProgramWrapper(f.actor, f.project, 'fixture', f.lock,
      { testHooks: { statStaged: async () => { throw primary; } } }).then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) throw new Error('Expected aggregate migration failure');
    expect(error.errors[0]).toBe(primary);
    expect(error.cause).toBe(primary);
    expect(error.message).toContain('EIO');
    expect(error.message).toContain('identity unknown');
    expect(error.message).not.toContain('private synthetic detail');
    const staged = (await readdir(f.actor)).filter((name) => name.startsWith('.biomancy-wrapper-migration-'));
    expect(staged).toHaveLength(1);
    expect(error.message).toContain(staged[0]);
    expect(error.message).not.toContain(f.root);
    const lockCleanup = new Error('private lock cleanup detail');
    const combined = combineActorLockCleanupFailure(error, lockCleanup);
    expect(combined.cause).toBe(error);
    expect(combined.errors).toEqual([error, lockCleanup]);
    expect(combined.message).toContain('EIO');
    expect(combined.message).toContain(staged[0]);
    expect(combined.message).not.toContain(f.root);
    expect(await readFile(f.wrapper, 'utf8')).toBe(f.oldText);
    expect(JSON.parse(await readFile(f.owner, 'utf8'))).toEqual(f.metadata);
  } finally { await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('a read failure remains the cause when closing its handle also fails', async () => {
  const f = await fixture();
  try {
    const primary = Object.assign(new Error('private synthetic read detail'), { code: 'EIO' });
    const closeFailure = new Error('private synthetic close detail');
    const error = await readOwnedFile(f.wrapper, 1024 * 1024, {
      read: async () => { throw primary; },
      // Close the actual test handle before injecting the failure, so the test
      // does not leave an operating-system descriptor open.
      close: async (handle) => { await handle.close(); throw closeFailure; },
    }).then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) throw new Error('Expected aggregate read failure');
    expect(error.errors).toEqual([primary, closeFailure]);
    expect(error.cause).toBe(primary);
    expect(error.message).toContain('EIO');
    expect(error.message).not.toContain('private');
    expect(error.message).not.toContain(f.root);
    const outer = combineActorLockCleanupFailure(error, new Error('private outer cleanup detail'));
    expect(outer.cause).toBe(error);
    expect(outer.message).toContain('EIO');
    expect(outer.message).toContain('handle close is uncertain');
    expect(outer.message).not.toContain('private');
  } finally { await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('a real fault after the first rename leaves a torn pair that a retry refuses', async () => {
  const f = await fixture();
  try {
    const primary = new Error('synthetic failure between renames');
    const error = await migrateLegacyProgramWrapper(f.actor, f.project, 'fixture', f.lock,
      { testHooks: { afterWrapperRename: async () => { throw primary; } } }).then(() => undefined, (failure: unknown) => failure);
    expect(error).toBe(primary);
    expect(await readFile(f.wrapper, 'utf8')).toBe(guardedProgramWrapper(f.project, f.program));
    expect(JSON.parse(await readFile(f.owner, 'utf8'))).toEqual(f.metadata);
    const before = await Promise.all([f.owner, f.watch, f.wrapper].map((file) => readFile(file, 'utf8')));
    // This is the same owner check that a subsequent CLI start calls.
    await expect(inspectOwnedEnvironment(f.actor, f.project, 'fixture')).rejects.toThrow('Managed actor file changed');
    await expect(migrateLegacyProgramWrapper(f.actor, f.project, 'fixture', f.lock)).rejects.toThrow();
    expect(await Promise.all([f.owner, f.watch, f.wrapper].map((file) => readFile(file, 'utf8')))).toEqual(before);
  } finally { await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('a primary migration failure remains visible when known-temp cleanup fails', async () => {
  const f = await fixture();
  try {
    const primary = Object.assign(new Error('private primary detail'), { code: 'EACCES' });
    const cleanup = new Error('private cleanup detail');
    const error = await migrateLegacyProgramWrapper(f.actor, f.project, 'fixture', f.lock,
      { testHooks: { afterOwnerStage: async () => { throw primary; }, unlinkTemp: async () => { throw cleanup; } } })
      .then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) throw new Error('Expected aggregate migration failure');
    expect(error.errors[0]).toBe(primary);
    expect(error.errors).toContain(cleanup);
    expect(error.cause).toBe(primary);
    expect(error.message).toContain('EACCES');
    expect(error.message).not.toContain('private');
    expect(await readFile(f.wrapper, 'utf8')).toBe(guardedProgramWrapper(f.project, f.program));
    expect(JSON.parse(await readFile(f.owner, 'utf8'))).toEqual(f.metadata);
    await expect(migrateLegacyProgramWrapper(f.actor, f.project, 'fixture', f.lock)).rejects.toThrow();
  } finally { await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('a prior or pre-replacement stop preserves the old pair; a later stop completes the pair', async () => {
  for (const phase of ['initial', 'before', 'after'] as const) {
    const f = await fixture();
    try {
      let stopped = phase === 'initial';
      const options = { shouldStop: () => stopped, testHooks: {
        afterWrapperStage: async () => { if (phase === 'before') stopped = true; },
        afterWrapperRename: async () => { if (phase === 'after') stopped = true; },
      } };
      const pending = migrateLegacyProgramWrapper(f.actor, f.project, 'fixture', f.lock, options);
      if (phase !== 'after') {
        await expect(pending).rejects.toThrow('Environment stopped before actor wrapper replacement');
        expect(await readFile(f.wrapper, 'utf8')).toBe(f.oldText);
        expect(JSON.parse(await readFile(f.owner, 'utf8'))).toEqual(f.metadata);
      } else {
        await pending;
        const next = guardedProgramWrapper(f.project, f.program);
        expect(await readFile(f.wrapper, 'utf8')).toBe(next);
        expect(JSON.parse(await readFile(f.owner, 'utf8'))).toEqual({ ...f.metadata, wrapperSha: sha(next) });
      }
      expect(stopped).toBe(true);
      expect((await readdir(f.actor)).some((name) => name.startsWith('.biomancy-wrapper-migration-'))).toBe(false);
    } finally { await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true }); }
  }
});

test('a migration failure remains primary when stop races the pending step', async () => {
  const f = await fixture();
  try {
    let stopped = false;
    const primary = new Error('synthetic first failure');
    const error = await migrateLegacyProgramWrapper(f.actor, f.project, 'fixture', f.lock, {
      shouldStop: () => stopped,
      testHooks: { afterWrapperStage: async () => { stopped = true; throw primary; } },
    }).then(() => undefined, (failure: unknown) => failure);
    expect(error).toBe(primary);
    expect(await readFile(f.wrapper, 'utf8')).toBe(f.oldText);
    expect(JSON.parse(await readFile(f.owner, 'utf8'))).toEqual(f.metadata);
  } finally { await f.lock.handle.close(); await rm(f.root, { recursive: true, force: true }); }
});
