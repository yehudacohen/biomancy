import { expect, test } from 'bun:test';
import { chmodSync, copyFileSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildComponent } from '../src/compiler.ts';

// The wrapper delegates every compiler action to real tsrs. Immediately before
// its emit invocation it simulates an external tsconfig edit. All files, including
// the sentinel, are disposable; the installed tsrs and libraries are never changed.
test('an in-flight tsconfig edit cannot direct declaration emit outside owned temporary output', async () => {
  const compiler = process.env.BIOMANCY_TSRS;
  if (!compiler) throw new Error('SETUP: BIOMANCY_TSRS must name the real pinned executable');
  const realCompiler = realpathSync(compiler);
  const root = mkdtempSync(join(tmpdir(), 'biomancy-config-emit-race-'));
  try {
    const project = join(root, 'project'), work = join(root, 'work'), outside = join(root, 'outside'), tool = join(root, 'private-tool');
    mkdirSync(join(project, 'src'), { recursive: true }); mkdirSync(join(outside, 'src'), { recursive: true });
    mkdirSync(work); mkdirSync(tool);
    writeFileSync(join(project, 'package.json'), '{"private":true,"type":"module"}\n');
    const config = join(project, 'tsconfig.json'), changed = join(root, 'changed.json'), marker = join(root, 'emit-invoked');
    writeFileSync(config, '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"Bundler","types":[]}}\n');
    writeFileSync(changed, '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"Bundler","types":[],"declarationDir":"../outside"}}\n');
    writeFileSync(join(project, 'src/entry.ts'), 'export default async () => 1;\n');
    const sentinel = join(outside, 'src/entry.d.ts'); writeFileSync(sentinel, 'existing declaration must survive\n');
    for (const name of readdirSync(dirname(realCompiler)).filter(name => /^lib(?:\..+)?\.d\.ts$/.test(name))) {
      copyFileSync(join(dirname(realCompiler), name), join(tool, name));
    }
    const realCopy = join(tool, 'tsrs-real'); copyFileSync(realCompiler, realCopy); chmodSync(realCopy, 0o700);
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const wrapper = join(tool, 'tsrs-wrapper');
    writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = "-p" ] && [ "\${3:-}" = "--pretty" ]; then\n  cp ${quote(changed)} ${quote(config)}\n  printf invoked > ${quote(marker)}\nfi\nexec ${quote(realCopy)} "$@"\n`);
    chmodSync(wrapper, 0o700);
    let failed = false;
    try { await buildComponent({ projectDir: project, entry: 'src/entry.ts', compilerPath: wrapper, workDir: work }); }
    catch { failed = true; }
    expect(readFileSync(marker, 'utf8')).toBe('invoked');
    expect(readFileSync(sentinel, 'utf8')).toBe('existing declaration must survive\n');
    expect(failed).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 10000);
