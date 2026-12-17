// Synthetic in-process source fixtures; no real watcher, compiler, actor, application or network.
import { expect, test } from 'bun:test';
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertSelection, parseSelection, prepareSelectionWatch } from '../src/selection-watch.ts';
import { captureSnapshot } from '../src/snapshot.ts';
import { sourceCurrentness } from '../src/source-current.ts';
import ts from 'typescript';

const workspaceEntry = 'packages/kernel/src/entry.ts';
const rootEntry = 'src/root.ts';
const components = () => ({ Root: rootEntry, Worker: workspaceEntry });
const encode = (entries: Array<[string, string]>) => JSON.stringify(['biomancy.selection/v1', entries]);
const text = () => encode([['Root', rootEntry], ['Worker', workspaceEntry]]);

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-selection-watch-'));
  const project = path.join(root, 'project'), snapshots = path.join(root, 'snapshots');
  await mkdir(path.join(project, 'src'), { recursive: true });
  await mkdir(path.join(project, 'packages/kernel/src/deep'), { recursive: true });
  await mkdir(snapshots);
  await writeFile(path.join(project, 'alchemy.run.ts'), 'export default null;\n');
  await writeFile(path.join(project, 'package.json'), '{"name":"root","type":"module"}');
  await writeFile(path.join(project, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
    module: 'ESNext', moduleResolution: 'Bundler', types: [],
  } }));
  await writeFile(path.join(project, rootEntry), 'import { value } from "./helper.js"; export default value;');
  await writeFile(path.join(project, 'src/helper.ts'), 'export const value = 1;');
  await writeFile(path.join(project, 'packages/kernel/package.json'), '{"name":"kernel","type":"module"}');
  await writeFile(path.join(project, workspaceEntry), 'import { value } from "./deep/helper.js"; export default value;');
  await writeFile(path.join(project, 'packages/kernel/src/deep/helper.ts'), 'export const value = 2;');
  return { root, project, snapshots };
}

async function clean(root: string) {
  async function writable(dir: string): Promise<void> {
    await chmod(dir, 0o700);
    for (const item of await readdir(dir, { withFileTypes: true })) if (item.isDirectory()) await writable(path.join(dir, item.name));
  }
  await writable(root); await rm(root, { recursive: true, force: true });
}

test('canonical selection binds component names, entries and one workspace anchor', () => {
  const selection = parseSelection(text());
  expect(selection.anchor).toBe(workspaceEntry);
  expect(selection.entries).toEqual([['Root', rootEntry], ['Worker', workspaceEntry]]);
  expect(selection.digest).toMatch(/^[0-9a-f]{64}$/);
  expect(Object.isFrozen(selection)).toBe(true);
  expect(Object.isFrozen(selection.entries)).toBe(true);
  expect(Object.isFrozen(selection.entries[0])).toBe(true);
  expect(assertSelection(text(), { Worker: workspaceEntry, Root: rootEntry }).digest).toBe(selection.digest);
});

test('accepts TSX component entries', () => {
  const selection = parseSelection(encode([['Root', 'src/view.tsx'], ['Worker', 'packages/kernel/src/view.tsx']]));
  expect(selection.entries).toEqual([['Root', 'src/view.tsx'], ['Worker', 'packages/kernel/src/view.tsx']]);
  expect(selection.anchor).toBe('packages/kernel/src/view.tsx');
});

test('rejects noncanonical, invalid, ambiguous and unsupported selections', () => {
  const invalid: unknown[] = [
    null, '', text() + ' ', JSON.stringify({ components: [] }),
    encode([]), encode([['Worker', workspaceEntry], ['Root', rootEntry]]),
    encode([['Root', rootEntry], ['Root', workspaceEntry]]),
    encode([['One', workspaceEntry], ['Two', 'packages/other/src/entry.ts']]),
    encode([['One', workspaceEntry], ['Two', 'packages/Kernel/src/entry.ts']]),
    encode([['One', workspaceEntry], ['Two', 'src/X.ts'], ['Three', 'src/x.ts']].sort(([a],[b]) => a.localeCompare(b))),
    encode([['Worker', 'packages/kernel/src/../secret.ts']]),
    encode([['Worker', 'packages/node_modules/src/entry.ts']]),
    encode([['Worker', 'packages/kernel/src/entry.d.ts']]),
    encode([['Worker', 'packages/kernel/src/token.ts']]),
    encode([['Worker', `packages/kernel/src/${'a/'.repeat(126)}entry.ts`]]),
    encode([['FQN', workspaceEntry], ['Type', rootEntry]]),
    encode(Array.from({ length: 65 }, (_, i) => [`C${String(i).padStart(2, '0')}`, workspaceEntry])),
    'x'.repeat(256 * 1024 + 1),
  ];
  for (const value of invalid) expect(() => parseSelection(value)).toThrow();
  expect(() => parseSelection(encode([['One', workspaceEntry], ['Three', 'src/x.ts'], ['Two', 'src/X.ts']])))
    .toThrow(/Ambiguous selected source entries/);
});

