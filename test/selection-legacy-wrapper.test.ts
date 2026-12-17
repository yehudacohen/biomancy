// Private synthetic files only; no real actor, watcher or child process.
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { existingWrapperDecision, guardedProgramWrapper, inspectOwnedEnvironment, legacyProgramWrapper } from '../src/cli.ts';

test('selected legacy state is refused without changing its synthetic owned files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-selected-legacy-'));
  try {
    const project = path.join(root, 'project'), actor = path.join(root, 'actor');
    await mkdir(project); await mkdir(actor);
    const program = path.join(project, 'alchemy.run.ts'), wrapper = path.join(actor, 'alchemy.run.ts');
    const watch = path.join(actor, 'watch-list.ts'), owner = path.join(actor, '.biomancy-environment.json');
    await writeFile(program, 'export default null;\n');
    const legacy = legacyProgramWrapper(program), watchText = 'export const sourceFingerprint = "synthetic";\n';
    const hash = (s: string) => createHash('sha256').update(s).digest('hex');
    await writeFile(wrapper, legacy); await writeFile(watch, watchText);
    await writeFile(owner, JSON.stringify({ schema:'biomancy.environment/v1', project, targetId:'fixture',
      watchSha:hash(watchText), wrapperSha:hash(legacy) }) + '\n');
    const files = [owner, watch, wrapper], before = await Promise.all(files.map((file) => readFile(file, 'utf8')));
    const owned = await inspectOwnedEnvironment(actor, project, 'fixture');
    const selection = JSON.stringify(['biomancy.selection/v1', [['Worker','packages/kernel/src/entry.ts']]]);
    const selected = guardedProgramWrapper(project, program, selection);
    expect(() => existingWrapperDecision(owned.wrapperText, legacy, selected, true)).toThrow(/fresh or matching/);
    expect(await Promise.all(files.map((file) => readFile(file, 'utf8')))).toEqual(before);
    expect((await readdir(actor)).sort()).toEqual(['.biomancy-environment.json','alchemy.run.ts','watch-list.ts']);
    expect(existingWrapperDecision(owned.wrapperText, legacy, guardedProgramWrapper(project, program), false)).toBe('migrate');
  } finally { await rm(root, { recursive:true, force:true }); }
});
