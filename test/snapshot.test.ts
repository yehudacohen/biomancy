import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const implementation = path.resolve(import.meta.dir, '../src/snapshot.ts');
const buildImplementation = path.resolve(import.meta.dir, '../src/compiler.ts');
const compiler = process.env.BIOMANCY_TSRS;

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-snapshot-test-'));
  const projectDir = path.join(root, 'source');
  const destinationRoot = path.join(root, 'captured');
  await mkdir(path.join(projectDir, 'src'), { recursive: true });
  await mkdir(destinationRoot);
  await writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'fixture', private: true, type: 'module' }));
  await writeFile(path.join(projectDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, types: [] } }));
  await writeFile(path.join(projectDir, 'src/a.ts'), 'import { message } from "./helper.js";\nexport default async () => message;\n');
  await writeFile(path.join(projectDir, 'src/helper.ts'), 'export const message = "first";\n');
  await writeFile(path.join(projectDir, 'src/b.ts'), 'export default async () => "sibling";\n');
  return { root, projectDir, destinationRoot };
}

async function capture() {
  expect(existsSync(implementation)).toBe(true);
  return (await import(implementation)).captureSnapshot;
}

async function cleanupOwnedFixture(root: string) {
  async function makeDirectoriesWritable(dir: string): Promise<void> {
    await chmod(dir, 0o700);
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.isDirectory()) await makeDirectoriesWritable(path.join(dir, item.name));
    }
  }
  await makeDirectoriesWritable(root);
  await rm(root, { recursive: true, force: true });
}

