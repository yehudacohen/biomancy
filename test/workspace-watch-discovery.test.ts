// In-process synthetic files only: no actual watcher, compiler, app, actor or network.
import { expect, test } from 'bun:test';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sourcePaths, watchModule, workspaceSourcePaths } from '../src/cli.ts';
import { captureSnapshot } from '../src/snapshot.ts';
import { sourceCurrentness } from '../src/source-current.ts';

const entry = 'packages/kernel/src/entry.ts';
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-workspace-watch-'));
  const project = path.join(root, 'project'), snapshots = path.join(root, 'snapshots');
  await mkdir(path.join(project, 'src'), { recursive: true });
  await mkdir(path.join(project, 'packages/kernel/src/deep'), { recursive: true });
  await mkdir(snapshots);
  await writeFile(path.join(project, 'alchemy.run.ts'), 'export default null;\n');
  await writeFile(path.join(project, 'src/root.ts'), 'export const root = 1;\n');
  await writeFile(path.join(project, 'package.json'), '{"name":"root","type":"module"}');
  await writeFile(path.join(project, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
    module: 'ESNext', moduleResolution: 'Bundler', types: [],
  } }));
  await writeFile(path.join(project, 'packages/kernel/package.json'), '{"name":"@example/kernel","type":"module"}');
  await writeFile(path.join(project, entry), 'import { value } from "./deep/helper.js"; export default value;');
  await writeFile(path.join(project, 'packages/kernel/src/deep/helper.ts'), 'export const value = 1;');
  return { root, project, snapshots };
}
async function clean(root: string) {
  async function writable(dir: string): Promise<void> {
    await chmod(dir, 0o700);
    for (const item of await readdir(dir, { withFileTypes: true })) if (item.isDirectory()) await writable(path.join(dir, item.name));
  }
  await writable(root); await rm(root, { recursive: true, force: true });
}

test('explicit workspace discovery covers the synthetic snapshot sources and metadata', async () => {
  const f = await fixture();
  try {
    const plain = await sourcePaths(f.project);
    expect(plain.some((name) => name.includes('/packages/'))).toBe(false);
    const files = await sourcePaths(f.project, undefined, undefined, entry);
    const relative = (name: string) => path.relative(f.project, name).split(path.sep).join('/');
    const names = files.map(relative);
    expect(names).toEqual(['alchemy.run.ts', 'package.json', 'packages/kernel/package.json',
      'packages/kernel/src/deep/helper.ts', entry, 'src/root.ts', 'tsconfig.json']);
    const snapshot = await captureSnapshot({ projectDir: f.project, destinationRoot: f.snapshots, entry, allowWorkspaceSource: true });
    for (const file of snapshot.files.filter((item) => item.path.startsWith('packages/'))) expect(names).toContain(file.path);
    const generated = watchModule(files);
    expect(generated).toContain('/packages/kernel/package.json');
    expect(generated).toContain('/packages/kernel/src/deep/helper.ts');
    const guard = sourceCurrentness({ projectDir: f.project, destinationRoot: f.snapshots, entries: { selected: entry },
      captured: new Map([['selected', snapshot]]), allowWorkspaceSource: true });
    await guard();
    await writeFile(path.join(f.project, 'packages/kernel/src/deep/helper.ts'), 'export const value = 2;');
    await expect(guard()).rejects.toThrow(/Source changed/);
    // The generated import list is unchanged by a content-only edit; actual Bun watch delivery is not exercised here.
    expect(watchModule(await sourcePaths(f.project, undefined, undefined, entry))).toBe(generated);
  } finally { await clean(f.root); }
});

test('discovers TSX entries and dependencies without starting a watcher', async () => {
  const f = await fixture();
  try {
    const project = await realpath(f.project);
    const rootFile = path.join(project, 'src/view.tsx');
    const workspaceFile = path.join(project, 'packages/kernel/src/view.tsx');
    await writeFile(rootFile, 'export const view = <span />;');
    await writeFile(workspaceFile, 'export const view = <span />;');
    const files = await sourcePaths(project, undefined, undefined, 'packages/kernel/src/view.tsx');
    expect(files).toContain(rootFile);
    expect(files).toContain(workspaceFile);
  } finally { await clean(f.root); }
});

