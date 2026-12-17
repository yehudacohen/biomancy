import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inspectTsrsExecutable } from '../src/tsrs-package.ts';

const compiler = process.env.BIOMANCY_TSRS;

test('preflights an explicit compiler before environment startup', () => {
  if (!compiler || !existsSync(compiler)) throw new Error('SETUP: BIOMANCY_TSRS must name the pinned native compiler');
  const native = realpathSync(compiler);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'biomancy-tsrs-inspect-')));
  try {
    const checked = inspectTsrsExecutable(native);
    expect(checked.path).toBe(native);
    expect(checked.compiler.sha256).toBe(createHash('sha256').update(readFileSync(native)).digest('hex'));
    expect(checked.compiler.librariesSha256).toMatch(/^[a-f0-9]{64}$/);
    const cli = resolve(import.meta.dir, '../src/tsrs-package.ts');
    const child = Bun.spawnSync([process.execPath, cli, '--executable', native, '--path-only'], { stdout: 'pipe', stderr: 'pipe' });
    expect(child.exitCode).toBe(0);
    expect(child.stdout.toString().trim()).toBe(native);
    expect(child.stderr.toString()).toBe('');
    const link = join(root, 'compiler-link');
    symlinkSync(native, link);
    expect(() => inspectTsrsExecutable(link)).toThrow('regular canonical file');
    let conversions = 0;
    const coercing = { toString() { conversions++; return native; } };
    expect(() => inspectTsrsExecutable(coercing as unknown as string)).toThrow('valid tsrs executable path');
    expect(conversions).toBe(0);
    const fakeDir = join(root, 'other-tool');
    mkdirSync(fakeDir);
    const fake = join(fakeDir, 'tsrs');
    writeFileSync(fake, '#!/bin/sh\nprintf "%s\\n" "Version 7.1.0-dev.20260930.4 (tsrs 99.0.0, microsoft/TypeScript@b85298b6a81f)"\n');
    chmodSync(fake, 0o700);
    expect(() => inspectTsrsExecutable(fake)).toThrow('default libraries are missing');
    writeFileSync(join(fakeDir, 'lib.probe.d.ts'), 'declare const value: number;\n');
    expect(() => inspectTsrsExecutable(fake)).toThrow('Unsupported tsrs release');
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 10000);
