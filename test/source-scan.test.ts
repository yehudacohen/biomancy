// In-process temporary files only: no child process, compiler, host or network.
import { expect, test } from 'bun:test';
import { lstat, mkdir, mkdtemp, readdir, rm, rmdir, symlink, unlink, writeFile, open } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sourcePaths, watchModule } from '../src/cli.ts';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-source-rescan-'));
  const project = path.join(root, 'project'), src = path.join(project, 'src');
  await mkdir(src, { recursive: true });
  const program = path.join(project, 'alchemy.run.ts');
  await writeFile(program, 'export default null;\n');
  return { root, project, src, program };
}

test('a vanished listed file restarts the whole scan with fresh counters and names', async () => {
  const f = await fixture();
  try {
    const retained = Array.from({ length: 15 }, (_, i) => path.join(f.src, `old${String(i).padStart(2, '0')}.ts`));
    const vanished = path.join(f.src, 'zz-vanished.ts');
    const added = path.join(f.src, 'new.ts');
    for (const file of [...retained, vanished]) await writeFile(file, '// fixture\n');
    let scans = 0, removed = false;
    const files = await sourcePaths(f.project, {
      async readdir(directory) { if (directory === f.src) scans++; return readdir(directory); },
      async lstat(file) {
        if (file === vanished && !removed) {
          removed = true;
          await unlink(file);
          await writeFile(added, '// added during discarded scan\n');
        }
        const info = await lstat(file);
        // Fifteen earlier files and the new file total exactly 16 MiB. If the
        // discarded attempt's bytes were reused, this second scan would fail.
        return Object.assign(Object.create(info), { size: 1024 * 1024 }) as Stats;
      },
    }, () => {});
    expect(scans).toBe(2);
    expect(files).toEqual([f.program, ...retained, added].sort());
    expect(watchModule(files)).toContain('new.ts');
    expect(watchModule(files)).not.toContain('zz-vanished.ts');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a directory removed after inspection causes a fresh root scan', async () => {
  const f = await fixture();
  try {
    const directory = path.join(f.src, 'nested'), kept = path.join(f.src, 'kept.ts');
    await mkdir(directory); await writeFile(kept, '// kept\n');
    let scans = 0, removed = false;
    const files = await sourcePaths(f.project, {
      async readdir(item) { if (item === f.src) scans++; return readdir(item); },
      async lstat(item) {
        const info = await lstat(item);
        if (item === directory && !removed) { removed = true; await rmdir(item); }
        return info;
      },
    }, () => {});
    expect(scans).toBe(2);
    expect(files).toEqual([f.program, kept].sort());
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('repeated vanished entries stop after three attempts with the last original error', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.src, 'gone.ts');
    await writeFile(file, '// fixture\n');
    const failures = Array.from({ length: 3 }, (_, i) => Object.assign(new Error(`missing ${i}`), { code: 'ENOENT' }));
    let scans = 0, inspections = 0;
    const error = await sourcePaths(f.project, {
      async readdir(directory) { if (directory === f.src) scans++; return readdir(directory); },
      async lstat(item) { if (item === file) throw failures[inspections++]; return lstat(item); },
    }, () => {}).then(() => undefined, (failure: unknown) => failure);
    expect(scans).toBe(3);
    expect(inspections).toBe(3);
    expect(error).toBe(failures[2]);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('initial scan fails immediately while a covered scan may retry a vanished entry', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.src, 'briefly-missing.ts');
    await writeFile(file, '// synthetic\n');
    const first = Object.assign(new Error('synthetic vanished entry'), { code: 'ENOENT' });
    let scans = 0, inspections = 0;
    const operations = {
      async readdir(directory: string) { if (directory === f.src) scans++; return readdir(directory); },
      async lstat(item: string) { if (item === file && inspections++ === 0) throw first; return lstat(item); },
    };
    const initial = await sourcePaths(f.project, operations).then(() => undefined, (failure: unknown) => failure);
    expect(initial).toBe(first);
    expect(scans).toBe(1);
    scans = 0; inspections = 0;
    const watched = await sourcePaths(f.project, operations, () => {});
    expect(scans).toBe(2);
    expect(watched).toContain(file);
    let lost = false;
    scans = 0; inspections = 0;
    const coverageFailure = new Error('synthetic watch loss');
    const failed = await sourcePaths(f.project, operations, () => { lost = true; throw coverageFailure; })
      .then(() => undefined, (failure: unknown) => failure);
    expect(lost).toBe(true);
    expect(scans).toBe(1);
    expect(failed).toBe(coverageFailure);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('missing root and non-ENOENT traversal failures are not retried or replaced', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.src, 'file.ts');
    await writeFile(file, '// fixture\n');
    for (const mode of ['root', 'EACCES', 'EIO'] as const) {
      const original = Object.assign(new Error(`synthetic ${mode}`), { code: mode === 'root' ? 'ENOENT' : mode });
      let scans = 0;
      const error = await sourcePaths(f.project, {
        async readdir(directory) { scans++; if (mode === 'root') throw original; return readdir(directory); },
        async lstat(item) { if (item === file && mode !== 'root') throw original; return lstat(item); },
      }).then(() => undefined, (failure: unknown) => failure);
      expect(scans).toBe(1);
      expect(error).toBe(original);
    }
    await unlink(f.program);
    let scans = 0;
    await expect(sourcePaths(f.project, { async readdir(item) { scans++; return readdir(item); } })).rejects.toMatchObject({ code: 'ENOENT' });
    expect(scans).toBe(1);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('unsafe missing-entry classification preserves root, nested and entry failures', async () => {
  const f = await fixture();
  const nested = path.join(f.src, 'nested'), file = path.join(nested, 'file.ts');
  await mkdir(nested); await writeFile(file, '// synthetic\n');
  try {
    for (const location of ['root', 'nested', 'entry'] as const) {
      for (const kind of ['code-accessor', 'prototype-proxy', 'descriptor-proxy', 'inherited-code'] as const) {
        let traps = 0, scans = 0;
        const base = new Error('private original scan error');
        let original: unknown = base;
        if (kind === 'code-accessor') Object.defineProperty(base, 'code', { get() { traps++; throw new Error('private getter'); } });
        if (kind === 'prototype-proxy') original = new Proxy(base, { getPrototypeOf() { traps++; throw new Error('private trap'); } });
        if (kind === 'descriptor-proxy') original = new Proxy(base, { getOwnPropertyDescriptor() { traps++; throw new Error('private trap'); } });
        if (kind === 'inherited-code') original = Object.create({ code: 'ENOENT' });
        const failure = await sourcePaths(f.project, {
          async readdir(directory) {
            if (directory === f.src) scans++;
            if ((location === 'root' && directory === f.src) || (location === 'nested' && directory === nested)) throw original;
            return readdir(directory);
          },
          async lstat(item) { if (location === 'entry' && item === file) throw original; return lstat(item); },
        }, () => {}).then(() => undefined, (error: unknown) => error);
        expect(failure).toBe(original);
        expect(scans).toBe(1);
        expect(traps).toBe(0);
      }
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('symlinks, nested package metadata, source size, and binary lock remain refused', async () => {
  const f = await fixture();
  try {
    const source = path.join(f.src, 'a.ts'), link = path.join(f.src, 'link.ts');
    await writeFile(source, '// fixture\n');
    await symlink(source, link);
    await expect(sourcePaths(f.project)).rejects.toThrow('does not follow symlinks');
    await unlink(link);
    const metadata = path.join(f.src, 'package.json');
    await writeFile(metadata, '{}');
    await expect(sourcePaths(f.project)).rejects.toThrow('Nested package metadata');
    await unlink(metadata);
    const handle = await open(source, 'w');
    try { await handle.truncate(1024 * 1024 + 1); } finally { await handle.close(); }
    await expect(sourcePaths(f.project)).rejects.toThrow('exceeds local limits');
    await writeFile(source, '// fixture\n');
    await writeFile(path.join(f.project, 'bun.lockb'), 'binary lock fixture');
    await expect(sourcePaths(f.project)).rejects.toThrow('Binary lockfiles');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