test('package metadata changes are tracked by both discovery and snapshot currentness', async () => {
  const f = await fixture();
  try {
    const snapshot = await captureSnapshot({ projectDir: f.project, destinationRoot: f.snapshots, entry, allowWorkspaceSource: true });
    const guard = sourceCurrentness({ projectDir: f.project, destinationRoot: f.snapshots, entries: { selected: entry },
      captured: new Map([['selected', snapshot]]), allowWorkspaceSource: true });
    const file = path.join(f.project, 'packages/kernel/package.json');
    expect((await sourcePaths(f.project, undefined, undefined, entry))).toContain(file);
    const before = await readFile(file, 'utf8');
    await writeFile(file, before.replace('kernel', 'kernel-next'));
    await expect(guard()).rejects.toThrow(/Source changed/);
  } finally { await clean(f.root); }
});

test('a new competing file can leave the watch list unchanged while currentness refuses it', async () => {
  const f = await fixture();
  try {
    const snapshot = await captureSnapshot({ projectDir: f.project, destinationRoot: f.snapshots, entry, allowWorkspaceSource: true });
    const guard = sourceCurrentness({ projectDir: f.project, destinationRoot: f.snapshots, entries: { selected: entry },
      captured: new Map([['selected', snapshot]]), allowWorkspaceSource: true });
    const before = watchModule(await sourcePaths(f.project, undefined, undefined, entry));
    await writeFile(path.join(f.project, 'packages/kernel/src/deep/helper.js'), 'export const value = 99;');
    const after = watchModule(await sourcePaths(f.project, undefined, undefined, entry));
    expect(after).toBe(before);
    await expect(guard()).rejects.toThrow(/Competing source/);
  } finally { await clean(f.root); }
});

test('rejects invalid, excluded, non-source and escaping workspace entries', async () => {
  const f = await fixture();
  try {
    for (const invalid of ['packages/node_modules/src/a.ts', 'packages/Node_Modules/src/a.ts',
      'packages/kernel/src/../other.ts', 'packages/kernel/src/a.d.ts', 'packages/kernel/src/secret.ts',
      'packages/kernel/src/entry.js', 'packages/kernel/src/', '/packages/kernel/src/entry.ts', 'src/root.ts']) {
      await expect(sourcePaths(f.project, undefined, undefined, invalid)).rejects.toThrow(/Invalid workspace watch entry/);
    }
  } finally { await clean(f.root); }
});

test('requires selected metadata, rejects intervening metadata and leaves default scanning unchanged', async () => {
  const f = await fixture();
  try {
    const metadata = path.join(f.project, 'packages/kernel/package.json');
    const saved = await readFile(metadata);
    await unlink(metadata);
    await expect(sourcePaths(f.project, undefined, undefined, entry)).rejects.toThrow();
    expect(await sourcePaths(f.project)).toContain(path.join(f.project, 'src/root.ts'));
    await writeFile(metadata, saved);
    for (const name of ['packages/package.json', 'packages/kernel/src/package.json', 'packages/kernel/src/deep/package.json']) {
      await writeFile(path.join(f.project, name), '{"type":"module"}');
      await expect(sourcePaths(f.project, undefined, undefined, entry)).rejects.toThrow(/metadata/i);
      await unlink(path.join(f.project, name));
    }
  } finally { await clean(f.root); }
});

test('refuses symlinks and does not follow case-variant excluded directories', async () => {
  const f = await fixture();
  try {
    await symlink(path.join(f.project, 'src/root.ts'), path.join(f.project, 'packages/kernel/src/link.ts'));
    await expect(sourcePaths(f.project, undefined, undefined, entry)).rejects.toThrow(/symlinks/);
    await unlink(path.join(f.project, 'packages/kernel/src/link.ts'));
    await mkdir(path.join(f.project, 'packages/kernel/src/Generated'));
    await writeFile(path.join(f.project, 'packages/kernel/src/Generated/ignored.ts'), 'export const ignored = 1;');
    const names = await sourcePaths(f.project, undefined, undefined, entry);
    expect(names.some((name) => name.includes('/Generated/'))).toBe(false);
  } finally { await clean(f.root); }
});

