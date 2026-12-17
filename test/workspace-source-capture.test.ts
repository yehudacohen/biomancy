import { expect, test } from 'bun:test';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { captureSnapshot, validateWorkspacePublicationPaths, verifySnapshot } from '../src/snapshot.ts';
import { sourceCurrentness } from '../src/source-current.ts';

const workspaceEntry = 'packages/kernel/src/entry.ts';
const siblingEntry = 'packages/kernel/src/sibling.ts';
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-workspace-source-'));
  const projectDir = path.join(root, 'project'), destinationRoot = path.join(root, 'snapshots');
  await mkdir(path.join(projectDir, 'src'), { recursive: true });
  await mkdir(path.join(projectDir, 'packages/kernel/src/nested'), { recursive: true });
  await mkdir(path.join(projectDir, 'packages/other/src'), { recursive: true });
  await mkdir(destinationRoot);
  await writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'root', type: 'module' }));
  await writeFile(path.join(projectDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
    target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', types: [], strict: true,
  } }));
  await writeFile(path.join(projectDir, 'src/root.ts'), 'export const root = 1;\n');
  await writeFile(path.join(projectDir, 'packages/kernel/package.json'),
    JSON.stringify({ name: '@example/semantic-kernel', version: '0.1.0', type: 'module', exports: { '.': './dist/index.js' } }));
  await writeFile(path.join(projectDir, workspaceEntry), 'import { helper } from "./nested/helper.js"; export default helper;\n');
  await writeFile(path.join(projectDir, 'packages/kernel/src/nested/helper.ts'), 'export const helper = "one";\n');
  await writeFile(path.join(projectDir, siblingEntry), 'export default "sibling";\n');
  await writeFile(path.join(projectDir, 'packages/other/src/other.ts'), 'export const other = 1;\n');
  return { root, projectDir, destinationRoot };
}
async function clean(root: string) {
  async function writable(dir: string): Promise<void> {
    await chmod(dir, 0o700);
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.isDirectory()) await writable(path.join(dir, item.name));
    }
  }
  await writable(root);
  await rm(root, { recursive: true, force: true });
}

test('workspace entry requires explicit opt-in and existing src snapshots keep their identity', async () => {
  const f = await fixture();
  try {
    await expect(captureSnapshot({ ...f, entry: workspaceEntry })).rejects.toThrow(/Unsupported selected source/);
    await expect(captureSnapshot({ ...f, allowWorkspaceSource: true })).rejects.toThrow(/requires an explicit entry/);
    await expect(captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: 'yes' as any })).rejects.toThrow(/Invalid workspace source option/);
    const original = await captureSnapshot({ ...f, entry: 'src/root.ts' });
    const optedIn = await captureSnapshot({ ...f, entry: 'src/root.ts', allowWorkspaceSource: true });
    expect(optedIn.snapshotId).toBe(original.snapshotId);
    expect(original.files.map((item) => item.path)).toEqual(['package.json', 'src/root.ts', 'tsconfig.json']);
  } finally { await clean(f.root); }
});

test('captures one workspace source closure and its exact package metadata', async () => {
  const f = await fixture();
  try {
    const captured = await captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true });
    expect(captured.files.map((item) => item.path)).toEqual(['package.json', 'packages/kernel/package.json',
      'packages/kernel/src/entry.ts', 'packages/kernel/src/nested/helper.ts', 'tsconfig.json']);
    expect(await readFile(path.join(captured.projectDir, 'packages/kernel/package.json'), 'utf8'))
      .toBe(await readFile(path.join(f.projectDir, 'packages/kernel/package.json'), 'utf8'));
    expect((await lstat(path.join(captured.projectDir, 'packages/kernel/src/entry.ts'))).mode & 0o222).toBe(0);
    await verifySnapshot(captured);
    const again = await captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true });
    expect(again.snapshotId).toBe(captured.snapshotId); expect(again.reused).toBe(true);
  } finally { await clean(f.root); }
});