test('compares the entire supplied component map without invoking accessors or proxy traps', () => {
  for (const value of [{ Root: rootEntry }, { ...components(), Extra: rootEntry },
    { Root: rootEntry, Worker: 'packages/kernel/src/other.ts' }, Object.create({ inherited: rootEntry })]) {
    expect(() => assertSelection(text(), value)).toThrow(/selection differs/i);
  }
  let getterCalls = 0, proxyCalls = 0;
  const getter = { Root: rootEntry } as Record<string, string>;
  Object.defineProperty(getter, 'Worker', { enumerable: true, get() { getterCalls++; return workspaceEntry; } });
  const proxy = new Proxy(components(), { ownKeys(target) { proxyCalls++; return Reflect.ownKeys(target); } });
  expect(() => assertSelection(text(), getter)).toThrow(/selection differs/i);
  expect(() => assertSelection(text(), proxy)).toThrow(/selection differs/i);
  expect(getterCalls).toBe(0); expect(proxyCalls).toBe(0);
});

test('selection mismatch stops before project discovery', async () => {
  await expect(prepareSelectionWatch('/private/tmp/no-such-selection-project', text(), { Root: rootEntry }))
    .rejects.toThrow(/selection differs/i);
});

test('component changes during the scan are rejected before returning a watch module', async () => {
  const f = await fixture();
  try {
    const claimed = components(), selected = path.join(f.project, workspaceEntry);
    let changed = false;
    const operations = { async lstat(file: string) {
      if (file === selected && !changed) { changed = true; claimed.Worker = 'packages/kernel/src/other.ts'; }
      return lstat(file);
    } };
    await expect(prepareSelectionWatch(f.project, text(), claimed, operations)).rejects.toThrow(/selection differs/i);
    expect(changed).toBe(true);
  } finally { await clean(f.root); }
});

test('one supplied selection covers synthetic root and workspace competitor observations', async () => {
  const f = await fixture();
  try {
    const rootSnapshot = await captureSnapshot({ projectDir:f.project, destinationRoot:f.snapshots, entry:rootEntry, allowWorkspaceSource:true });
    const workspaceSnapshot = await captureSnapshot({ projectDir:f.project, destinationRoot:f.snapshots, entry:workspaceEntry, allowWorkspaceSource:true });
    const guard = sourceCurrentness({ projectDir:f.project, destinationRoot:f.snapshots, entries:components(),
      captured:new Map([['Root',rootSnapshot],['Worker',workspaceSnapshot]]), allowWorkspaceSource:true });
    const before = await prepareSelectionWatch(f.project, text(), components());
    await guard();
    for (const name of ['src/helper.js', 'packages/kernel/src/deep/helper.js']) {
      const competitor = path.join(f.project, name);
      await writeFile(competitor, 'export const value = 99;');
      const after = await prepareSelectionWatch(f.project, text(), components());
      expect(after.files).toEqual(before.files);
      expect(after.workspaceShape).not.toBe(before.workspaceShape);
      expect(after.module).not.toBe(before.module);
      await expect(guard()).rejects.toThrow(/Competing source/);
      await unlink(competitor);
    }
    expect((await prepareSelectionWatch(f.project, text(), components())).module).toBe(before.module);
  } finally { await clean(f.root); }
});

test('selection changes alter the generated fingerprint even with identical discovered files', async () => {
  const f = await fixture();
  try {
    const first = await prepareSelectionWatch(f.project, text(), components());
    const otherText = encode([['Worker', workspaceEntry], ['Zroot', rootEntry]]);
    const second = await prepareSelectionWatch(f.project, otherText, { Worker:workspaceEntry, Zroot:rootEntry });
    expect(first.files).toEqual(second.files);
    expect(first.workspaceShape).toBe(second.workspaceShape);
    expect(first.selectionDigest).not.toBe(second.selectionDigest);
    expect(first.module).not.toBe(second.module);
    const one = path.join(f.root, 'first-watch.ts'), two = path.join(f.root, 'second-watch.ts');
    await writeFile(one, first.module); await writeFile(two, second.module);
    expect((await import(pathToFileURL(one).href)).sourceFingerprint)
      .not.toBe((await import(pathToFileURL(two).href)).sourceFingerprint);
  } finally { await clean(f.root); }
});

test('refuses selected root and non-anchor workspace entries missing from discovery', async () => {
  for (const missing of ['src/missing.ts', 'packages/kernel/src/zmissing.ts']) {
    const f = await fixture();
    try {
      const entries: Array<[string, string]> = missing.startsWith('src/')
        ? [['Root', missing], ['Worker', workspaceEntry]]
        : [['Root', rootEntry], ['Second', missing], ['Worker', workspaceEntry]];
      const selected = encode(entries), claimed = Object.fromEntries(entries);
      await expect(prepareSelectionWatch(f.project, selected, claimed)).rejects.toThrow(/entry is unavailable/i);
    } finally { await clean(f.root); }
  }
});