test('refuses a secret-like workspace directory before adding unrelated text files', async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.project, 'packages/kernel/src/credentials'));
    await writeFile(path.join(f.project, 'packages/kernel/src/credentials/private.ts'), 'synthetic');
    await expect(sourcePaths(f.project, undefined, undefined, entry)).rejects.toThrow(/Secret-like workspace/);
  } finally { await clean(f.root); }
});

test('retains fail-fast initial scans and retries a disappeared covered entry', async () => {
  const f = await fixture();
  try {
    const selected = path.join(f.project, entry), missing = Object.assign(new Error('synthetic vanished entry'), { code: 'ENOENT' });
    let count = 0, coverage = 0;
    const operations = { async readdir(directory: string) { return readdir(directory); },
      async lstat(file: string) { if (file === selected && count++ === 0) throw missing; return lstat(file); } };
    const failure = await sourcePaths(f.project, operations, undefined, entry).then(() => undefined, (error: unknown) => error);
    expect(failure).toBe(missing); expect(count).toBe(1);
    count = 0;
    const files = await sourcePaths(f.project, operations, () => { coverage++; }, entry);
    expect(files).toContain(selected); expect(coverage).toBe(1);
  } finally { await clean(f.root); }
});

test('refuses selected metadata or ancestor changes during a scan', async () => {
  for (const scenario of ['metadata', 'ancestor']) {
    const f = await fixture();
    try {
      const root = path.join(f.project, 'packages/kernel/src');
      let changed = false;
      const operations = { async readdir(directory: string) {
        if (directory === root && !changed) {
          changed = true;
          if (scenario === 'metadata') await writeFile(path.join(f.project, 'packages/kernel/package.json'), '{"type":"module","version":"changed"}');
          else await writeFile(path.join(f.project, 'packages/package.json'), '{"type":"module"}');
        }
        return readdir(directory);
      } };
      await expect(sourcePaths(f.project, operations, undefined, entry)).rejects.toThrow(/changed|metadata/i);
    } finally { await clean(f.root); }
  }
});

test('rechecks a visited nested directory for a newly added source or package file', async () => {
  for (const scenario of ['source', 'metadata']) {
    const f = await fixture();
    try {
      const selected = path.join(f.project, entry), deep = path.join(f.project, 'packages/kernel/src/deep');
      if (scenario === 'source') await writeFile(selected, 'import { value } from "./deep/new.js"; export default value;');
      let created = false;
      const operations = { async lstat(file: string) {
        if (file === selected && !created) {
          created = true;
          await writeFile(path.join(deep, scenario === 'source' ? 'new.ts' : 'package.json'),
            scenario === 'source' ? 'export const value = 2;' : '{"type":"module"}');
        }
        return lstat(file);
      } };
      await expect(sourcePaths(f.project, operations, undefined, entry)).rejects.toThrow(/changed/i);
      expect(created).toBe(true);
    } finally { await clean(f.root); }
  }
});

test('refuses a nested directory replaced by a symlink while being read', async () => {
  const f = await fixture();
  try {
    const deep = path.join(f.project, 'packages/kernel/src/deep'), outside = path.join(f.root, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'helper.ts'), 'export const value = 99;');
    let replaced = false;
    const operations = { async readdir(directory: string) {
      if (directory === deep && !replaced) {
        replaced = true;
        await rename(deep, path.join(f.root, 'retained-deep'));
        await symlink(outside, deep);
      }
      return readdir(directory);
    } };
    await expect(sourcePaths(f.project, operations, undefined, entry)).rejects.toThrow(/directory changed/i);
    expect(replaced).toBe(true);
  } finally { await clean(f.root); }
});