test('captures selected workspace package metadata when allowWorkspaceSource is enabled', async () => {
  const f = await fixture();
  try {
    const captured = await captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true });
    expect(captured.files.some((item) => item.path === 'packages/kernel/package.json')).toBe(true);
  } finally { await clean(f.root); }
});

test('currentness recaptures the opted-in selected closure and detects source and metadata edits', async () => {
  const f = await fixture();
  try {
    const first = await captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true });
    const sibling = await captureSnapshot({ ...f, entry: siblingEntry, allowWorkspaceSource: true });
    const check = sourceCurrentness({ ...f, entries: { selected: workspaceEntry },
      captured: new Map([['selected', first]]), allowWorkspaceSource: true });
    const checkSibling = sourceCurrentness({ ...f, entries: { sibling: siblingEntry },
      captured: new Map([['sibling', sibling]]), allowWorkspaceSource: true });
    await check(); await checkSibling();
    const withoutOptIn = sourceCurrentness({ ...f, entries: { selected: workspaceEntry }, captured: new Map([['selected', first]]) });
    await expect(withoutOptIn()).rejects.toThrow(/Unsupported selected source/);
    await writeFile(path.join(f.projectDir, 'packages/kernel/src/nested/helper.ts'), 'export const helper = "two";\n');
    await expect(check()).rejects.toThrow(/Source changed/);
    await checkSibling();
    await writeFile(path.join(f.projectDir, 'packages/kernel/package.json'), '{"name":"@example/semantic-kernel","type":"module","version":"0.2.0"}');
    await expect(checkSibling()).rejects.toThrow(/Source changed/);
  } finally { await clean(f.root); }
});

test('requires selected package metadata and refuses new metadata at any intervening directory', async () => {
  const f = await fixture();
  try {
    const packageFile = path.join(f.projectDir, 'packages/kernel/package.json');
    const saved = await readFile(packageFile);
    await unlink(packageFile);
    await expect(captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true })).rejects.toThrow(/metadata is required/);
    await writeFile(packageFile, saved);
    for (const name of ['packages/package.json', 'packages/kernel/src/package.json', 'packages/kernel/src/nested/package.json']) {
      await writeFile(path.join(f.projectDir, name), '{"type":"module"}');
      await expect(captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true })).rejects.toThrow(/Nested package metadata/);
      await unlink(path.join(f.projectDir, name));
    }
    await writeFile(packageFile, '{"type":"commonjs"}');
    await expect(captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true })).rejects.toThrow(/Unsupported package metadata/);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  } finally { await clean(f.root); }
});

test('refuses metadata appearance, disappearance and byte changes before publication', async () => {
  for (const scenario of ['ancestor-appears', 'source-metadata-appears', 'package-disappears', 'package-changes']) {
    const f = await fixture();
    try {
      await expect(captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true }, { afterCaptureBeforeVerify: async () => {
        if (scenario === 'ancestor-appears') await writeFile(path.join(f.projectDir, 'packages/package.json'), '{"type":"module"}');
        if (scenario === 'source-metadata-appears') await writeFile(path.join(f.projectDir, 'packages/kernel/src/nested/package.json'), '{"type":"module"}');
        if (scenario === 'package-disappears') await unlink(path.join(f.projectDir, 'packages/kernel/package.json'));
        if (scenario === 'package-changes') await writeFile(path.join(f.projectDir, 'packages/kernel/package.json'), '{"type":"module","version":"changed"}');
      } })).rejects.toThrow(/changed|retry/i);
      expect(await readdir(f.destinationRoot)).toEqual([]);
    } finally { await clean(f.root); }
  }
});

test('preserves original bytes when lowering a same-package extensionless import', async () => {
  const f = await fixture();
  try {
    const source = 'import { helper } from "./nested/helper"; export default helper;\n';
    await writeFile(path.join(f.projectDir, workspaceEntry), source);
    const captured = await captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true });
    expect(await readFile(path.join(captured.projectDir, '.biomancy/original-source', workspaceEntry), 'utf8')).toBe(source);
    expect(await readFile(path.join(captured.projectDir, workspaceEntry), 'utf8')).toContain('"./nested/helper.js"');
    await verifySnapshot(captured);
  } finally { await clean(f.root); }
});

