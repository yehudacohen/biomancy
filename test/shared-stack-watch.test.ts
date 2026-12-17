// Private source fixtures only: no real watcher, compiler, actor, application or network.
import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { sha256Object } from '../node_modules/alchemy/src/Util/sha256.ts';
import { existingWrapperDecision, guardedProgramWrapper, legacyProgramWrapper, parse, prepareCliSelection, selectionEnvironment } from '../src/cli.ts';
import { assertLifecycleCurrent, captureLifecycleInputs, captureStackSources, componentBuildInputIdentity, componentBuildMemo,
  createProgramStack, selectStackComponents } from '../src/stack.ts';

const rootEntry = 'src/root.ts';
const workspaceEntry = 'packages/kernel/src/entry.ts';
const entries = () => ({ Root:rootEntry, Worker:workspaceEntry });
const text = () => JSON.stringify(['biomancy.selection/v1', [['Root',rootEntry],['Worker',workspaceEntry]]]);

test('ordinary wrapper does not enable a selection binding', () => {
  expect(guardedProgramWrapper('/private/tmp/project', '/private/tmp/project/alchemy.run.ts'))
    .not.toContain('bindWatchedSelection');
});

test('selected legacy and mismatched wrappers are refused before ordinary migration', () => {
  const project = '/private/tmp/project', program = `${project}/alchemy.run.ts`;
  const legacy = legacyProgramWrapper(program), ordinary = guardedProgramWrapper(project, program);
  const selected = guardedProgramWrapper(project, program, text());
  expect(existingWrapperDecision(legacy, legacy, ordinary, false)).toBe('migrate');
  expect(() => existingWrapperDecision(legacy, legacy, selected, true)).toThrow(/fresh or matching/);
  expect(() => existingWrapperDecision(ordinary, legacy, selected, true)).toThrow(/refusing to overwrite/);
  expect(existingWrapperDecision(selected, legacy, selected, true)).toBe('matched');
  expect(() => existingWrapperDecision(selected, legacy, guardedProgramWrapper(project, program, 'different'), true))
    .toThrow(/refusing to overwrite/);
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-shared-selection-'));
  const project = path.join(root, 'project'), snapshots = path.join(root, 'snapshots');
  await mkdir(path.join(project, 'src'), { recursive:true });
  await mkdir(path.join(project, 'packages/kernel/src'), { recursive:true });
  await mkdir(snapshots);
  await writeFile(path.join(project, 'alchemy.run.ts'), 'export default null;\n');
  await writeFile(path.join(project, 'package.json'), '{"name":"root","type":"module"}');
  await writeFile(path.join(project, 'tsconfig.json'), JSON.stringify({ compilerOptions:{ module:'ESNext',
    moduleResolution:'Bundler', types:[] } }));
  await writeFile(path.join(project, rootEntry), 'export const value = 1;');
  await writeFile(path.join(project, 'packages/kernel/package.json'), '{"name":"kernel","type":"module"}');
  await writeFile(path.join(project, workspaceEntry), 'import { value } from "./helper.js"; export default value;');
  await writeFile(path.join(project, 'packages/kernel/src/helper.ts'), 'export const value = 2;');
  return { root, project, snapshots };
}

async function clean(root: string) {
  async function writable(dir: string): Promise<void> {
    await chmod(dir, 0o700);
    for (const entry of await readdir(dir, { withFileTypes:true })) if (entry.isDirectory()) await writable(path.join(dir, entry.name));
  }
  await writable(root);
  await rm(root, { recursive:true, force:true });
}

test('the explicit CLI selection is parsed and unrelated inherited selection is cleared', async () => {
  const args = parse(['dev','--project','/tmp/project','--target','http://127.0.0.1:1234',
    '--state-dir','/tmp/state','--exclusive-target','--component-selection',text()]);
  expect(args['--component-selection']).toBe(text());
  const prepared = await prepareCliSelection(args['--component-selection']);
  expect(prepared?.components).toEqual(entries());
  expect(Object.isFrozen(prepared?.components)).toBe(true);
  expect(selectionEnvironment({ BIOMANCY_COMPONENT_SELECTION:'stale', BIOMANCY_COMPONENT_SELECTION_REQUIRED:'1',
    OTHER:'present' })).toEqual({ OTHER:'present' });
  expect(selectionEnvironment({ BIOMANCY_COMPONENT_SELECTION:'stale' }, prepared)).toEqual({
    BIOMANCY_COMPONENT_SELECTION:text(), BIOMANCY_COMPONENT_SELECTION_REQUIRED:'1' });
  expect(await prepareCliSelection(undefined)).toBeUndefined();
  expect(() => parse(['dev','--project','/tmp/project','--target','http://127.0.0.1:1234','--state-dir','/tmp/state',
    '--exclusive-target','--component-selection',text(),'--component-selection',text()])).toThrow(/Usage/);
  await expect(prepareCliSelection(text() + ' ')).rejects.toThrow(/selection/i);
});

test('the same claimed selection feeds watch discovery, stack entries and workspace currentness', async () => {
  const f = await fixture();
  try {
    const prepared = (await prepareCliSelection(text()))!;
    const child = selectionEnvironment({}, prepared);
    const claimed = entries();
    const selected = await selectStackComponents(child.BIOMANCY_COMPONENT_SELECTION, claimed,
      child.BIOMANCY_COMPONENT_SELECTION_REQUIRED, prepared.text);
    claimed.Worker = 'packages/kernel/src/other.ts';
    expect(selected.entries).toEqual(entries());
    expect(Object.isFrozen(selected.entries)).toBe(true);
    expect(selected.allowWorkspaceSource).toBe(true);
    const before = await prepared.watch(f.project);
    const sources = await captureStackSources(f.project, f.snapshots, selected.entries, selected.allowWorkspaceSource);
    expect([...sources.captured.keys()]).toEqual(['Root','Worker']);
    await sources.checkSource();
    const competitor = path.join(f.project, 'packages/kernel/src/helper.js');
    await writeFile(competitor, 'export const value = 99;');
    expect(await prepared.watch(f.project)).not.toBe(before);
    await expect(sources.checkSource()).rejects.toThrow(/Competing source/);
    await unlink(competitor);
    await sources.checkSource();
    await writeFile(path.join(f.project, workspaceEntry), 'export const value = 3;');
    await expect(sources.checkSource()).rejects.toThrow(/Source changed/);
    const fresh = await captureStackSources(f.project, f.snapshots, selected.entries, selected.allowWorkspaceSource);
    const oldIdentity = componentBuildInputIdentity({ compiler:'synthetic' }, sources.captured.get('Worker')!.snapshotId, workspaceEntry);
    const newIdentity = componentBuildInputIdentity({ compiler:'synthetic' }, fresh.captured.get('Worker')!.snapshotId, workspaceEntry);
    expect(newIdentity).not.toBe(oldIdentity);
    const memo = (cwd: string) => Effect.runPromise(hashDirectory({ cwd, memo:componentBuildMemo() }).pipe(Effect.provide(PlatformServices)));
    const oldFiles = await memo(sources.captured.get('Worker')!.projectDir);
    const newFiles = await memo(fresh.captured.get('Worker')!.projectDir);
    expect(newFiles).toBe(oldFiles);
    const input = (files: string, value: string) => Effect.runPromise(sha256Object({ files, command:'synthetic',
      env:{ BIOMANCY_BUILD_INPUT_IDENTITY:value } }));
    expect(await input(oldFiles, oldIdentity)).not.toBe(await input(newFiles, newIdentity));
  } finally { await clean(f.root); }
});

test('a missing or inconsistent selection marker is refused', async () => {
  await expect(selectStackComponents(undefined, entries(), '1', text())).rejects.toThrow(/selection binding differs/i);
  await expect(selectStackComponents(text(), entries(), undefined, text())).rejects.toThrow(/selection binding differs/i);
  await expect(selectStackComponents(text(), entries(), 'other', text())).rejects.toThrow(/selection binding differs/i);
  await expect(selectStackComponents(text(), entries(), '1')).rejects.toThrow(/selection binding differs/i);
});

test('case-colliding component names are refused before selection or stack setup', async () => {
  const collision = JSON.stringify(['biomancy.selection/v1', [['Alpha',rootEntry],['alpha',workspaceEntry]]]);
  await expect(prepareCliSelection(collision)).rejects.toThrow(/Ambiguous component names/);
  await expect(selectStackComponents(collision, { Alpha:rootEntry, alpha:workspaceEntry }, '1', collision))
    .rejects.toThrow(/Ambiguous component names/);
  await expect(createProgramStack({ name:'fixture', programRevision:'v1',
    components:{ Alpha:rootEntry, alpha:workspaceEntry } })).rejects.toThrow(/Ambiguous component names/);
});

test('without the explicit selection the stack retains root-only capture', async () => {
  const f = await fixture();
  try {
    const selected = await selectStackComponents(undefined, { Root:rootEntry });
    expect(selected.allowWorkspaceSource).toBe(false);
    const sources = await captureStackSources(f.project, f.snapshots, selected.entries, selected.allowWorkspaceSource);
    await sources.checkSource();
    const workspace = await selectStackComponents(undefined, { Worker:workspaceEntry });
    await expect(captureStackSources(f.project, f.snapshots, workspace.entries, workspace.allowWorkspaceSource)).rejects.toThrow();
  } finally { await clean(f.root); }
});

test('selected lifecycle checks include the selection implementation', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-selection-lifecycle-'));
  try {
    const names = ['cli.ts','program.ts','direct-adapter.ts','local-target.ts','parser-resolution.ts',
      'source-current.ts','runtime-launch.ts','custody-parent.ts','custody-client.ts','selection-watch.ts','selection-binding.ts'];
    for (const name of names) await writeFile(path.join(root, name), `synthetic ${name}`);
    const ordinary = await captureLifecycleInputs(root);
    const selected = await captureLifecycleInputs(root, true);
    expect(Object.hasOwn(ordinary, 'selection-watch.ts')).toBe(false);
    expect(Object.hasOwn(ordinary, 'selection-binding.ts')).toBe(true);
    expect(Object.hasOwn(selected, 'selection-watch.ts')).toBe(true);
    await writeFile(path.join(root, 'selection-watch.ts'), 'changed');
    await assertLifecycleCurrent(ordinary, root);
    await expect(assertLifecycleCurrent(selected, root, true)).rejects.toThrow(/Lifecycle implementation changed/);
  } finally { await rm(root, { recursive:true, force:true }); }
});