test('nested recheck disappearance retries only while coverage remains valid', async () => {
  const f = await fixture();
  try {
    const deep = path.join(f.project, 'packages/kernel/src/deep');
    const missing = Object.assign(new Error('synthetic disappeared directory'), { code: 'ENOENT' });
    let reads = 0, coverage = 0;
    const operations = { async readdir(directory: string) {
      if (directory === deep && ++reads === 2) throw missing;
      return readdir(directory);
    } };
    const failure = await sourcePaths(f.project, operations, undefined, entry).then(() => undefined, (error: unknown) => error);
    expect(failure).toBe(missing);
    reads = 0;
    const files = await sourcePaths(f.project, operations, () => { coverage++; }, entry);
    expect(files).toContain(path.join(deep, 'helper.ts'));
    expect(coverage).toBe(1);
    reads = 0;
    const lost = new Error('synthetic coverage lost');
    const stopped = await sourcePaths(f.project, operations, () => { throw lost; }, entry).then(() => undefined, (error: unknown) => error);
    expect(stopped).toBe(lost);
  } finally { await clean(f.root); }
});

test('retains shared source limits and the workspace directory-entry limit', async () => {
  for (const scenario of ['file-count', 'bytes', 'entries']) {
    const f = await fixture();
    try {
      const root = path.join(f.project, 'packages/kernel/src');
      const sample = await lstat(path.join(f.project, 'src/root.ts'));
      const large = Object.assign(Object.create(Object.getPrototypeOf(sample)), sample, { size: 1024 * 1024 });
      const count = scenario === 'entries' ? 8193 : scenario === 'file-count' ? 1024 : 17;
      const operations = {
        async readdir(directory: string) {
          const names = await readdir(directory);
          return directory === root ? names.concat(Array.from({ length: count }, (_, i) => `virtual-${i}.ts`)) : names;
        },
        async lstat(file: string) {
          if (path.dirname(file) === root && path.basename(file).startsWith('virtual-')) return scenario === 'bytes' ? large : sample;
          return lstat(file);
        },
      };
      await expect(sourcePaths(f.project, operations, undefined, entry)).rejects.toThrow(
        scenario === 'entries' ? /too many entries/ : /exceeds local limits/);
    } finally { await clean(f.root); }
  }
});

test('rechecks a visited file replaced by a symlink or grown past the size limit', async () => {
  for (const scenario of ['symlink', 'size']) {
    const f = await fixture();
    try {
      const helper = path.join(f.project, 'packages/kernel/src/deep/helper.ts'), selected = path.join(f.project, entry);
      const outside = path.join(f.root, 'outside.ts');
      if (scenario === 'symlink') await writeFile(outside, 'export const value = 99;');
      let changed = false;
      const operations = { async lstat(file: string) {
        if (file === selected && !changed) {
          changed = true;
          if (scenario === 'symlink') {
            await rename(helper, path.join(f.root, 'retained-helper.ts'));
            await symlink(outside, helper);
          } else await truncate(helper, 1024 * 1024 + 1);
        }
        return lstat(file);
      } };
      await expect(sourcePaths(f.project, operations, undefined, entry)).rejects.toThrow(/file changed/i);
      expect(changed).toBe(true);
    } finally { await clean(f.root); }
  }
});

test('a disappeared selected file during recheck is retried only with coverage', async () => {
  const f = await fixture();
  try {
    const helper = path.join(f.project, 'packages/kernel/src/deep/helper.ts');
    const missing = Object.assign(new Error('synthetic disappeared file'), { code: 'ENOENT' });
    let reads = 0, coverage = 0;
    const operations = { async lstat(file: string) {
      if (file === helper && ++reads === 2) throw missing;
      return lstat(file);
    } };
    const failure = await sourcePaths(f.project, operations, undefined, entry).then(() => undefined, (error: unknown) => error);
    expect(failure).toBe(missing);
    reads = 0;
    const files = await sourcePaths(f.project, operations, () => { coverage++; }, entry);
    expect(files).toContain(helper); expect(coverage).toBe(1);
    reads = 0;
    const lost = new Error('synthetic coverage lost');
    const stopped = await sourcePaths(f.project, operations, () => { throw lost; }, entry).then(() => undefined, (error: unknown) => error);
    expect(stopped).toBe(lost);
  } finally { await clean(f.root); }
});