test('captures entry and workspace option once even if request getters change', async () => {
  const f = await fixture();
  try {
    let entryReads = 0, optionReads = 0;
    const captured = await captureSnapshot({ ...f,
      get entry() { return ++entryReads === 1 ? workspaceEntry : 'packages/other/src/other.ts'; },
      get allowWorkspaceSource() { return ++optionReads === 1; },
    });
    expect(entryReads).toBe(1); expect(optionReads).toBe(1);
    expect(captured.files.some((item) => item.path === workspaceEntry)).toBe(true);
    expect(captured.files.some((item) => item.path.startsWith('packages/other/'))).toBe(false);
  } finally { await clean(f.root); }
});

test('refuses cross-package, project aliases, bare imports and competing files', async () => {
  const f = await fixture();
  try {
    await writeFile(path.join(f.projectDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
      module: 'ESNext', moduleResolution: 'Bundler', types: [], paths: { '@/*': ['./src/*'] },
    } }));
    for (const source of [
      'import { other } from "../../other/src/other.js"; export default other;',
      'import { root } from "@/root"; export default root;',
      'import { value } from "@example/semantic-contracts"; export default value;',
    ]) {
      await writeFile(path.join(f.projectDir, workspaceEntry), source);
      await expect(captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true })).rejects.toThrow(/Unsupported/);
      expect(await readdir(f.destinationRoot)).toEqual([]);
    }
    await writeFile(path.join(f.projectDir, workspaceEntry), 'import { helper } from "./nested/helper"; export default helper;');
    await expect(captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true }, { afterCaptureBeforeVerify: async () => {
      await writeFile(path.join(f.projectDir, 'packages/kernel/src/nested/helper.js'), 'export const helper = 0;');
    } })).rejects.toThrow(/Competing source/);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  } finally { await clean(f.root); }
});

test('refuses a symlink inside the selected workspace root', async () => {
  const f = await fixture();
  try {
    await symlink(path.join(f.projectDir, 'packages/other/src'), path.join(f.projectDir, 'packages/kernel/src/link'));
    await writeFile(path.join(f.projectDir, workspaceEntry), 'import { other } from "./link/other.js"; export default other;');
    await expect(captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true })).rejects.toThrow(/Symlink/);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  } finally { await clean(f.root); }
});

test('refuses case variants of excluded workspace directories and demonstrates the v1 gap where applicable', async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.projectDir, 'packages/node_modules/src'), { recursive: true });
    await writeFile(path.join(f.projectDir, 'packages/node_modules/package.json'), '{"type":"module"}');
    await writeFile(path.join(f.projectDir, 'packages/node_modules/src/entry.ts'), 'export default 1;');
    const exact = 'packages/node_modules/src/entry.ts', mixed = 'packages/Node_Modules/src/entry.ts';
    await expect(captureSnapshot({ ...f, entry: exact, allowWorkspaceSource: true })).rejects.toThrow(/Unsupported selected source/);
    const aliasExists = await lstat(path.join(f.projectDir, mixed)).then(() => true, () => false);
    await expect(captureSnapshot({ ...f, entry: mixed, allowWorkspaceSource: true })).rejects.toThrow(/Unsupported selected source/);

    await mkdir(path.join(f.projectDir, 'packages/kernel/src/generated'));
    await writeFile(path.join(f.projectDir, 'packages/kernel/src/generated/helper.ts'), 'export const helper = 1;');
    await writeFile(path.join(f.projectDir, workspaceEntry), 'import { helper } from "./GeNeRaTeD/helper.js"; export default helper;');
    const nestedAliasExists = await lstat(path.join(f.projectDir, 'packages/kernel/src/GeNeRaTeD/helper.ts')).then(() => true, () => false);
    await expect(captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true })).rejects.toThrow(/Unsupported selected source/);
    console.log(JSON.stringify({ control: 'excluded-case-aliases', rootAliasExists: aliasExists, nestedAliasExists }));
  } finally { await clean(f.root); }
});

