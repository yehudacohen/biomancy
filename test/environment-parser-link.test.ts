import { expect, test } from 'bun:test';
import { existsSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const here = path.resolve(import.meta.dir, '..');
const compiler = process.env.BIOMANCY_TSRS;
if (!compiler) throw new Error('SETUP: BIOMANCY_TSRS must name the real compiler');
const packages = realpathSync(path.join(here, 'node_modules'));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code === 'ESRCH') return false; if (code === 'EPERM') return true; throw error; }
}

for (const scenario of ['typescript-link', 'acorn-link', 'typescript-meta', 'acorn-meta'] as const) test(`changing ${scenario} stops the owned actor`, async () => {
  const parser = scenario.startsWith('typescript') ? 'typescript' : 'acorn';
  const metadata = scenario.endsWith('-meta');
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-parser-retarget-'));
  const runtime = path.join(root, 'runtime'), project = path.join(root, 'project'), state = path.join(root, 'state');
  await mkdir(path.join(runtime, 'src/runtime'), { recursive: true });
  await mkdir(path.join(runtime, 'node_modules/alchemy/bin'), { recursive: true });
  await mkdir(path.join(project, 'src'), { recursive: true });
  for (const file of ['cli.ts', 'local-target.ts', 'parser-resolution.ts', 'runtime-launch.ts', 'custody-parent.ts']) await copyFile(path.join(here, 'src', file), path.join(runtime, 'src', file));
  for (const file of ['stack.ts', 'snapshot.ts', 'compiler.ts', 'compile-cli.ts', 'source-current.ts', 'custody-client.ts', 'selection-binding.ts', 'runtime/host.ts', 'runtime/member-slot.js', 'program.ts', 'direct-adapter.ts']) {
    await writeFile(path.join(runtime, 'src', file), '// fixture\n');
  }
  for (const name of ['typescript', 'acorn']) if (!(metadata && name === parser)) await symlink(path.join(packages, name), path.join(runtime, 'node_modules', name));
  const alternate = path.join(root, 'alternate', parser);
  if (parser === 'typescript') {
    await mkdir(path.join(alternate, 'lib'), { recursive: true });
    await writeFile(path.join(alternate, 'package.json'), '{"name":"typescript","version":"5.9.3","main":"./lib/typescript.js"}\n');
    await writeFile(path.join(alternate, 'lib/typescript.js'), `export { default } from ${JSON.stringify(path.join(packages, 'typescript/lib/typescript.js'))};\n`);
  } else {
    await mkdir(path.join(alternate, 'dist'), { recursive: true });
    await writeFile(path.join(alternate, 'package.json'), '{"name":"acorn","version":"8.18.0","type":"module","exports":{".":"./dist/acorn.mjs"}}\n');
    await writeFile(path.join(alternate, 'dist/acorn.mjs'), `export * from ${JSON.stringify(path.join(packages, 'acorn/dist/acorn.mjs'))};\n`);
  }
  const initial = path.join(root, 'initial', parser);
  if (metadata && parser === 'typescript') {
    await mkdir(path.join(initial, 'lib'), { recursive: true });
    await writeFile(path.join(initial, 'package.json'), '{"name":"typescript","version":"5.9.3","main":"./lib/typescript.js"}\n');
    await writeFile(path.join(initial, 'lib/typescript.js'), 'module.exports={};\n');
    await writeFile(path.join(initial, 'lib/alternate.js'), 'module.exports={};\n');
    await symlink(initial, path.join(runtime, 'node_modules', parser));
  } else if (metadata) {
    await mkdir(path.join(initial, 'dist'), { recursive: true });
    await writeFile(path.join(initial, 'package.json'), '{"name":"acorn","version":"8.18.0","type":"module","exports":{".":"./dist/acorn.mjs"}}\n');
    await writeFile(path.join(initial, 'dist/acorn.mjs'), 'export const parse=()=>{};\n');
    await writeFile(path.join(initial, 'dist/alternate.mjs'), 'export const parse=()=>{};\n');
    await symlink(initial, path.join(runtime, 'node_modules', parser));
  }
  await writeFile(path.join(runtime, 'node_modules/alchemy/bin/cli.js'), 'setInterval(() => {}, 1000);\n');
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
  const probe = () => Bun.spawnSync([process.execPath, '-e', `console.log(Bun.resolveSync(${JSON.stringify(parser)}, Bun.argv[1]))`, '--', path.join(runtime, 'src/compiler.ts')], {
    cwd: path.join(runtime, 'src'), stdout: 'pipe', stderr: 'pipe',
  });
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
    await wait(300);
    const before = probe();
    expect(before.exitCode).toBe(0);
    const link = path.join(runtime, 'node_modules', parser);
    if (!metadata) { await unlink(link); await symlink(alternate, link); }
    else if (parser === 'typescript') await writeFile(path.join(initial, 'package.json'), '{"name":"typescript","version":"5.9.3","main":"./lib/alternate.js"}\n');
    else await writeFile(path.join(initial, 'package.json'), '{"name":"acorn","version":"8.18.0","type":"module","exports":{".":"./dist/alternate.mjs"}}\n');
    const after = probe();
    expect(after.exitCode).toBe(0);
    expect(after.stdout.toString()).not.toBe(before.stdout.toString());
    const exit = await Promise.race([child.exited, wait(6000).then(() => null)]);
    expect(exit).not.toBeNull();
    expect(exit).not.toBe(0);
    expect(alive(-group)).toBe(false);
    expect(existsSync(path.join(state, 'actor/.biomancy-dev.lock'))).toBe(true);
    expect(await errors).toContain('Build driver or parser changed');
  } finally {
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