test('workspace membership identity changes when a competing file appears or disappears', async () => {
  const f = await fixture();
  try {
    const snapshot = await captureSnapshot({ projectDir: f.project, destinationRoot: f.snapshots, entry, allowWorkspaceSource: true });
    const guard = sourceCurrentness({ projectDir: f.project, destinationRoot: f.snapshots, entries: { selected: entry },
      captured: new Map([['selected', snapshot]]), allowWorkspaceSource: true });
    const before = await workspaceSourcePaths(f.project, entry);
    const ordinaryBefore = watchModule(before.files);
    const shapedBefore = watchModule(before.files, before.workspaceShape);
    const beforeModule = path.join(f.root, 'before-watch-module.ts');
    await writeFile(beforeModule, shapedBefore);
    const beforeFingerprint = (await import(pathToFileURL(beforeModule).href)).sourceFingerprint;
    const competitor = path.join(f.project, 'packages/kernel/src/deep/helper.js');
    await writeFile(competitor, 'export const value = 99;');
    const after = await workspaceSourcePaths(f.project, entry);
    expect(after.files).toEqual(before.files);
    expect(watchModule(after.files)).toBe(ordinaryBefore);
    expect(after.workspaceShape).not.toBe(before.workspaceShape);
    expect(watchModule(after.files, after.workspaceShape)).not.toBe(shapedBefore);
    const afterModule = path.join(f.root, 'after-watch-module.ts');
    await writeFile(afterModule, watchModule(after.files, after.workspaceShape));
    expect((await import(pathToFileURL(afterModule).href)).sourceFingerprint).not.toBe(beforeFingerprint);
    await expect(guard()).rejects.toThrow(/Competing source/);
    await unlink(competitor);
    const restored = await workspaceSourcePaths(f.project, entry);
    expect(restored.workspaceShape).toBe(before.workspaceShape);
    expect(watchModule(restored.files, restored.workspaceShape)).toBe(shapedBefore);
  } finally { await clean(f.root); }
});

test('workspace membership identity is ordered, entry-bound and opt-in', async () => {
  const f = await fixture();
  try {
    const second = 'packages/kernel/src/second.ts';
    await writeFile(path.join(f.project, second), 'export const other = 1;');
    const selected = await workspaceSourcePaths(f.project, entry);
    const reversed = await workspaceSourcePaths(f.project, entry, { async readdir(directory) {
      return (await readdir(directory)).reverse();
    } });
    const other = await workspaceSourcePaths(f.project, second);
    expect(selected.files).toEqual(reversed.files);
    expect(selected.workspaceShape).toBe(reversed.workspaceShape);
    expect(selected.files).toEqual(other.files);
    expect(selected.workspaceShape).not.toBe(other.workspaceShape);
    expect(await sourcePaths(f.project, undefined, undefined, entry)).toEqual(selected.files);
    expect(watchModule(selected.files)).toBe(watchModule(selected.files, undefined));
    expect(() => watchModule(selected.files, 'not-a-sha')).toThrow(/Invalid workspace source shape/);
    await expect(workspaceSourcePaths(f.project, 'packages/kernel/src/')).rejects.toThrow(/Invalid workspace watch entry/);
  } finally { await clean(f.root); }
});

test('combined membership changes for a root source competitor while ordinary lists stay fixed', async () => {
  const f = await fixture();
  try {
    const rootEntry = 'src/root.ts', helper = path.join(f.project, 'src/helper.ts');
    await writeFile(path.join(f.project, rootEntry), 'import { value } from "./helper.js"; export default value;');
    await writeFile(helper, 'export const value = 1;');
    const snapshot = await captureSnapshot({ projectDir: f.project, destinationRoot: f.snapshots, entry: rootEntry });
    const guard = sourceCurrentness({ projectDir: f.project, destinationRoot: f.snapshots,
      entries: { root: rootEntry }, captured: new Map([['root', snapshot]]) });
    const before = await workspaceSourcePaths(f.project, entry);
    const competitor = path.join(f.project, 'src/helper.js');
    await writeFile(competitor, 'export const value = 99;');
    const after = await workspaceSourcePaths(f.project, entry);
    expect(after.files).toEqual(before.files);
    expect(after.workspaceShape).not.toBe(before.workspaceShape);
    expect(watchModule(after.files, after.workspaceShape)).not.toBe(watchModule(before.files, before.workspaceShape));
    await expect(guard()).rejects.toThrow(/Competing source/);
    await unlink(competitor);
    expect((await workspaceSourcePaths(f.project, entry)).workspaceShape).toBe(before.workspaceShape);
  } finally { await clean(f.root); }
});