describe('local immutable-input snapshot', () => {
  test('captures TSX and directory-index imports with a commented TypeScript config', async () => {
    const make = await capture(); const f = await fixture();
    try {
      await mkdir(path.join(f.projectDir, 'src/ui'));
      await writeFile(path.join(f.projectDir, 'tsconfig.json'), `{
        // TypeScript configuration may contain comments and trailing commas.
        "compilerOptions": { "module": "ESNext", "moduleResolution": "Bundler",
          "jsx": "react", "types": ["fixture-env"], "paths": { "@/*": ["./src/*"] }, },
      }`);
      await writeFile(path.join(f.projectDir, 'src/a.tsx'),
        'import { label } from "./ui"; import { label as alias } from "@/ui"; export default () => <span>{label}{alias}</span>;\n');
      await writeFile(path.join(f.projectDir, 'src/ui/index.tsx'), 'export const label = "hello";\n');
      const snapshot = await make({ ...f, entry: 'src/a.tsx' });
      expect(snapshot.files.map((item: { path: string }) => item.path))
        .toEqual(['.biomancy/original-source/src/a.tsx', 'package.json', 'src/a.tsx', 'src/ui/index.tsx', 'tsconfig.json']);
      expect((await readFile(path.join(snapshot.projectDir, 'src/a.tsx'), 'utf8')).match(/\.\/ui\/index\.js/g)).toHaveLength(2);
      expect(await readFile(path.join(snapshot.projectDir, 'tsconfig.json'), 'utf8')).toContain('fixture-env');
    } finally { await cleanupOwnedFixture(f.root); }
  });

  test('refuses ambiguous source and directory-index candidates', async () => {
    const make = await capture(); const f = await fixture();
    try {
      await mkdir(path.join(f.projectDir, 'src/ui'));
      await writeFile(path.join(f.projectDir, 'src/a.ts'), 'import "./ui";');
      await writeFile(path.join(f.projectDir, 'src/ui.ts'), 'export {};');
      await writeFile(path.join(f.projectDir, 'src/ui/index.tsx'), 'export {};');
      await expect(make({ ...f, entry: 'src/a.ts' })).rejects.toThrow(/competing source path/i);
    } finally { await cleanupOwnedFixture(f.root); }
  });

  test('captures an explicitly imported TSX file when TypeScript extensions are enabled', async () => {
    const make = await capture(); const f = await fixture();
    try {
      await writeFile(path.join(f.projectDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
        module: 'ESNext', moduleResolution: 'Bundler', jsx: 'react', noEmit: true, allowImportingTsExtensions: true,
      } }));
      await writeFile(path.join(f.projectDir, 'src/a.ts'), 'import { label } from "./view.tsx"; export default label;');
      await writeFile(path.join(f.projectDir, 'src/view.tsx'), 'export const label = <span>hello</span>;');
      const snapshot = await make({ ...f, entry: 'src/a.ts' });
      expect(snapshot.files.some((item: { path: string }) => item.path === 'src/view.tsx')).toBe(true);
      expect(await readFile(path.join(snapshot.projectDir, 'src/a.ts'), 'utf8')).toContain('./view.js');
    } finally { await cleanupOwnedFixture(f.root); }
  });

  test('copies selected closure and tsrs builds copied bytes after original changes', async () => {
    const make = await capture();
    if (!compiler || !existsSync(compiler)) throw new Error('SETUP: BIOMANCY_TSRS must name the real compiler');
    const f = await fixture();
    try {
      const a1 = await make({ ...f, entry: 'src/a.ts' });
      const b1 = await make({ ...f, entry: 'src/b.ts' });
      expect(a1.snapshotId).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect((await stat(a1.projectDir)).mode & 0o222).toBe(0);
      expect((await stat(path.join(a1.projectDir, 'src'))).mode & 0o222).toBe(0);
      expect((await stat(path.join(a1.projectDir, 'src/helper.ts'))).mode & 0o222).toBe(0);
      expect(a1.files.map((item: { path: string }) => item.path)).toEqual(['package.json', 'src/a.ts', 'src/helper.ts', 'tsconfig.json']);
      expect(b1.files.map((item: { path: string }) => item.path)).toEqual(['package.json', 'src/b.ts', 'tsconfig.json']);
      await writeFile(path.join(f.projectDir, 'src/helper.ts'), 'export const message = "second";\n');
      const a2 = await make({ ...f, entry: 'src/a.ts' });
      const b2 = await make({ ...f, entry: 'src/b.ts' });
      expect(a2.snapshotId).not.toBe(a1.snapshotId);
      expect(b2.snapshotId).toBe(b1.snapshotId);
      expect(b2.projectDir).toBe(b1.projectDir);
      expect(b1.reused).toBe(false);
      expect(b2.reused).toBe(true);
      expect(await readFile(path.join(a1.projectDir, 'src/helper.ts'), 'utf8')).toContain('first');
      expect(await readFile(path.join(a2.projectDir, 'src/helper.ts'), 'utf8')).toContain('second');
      const { buildComponent } = await import(buildImplementation);
      const { verifySnapshot } = await import(implementation);
      await verifySnapshot(a1);
      const old = await buildComponent({ projectDir: a1.projectDir, entry: 'src/a.ts', compilerPath: compiler, workDir: f.root });
      const current = await buildComponent({ projectDir: a2.projectDir, entry: 'src/a.ts', compilerPath: compiler, workDir: f.root });
      expect(Buffer.from(old.files['src/helper.js'], 'base64').toString()).toContain('first');
      expect(Buffer.from(current.files['src/helper.js'], 'base64').toString()).toContain('second');
      expect(old.inputs.filter((i: { path: string }) => i.path.includes('/src/')).every((i: { path: string }) => i.path.startsWith(a1.projectDir + path.sep))).toBe(true);
      expect(old.compiler.version).toContain('tsrs');
      await chmod(path.join(a1.projectDir, 'src'), 0o700);
      await chmod(path.join(a1.projectDir, 'src/helper.ts'), 0o600);
      await writeFile(path.join(a1.projectDir, 'src/helper.ts'), 'export const message = "tampered";\n');
      await expect(verifySnapshot(a1)).rejects.toThrow(/read-only|changed/i);
      await chmod(path.join(b1.projectDir, 'src'), 0o700);
      await chmod(path.join(b1.projectDir, 'src/b.ts'), 0o600);
      await writeFile(path.join(b1.projectDir, 'src/b.ts'), 'export default async () => "tampered";\n');
      await expect(make({ ...f, entry: 'src/b.ts' })).rejects.toThrow(/read-only|changed/i);
      expect(await readFile(path.join(b1.projectDir, 'src/b.ts'), 'utf8')).toContain('tampered');
    } finally { await cleanupOwnedFixture(f.root); }
  });

  test('does not copy unrelated secret-like or generated files and includes shared lockfiles', async () => {
    const make = await capture(); const f = await fixture();
    try {
      await mkdir(path.join(f.projectDir, 'src/generated'));
      await writeFile(path.join(f.projectDir, '.env'), 'SECRET_TEST_VALUE=should-not-copy\n');
      await writeFile(path.join(f.projectDir, 'src/generated/output.js'), 'generated data');
      await writeFile(path.join(f.projectDir, 'bun.lock'), '{ "lockfileVersion": 1 }\n');
      const s = await make({ ...f, entry: 'src/b.ts' });
      expect(s.files.map((item: { path: string }) => item.path)).toEqual(['bun.lock', 'package.json', 'src/b.ts', 'tsconfig.json']);
      expect(existsSync(path.join(s.projectDir, '.env'))).toBe(false);
      expect(existsSync(path.join(s.projectDir, 'src/generated/output.js'))).toBe(false);
    } finally { await cleanupOwnedFixture(f.root); }
  });

  test('refuses a selected source through a symlink', async () => {
    const make = await capture(); const f = await fixture();
    try {
      await mkdir(path.join(f.root, 'outside'));
      await writeFile(path.join(f.root, 'outside/helper.ts'), 'export const message = "outside";');
      await symlink(path.join(f.root, 'outside'), path.join(f.projectDir, 'src/link'));
      await writeFile(path.join(f.projectDir, 'src/a.ts'), 'import { message } from "./link/helper.js"; export default () => message;');
      await expect(make({ ...f, entry: 'src/a.ts' })).rejects.toThrow(/symlink/i);
      expect(await readdir(f.destinationRoot)).toEqual([]);
    } finally { await cleanupOwnedFixture(f.root); }
  });

  test('rejects external, dynamic, referenced, or generated dependencies', async () => {
    const make = await capture(); const f = await fixture();
    try {
      const unsupported = [
        'import type { Thing } from "external-package"; export type A = Thing;',
        'import { secret } from "../outside.js"; export default secret;',
        'export default () => import /* comment */ (globalThis.path);',
        'declare function require(name: string): unknown; const loader = require; export default loader("node:fs");',
        'const loader = globalThis["require"]; export default loader("node:fs");',
        '/// <reference types="node" />\nexport default 1;',
        'import { x } from "./generated/x.js"; export default x;',
      ];
      for (const source of unsupported) {
        await writeFile(path.join(f.projectDir, 'src/a.ts'), source);
        await expect(make({ ...f, entry: 'src/a.ts' })).rejects.toThrow();
        expect(await readdir(f.destinationRoot)).toEqual([]);
      }
    } finally { await cleanupOwnedFixture(f.root); }
  });

  test('refuses detected changes while reading instead of publishing a mixed snapshot', async () => {
    const make = await capture(); const f = await fixture();
    try {
      await expect(make({ ...f, entry: 'src/a.ts' }, { afterCaptureBeforeVerify: async () => {
        await writeFile(path.join(f.projectDir, 'src/helper.ts'), 'export const message = "changed";\n');
      } })).rejects.toThrow(/changed|retry/i);
      expect(await readdir(f.destinationRoot)).toEqual([]);
    } finally { await cleanupOwnedFixture(f.root); }
  });

  test('refuses selected known credential-shaped content before writing it', async () => {
    const make = await capture(); const f = await fixture();
    try {
      const fakeKey = ['sk', 'proj', 'x'.repeat(48)].join('-');
      await writeFile(path.join(f.projectDir, 'src/a.ts'), `export const key = ${JSON.stringify(fakeKey)};\n`);
      await expect(make({ ...f, entry: 'src/a.ts' })).rejects.toThrow(/secret|credential/i);
      expect(await readdir(f.destinationRoot)).toEqual([]);
    } finally { await cleanupOwnedFixture(f.root); }
  });

  test('captures the supported full tree when no entry is selected', async () => {
    const make = await capture(); const f = await fixture();
    try {
      const snapshot = await make({ ...f });
      expect(snapshot.files.map((item: { path: string }) => item.path)).toEqual(['package.json', 'src/a.ts', 'src/b.ts', 'src/helper.ts', 'tsconfig.json']);
      await writeFile(path.join(f.projectDir, 'src/unsupported.js'), 'export const x = 1;');
      await expect(make({ ...f })).rejects.toThrow(/unsupported/i);
    } finally { await cleanupOwnedFixture(f.root); }
  });

  test('refuses nested package metadata rather than silently changing resolution', async () => {
    const make = await capture(); const f = await fixture();
    try {
      await writeFile(path.join(f.projectDir, 'src/package.json'), '{"type":"commonjs"}');
      await expect(make({ ...f, entry: 'src/a.ts' })).rejects.toThrow(/nested package/i);
      expect(await readdir(f.destinationRoot)).toEqual([]);
    } finally { await cleanupOwnedFixture(f.root); }
  });

  test('rejects empty or non-string entries before reading any source', async () => {
    const make = await capture(); const f = await fixture();
    try {
      await expect(make({ ...f, projectDir: path.join(f.root, 'missing'), entry: '' })).rejects.toThrow(/entry/i);
      await expect(make({ ...f, projectDir: path.join(f.root, 'missing'), entry: 42 })).rejects.toThrow(/entry/i);
      expect(await readdir(f.destinationRoot)).toEqual([]);
    } finally { await cleanupOwnedFixture(f.root); }
  });

  test('serializes same-content publishers and reuses the verified stable path', async () => {
    const make = await capture(); const f = await fixture();
    let resume!: () => void;
    let signal!: () => void;
    const entered = new Promise<void>((resolve) => { signal = resolve; });
    const blocked = new Promise<void>((resolve) => { resume = resolve; });
    const first = make({ ...f, entry: 'src/a.ts' }, { afterLockAcquired: async () => { signal(); await blocked; } });
    try {
      await entered;
      await expect(make({ ...f, entry: 'src/a.ts' })).rejects.toThrow(/being published|retry/i);
      resume();
      const a = await first;
      const b = await make({ ...f, entry: 'src/a.ts' });
      expect(a.snapshotId).toBe(b.snapshotId);
      expect(a.projectDir).toBe(b.projectDir);
      expect(a.reused).toBe(false);
      expect(b.reused).toBe(true);
      expect((await readdir(f.destinationRoot)).length).toBe(1);
    } finally {
      resume();
      await first.catch(() => {});
      await cleanupOwnedFixture(f.root);
    }
  });
});
