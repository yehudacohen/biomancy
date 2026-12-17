// Actual CLI preflight against private fixture paths. No compiler, host or watch runs.
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

const cli = resolve(import.meta.dir, '../src/cli.ts');
const actorMessage = 'The development watch does not support parent-IPC actor transport';
const unknownMessage = 'Unknown host transport selection';

function fixture(run: (root: string) => void) {
  const selected = process.env.BIOMANCY_WATCH_PREFLIGHT_FIXTURES_ROOT;
  if (selected !== undefined && (!selected || !isAbsolute(selected))) throw new Error('Fixture root must be absolute');
  const root = realpathSync(mkdtempSync(join(selected ?? tmpdir(), 'biomancy-watch-preflight-')));
  try { run(root); }
  finally { if (selected === undefined) rmSync(root, { recursive: true, force: true }); }
}

function invoke(project: string, state: string, compiler: string, mode: string | undefined, token?: string) {
  const env: Record<string, string> = { PATH: '/usr/bin:/bin', TMPDIR: process.env.TMPDIR ?? tmpdir(),
    BIOMANCY_TARGET_ID: 'fixture', BIOMANCY_TSRS: compiler, CI: '1', NO_COLOR: '1' };
  if (mode !== undefined) env.BIOMANCY_HOST_TRANSPORT = mode;
  if (token !== undefined) env.BIOMANCY_UPDATE_TOKEN = token;
  const result = spawnSync(process.execPath, ['--no-env-file', '--no-install', '--config=/dev/null', cli, 'dev',
    '--project', project, '--target', 'http://127.0.0.1:1', '--state-dir', state, '--exclusive-target'],
  { encoding: 'utf8', env, timeout: 5_000, maxBuffer: 256 * 1024 });
  if (result.error || result.signal || result.status === null) throw new Error('Preflight test child did not settle normally');
  return result;
}

test('unsupported inherited transports are rejected before state or compiler lookup', () => {
  fixture((root) => {
    const project = join(root, 'absent-project'), state = join(root, 'absent-state'), compiler = join(root, 'absent-compiler');
    for (const [mode, expected] of [['parent-ipc-v1', actorMessage], ['', unknownMessage],
      ['private-unknown-mode', unknownMessage]] as const) {
      const result = invoke(project, state, compiler, mode);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(expected);
      expect(result.stderr).not.toContain('private-unknown-mode');
      expect(existsSync(state)).toBe(false);
    }
    const direct = invoke(project, state, compiler, undefined);
    expect(direct.status).not.toBe(0);
    expect(direct.stderr).toContain('Missing BIOMANCY_UPDATE_TOKEN');
    expect(existsSync(state)).toBe(false);
  });
}, 10_000);

test('incompatible actor mode fails before an existing actor lock is touched', () => {
  fixture((root) => {
    const project = join(root, 'project'), state = join(root, 'state'), actor = join(state, 'actor');
    const compiler = join(root, 'not-a-real-compiler');
    mkdirSync(project); mkdirSync(actor, { recursive: true });
    writeFileSync(join(project, 'alchemy.run.ts'), 'export default undefined;');
    writeFileSync(compiler, 'not executable');
    const lock = join(actor, '.biomancy-dev.lock');
    writeFileSync(lock, 'owned by someone else');
    const result = invoke(project, state, compiler, 'parent-ipc-v1', 'synthetic-test-token');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(actorMessage);
    expect(readFileSync(lock, 'utf8')).toBe('owned by someone else');
    const direct = invoke(project, state, compiler, undefined, 'synthetic-test-token');
    expect(direct.status).not.toBe(0);
    expect(direct.stderr).not.toContain(actorMessage);
    expect(direct.stderr).toContain('EEXIST');
    expect(readFileSync(lock, 'utf8')).toBe('owned by someone else');
  });
}, 10_000);
