import { expect, test } from 'bun:test';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const here = path.resolve(import.meta.dir, '..');
const compiler = process.env.BIOMANCY_TSRS;
if (!compiler) throw new Error('SETUP: BIOMANCY_TSRS must name the real compiler');
const packages = realpathSync(path.join(here, 'node_modules'));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

for (const timing of ['exact', 'stretched'] as const) test(`an implementation edit immediately after launch stops the owned group (${timing} scheduling)`, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-early-dependency-'));
  const runtime = path.join(root, 'runtime'), project = path.join(root, 'project'), state = path.join(root, 'state');
  await mkdir(path.join(runtime, 'src/runtime'), { recursive: true });
  await mkdir(path.join(runtime, 'node_modules/alchemy/bin'), { recursive: true });
  await mkdir(path.join(project, 'src'), { recursive: true });
  for (const file of ['cli.ts', 'local-target.ts', 'parser-resolution.ts', 'runtime-launch.ts', 'custody-parent.ts']) await copyFile(path.join(here, 'src', file), path.join(runtime, 'src', file));
  if (timing === 'stretched') {
    // Widen only the scheduler window immediately after the start event. The
    // candidate's ordering is unchanged; the unmodified candidate is tested
    // separately above. This makes the predecessor's race reproducible.
    const cliFile = path.join(runtime, 'src/cli.ts');
    const source = await readFile(cliFile, 'utf8');
    const marker = "console.log(JSON.stringify({ type: 'biomancy-environment-start', environmentPid: process.pid, alchemyGroup: pid, actorDir: actor }));";
    if (source.split(marker).length !== 2) throw new Error('Unexpected CLI start event');
    await writeFile(cliFile, source.replace(marker, `${marker}\n    await Bun.sleep(250);`));
  }
  for (const file of ['stack.ts', 'snapshot.ts', 'compiler.ts', 'compile-cli.ts', 'source-current.ts', 'custody-client.ts', 'selection-binding.ts', 'runtime/host.ts', 'runtime/member-slot.js', 'program.ts', 'direct-adapter.ts']) {
    await writeFile(path.join(runtime, 'src', file), '// fixture\n');
  }
  for (const name of ['typescript', 'acorn']) await symlink(path.join(packages, name), path.join(runtime, 'node_modules', name));
  const marker = path.join(root, 'child-acted-after-stop');
  await writeFile(path.join(runtime, 'node_modules/alchemy/bin/cli.js'), `await Bun.sleep(1500); await Bun.write(${JSON.stringify(marker)}, 'running'); setInterval(() => {}, 1000);\n`);
  await writeFile(path.join(project, 'src/one.ts'), 'export const a = 1;\n');
  await writeFile(path.join(project, 'alchemy.run.ts'), 'export default null;\n');
  const child = Bun.spawn([process.execPath, path.join(runtime, 'src/cli.ts'), 'dev', '--project', project,
    '--target', 'http://127.0.0.1:1', '--state-dir', state, '--exclusive-target'], {
    env: { ...process.env, BIOMANCY_UPDATE_TOKEN: 'synthetic-token', BIOMANCY_TARGET_ID: 'fixture', BIOMANCY_TSRS: compiler },
    stdout: 'pipe', stderr: 'pipe',
  });
  const reader = child.stdout.getReader(), decoder = new TextDecoder();
  const errors = new Response(child.stderr).text();
  let group: number | undefined;
  try {
    let buffer = '';
    while (!group) {
      const part = await Promise.race([reader.read(), wait(10000).then(() => { throw new Error('No startup event'); })]);
      if (part.done) throw new Error('Environment exited before startup');
      buffer += decoder.decode(part.value);
      for (const line of buffer.split('\n')) try {
        const event = JSON.parse(line);
        if (event.type === 'biomancy-environment-start') group = event.alchemyGroup;
      } catch { /* Ignore other text. */ }
    }
    writeFileSync(path.join(runtime, 'src/direct-adapter.ts'), '// changed immediately after launch\n');
    const exit = await Promise.race([child.exited, wait(6000).then(() => null)]);
    expect(exit).not.toBeNull();
    expect(exit).not.toBe(0);
    await wait(1700);
    expect(alive(-group)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path.join(state, 'actor/.biomancy-dev.lock'))).toBe(true);
  } finally {
    // Only the child and process group created by this test are signalled.
    if (child.exitCode === null) { child.kill('SIGTERM'); await Promise.race([child.exited, wait(3000)]); }
    if (group && alive(-group)) {
      try { process.kill(-group, 'SIGTERM'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      for (let i = 0; i < 40 && alive(-group); i++) await wait(100);
      if (alive(-group)) try { process.kill(-group, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    }
    if (child.exitCode === null) { child.kill('SIGKILL'); await child.exited; }
    await reader.cancel();
    await errors;
  }
}, 18000);

test('an edit between baseline capture and watcher installation fences launch', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-baseline-gap-'));
  const runtime = path.join(root, 'runtime'), project = path.join(root, 'project'), state = path.join(root, 'state');
  await mkdir(path.join(runtime, 'src/runtime'), { recursive: true });
  await mkdir(path.join(runtime, 'node_modules/alchemy/bin'), { recursive: true });
  await mkdir(path.join(project, 'src'), { recursive: true });
  for (const file of ['cli.ts', 'local-target.ts', 'parser-resolution.ts', 'runtime-launch.ts', 'custody-parent.ts']) await copyFile(path.join(here, 'src', file), path.join(runtime, 'src', file));
  for (const file of ['stack.ts', 'snapshot.ts', 'compiler.ts', 'compile-cli.ts', 'source-current.ts', 'custody-client.ts', 'selection-binding.ts', 'runtime/host.ts', 'runtime/member-slot.js', 'program.ts', 'direct-adapter.ts']) {
    await writeFile(path.join(runtime, 'src', file), '// fixture\n');
  }
  for (const name of ['typescript', 'acorn']) await symlink(path.join(packages, name), path.join(runtime, 'node_modules', name));
  const captured = path.join(root, 'captured'), marker = path.join(root, 'child-started');
  const cliFile = path.join(runtime, 'src/cli.ts');
  const source = await readFile(cliFile, 'utf8');
  const needle = 'dependencies.push({ file, baseline });';
  if (source.split(needle).length !== 2) throw new Error('Unexpected dependency capture location');
  // A test-only scheduling pause after capture and before watcher installation
  // makes this otherwise tiny race deterministic without changing product code.
  await writeFile(cliFile, source.replace(needle, `${needle}\n      if (file.endsWith('/direct-adapter.ts')) { await Bun.write(${JSON.stringify(captured)}, 'captured'); await Bun.sleep(500); }`));
  await writeFile(path.join(runtime, 'node_modules/alchemy/bin/cli.js'), `await Bun.write(${JSON.stringify(marker)}, 'running'); setInterval(() => {}, 1000);\n`);
  await writeFile(path.join(project, 'src/one.ts'), 'export const a = 1;\n');
  await writeFile(path.join(project, 'alchemy.run.ts'), 'export default null;\n');
  const child = Bun.spawn([process.execPath, path.join(runtime, 'src/cli.ts'), 'dev', '--project', project,
    '--target', 'http://127.0.0.1:1', '--state-dir', state, '--exclusive-target'], {
    env: { ...process.env, BIOMANCY_UPDATE_TOKEN: 'synthetic-token', BIOMANCY_TARGET_ID: 'fixture', BIOMANCY_TSRS: compiler },
    stdout: 'pipe', stderr: 'pipe',
  });
  const reader = child.stdout.getReader(), decoder = new TextDecoder();
  const errors = new Response(child.stderr).text();
  let group: number | undefined;
  const collect = (async () => {
    let text = '';
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      text += decoder.decode(part.value);
      for (const line of text.split('\n')) try {
        const event = JSON.parse(line);
        if (event.type === 'biomancy-environment-start') group = event.alchemyGroup;
      } catch { /* Ignore other text. */ }
    }
  })();
  try {
    for (let i = 0; i < 5000 && !existsSync(captured) && child.exitCode === null; i++) await wait(1);
    expect(existsSync(captured)).toBe(true);
    writeFileSync(path.join(runtime, 'src/direct-adapter.ts'), '// changed after capture\n');
    const exit = await Promise.race([child.exited, wait(10000).then(() => null)]);
    expect(exit).not.toBeNull();
    expect(exit).not.toBe(0);
    const stderr = await Promise.race([errors, wait(1000).then(() => '')]);
    expect(stderr).toContain('Build driver or parser changed during setup');
    expect(group).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path.join(state, 'actor/.biomancy-dev.lock'))).toBe(false);
  } finally {
    if (child.exitCode === null) { child.kill('SIGTERM'); await Promise.race([child.exited, wait(3000)]); }
    if (group && alive(-group)) {
      try { process.kill(-group, 'SIGTERM'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      for (let i = 0; i < 40 && alive(-group); i++) await wait(100);
      if (alive(-group)) try { process.kill(-group, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    }
    if (child.exitCode === null) { child.kill('SIGKILL'); await child.exited; }
    await reader.cancel();
    await Promise.allSettled([collect, errors]);
  }
}, 18000);
