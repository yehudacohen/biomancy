import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';

const cli = path.resolve(import.meta.dir, '../src/cli.ts');
const compiler = process.env.BIOMANCY_TSRS;
if (!compiler) throw new Error('SETUP: BIOMANCY_TSRS must name the real compiler');

describe('environment CLI', () => {
  test('requires the documented dev arguments', () => {
    expect(existsSync(cli)).toBe(true);
    const result = spawnSync(process.execPath, [cli, 'dev'], { encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('--project');
  });

  test('preserves a preexisting unowned actor file', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'biomancy-env-owner-test-'));
    try {
      const project = path.join(root, 'project'), state = path.join(root, 'state');
      mkdirSync(path.join(project, 'src'), { recursive: true });
      mkdirSync(path.join(state, 'actor'), { recursive: true });
      writeFileSync(path.join(project, 'alchemy.run.ts'), 'export default 1;');
      const existing = path.join(state, 'actor', 'watch-list.ts');
      writeFileSync(existing, 'user-owned');
      const result = spawnSync(process.execPath, [cli, 'dev', '--project', project, '--target', 'http://127.0.0.1:1', '--state-dir', state, '--exclusive-target'], {
        encoding: 'utf8', env: { ...process.env, BIOMANCY_UPDATE_TOKEN: 'synthetic-test-token', BIOMANCY_TARGET_ID: 'fixture', BIOMANCY_TSRS: compiler },
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('ownership');
      expect(readFileSync(existing, 'utf8')).toBe('user-owned');
      expect(existsSync(path.join(state, 'actor', '.biomancy-dev.lock'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('preserves a changed managed file on restart', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'biomancy-env-changed-test-'));
    try {
      const project = path.join(root, 'project'), state = path.join(root, 'state'), actor = path.join(state, 'actor');
      mkdirSync(path.join(project, 'src'), { recursive: true });
      mkdirSync(actor, { recursive: true });
      writeFileSync(path.join(project, 'alchemy.run.ts'), 'export default 1;');
      writeFileSync(path.join(actor, 'watch-list.ts'), 'user modification');
      writeFileSync(path.join(actor, 'alchemy.run.ts'), 'old wrapper');
      const sha = (s: string) => createHash('sha256').update(s).digest('hex');
      writeFileSync(path.join(actor, '.biomancy-environment.json'), JSON.stringify({ schema: 'biomancy.environment/v1', project: realpathSync(project), targetId: 'fixture', watchSha: sha('original watch'), wrapperSha: sha('old wrapper') }));
      const result = spawnSync(process.execPath, [cli, 'dev', '--project', project, '--target', 'http://127.0.0.1:1', '--state-dir', state, '--exclusive-target'], {
        encoding: 'utf8', env: { ...process.env, BIOMANCY_UPDATE_TOKEN: 'synthetic-test-token', BIOMANCY_TARGET_ID: 'fixture', BIOMANCY_TSRS: compiler },
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('refusing to overwrite');
      expect(readFileSync(path.join(actor, 'watch-list.ts'), 'utf8')).toBe('user modification');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('refuses an undeclared or non-loopback target before creating state', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'biomancy-target-boundary-'));
    try {
      const project = path.join(root, 'nonexistent-project'), state = path.join(root, 'state');
      const env = { ...process.env, BIOMANCY_UPDATE_TOKEN: 'synthetic-test-token', BIOMANCY_TARGET_ID: 'fixture', BIOMANCY_TSRS: 'unused' };
      const missing = spawnSync(process.execPath, [cli, 'dev', '--project', project, '--target', 'http://127.0.0.1:1234', '--state-dir', state], { encoding: 'utf8', env });
      expect(missing.status).not.toBe(0);
      expect(missing.stderr).toContain('--exclusive-target');
      expect(existsSync(state)).toBe(false);
      for (const target of ['http://example.com:1234', 'https://example.com', 'http://localhost:1234', 'http://127.1:1234', 'http://2130706433:1234']) {
        const remote = spawnSync(process.execPath, [cli, 'dev', '--project', project, '--target', target, '--state-dir', state, '--exclusive-target'], { encoding: 'utf8', env });
        expect(remote.status).not.toBe(0);
        expect(remote.stderr).toContain('literal loopback');
        expect(existsSync(state)).toBe(false);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('rejects a compiler symlink before and after retargeting without creating state', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'biomancy-compiler-link-'));
    try {
      const a = path.join(root, 'compiler-a'), b = path.join(root, 'compiler-b'), link = path.join(root, 'compiler');
      const state = path.join(root, 'state');
      writeFileSync(a, 'a'); writeFileSync(b, 'b'); symlinkSync(a, link);
      const env = { ...process.env, BIOMANCY_UPDATE_TOKEN: 'synthetic-test-token', BIOMANCY_TARGET_ID: 'fixture', BIOMANCY_TSRS: link };
      const args = [cli, 'dev', '--project', path.join(root, 'nonexistent'), '--target', 'http://127.0.0.1:1234', '--state-dir', state, '--exclusive-target'];
      for (const target of [a, b]) {
        if (target === b) { unlinkSync(link); symlinkSync(b, link); }
        const result = spawnSync(process.execPath, args, { encoding: 'utf8', env });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('Compiler path must be a regular file without symlinks');
        expect(existsSync(state)).toBe(false);
      }
      const parentLink = path.join(root, 'parent-link');
      symlinkSync(root, parentLink, 'dir');
      const throughParent = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...env, BIOMANCY_TSRS: path.join(parentLink, 'compiler-a') } });
      expect(throughParent.status).not.toBe(0);
      expect(throughParent.stderr).toContain('Compiler path must be a regular file without symlinks');
      expect(existsSync(state)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
