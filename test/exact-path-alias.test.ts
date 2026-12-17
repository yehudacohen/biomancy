import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureSnapshot, verifySnapshot } from '../src/snapshot.ts';
import { buildComponent, SUPPORTED_TSRS_BANNER } from '../src/compiler.ts';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-path-alias-'));
  const projectDir = path.join(root, 'project'), destinationRoot = path.join(root, 'snapshots');
  await mkdir(path.join(projectDir, 'src/lib'), { recursive: true }); await mkdir(destinationRoot);
  await writeFile(path.join(projectDir, 'package.json'), '{"type":"module"}\n');
  const config = { compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', types: [],
    paths: { example: ['./src/lib/helper.ts'], example2: ['./src/lib/helper.ts'] } } };
  await writeFile(path.join(projectDir, 'tsconfig.json'), JSON.stringify(config));
  await writeFile(path.join(projectDir, 'src/lib/helper.ts'), 'export const helper = 1; export type Item = number;\n');
  const original = '// café 🌊\nimport { helper } from "example";\nexport { helper as other } from "example";\ntype T = import("example").Item;\nexport default helper;\n';
  await writeFile(path.join(projectDir, 'src/main.ts'), original);
  return { root, projectDir, destinationRoot, entry: 'src/main.ts', config, original };
}

test('lowers exact aliases and retains the original bytes in the snapshot identity', async () => {
  const f = await fixture();
  const first = await captureSnapshot(f); await verifySnapshot(first);
  const rewritten = await readFile(path.join(first.projectDir, 'src/main.ts'), 'utf8');
  expect(rewritten).toBe(f.original.replaceAll('"example"', '"./lib/helper.js"'));
  expect(await readFile(path.join(first.projectDir, '.biomancy/original-source/src/main.ts'), 'utf8')).toBe(f.original);
  expect(first.files.map((item) => item.path)).toEqual(['.biomancy/original-source/src/main.ts', 'package.json',
    'src/lib/helper.ts', 'src/main.ts', 'tsconfig.json']);
  await writeFile(path.join(f.projectDir, 'src/main.ts'), f.original.replaceAll('"example"', '"example2"'));
  const second = await captureSnapshot(f); await verifySnapshot(second);
  expect(await readFile(path.join(second.projectDir, 'src/main.ts'), 'utf8')).toBe(rewritten);
  expect(second.snapshotId).not.toBe(first.snapshotId);
  expect(await readFile(path.join(second.projectDir, '.biomancy/original-source/src/main.ts'), 'utf8')).toContain('"example2"');
  const originalCopy = path.join(first.projectDir, '.biomancy/original-source/src/main.ts');
  await chmod(originalCopy, 0o600); await writeFile(originalCopy, 'tampered');
  await expect(verifySnapshot(first)).rejects.toThrow(/read-only|changed/i);
});

test('refuses wildcard, fallback, escaping, generated, and unmapped aliases before publication', async () => {
  const f = await fixture();
  const cases: unknown[] = [
    { 'exam*': ['./src/lib/helper.ts'] }, { example: ['./src/lib/helper.ts', './src/other.ts'] },
    { example: ['../outside.ts'] }, { example: ['/tmp/outside.ts'] }, { example: ['./node_modules/x.ts'] },
    { example: ['./src/generated/x.ts'] }, { example: ['./src/lib/helper.js'] }, { other: ['./src/lib/helper.ts'] },
  ];
  for (const paths of cases) {
    await writeFile(path.join(f.projectDir, 'tsconfig.json'), JSON.stringify({
      ...f.config, compilerOptions: { ...f.config.compilerOptions, paths },
    }));
    await expect(captureSnapshot(f)).rejects.toThrow(/Unsupported|unsupported/i);
    expect(await readdir(f.destinationRoot)).toEqual([]);
  }
});

test('the build drops validated aliases after lowering and keeps output contained', async () => {
  const f = await fixture(); const snapshot = await captureSnapshot(f);
  const compilerDir = path.join(f.root, 'compiler'); await mkdir(compilerDir);
  const compilerPath = path.join(compilerDir, 'tsrs-test-double');
  const fake = `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '%s\\n' '${SUPPORTED_TSRS_BANNER}'; exit 0; fi\nif [ "$1" = "-p" ] && [ "$3" = "--listFilesOnly" ]; then /bin/cat "$2" >&2; exit 73; fi\nexit 74\n`;
  await writeFile(compilerPath, fake); await chmod(compilerPath, 0o700); await writeFile(path.join(compilerDir, 'lib.d.ts'), '');
  const error = await buildComponent({ projectDir: snapshot.projectDir, entry: f.entry, compilerPath, workDir: f.root })
    .then(() => undefined, (value) => value as Error);
  expect(error?.message).toContain('tsrs failed (exit 73):');
  const config = JSON.parse(error!.message.slice(error!.message.indexOf('{')));
  expect(config.compilerOptions.paths).toBeUndefined();
  expect(config.compilerOptions.noEmit).toBe(false);
  expect(config.files).toEqual([path.join(snapshot.projectDir, f.entry)]);
  expect(path.relative(await realpath(f.root), config.compilerOptions.outDir).startsWith('..')).toBe(false);
});