test('combined discovery refuses root membership added after its initial scan', async () => {
  const f = await fixture();
  try {
    const selected = path.join(f.project, entry), extra = path.join(f.project, 'src/late.js');
    let changed = false;
    const operations = { async lstat(file: string) {
      if (file === selected && !changed) { changed = true; await writeFile(extra, 'synthetic'); }
      return lstat(file);
    } };
    await expect(workspaceSourcePaths(f.project, entry, operations)).rejects.toThrow(/directory changed/i);
    expect(changed).toBe(true);
  } finally { await clean(f.root); }
});

test('combined root membership has a separate bounded entry limit', async () => {
  const f = await fixture();
  try {
    const root = path.join(f.project, 'src');
    const operations = { async readdir(directory: string) {
      const names = await readdir(directory);
      return directory === root ? names.concat(Array.from({ length: 8193 }, (_, i) => `virtual-${i}.js`)) : names;
    } };
    await expect(workspaceSourcePaths(f.project, entry, operations)).rejects.toThrow(/Root source watch has too many entries/);
    expect(await sourcePaths(f.project)).toContain(path.join(root, 'root.ts'));
  } finally { await clean(f.root); }
});

test('combined discovery rechecks a root leaf swapped to an outside symlink during the workspace scan', async () => {
  const f = await fixture();
  try {
    const selected = path.join(f.project, entry), rootFile = path.join(f.project, 'src/root.ts');
    const outside = path.join(f.root, 'outside.ts');
    await writeFile(outside, 'export const root = "synthetic outside";\n');
    let changed = false;
    const operations = { async lstat(file: string) {
      if (file === selected && !changed) {
        changed = true;
        await rename(rootFile, path.join(f.root, 'retained-root.ts'));
        await symlink(outside, rootFile);
      }
      return lstat(file);
    } };
    await expect(workspaceSourcePaths(f.project, entry, operations)).rejects.toThrow(/file changed/i);
    expect(changed).toBe(true);
  } finally { await clean(f.root); }
});

test('combined discovery refuses root leaf growth after its initial size check', async () => {
  const f = await fixture();
  try {
    const selected = path.join(f.project, entry), rootFile = path.join(f.project, 'src/root.ts');
    let changed = false;
    const operations = { async lstat(file: string) {
      if (file === selected && !changed) { changed = true; await truncate(rootFile, 1024 * 1024 + 1); }
      return lstat(file);
    } };
    await expect(workspaceSourcePaths(f.project, entry, operations)).rejects.toThrow(/file changed/i);
    expect(changed).toBe(true);
  } finally { await clean(f.root); }
});

test('root leaf disappearance during recheck retries only under active coverage', async () => {
  const f = await fixture();
  try {
    const rootFile = path.join(f.project, 'src/root.ts');
    const missing = Object.assign(new Error('synthetic disappeared root file'), { code: 'ENOENT' });
    let reads = 0, coverage = 0;
    const operations = { async lstat(file: string) {
      if (file === rootFile && ++reads === 2) throw missing;
      return lstat(file);
    } };
    const failure = await workspaceSourcePaths(f.project, entry, operations).then(() => undefined, (error: unknown) => error);
    expect(failure).toBe(missing);
    reads = 0;
    const result = await workspaceSourcePaths(f.project, entry, operations, () => { coverage++; });
    expect(result.files).toContain(rootFile); expect(coverage).toBe(1);
    reads = 0;
    const lost = new Error('synthetic coverage lost');
    const stopped = await workspaceSourcePaths(f.project, entry, operations, () => { throw lost; }).then(() => undefined, (error: unknown) => error);
    expect(stopped).toBe(lost);
  } finally { await clean(f.root); }
});
