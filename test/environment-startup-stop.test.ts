import { expect, test } from 'bun:test';
import { existsSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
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
    if (code === 'EPERM') return true; // Unknown custody is not a successful stop.
    throw error;
  }
}
async function waitForExit(pid: number) {
  for (let i = 0; i < 50 && alive(pid); i++) await wait(100);
  return !alive(pid);
}

test('an immediate interruption after Alchemy spawn settles its owned group and retains the lock', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-startup-stop-'));
  const runtime = path.join(root, 'runtime'), project = path.join(root, 'project'), state = path.join(root, 'state');
  await mkdir(path.join(runtime, 'src/runtime'), { recursive: true });
  await mkdir(path.join(runtime, 'node_modules/alchemy/bin'), { recursive: true });
  await mkdir(path.join(project, 'src'), { recursive: true });
  for (const name of ['cli.ts', 'local-target.ts', 'parser-resolution.ts', 'runtime-launch.ts', 'custody-parent.ts']) await copyFile(path.join(here, 'src', name), path.join(runtime, 'src', name));
  for (const name of ['stack.ts', 'snapshot.ts', 'compiler.ts', 'compile-cli.ts', 'source-current.ts', 'custody-client.ts', 'selection-binding.ts', 'program.ts', 'direct-adapter.ts', 'runtime/host.ts', 'runtime/member-slot.js']) await writeFile(path.join(runtime, 'src', name), '// fixture\n');
  for (const name of ['typescript', 'acorn']) await symlink(path.join(packages, name), path.join(runtime, 'node_modules', name));
  const marker = path.join(root, 'child-acted-after-stop');
  await writeFile(path.join(runtime, 'node_modules/alchemy/bin/cli.js'), `await Bun.sleep(500); await Bun.write(${JSON.stringify(marker)}, 'running'); setInterval(() => {}, 1000);\n`);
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
    let text = '';
    while (!group) {
      const part = await Promise.race([reader.read(), wait(10000).then(() => { throw new Error('No startup event'); })]);
      if (part.done) throw new Error('Environment exited before startup');
      text += decoder.decode(part.value);
      for (const line of text.split('\n')) try {
        const event = JSON.parse(line);
        if (event.type === 'biomancy-environment-start') group = event.alchemyGroup;
      } catch { /* Ignore ordinary text. */ }
    }
    expect(group).toBeGreaterThan(1);
    child.kill('SIGTERM');
    const exit = await Promise.race([child.exited, wait(10000).then(() => { throw new Error('Environment did not stop'); })]);
    await wait(700);
    expect(exit).not.toBe(0);
    expect(alive(-group)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path.join(state, 'actor/.biomancy-dev.lock'))).toBe(true);
  } finally {
    // These exact PIDs originate from this test's child/start event.
    if (child.exitCode === null) { child.kill('SIGTERM'); await Promise.race([child.exited, wait(3000)]); }
    if (group && alive(-group)) { process.kill(-group, 'SIGTERM'); if (!await waitForExit(-group)) process.kill(-group, 'SIGKILL'); }
    if (child.exitCode === null) { child.kill('SIGKILL'); await child.exited; }
    await reader.cancel();
    await errors;
  }
}, 18000);

test('an interruption during setup fences Alchemy launch and releases the unused lock', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-setup-stop-'));
  const runtime = path.join(root, 'runtime'), project = path.join(root, 'project'), state = path.join(root, 'state');
  await mkdir(path.join(runtime, 'src/runtime'), { recursive: true });
  await mkdir(path.join(runtime, 'node_modules/alchemy/bin'), { recursive: true });
  await mkdir(path.join(project, 'src'), { recursive: true });
  for (const name of ['cli.ts', 'local-target.ts', 'parser-resolution.ts', 'runtime-launch.ts', 'custody-parent.ts']) await copyFile(path.join(here, 'src', name), path.join(runtime, 'src', name));
  for (const name of ['stack.ts', 'snapshot.ts', 'compiler.ts', 'compile-cli.ts', 'source-current.ts', 'custody-client.ts', 'selection-binding.ts', 'program.ts', 'direct-adapter.ts', 'runtime/host.ts', 'runtime/member-slot.js']) await writeFile(path.join(runtime, 'src', name), '// fixture\n');
  for (const name of ['typescript', 'acorn']) await symlink(path.join(packages, name), path.join(runtime, 'node_modules', name));
  const marker = path.join(root, 'child-started');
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
      } catch { /* Ignore ordinary text. */ }
    }
  })();
  const lock = path.join(state, 'actor/.biomancy-dev.lock');
  try {
    for (let i = 0; i < 5000 && !existsSync(lock) && child.exitCode === null; i++) await wait(1);
    expect(existsSync(lock)).toBe(true);
    child.kill('SIGTERM');
    const exit = await Promise.race([child.exited, wait(10000).then(() => { throw new Error('Environment did not stop'); })]);
    await wait(500);
    expect(exit).not.toBe(0);
    expect(group).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(lock)).toBe(false);
  } finally {
    if (child.exitCode === null) { child.kill('SIGTERM'); await Promise.race([child.exited, wait(3000)]); }
    if (group && alive(-group)) { process.kill(-group, 'SIGTERM'); if (!await waitForExit(-group)) process.kill(-group, 'SIGKILL'); }
    if (child.exitCode === null) { child.kill('SIGKILL'); await child.exited; }
    await reader.cancel();
    await Promise.allSettled([collect, errors]);
  }
}, 18000);
