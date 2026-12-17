import { expect, test } from 'bun:test';
import { createWriteStream, existsSync, readFileSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, realpath, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { spawnSync as run } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const here = path.resolve(import.meta.dir, '..');
const packages = realpathSync(path.join(here, 'node_modules'));
const compiler = process.env.BIOMANCY_TSRS;
if (!compiler) throw new Error('SETUP: BIOMANCY_TSRS must name the real compiler');
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function until<T>(label: string, f: () => T | undefined, timeout = 12000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = f(); if (value !== undefined) return value; await wait(50); }
  throw new Error(`Timed out: ${label}`);
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

test('eligibility changes and driver edits stop a watched actor and retain custody of an interrupted detached build', async () => {
  for (const scenario of ['binary-lock', 'nested-package', 'driver', 'compiler-retarget', 'compiler-parent', 'runtime-host', 'program', 'adapter'] as const) {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), `biomancy-watch-${scenario}-`)));
    const project = path.join(root, 'project'), state = path.join(root, 'state'), runtime = path.join(root, 'runtime');
    await mkdir(path.join(project, 'src'), { recursive: true });
    await mkdir(path.join(runtime, 'src/runtime'), { recursive: true });
    await symlink(packages, path.join(project, 'node_modules'), 'dir');
    await symlink(packages, path.join(runtime, 'node_modules'), 'dir');
    for (const name of ['cli.ts', 'local-target.ts', 'parser-resolution.ts', 'runtime-launch.ts', 'custody-parent.ts', 'source-current.ts', 'snapshot.ts', 'program.ts']) {
      await copyFile(path.join(here, 'src', name), path.join(runtime, 'src', name));
    }
    for (const name of ['stack.ts', 'compiler.ts', 'compile-cli.ts', 'custody-client.ts', 'selection-binding.ts', 'direct-adapter.ts', 'runtime/host.ts', 'runtime/member-slot.js']) await writeFile(path.join(runtime, 'src', name), '// local watch input\n');
    await writeFile(path.join(project, 'src/component.ts'), 'export const value = 1;\n');
    const compilerRoot = path.join(root, 'compiler-root');
    const compilerDir = path.join(compilerRoot, 'toolchain');
    const isolatedCompiler = path.join(compilerDir, 'compiler');
    const otherCompiler = path.join(compilerRoot, 'other-compiler');
    if (scenario === 'compiler-retarget' || scenario === 'compiler-parent') {
      await mkdir(compilerDir, { recursive: true });
      await writeFile(isolatedCompiler, 'first synthetic compiler');
      await writeFile(otherCompiler, 'second synthetic compiler');
    }
    const marker = path.join(root, 'slow-start.json');
    const output = path.join(state, 'actor/workspace/slow');
    const slow = path.join(root, 'slow-build.ts');
    await writeFile(slow, `import {writeFile,mkdir} from 'node:fs/promises';\nawait writeFile(${JSON.stringify(marker)}, JSON.stringify({pid:process.pid,ppid:process.ppid,at:Date.now()}));\nawait Bun.sleep(5000);\nawait mkdir(${JSON.stringify(output)}, {recursive:true});\nawait writeFile(${JSON.stringify(path.join(output, 'done'))}, 'done');\n`);
    const command = [process.execPath, slow].map(quote).join(' ');
    await writeFile(path.join(project, 'alchemy.run.ts'), `import * as Alchemy from 'alchemy';\nimport * as Command from 'alchemy/Command';\nimport * as Effect from 'effect/Effect';\nexport default Alchemy.Stack('slow-probe',{providers:Command.providers(),state:Alchemy.localState()},Effect.gen(function*(){\nconst build=yield* Command.Build('slow',{cwd:${JSON.stringify(project)},command:${JSON.stringify(command)},shell:true,outdir:${JSON.stringify(output)},memo:{include:['src/**'],lockfile:false}}); return {build};\n}));\n`);
    const logPath = path.join(root, 'dev.log');
    const log = createWriteStream(logPath, { flags: 'wx' });
    await new Promise<void>((resolve, reject) => { log.once('open', () => resolve()); log.once('error', reject); });
    const child = Bun.spawn([process.execPath, 'run', path.join(runtime, 'src/cli.ts'), 'dev', '--project', project,
      '--target', 'http://127.0.0.1:1', '--state-dir', state, '--exclusive-target'], {
      cwd: runtime, env: { ...process.env, BIOMANCY_UPDATE_TOKEN: 'synthetic-test-token', BIOMANCY_TARGET_ID: 'fixture',
        BIOMANCY_TSRS: scenario === 'compiler-retarget' || scenario === 'compiler-parent' ? isolatedCompiler : compiler },
      stdout: log.fd!, stderr: log.fd!,
    });
    let buildPid: number | undefined;
    let buildGroup: number | undefined;
    try {
      const started = await until('detached slow build', () => {
        if (!existsSync(marker)) return undefined;
        try { return JSON.parse(readFileSync(marker, 'utf8')); }
        catch (error) { if (error instanceof SyntaxError) return undefined; throw error; }
      });
      buildPid = started.pid;
      const pgid = run('ps', ['-o', 'pgid=', '-p', String(buildPid)], { encoding: 'utf8' });
      buildGroup = Number(pgid.stdout.trim());
      expect(Number.isSafeInteger(buildPid) && buildPid! > 1).toBe(true);
      expect(Number.isSafeInteger(buildGroup) && buildGroup! > 1).toBe(true);
      const before = readFileSync(logPath, 'utf8');
      const startEvent = before.split('\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } })
        .find((event) => event.type === 'biomancy-environment-start');
      expect(startEvent.environmentPid).toBe(child.pid);
      expect(buildGroup).not.toBe(startEvent.alchemyGroup);
      if (scenario === 'binary-lock') await writeFile(path.join(project, 'bun.lockb'), 'unsupported');
      else if (scenario === 'nested-package') await writeFile(path.join(project, 'src/package.json'), '{}');
      else if (scenario === 'driver') await writeFile(path.join(runtime, 'src/compile-cli.ts'), '// changed while actor was idle\n');
      else if (scenario === 'compiler-retarget') { await unlink(isolatedCompiler); await symlink(otherCompiler, isolatedCompiler); }
      else if (scenario === 'compiler-parent') {
        await rename(compilerDir, `${compilerDir}-old`); await mkdir(compilerDir); await writeFile(isolatedCompiler, 'replacement regular compiler');
      } else {
        const file = scenario === 'runtime-host' ? 'runtime/host.ts' : scenario === 'program' ? 'program.ts' : 'direct-adapter.ts';
        await writeFile(path.join(runtime, 'src', file), '// changed while actor was idle\n');
      }
      const exit = await Promise.race([child.exited, wait(10000).then(() => { throw new Error('CLI did not stop on changed input'); })]);
      expect(exit).not.toBe(0);
      const text = readFileSync(logPath, 'utf8');
      if (scenario === 'compiler-parent') expect(text).toMatch(/Compiler (?:path|executable) changed/);
      else expect(text).toContain(scenario === 'binary-lock' ? 'Binary lockfiles are unsupported' :
        scenario === 'nested-package' ? 'Nested package metadata is unsupported' :
        scenario === 'compiler-retarget' ? 'Compiler executable changed' : 'Build driver or parser changed');
      expect(text).toContain('"buildCustody":"unverified-lock-retained"');
      expect(existsSync(path.join(state, 'actor/.biomancy-dev.lock'))).toBe(true);
      // The build is owned by this test. Let it finish or observe its earlier
      // cancellation; never treat the Alchemy process-group exit as its exit.
      await until('owned build process exited', () => !alive(buildPid!) ? true : undefined, 8000);
      await until('owned build group exited', () => !alive(-buildGroup!) ? true : undefined, 3000);
      await writeFile(path.join(root, 'custody.json'), JSON.stringify({ scenario, cliPid: child.pid,
        alchemyGroup: startEvent.alchemyGroup, buildPid, buildGroup, cliExit: exit, buildAndGroupStopped: true,
        actorLockRetained: true, checkedAt: new Date().toISOString() }, null, 2) + '\n');
    } finally {
      if (child.exitCode === null) { child.kill('SIGTERM'); await Promise.race([child.exited, wait(10000)]); }
      // If a test fails mid-flight, the script has a bounded 5 s lifetime.
      // Do not signal a PID or group unless it can still be proven test-owned.
      if (!buildPid) for (let i = 0; i < 20 && !buildPid; i++) {
        try { if (existsSync(marker)) buildPid = JSON.parse(readFileSync(marker, 'utf8')).pid; } catch { /* Marker may still be incomplete. */ }
        if (!buildPid) await wait(50);
      }
      if (buildPid) await until('test-owned build settled during cleanup', () => !alive(buildPid!) ? true : undefined, 8000);
      if (buildGroup) await until('test-owned build group settled during cleanup', () => !alive(-buildGroup!) ? true : undefined, 3000);
      log.end();
    }
  }
}, 55000);