test('refuses case-ambiguous prefixes and file-versus-directory selection conflicts', () => {
  const differingCase = encode([['One', 'src/Foo/a.ts'], ['Two', 'src/foo/b.ts'], ['Worker', workspaceEntry]]);
  const workspaceCase = encode([['One', 'packages/kernel/src/Foo/a.ts'], ['Two', 'packages/kernel/src/foo/b.ts'], ['Worker', workspaceEntry]]);
  const fileDirectory = encode([['One', 'src/part.ts'], ['Two', 'src/part.ts/child.ts'], ['Worker', workspaceEntry]]);
  for (const selected of [differingCase, workspaceCase, fileDirectory]) {
    expect(() => parseSelection(selected)).toThrow(/Ambiguous selected source entries/);
  }
  const shared = encode([['One', rootEntry], ['Two', rootEntry], ['Worker', workspaceEntry]]);
  expect(parseSelection(shared).entries).toHaveLength(3);
});

test('refuses a selected mixed-case alias into an excluded root subtree', async () => {
  const f = await fixture();
  try {
    const lexical = 'src/Node_Modules/entry.ts', actual = path.join(f.project, 'src/node_modules/entry.ts');
    await mkdir(path.dirname(actual)); await writeFile(actual, 'export const value = 1;');
    const selected = encode([['Root', lexical], ['Worker', workspaceEntry]]);
    const claimed = { Root:lexical, Worker:workspaceEntry };
    await expect(prepareSelectionWatch(f.project, selected, claimed)).rejects.toThrow(/entry is unavailable/i);
    let caseAlias = true;
    try { await lstat(path.join(f.project, ...lexical.split('/'))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      caseAlias = false;
    }
    if (caseAlias) {
      const snapshot = await captureSnapshot({ projectDir:f.project, destinationRoot:f.snapshots, entry:lexical, allowWorkspaceSource:true });
      const guard = sourceCurrentness({ projectDir:f.project, destinationRoot:f.snapshots, entries:{ Root:lexical },
        captured:new Map([['Root',snapshot]]), allowWorkspaceSource:true });
      await guard();
      await writeFile(actual, 'export const value = 2;');
      await expect(guard()).rejects.toThrow(/Source changed/);
    }
  } finally { await clean(f.root); }
});

test('refuses plain generated basenames accepted by the capture subset', async () => {
  const f = await fixture();
  try {
    const rootGenerated = 'src/generated.ts', workspaceGenerated = 'packages/kernel/src/generated.ts';
    await writeFile(path.join(f.project, rootGenerated), 'export const value = 1;');
    await writeFile(path.join(f.project, workspaceGenerated), 'export const value = 2;');
    const selected = encode([['Root', rootGenerated], ['Worker', workspaceGenerated]]);
    expect((await captureSnapshot({ projectDir:f.project, destinationRoot:f.snapshots,
      entry:rootGenerated, allowWorkspaceSource:true })).files.some((file) => file.path === rootGenerated)).toBe(true);
    expect((await captureSnapshot({ projectDir:f.project, destinationRoot:f.snapshots,
      entry:workspaceGenerated, allowWorkspaceSource:true })).files.some((file) => file.path === workspaceGenerated)).toBe(true);
    expect(() => parseSelection(selected)).toThrow(/Invalid selected source entry/);
    expect(() => parseSelection(encode([['Worker', workspaceGenerated]]))).toThrow(/Invalid selected source entry/);
  } finally { await clean(f.root); }
});

test('refuses declaration-shaped entries accepted by the capture subset', async () => {
  const f = await fixture();
  try {
    const rootDeclaration = 'src/icon.d.svg.ts', workspaceDeclaration = 'packages/kernel/src/icon.d.css.ts';
    await writeFile(path.join(f.project, rootDeclaration), 'export declare const value: number;');
    await writeFile(path.join(f.project, workspaceDeclaration), 'export declare const value: number;');
    const selected = encode([['Root', rootDeclaration], ['Worker', workspaceDeclaration]]);
    for (const entry of [rootDeclaration, workspaceDeclaration, 'src/icon.d.a.b.ts', 'src/icon.d..ts']) {
      expect(ts.createSourceFile(entry, '', ts.ScriptTarget.Latest).isDeclarationFile).toBe(true);
    }
    for (const entry of [rootDeclaration, workspaceDeclaration]) {
      expect((await captureSnapshot({ projectDir:f.project, destinationRoot:f.snapshots,
        entry, allowWorkspaceSource:true })).files.some((file) => file.path === entry)).toBe(true);
    }
    expect(() => parseSelection(selected)).toThrow(/Invalid selected source entry/);
    expect(() => parseSelection(encode([['Worker', workspaceDeclaration]]))).toThrow(/Invalid selected source entry/);
    expect(() => parseSelection(encode([['Worker', 'packages/kernel/src/icon.D.CSS.ts']])))
      .toThrow(/Invalid selected source entry/);
  } finally { await clean(f.root); }
});
