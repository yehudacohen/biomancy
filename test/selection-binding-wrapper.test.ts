// Runs the one-way process-local selection binding assertions in an isolated child
// Bun process so the singleton binding does not leak into sibling test files.
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { guardedProgramWrapper } from '../src/cli.ts';

test('the generated wrapper binds the selected text before the program and stack use it', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-selection-wrapper-'));
  const project = path.join(root, 'project'), actor = path.join(root, 'actor');
  const selection = JSON.stringify(['biomancy.selection/v1', [['Root', 'src/root.ts'], ['Worker', 'packages/kernel/src/entry.ts']]]);
  try {
    await mkdir(project); await mkdir(actor);
    const bindingUrl = pathToFileURL(path.join(import.meta.dir, '../src/selection-binding.ts')).href;
    const stackUrl = pathToFileURL(path.join(import.meta.dir, '../src/stack.ts')).href;
    const program = path.join(project, 'alchemy.run.ts');
    await writeFile(program, `import { watchedSelection } from ${JSON.stringify(bindingUrl)};\nexport default { bound: watchedSelection() };\n`);
    await writeFile(path.join(actor, 'watch-list.ts'), 'export const sourceFingerprint = "synthetic";\n');
    const wrapper = path.join(actor, 'alchemy.run.ts');
    await writeFile(wrapper, guardedProgramWrapper(project, program, selection));
    const script = path.join(root, 'verify.ts');
    await writeFile(script, `
      import assert from 'node:assert/strict';
      import { bindWatchedSelection, watchedSelection } from ${JSON.stringify(bindingUrl)};
      import { createProgramStack } from ${JSON.stringify(stackUrl)};
      const selection = ${JSON.stringify(selection)};
      const loaded = await import(${JSON.stringify(pathToFileURL(wrapper).href)});
      assert.equal(loaded.default.bound, selection);
      assert.equal(watchedSelection(), selection);
      const good = { Root: 'src/root.ts', Worker: 'packages/kernel/src/entry.ts' };
      await assert.rejects(() => createProgramStack({ name: 'fixture', programRevision: 'v1',
        components: { ...good, Worker: 'packages/kernel/src/other.ts' } }), /selection differs/i);
      await assert.rejects(() => createProgramStack({ name: 'fixture', programRevision: 'v1', components: good }),
        /Missing BIOMANCY_PROJECT_DIR/);
      delete process.env.BIOMANCY_COMPONENT_SELECTION;
      delete process.env.BIOMANCY_COMPONENT_SELECTION_REQUIRED;
      await assert.rejects(() => createProgramStack({ name: 'fixture', programRevision: 'v1', components: { Root: 'src/root.ts' } }),
        /selection binding differs/i);
      process.env.BIOMANCY_COMPONENT_SELECTION = JSON.stringify(['biomancy.selection/v1', [['Other', 'packages/kernel/src/entry.ts']]]);
      process.env.BIOMANCY_COMPONENT_SELECTION_REQUIRED = '1';
      await assert.rejects(() => createProgramStack({ name: 'fixture', programRevision: 'v1', components: { Other: 'packages/kernel/src/entry.ts' } }),
        /selection binding differs/i);
      assert.throws(() => bindWatchedSelection('different'), /binding differs/i);
      bindWatchedSelection(selection);
    `);
    const env = { ...process.env, BIOMANCY_COMPONENT_SELECTION: selection, BIOMANCY_COMPONENT_SELECTION_REQUIRED: '1' };
    delete env.BIOMANCY_PROJECT_DIR;
    const child = Bun.spawnSync([process.execPath, script], { env, stdout: 'pipe', stderr: 'pipe' });
    expect({ exit: child.exitCode, stderr: child.stderr.toString() }).toEqual({ exit: 0, stderr: '' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