test('refuses aliased selected files before reserving a snapshot name', async () => {
  const f = await fixture();
  try {
    const upper = path.join(f.projectDir, 'packages/kernel/src/Entry.ts');
    const lower = path.join(f.projectDir, 'packages/kernel/src/entry.ts');
    await writeFile(upper, 'import "./entry.js"; export default 1;');
    const [upperStat, lowerStat] = await Promise.all([
      lstat(upper).catch(() => null),
      lstat(lower).catch(() => null),
    ]);
    const isCaseAlias = Boolean(upperStat && lowerStat && upperStat.ino === lowerStat.ino);
    if (isCaseAlias) {
      await expect(captureSnapshot({ ...f, entry: 'packages/kernel/src/Entry.ts', allowWorkspaceSource: true }))
        .rejects.toThrow(/Aliased or changed workspace path/);
      expect(await readdir(f.destinationRoot)).toEqual([]);
    }
    console.log(JSON.stringify({ control: 'file-case-alias', aliasExists: isCaseAlias }));
  } finally { await clean(f.root); }
});

test('refuses alternate names for the same source inode', async () => {
  const f = await fixture();
  try {
    await link(path.join(f.projectDir, 'packages/kernel/src/nested/helper.ts'), path.join(f.projectDir, 'packages/kernel/src/nested/twin.ts'));
    await writeFile(path.join(f.projectDir, workspaceEntry), 'import "./nested/helper.js"; import "./nested/twin.js"; export default 1;');
    await expect(captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true }))
      .rejects.toThrow(/Aliased or changed workspace path/);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  } finally { await clean(f.root); }
});

test('refuses aliased directory spellings and publication-prefix collisions', async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.projectDir, 'packages/kernel/src/Branch'));
    await writeFile(path.join(f.projectDir, 'packages/kernel/src/Branch/a.ts'), 'export const a = 1;');
    await writeFile(path.join(f.projectDir, 'packages/kernel/src/Branch/b.ts'), 'export const b = 2;');
    await writeFile(path.join(f.projectDir, workspaceEntry),
      'import "./Branch/a.js"; import "./branch/b.js"; export default 1;');
    const aliasExists = await lstat(path.join(f.projectDir, 'packages/kernel/src/branch/b.ts')).then(() => true, () => false);
    if (aliasExists) {
      await expect(captureSnapshot({ ...f, entry: workspaceEntry, allowWorkspaceSource: true }))
        .rejects.toThrow(/Aliased or changed workspace path/);
      expect(await readdir(f.destinationRoot)).toEqual([]);
    }
    console.log(JSON.stringify({ control: 'directory-case-alias', aliasExists }));
    expect(() => validateWorkspacePublicationPaths(['packages/kernel/src/Nested/a.ts', 'packages/kernel/src/nested/b.ts']))
      .toThrow(/Conflicting workspace publication path/);
    expect(() => validateWorkspacePublicationPaths(['packages/kernel/src/Entry.ts', 'packages/kernel/src/entry.ts']))
      .toThrow(/Conflicting workspace publication path/);
    expect(() => validateWorkspacePublicationPaths(['packages/kernel/src/résumé/a.ts', 'packages/kernel/src/re\u0301sume\u0301/b.ts']))
      .toThrow(/Conflicting workspace publication path/);
    expect(() => validateWorkspacePublicationPaths(['packages/kernel/src/dir', 'packages/kernel/src/dir/a.ts']))
      .toThrow(/Conflicting workspace publication path/);
    expect(() => validateWorkspacePublicationPaths(['packages/kernel/src/a.ts', 'packages/kernel/src/b.ts'])).not.toThrow();
  } finally { await clean(f.root); }
});
