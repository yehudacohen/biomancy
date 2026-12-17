// Private synthetic source fixtures; no watcher, child, compiler, actor or network.
import { expect, test } from 'bun:test';
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prepareCliSelection, rootSourcePaths, selectionEnvironment } from '../src/cli.ts';
import { parseSelection, prepareSelectionWatch } from '../src/selection-watch.ts';
import { captureStackSources, selectStackComponents } from '../src/stack.ts';

const entry = 'src/entry.ts';
const selection = JSON.stringify(['biomancy.selection/v1', [['Root', entry]]]);

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-root-selection-'));
  const project = path.join(root, 'project'), snapshots = path.join(root, 'snapshots');
  await mkdir(path.join(project, 'src'), { recursive: true });
  await mkdir(snapshots);
  await writeFile(path.join(project, 'alchemy.run.ts'), 'export default null;\n');
  await writeFile(path.join(project, 'package.json'), '{"name":"root","type":"module"}');
  await writeFile(path.join(project, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
    module: 'ESNext', moduleResolution: 'Bundler', types: [],
  } }));
  await writeFile(path.join(project, entry), 'import { value } from "./helper.js"; export default value;');
  await writeFile(path.join(project, 'src/helper.ts'), 'export const value = 1;');
  return { root, project, snapshots };
}
async function clean(root: string) {
  async function writable(dir: string): Promise<void> {
    await chmod(dir, 0o700);
    for (const item of await readdir(dir, { withFileTypes: true })) if (item.isDirectory()) await writable(path.join(dir, item.name));
  }
  await writable(root); await rm(root, { recursive: true, force: true });
}

test('root-only selection joins the existing CLI, stack, capture and currentness path', async () => {
  const f = await fixture();
  try {
    expect(parseSelection(selection).anchor).toBeUndefined();
    const prepared = (await prepareCliSelection(selection))!;
    const environment = selectionEnvironment({}, prepared);
    const selected = await selectStackComponents(environment.BIOMANCY_COMPONENT_SELECTION, { Root: entry },
      environment.BIOMANCY_COMPONENT_SELECTION_REQUIRED, prepared.text);
    expect(selected.entries).toEqual({ Root: entry });
    const before = await prepared.watch(f.project);
    const captures = await captureStackSources(f.project, f.snapshots, selected.entries, selected.allowWorkspaceSource);
    await captures.checkSource();
    const competitor = path.join(f.project, 'src/helper.js');
    await writeFile(competitor, 'export const value = 9;');
    expect(await prepared.watch(f.project)).not.toBe(before);
    await expect(captures.checkSource()).rejects.toThrow(/Competing source/);
    await unlink(competitor);
    expect(await prepared.watch(f.project)).toBe(before);
    await captures.checkSource();
    await writeFile(path.join(f.project, 'src/helper.ts'), 'export const value = 2;');
    await expect(captures.checkSource()).rejects.toThrow(/Source changed/);
    const replacement = await captureStackSources(f.project, f.snapshots, selected.entries, selected.allowWorkspaceSource);
    expect(replacement.captured.get('Root')!.snapshotId).not.toBe(captures.captured.get('Root')!.snapshotId);
    await expect(lstat(path.join(f.project, 'packages'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await clean(f.root); }
});

test('root-only selected entries must be present and match the claimed map', async () => {
  const f = await fixture();
  try {
    const missing = JSON.stringify(['biomancy.selection/v1', [['Root', 'src/missing.ts']]]);
    await expect(prepareSelectionWatch(f.project, missing, { Root:'src/missing.ts' })).rejects.toThrow(/entry is unavailable/i);
    await expect(prepareSelectionWatch(f.project, selection, { Root:'src/helper.ts' })).rejects.toThrow(/selection differs/i);
    await expect(selectStackComponents(selection, { Root:entry }, '1', 'other')).rejects.toThrow(/selection binding differs/i);
  } finally { await clean(f.root); }
});

test('root-only membership added during the scan is refused', async () => {
  const f = await fixture();
  try {
    const dir = path.join(f.project, 'src'), late = path.join(dir, 'late.js');
    let reads = 0;
    const operations = { async readdir(directory: string) {
      if (directory === dir && ++reads === 2) await writeFile(late, 'synthetic');
      return readdir(directory);
    } };
    await expect(rootSourcePaths(f.project, operations)).rejects.toThrow(/directory changed/i);
    expect(reads).toBeGreaterThanOrEqual(2);
  } finally { await clean(f.root); }
});

test('root-only membership added after the first rescan is also refused', async () => {
  const f = await fixture();
  try {
    const dir = path.join(f.project, 'src'), late = path.join(dir, 'late.js');
    let reads = 0;
    const operations = { async readdir(directory: string) {
      if (directory === dir && ++reads === 3) await writeFile(late, 'synthetic');
      return readdir(directory);
    } };
    await expect(rootSourcePaths(f.project, operations)).rejects.toThrow(/directory changed/i);
    expect(reads).toBeGreaterThanOrEqual(3);
  } finally { await clean(f.root); }
});

test('root-only file replacement during scan is refused', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.project, 'src/helper.ts');
    let reads = 0;
    const operations = { async lstat(target: string) {
      if (target === file && ++reads === 2) await writeFile(file, 'export const value = 123456;');
      return lstat(target);
    } };
    await expect(rootSourcePaths(f.project, operations)).rejects.toThrow(/file changed/i);
    expect(reads).toBeGreaterThanOrEqual(2);
  } finally { await clean(f.root); }
});

test('root-only disappearance retries only while coverage remains valid', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.project, 'src/helper.ts');
    const vanished = Object.assign(new Error('synthetic file vanished'), { code:'ENOENT' });
    const lost = new Error('synthetic coverage lost');
    let reads = 0, covered = 0;
    const operations = { async lstat(target: string) {
      if (target === file && ++reads === 2) throw vanished;
      return lstat(target);
    } };
    expect(await rootSourcePaths(f.project, operations).then(() => undefined, (error) => error)).toBe(vanished);
    reads = 0;
    const retried = await rootSourcePaths(f.project, operations, () => { covered++; });
    expect(retried.files).toContain(file); expect(covered).toBe(1);
    reads = 0;
    expect(await rootSourcePaths(f.project, operations, () => { throw lost; }).then(() => undefined, (error) => error)).toBe(lost);
  } finally { await clean(f.root); }
});

test('root-only shaped discovery requires a canonical project path', async () => {
  const f = await fixture();
  try {
    const alias = path.join(f.root, 'alias');
    await symlink(f.project, alias, 'dir');
    await expect(rootSourcePaths(alias)).rejects.toThrow(/canonical project/i);
    await expect(rootSourcePaths(f.project + '/.')).rejects.toThrow(/canonical project/i);
  } finally { await clean(f.root); }
});
